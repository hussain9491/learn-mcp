import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const MCP_URL = "http://localhost/mcp";

interface McpContent {
  type: string;
  text?: string;
}

interface McpToolResult {
  content?: McpContent[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface McpResponse {
  jsonrpc: string;
  id: number | string;
  result?: McpToolResult;
  error?: { code: number; message: string };
}

function parseMcpResponse(body: string): McpResponse {
  const trimmed = body.trim();

  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as McpResponse;
  }

  const dataLine = trimmed.split("\n").find((line) => line.startsWith("data:"));

  if (dataLine === undefined) {
    throw new Error(`No MCP JSON payload in response: ${body}`);
  }

  return JSON.parse(dataLine.slice("data:".length).trim()) as McpResponse;
}

async function callTool(name: string, args: unknown, id: number): Promise<McpToolResult> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      origin: "http://localhost",
      host: "localhost",
      "mcp-method": "tools/call",
      "mcp-name": name,
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const responseBody = await response.text();

  if (response.status !== 200) {
    throw new Error(`MCP ${response.status}: ${responseBody}`);
  }

  const payload = parseMcpResponse(responseBody);

  if (payload.error !== undefined) {
    throw new Error(`MCP error ${payload.error.code}: ${payload.error.message}`);
  }

  expect(payload.id).toBe(id);
  return payload.result ?? {};
}

interface CreatedNote {
  id: string;
  title: string;
  body: string;
  category: string;
  tags: string[];
}

function structured<T>(result: McpToolResult): T {
  if (result.structuredContent === undefined) {
    throw new Error(`Missing structuredContent: ${JSON.stringify(result)}`);
  }
  return result.structuredContent as T;
}

async function clearKv(): Promise<void> {
  const listed = await env.NOTES.list();
  await Promise.all(listed.keys.map((key) => env.NOTES.delete(key.name)));
}

beforeEach(async () => {
  await clearKv();
});

describe("notes toolset backed by Workers KV", () => {
  it("create_note persists a note to KV and returns it", async () => {
    const result = await callTool(
      "create_note",
      { title: "Karachi Foods", body: "Called Ali, wants price list Friday", category: "customer", tags: ["follow-up"] },
      1,
    );

    const { note } = structured<{ note: CreatedNote }>(result);
    expect(note.title).toBe("Karachi Foods");
    expect(note.body).toBe("Called Ali, wants price list Friday");
    expect(note.category).toBe("customer");
    expect(note.tags).toEqual(["follow-up"]);
    expect(note.id).toBeTruthy();

    // Not just returned — actually stored in KV, not Worker memory.
    const stored = await env.NOTES.get(`note:${note.id}`, "json");
    expect(stored).toMatchObject({ id: note.id, title: "Karachi Foods" });
  });

  it("full round trip: create -> list -> get -> delete, sharing no in-memory state", async () => {
    const created = structured<{ note: CreatedNote }>(
      await callTool("create_note", { title: "Pricing", body: "Send Friday", category: "prospect" }, 1),
    ).note;

    // Each callTool is a separate request; state must come from KV.
    const listed = structured<{ notes: { id: string; title: string }[]; count: number }>(
      await callTool("list_notes", {}, 2),
    );
    expect(listed.count).toBe(1);
    expect(listed.notes[0]?.id).toBe(created.id);
    expect(listed.notes[0]?.title).toBe("Pricing");

    const fetched = structured<{ note: CreatedNote }>(await callTool("get_note", { id: created.id }, 3)).note;
    expect(fetched.body).toBe("Send Friday");

    const deleted = structured<{ deleted: boolean; id: string }>(await callTool("delete_note", { id: created.id }, 4));
    expect(deleted).toEqual({ deleted: true, id: created.id });

    const after = structured<{ count: number }>(await callTool("list_notes", {}, 5));
    expect(after.count).toBe(0);
  });

  it("get_note returns a recoverable error for an unknown id", async () => {
    const result = await callTool("get_note", { id: "does-not-exist" }, 1);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("No note with id");
  });

  it("delete_note returns a recoverable error for an unknown id and deletes nothing", async () => {
    const result = await callTool("delete_note", { id: "does-not-exist" }, 1);
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("Nothing was deleted");
  });

  it("list_notes returns an empty page when there are no notes", async () => {
    const result = structured<{ notes: unknown[]; count: number; next_cursor: string | null }>(
      await callTool("list_notes", {}, 1),
    );
    expect(result.notes).toEqual([]);
    expect(result.count).toBe(0);
    expect(result.next_cursor).toBeNull();
  });

  it("create_note rejects invalid input (empty title, unknown category)", async () => {
    const emptyTitle = await callTool("create_note", { title: "", body: "x" }, 1);
    expect(emptyTitle.isError).toBe(true);

    const badCategory = await callTool("create_note", { title: "x", body: "x", category: "nope" }, 2);
    expect(badCategory.isError).toBe(true);

    // Nothing invalid was persisted.
    const listed = structured<{ count: number }>(await callTool("list_notes", {}, 3));
    expect(listed.count).toBe(0);
  });
});
