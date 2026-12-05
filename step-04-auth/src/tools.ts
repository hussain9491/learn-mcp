import type { McpServer, ServerContext, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import { identityFromAuthInfo, type McpIdentity } from "./identity";

export const NOTE_PREFIX = "note:";

const TITLE_MAX_LENGTH = 200;
const BODY_MAX_LENGTH = 10_000;
const TAG_MAX_LENGTH = 50;
const TAGS_MAX_COUNT = 20;
const LIMIT_MAX = 100;
const CURSOR_MAX_LENGTH = 512;

// Category for a note; enum keeps the model from inventing free-form values.
const noteCategorySchema = z.enum(["customer", "prospect", "internal", "other"]);

const noteIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .describe("Note id returned by create_note or list_notes (not guessable; look it up first).");

// Note without body, used in list results to keep payloads small.
const noteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  category: noteCategorySchema,
  tags: z.array(z.string()),
  created_at: z.string().describe("ISO 8601 timestamp of when the note was created."),
  updated_at: z.string().describe("ISO 8601 timestamp of when the note was last modified."),
});

// Stored note shape, returned as structured output.
const noteSchema = noteSummarySchema.extend({
  body: z.string(),
});

export interface Note {
  id: string;
  title: string;
  body: string;
  category: z.infer<typeof noteCategorySchema>;
  tags: string[];
  created_at: string;
  updated_at: string;
}

// --- Tenant + user scoped KV keys ------------------------------------------
// Every key starts with the company AND the owner's user id, both taken from
// the VERIFIED token, never tool input. One tenant can never read or write
// another tenant's keys; one user can never read another user's keys.
// Shape: org:<orgId>:user:<userId>:note:<noteId>
export function notePrefixFor(identity: McpIdentity): string {
  return `org:${identity.orgId}:user:${identity.userId}:${NOTE_PREFIX}`;
}

export function noteKeyFor(identity: McpIdentity, id: string): string {
  return `${notePrefixFor(identity)}${id}`;
}

export function noteUri(id: string): string {
  return `note://${id}`;
}

