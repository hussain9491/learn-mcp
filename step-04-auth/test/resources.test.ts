// Step-04 notes as resources, authenticated; scoped per company + user.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { callMcp, callTool, createRealOAuthToken, type OAuthIdentity } from "./auth-helpers";

async function clearKv(): Promise<void> {
  const listed = await env.NOTES.list();
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
}

let auth: OAuthIdentity;

beforeEach(async () => {
  await clearKv();
  auth = await createRealOAuthToken();
});

async function createNoteViaTool(title: string, body: string): Promise<string> {
  const res = await callTool("create_note", { title, body, category: "customer" }, auth.accessToken);
  const note = (res.json?.result as { structuredContent?: { note?: { id?: string } } } | undefined)?.structuredContent?.note;
  if (note?.id === undefined) throw new Error(`create_note failed: ${JSON.stringify(res)}`);
  return note.id;
}

describe("notes as resources (note://{id}, authenticated)", () => {
  it("resources/templates/list advertises note://{id}", async () => {
    const res = await callMcp("resources/templates/list", {}, auth.accessToken);
    const templates = (res.json?.result?.resourceTemplates as { uriTemplate: string }[] | undefined) ?? [];
    expect(templates.some((t) => t.uriTemplate === "note://{id}")).toBe(true);
  });

  it("resources/list lists each note at note://{id}; resources/read returns note text", async () => {
    const id = await createNoteViaTool("Karachi Foods", "Called Ali; wants price list Friday");

    const list = await callMcp("resources/list", {}, auth.accessToken);
    const resources = (list.json?.result?.resources as { uri: string; name: string }[] | undefined) ?? [];
    const note = resources.find((r) => r.uri === `note://${id}`);
    expect(note).toBeDefined();
    expect(note?.name).toBe("Karachi Foods");

    const read = await callMcp("resources/read", { uri: `note://${id}` }, auth.accessToken);
    const contents = (read.json?.result?.contents as { uri: string; mimeType: string; text: string }[] | undefined) ?? [];
    expect(contents).toHaveLength(1);
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.mimeType).toBe("text/plain");
    expect(contents[0]?.text).toContain("Karachi Foods");
    expect(contents[0]?.text).toContain("Called Ali; wants price list Friday");
  });

  it("resources/read for an unknown note returns JSON-RPC -32602, not empty contents", async () => {
    const res = await callMcp("resources/read", { uri: "note://does-not-exist" }, auth.accessToken);
    expect(res.json?.result).toBeUndefined();
    expect(res.json?.error?.code).toBe(-32602);
    expect((res.json?.result as { contents?: unknown[] } | undefined)?.contents).not.toEqual([]);
  });

  it("creating then deleting a note changes resources/list (list-changed keeps list accurate)", async () => {
    const id = await createNoteViaTool("Temp", "x");
    const before = ((await callMcp("resources/list", {}, auth.accessToken)).json?.result?.resources as unknown[] | undefined) ?? [];
    expect(before.length).toBe(1);

    await callTool("delete_note", { id }, auth.accessToken);
    const after = ((await callMcp("resources/list", {}, auth.accessToken)).json?.result?.resources as unknown[] | undefined) ?? [];
    expect(after.length).toBe(0);
  });
});
