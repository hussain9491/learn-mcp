// Step-04 summarize_notes prompt, authenticated (real OAuth token on /mcp).
import { beforeEach, describe, expect, it } from "vitest";
import { callMcp, createRealOAuthToken, type OAuthIdentity } from "./auth-helpers";

let auth: OAuthIdentity;
beforeEach(async () => {
  auth = await createRealOAuthToken();
});

describe("summarize_notes prompt", () => {
  it("prompts/list advertises summarize_notes with an optional string `tag` argument", async () => {
    const res = await callMcp("prompts/list", {}, auth.accessToken);
    const prompts = (res.json?.result?.prompts as { name: string; arguments?: { name: string; required?: boolean }[] }[] | undefined) ?? [];
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    const tag = prompt?.arguments?.find((a) => a.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required ?? false).toBe(false);
  });

  it("prompts/get with no arguments returns a user message telling the model to use notes tools + resources, no side effects", async () => {
    const res = await callMcp("prompts/get", { name: "summarize_notes" }, auth.accessToken);
    const messages = (res.json?.result?.messages as { role: string; content: { type: string; text?: string } }[] | undefined) ?? [];
    expect(messages.length).toBeGreaterThan(0);
    const text = messages[0]?.content.text ?? "";
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content.type).toBe("text");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("resources/read");
    expect(text).toContain("do not modify anything");
    expect(text).toContain("Do NOT call `create_note` or `delete_note`");
  });

  it("prompts/get with optional string tag filters to that tag and instructs filtering", async () => {
    const res = await callMcp("prompts/get", { name: "summarize_notes", arguments: { tag: "follow-up" } }, auth.accessToken);
    const messages = (res.json?.result?.messages as { content: { text?: string } }[] | undefined) ?? [];
    const text = messages[0]?.content.text ?? "";
    expect(text).toContain("follow-up");
    expect(text).toContain("Only include notes whose `tags` array contains");
  });

  it("unknown prompt returns -32602", async () => {
    const res = await callMcp("prompts/get", { name: "nope" }, auth.accessToken);
    expect(res.json?.error?.code).toBe(-32602);
  });
});
