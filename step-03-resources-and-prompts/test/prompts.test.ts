import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "http://localhost/mcp";

interface McpResponse {
  jsonrpc: string;
  id: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function parseMcpResponse(body: string): McpResponse {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as McpResponse;
  const dataLine = trimmed.split("\n").find((line) => line.startsWith("data:"));
  if (dataLine === undefined) throw new Error(`No MCP JSON payload in response: ${body}`);
  return JSON.parse(dataLine.slice("data:".length).trim()) as McpResponse;
}

async function callMcp(method: string, params: unknown, id: number): Promise<McpResponse> {
  const paramsObj = (params ?? {}) as Record<string, unknown>;
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      origin: "http://localhost",
      host: "localhost",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...(method === "prompts/get" ? { "mcp-name": paramsObj.name as string } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...(params as object),
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const responseBody = await response.text();
  if (response.status !== 200) throw new Error(`MCP ${response.status}: ${responseBody}`);
  return parseMcpResponse(responseBody);
}

describe("summarize_notes prompt", () => {
  it("prompts/list advertises summarize_notes with an optional string `tag` argument", async () => {
    const res = await callMcp("prompts/list", {}, 1);
    const prompts =
      (res.result as { prompts?: { name: string; arguments?: { name: string; required?: boolean }[] }[] }).prompts ?? [];
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    const tag = prompt?.arguments?.find((a) => a.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required ?? false).toBe(false);
  });

  it("prompts/get with no arguments returns a user message telling the model to use notes tools + resources, no side effects", async () => {
    const res = await callMcp("prompts/get", { name: "summarize_notes" }, 1);
    const messages = (res.result as { messages?: { role: string; content: { type: string; text?: string } }[] }).messages ?? [];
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
    const res = await callMcp("prompts/get", { name: "summarize_notes", arguments: { tag: "follow-up" } }, 1);
    const messages = (res.result as { messages?: { content: { text?: string } }[] }).messages ?? [];
    const text = messages[0]?.content.text ?? "";
    expect(text).toContain("follow-up");
    expect(text).toContain("Only include notes whose `tags` array contains");
  });

  it("unknown prompt returns -32602", async () => {
    const res = await callMcp("prompts/get", { name: "nope" }, 1);
    expect(res.error?.code).toBe(-32602);
  });
});