function toolError(message: string) {
  // Recoverable MCP tool error, not a thrown exception that crashes the transport.
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// KV stores strings; parse defensively so a corrupt entry can't crash a tool.
export function parseStoredNote(raw: string): Note | null {
  try {
    const parsed = noteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? (parsed.data as Note) : null;
  } catch {
    return null;
  }
}

/**
 * Identity for THIS call, read from the runtime-verified `ctx.http.authInfo`
 * (fallback: the per-request `identity` captured at server construction).
 * Never from tool arguments. The values originate in the VERIFIED OAuth token
 * + a fresh D1 membership re-check in src/index.ts.
 */
function identityFor(ctx: ServerContext, fallback: McpIdentity | null): McpIdentity | null {
  return identityFromAuthInfo(ctx.http?.authInfo) ?? fallback;
}

export function registerTools(server: McpServer, notesKv: KVNamespace, notify: ServerNotifier, identity: McpIdentity | null, authDb: D1Database): void {
  // `identity` (McpIdentity: userId, orgId, current role, scopes, clientId) is in
  // scope inside EVERY tool handler. `identity` is resolved per request from the
  // VERIFIED OAuth token + D1 membership re-check; never from tool input.
  const id = identity;

  // `whoami` returns the verified identity; proves propagation (no tool args).
  // Reads `ctx.http.authInfo` at call time (SDK pass-through of the authInfo
  // this Worker verified + set); falls back to construction-time identity.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description: "Return the verified signed-in identity for this request (user_id, company_id, current_role, scopes, client_id). Takes no input.",
      inputSchema: z.object({}),
      outputSchema: z.object({ user_id: z.string(), company_id: z.string(), current_role: z.string(), scopes: z.array(z.string()), client_id: z.string() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const who = identityFor(ctx, id);
      if (!who) return { isError: true as const, content: [{ type: "text" as const, text: "Not authenticated." }] };
      const out = { user_id: who.userId, company_id: who.orgId, current_role: who.role, scopes: who.scopes, client_id: who.clientId };
      return { content: [{ type: "text" as const, text: `${out.user_id} @ ${out.company_id} (${out.current_role})` }], structuredContent: out };
    },
  );

  // Admin-only: list members of the caller's company. Role re-checked per call.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admin-only. List members (user_id, role, name, email) of the caller's company. " +
        "The company is taken from the verified token, never tool input. Returns a 403-style error for members.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ user_id: z.string(), role: z.string(), name: z.string(), email: z.string() })),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const who = identityFor(ctx, id);
      if (!who) return toolError("Not authenticated.");
      // CURRENT role re-checked against D1 on THIS request in src/index.ts; honor it.
      if (who.role !== "admin") return toolError("403 forbidden: admin role required for list_company_members.");
      let rows: { user_id: string; role: string; name: string; email: string }[];
      try {
        const res = await authDb
          .prepare(
            `SELECT m."userId" AS user_id, m."role" AS role, u."name" AS name, u."email" AS email ` +
              `FROM "member" m JOIN "user" u ON u."id" = m."userId" ` +
              `WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC`,
          )
          .bind(who.orgId)
          .all<{ user_id: string; role: string; name: string; email: string }>();
        rows = res.results ?? [];
      } catch (error) {
        return toolError(`Failed to list members: ${errorMessage(error)}`);
      }
      return { content: [{ type: "text" as const, text: `${rows.length} member(s).` }], structuredContent: { members: rows, count: rows.length } };
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved notes (id, title, category, tags, timestamps; NOT full body). " +
        "Use to see what notes exist, or to find a note's id before calling get_note or delete_note. " +
        "Does not search note text. Results are ordered by key and paginated: pass the returned next_cursor to page through more. " +
        "Returns an empty list when there are no notes.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMIT_MAX)
          .default(50)
          .describe(`Max notes to return per page. Hard cap at ${LIMIT_MAX}.`),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(CURSOR_MAX_LENGTH)
          .optional()
          .describe("Opaque pagination cursor from a previous list_notes result's next_cursor. Omit for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        count: z.number().int().describe("Number of notes in this page."),
        next_cursor: z
          .string()
          .nullable()
          .describe("Cursor to pass as `cursor` for the next page, or null when there are no more results."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }, ctx) => {
      const who = identityFor(ctx, id);
      if (!who) return toolError("Not authenticated.");
      let page: Awaited<ReturnType<KVNamespace["list"]>>;
      try {
        // Only THIS company + user's keys. org/user from verified token.
        page = await notesKv.list({ prefix: notePrefixFor(who), limit, cursor });
      } catch (error) {
        // e.g. a stale or invalid pagination cursor; retrying from the first page recovers.
        return toolError(
          `Could not list notes (${errorMessage(error)}). If you passed a cursor, retry list_notes without \`cursor\`.`,
        );
      }

      const notes: z.infer<typeof noteSummarySchema>[] = [];
      for (const key of page.keys) {
        // Per-key isolation: one unreadable note must not fail the whole list.
        let raw: string | null;
        try {
          raw = await notesKv.get(key.name);
        } catch {
          continue;
        }
        if (raw === null) continue;
        const note = parseStoredNote(raw);
        if (note === null) continue; // skip corrupt entries
        // Omit body from list results to keep payloads small; use get_note for full content.
        const { id: noteId, title, category, tags, created_at, updated_at } = note;
        notes.push({ id: noteId, title, category, tags, created_at, updated_at } satisfies z.infer<typeof noteSummarySchema>);
      }

      const nextCursor = page.list_complete ? null : (page.cursor ?? null);

      const output = { notes, count: notes.length, next_cursor: nextCursor };
      const summary = notes.length === 0 ? "No notes found." : `${notes.length} note(s) on this page.`;
      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Fetch one note's full content (including body) by id. " +
        "Use when you already have a note id from list_notes or create_note, or the user gave you one. " +
        "Does not search; use list_notes to find ids. Returns a recoverable error if no note has that id.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id: noteId }, ctx) => {
      const who = identityFor(ctx, id);
      if (!who) return toolError("Not authenticated.");
      let raw: string | null;
      try {
        raw = await notesKv.get(noteKeyFor(who, noteId));
      } catch (error) {
        return toolError(`Failed to read note "${noteId}": ${errorMessage(error)}. Try list_notes to find valid note ids.`);
      }
      if (raw === null) {
        return toolError(`No note with id "${noteId}". Use list_notes to find valid note ids.`);
      }
      const note = parseStoredNote(raw);
      if (note === null) {
        return toolError(`Note "${noteId}" exists but is stored in an unreadable format. Nothing can be read; recreate it with create_note.`);
      }
      const output = { note };
      return {
        content: [{ type: "text" as const, text: `Note "${note.title}".` }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Create a new note and return it, including its generated id. " +
        "Use to save a new piece of information. Not for editing an existing note (this toolset has no update; delete and recreate instead). " +
        `Requires title (1-${TITLE_MAX_LENGTH} chars) and body (1-${BODY_MAX_LENGTH} chars); category and tags are optional.`,
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(TITLE_MAX_LENGTH)
          .describe(`Short note title, 1-${TITLE_MAX_LENGTH} characters.`),
        body: z
          .string()
          .trim()
          .min(1)
          .max(BODY_MAX_LENGTH)
          .describe(`Note content, 1-${BODY_MAX_LENGTH} characters.`),
        category: noteCategorySchema
          .default("other")
          .describe("Note category: customer, prospect, internal, or other. Defaults to other."),
        tags: z
          .array(z.string().trim().min(1).max(TAG_MAX_LENGTH))
          .max(TAGS_MAX_COUNT)
          .default([])
          .describe(`Optional list of short tags (max ${TAGS_MAX_COUNT}, each 1-${TAG_MAX_LENGTH} chars).`),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body, category, tags }, ctx) => {
      const who = identityFor(ctx, id);
      if (!who) return toolError("Not authenticated.");
      try {
        const now = new Date().toISOString();
        const note: Note = {
          id: crypto.randomUUID(),
          title,
          body,
          category,
          tags,
          created_at: now,
          updated_at: now,
        };

        await notesKv.put(noteKeyFor(who, note.id), JSON.stringify(note));
        notify.resourcesChanged();

        return {
          content: [{ type: "text" as const, text: `Created note "${note.title}" (id ${note.id}).` }],
          structuredContent: { note },
        };
      } catch (error) {
        return toolError(`Failed to create note: ${errorMessage(error)}. Nothing was saved; correct the input and retry.`);
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete one note by id. Cannot be undone. " +
        "Use only when the user clearly asks to remove a note; call list_notes first if you are unsure of the id. " +
        "Returns a recoverable error if no note has that id.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: z.object({ deleted: z.boolean(), id: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ id: noteId }, ctx) => {
      const who = identityFor(ctx, id);
      if (!who) return toolError("Not authenticated.");
      try {
        const key = noteKeyFor(who, noteId);
        const existing = await notesKv.get(key);
        if (existing === null) {
          return toolError(`No note with id "${noteId}". Use list_notes to find valid note ids. Nothing was deleted.`);
        }
        await notesKv.delete(key);
        notify.resourcesChanged();
        return {
          content: [{ type: "text" as const, text: `Deleted note ${noteId}.` }],
          structuredContent: { deleted: true, id: noteId },
        };
      } catch (error) {
        return toolError(`Failed to delete note "${noteId}": ${errorMessage(error)}. Nothing was deleted; try list_notes to verify the id.`);
      }
    },
  );
}
