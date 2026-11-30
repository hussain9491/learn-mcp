import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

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
  const mcpName =
    method === "tools/call" ? (paramsObj.name as string | undefined)
    : method === "resources/read" ? (paramsObj.uri as string | undefined)
    : undefined;
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      origin: "http://localhost",
      host: "localhost",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...(mcpName !== undefined ? { "mcp-name": mcpName } : {}),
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

async function clearKv(): Promise<void> {
  const listed = await env.NOTES.list();
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
}

async function createNoteViaTool(title: string, body: string, id: number): Promise<string> {
  const res = await callMcp("tools/call", { name: "create_note", arguments: { title, body, category: "customer" } }, id);
  const note = (res.result as { structuredContent?: { note?: { id?: string } } } | undefined)?.structuredContent?.note;
  if (note?.id === undefined) throw new Error(`create_note failed: ${JSON.stringify(res)}`);
  return note.id;
}

beforeEach(async () => {
  await clearKv();
});

describe("notes as resources (note://{id})", () => {
  it("resources/templates/list advertises note://{id}", async () => {
    const res = await callMcp("resources/templates/list", {}, 1);
    const templates = (res.result as { resourceTemplates?: { uriTemplate: string }[] }).resourceTemplates ?? [];
    expect(templates.some((t) => t.uriTemplate === "note://{id}")).toBe(true);
  });

  it("resources/list lists each note at note://{id}; resources/read returns note text", async () => {
    const id = await createNoteViaTool("Karachi Foods", "Called Ali; wants price list Friday", 1);

    const list = await callMcp("resources/list", {}, 2);
    const resources = (list.result as { resources?: { uri: string; name: string }[] }).resources ?? [];
    const note = resources.find((r) => r.uri === `note://${id}`);
    expect(note).toBeDefined();
    expect(note?.name).toBe("Karachi Foods");

    const read = await callMcp("resources/read", { uri: `note://${id}` }, 3);
    const contents = (read.result as { contents?: { uri: string; mimeType: string; text: string }[] }).contents ?? [];
    expect(contents).toHaveLength(1);
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.mimeType).toBe("text/plain");
    expect(contents[0]?.text).toContain("Karachi Foods");
    expect(contents[0]?.text).toContain("Called Ali; wants price list Friday");
  });

  it("resources/read for an unknown note returns JSON-RPC -32602, not empty contents", async () => {
    const res = await callMcp("resources/read", { uri: "note://does-not-exist" }, 1);
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe(-32602);
    expect((res.result as { contents?: unknown[] } | undefined)?.contents).not.toEqual([]);
  });

  it("creating then deleting a note changes resources/list (list-changed keeps list accurate)", async () => {
    const id = await createNoteViaTool("Temp", "x", 1);
    const before = ((await callMcp("resources/list", {}, 2)).result as { resources?: unknown[] }).resources ?? [];
    expect(before.length).toBe(1);

    await callMcp("tools/call", { name: "delete_note", arguments: { id } }, 3);
    const after = ((await callMcp("resources/list", {}, 4)).result as { resources?: unknown[] }).resources ?? [];
    expect(after.length).toBe(0);
  });
});
