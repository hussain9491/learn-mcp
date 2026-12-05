// Step-04 notes toolset, now behind real OAuth. Each test obtains a REAL
// signed token via the real Better Auth flow (test/auth-helpers.ts). Notes are
// scoped per company + user in KV.
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { callMcp, callTool, createRealOAuthToken, issueTokenForSession, ORIGIN, type OAuthIdentity } from "./auth-helpers";

interface CreatedNote {
  id: string;
  title: string;
  body: string;
  category: string;
  tags: string[];
}

function structured<T>(result: { structuredContent?: unknown; isError?: boolean } | undefined, raw: unknown): T {
  if (result?.structuredContent === undefined) {
    throw new Error(`Missing structuredContent: ${JSON.stringify(raw)}`);
  }
  return result.structuredContent as T;
}

async function clearKv(): Promise<void> {
  const listed = await env.NOTES.list();
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
}

let auth: OAuthIdentity;

beforeEach(async () => {
  await clearKv();
  auth = await createRealOAuthToken();
});

describe("notes toolset backed by Workers KV (authenticated)", () => {
  it("create_note persists a note to KV (scoped key) and returns it", async () => {
    const res = await callTool(
      "create_note",
      { title: "Karachi Foods", body: "Called Ali, wants price list Friday", category: "customer", tags: ["follow-up"] },
      auth.accessToken,
    );
    expect(res.status).toBe(200);
    expect(res.json?.result?.isError).not.toBe(true);
    const { note } = structured<{ note: CreatedNote }>(res.json?.result, res);
    expect(note.title).toBe("Karachi Foods");
    expect(note.body).toBe("Called Ali, wants price list Friday");
    expect(note.category).toBe("customer");
    expect(note.tags).toEqual(["follow-up"]);
    expect(note.id).toBeTruthy();

    // Not just returned — actually stored under the tenant+user scoped key, not Worker memory.
    const key = `org:${auth.orgId}:user:${auth.userId}:note:${note.id}`;
    const stored = await env.NOTES.get(key, "json");
    expect(stored).toMatchObject({ id: note.id, title: "Karachi Foods" });
    // no unscoped/global key
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
  });

  it("full round trip: create -> list -> get -> delete, sharing no in-memory state", async () => {
    const created = structured<{ note: CreatedNote }>(
      (await callTool("create_note", { title: "Pricing", body: "Send Friday", category: "prospect" }, auth.accessToken)).json?.result,
      null,
    ).note;

    // Each callTool is a separate request; state must come from KV.
    const listed = structured<{ notes: { id: string; title: string }[]; count: number }>(
      (await callTool("list_notes", {}, auth.accessToken)).json?.result,
      null,
    );
    expect(listed.count).toBe(1);
    expect(listed.notes[0]?.id).toBe(created.id);
    expect(listed.notes[0]?.title).toBe("Pricing");

    const fetched = structured<{ note: CreatedNote }>((await callTool("get_note", { id: created.id }, auth.accessToken)).json?.result, null).note;
    expect(fetched.body).toBe("Send Friday");

    const deleted = structured<{ deleted: boolean; id: string }>((await callTool("delete_note", { id: created.id }, auth.accessToken)).json?.result, null);
    expect(deleted).toEqual({ deleted: true, id: created.id });

    const after = structured<{ count: number }>((await callTool("list_notes", {}, auth.accessToken)).json?.result, null);
    expect(after.count).toBe(0);
  });

  it("get_note returns a recoverable error for an unknown id", async () => {
    const res = await callTool("get_note", { id: "does-not-exist" }, auth.accessToken);
    expect(res.json?.result?.isError).toBe(true);
    expect((res.json?.result?.content as { text?: string }[] | undefined)?.[0]?.text ?? "").toContain("No note with id");
  });

  it("delete_note returns a recoverable error for an unknown id and deletes nothing", async () => {
    const res = await callTool("delete_note", { id: "does-not-exist" }, auth.accessToken);
    expect(res.json?.result?.isError).toBe(true);
    expect((res.json?.result?.content as { text?: string }[] | undefined)?.[0]?.text ?? "").toContain("Nothing was deleted");
  });

  it("list_notes returns an empty page when there are no notes", async () => {
    const result = structured<{ notes: unknown[]; count: number; next_cursor: string | null }>(
      (await callTool("list_notes", {}, auth.accessToken)).json?.result,
      null,
    );
    expect(result.notes).toEqual([]);
    expect(result.count).toBe(0);
    expect(result.next_cursor).toBeNull();
  });

  it("create_note rejects invalid input (empty title, unknown category)", async () => {
    const emptyTitle = await callTool("create_note", { title: "", body: "x" }, auth.accessToken);
    expect(emptyTitle.json?.result?.isError ?? emptyTitle.json?.error !== undefined).toBe(true);

    const badCategory = await callTool("create_note", { title: "x", body: "x", category: "nope" }, auth.accessToken);
    expect(badCategory.json?.result?.isError ?? badCategory.json?.error !== undefined).toBe(true);

    // Nothing invalid was persisted.
    const listed = structured<{ count: number }>((await callTool("list_notes", {}, auth.accessToken)).json?.result, null);
    expect(listed.count).toBe(0);
  });

  // Step-04 prompt 6: one user can't read or change another user's note.
  it("cross-user isolation: another user in the SAME company can't read, list, or delete my note", async () => {
    // user A creates a note
    const created = await callTool("create_note", { title: "A private", body: "only A", category: "internal" }, auth.accessToken);
    const note = (created.json?.result?.structuredContent as { note?: { id: string } } | undefined)?.note!;
    expect(note.id).toBeTruthy();

    // real second user, member of the SAME company A
    const b = await createRealOAuthToken();
    await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(`m-${b.userId}`, auth.orgId, b.userId, new Date().toISOString())
      .run();
    await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: b.sessionCookie },
      body: JSON.stringify({ organizationId: auth.orgId }),
    });
    const bToken = await issueTokenForSession(b.sessionCookie, b.clientId);

    // B is a member of company A (org scope matches) but NOT user A...
    const bWho = await callTool("whoami", {}, bToken);
    expect((bWho.json?.result?.structuredContent as { company_id?: string } | undefined)?.company_id).toBe(auth.orgId);
    expect((bWho.json?.result?.structuredContent as { user_id?: string } | undefined)?.user_id).toBe(b.userId);

    // ...so B sees only B's own (empty) note list
    const bList = await callTool("list_notes", {}, bToken);
    expect((bList.json?.result?.structuredContent as { count?: number } | undefined)?.count).toBe(0);

    // B cannot read A's note by id
    const bGet = await callTool("get_note", { id: note.id }, bToken);
    expect(bGet.json?.result?.isError).toBe(true);
    expect((bGet.json?.result?.content as { text?: string }[] | undefined)?.[0]?.text ?? "").toContain("No note with id");

    // B cannot read A's note resource
    const bRes = await callMcp("resources/read", { uri: `note://${note.id}` }, bToken);
    expect(bRes.json?.error).toBeTruthy();

    // B cannot delete/change A's note; A's note still exists for A
    const bDel = await callTool("delete_note", { id: note.id }, bToken);
    expect(bDel.json?.result?.isError).toBe(true);
    expect((await callTool("get_note", { id: note.id }, auth.accessToken)).json?.result?.isError).not.toBe(true);
  });

  it("identity fields cannot be smuggled in note arguments to affect scoping", async () => {
    await callTool("create_note", { title: "t", body: "b", org_id: "other", user_id: "other", orgId: "other" }, auth.accessToken);
    const listed = structured<{ count: number }>((await callTool("list_notes", {}, auth.accessToken)).json?.result, null);
    expect(listed.count).toBe(1); // stored under MY org+user, not 'other'
    const keys = (await env.NOTES.list()).keys.map((k) => k.name);
    expect(keys.every((k) => k.startsWith(`org:${auth.orgId}:user:${auth.userId}:note:`))).toBe(true);
  });
});


