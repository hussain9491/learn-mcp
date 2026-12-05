import type { McpServer, Resource, ServerContext } from "@modelcontextprotocol/server";
import { NOTE_PREFIX, notePrefixFor, noteUri, parseStoredNote, type Note } from "./tools";
import { identityFromAuthInfo, type McpIdentity } from "./identity";
import { getMcp } from "./mcp";

const RESOURCE_NAME = "note";
const NOTE_URI_TEMPLATE = "note://{id}";
const MIME_TYPE = "text/plain";
const LIST_LIMIT = 1000;

function noteText(note: Note): string {
  return `${note.title}\n\n${note.body}`;
}

async function noteIdFromVariables(variables: Record<string, string | string[]>): Promise<string> {
  const { ProtocolError, ProtocolErrorCode } = await getMcp();
  const raw = variables.id;
  const id = Array.isArray(raw) ? raw[0] : raw;
  if (id === undefined || id.trim() === "" || id.includes("/") || id.includes("..")) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid note id in URI`, { id });
  }
  return id;
}

export async function registerResources(server: McpServer, notesKv: KVNamespace, identity: McpIdentity | null = null): Promise<void> {
  const { ResourceTemplate, ProtocolError, ProtocolErrorCode } = await getMcp();

  // Resources are scoped to THIS company + user; org/user come from the
  // VERIFIED token (`ctx.http.authInfo`, fallback construction-time identity),
  // never the note id in the URI. Without identity, nothing is listed/read.
  const scopeFor = (ctx: ServerContext): string | null => {
    const id = identityFromAuthInfo(ctx.http?.authInfo) ?? identity;
    return id ? notePrefixFor(id) : null;
  };

  server.registerResource(
    RESOURCE_NAME,
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      list: async (ctx) => {
        const scope = scopeFor(ctx);
        if (scope === null) return { resources: [] };
        const page = await notesKv.list({ prefix: scope, limit: LIST_LIMIT });
        const resources: Resource[] = [];
        for (const key of page.keys) {
          const raw = await notesKv.get(key.name);
          if (raw === null) continue;
          const note = parseStoredNote(raw);
          if (note === null) continue;
          resources.push({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `Note (${note.category})${note.tags.length > 0 ? `; tags: ${note.tags.join(", ")}` : ""}`,
            mimeType: MIME_TYPE,
            annotations: { audience: ["user", "assistant"], lastModified: note.updated_at },
          });
        }
        return { resources };
      },
    }),
    {
      title: "Note",
      description: "A saved note; read returns the note's text. Each note is at note://{id}.",
      mimeType: MIME_TYPE,
    },
    async (uri, variables, ctx) => {
      const id = await noteIdFromVariables(variables);
      const scope = scopeFor(ctx);

      if (scope === null) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource not found: ${uri.href}`, { uri: uri.href });
      }

      let raw: string | null;
      try {
        // Key built from verified org/user + id; a caller can never point at
        // another tenant's key. Unknown id -> not found.
        raw = await notesKv.get(`${scope}${id}`);
      } catch (error) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to read note "${id}": ${error instanceof Error ? error.message : String(error)}`,
          { uri: uri.href },
        );
      }

      if (raw === null) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource not found: ${uri.href}`, { uri: uri.href });
      }

      const note = parseStoredNote(raw);
      if (note === null) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource not found or unreadable: ${uri.href}`, { uri: uri.href });
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: MIME_TYPE,
            text: noteText(note),
          },
        ],
      };
    },
  );
}

// re-exported for parity; NOTE_PREFIX retained
export { NOTE_PREFIX };
