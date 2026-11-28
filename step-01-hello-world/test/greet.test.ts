import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "http://localhost/mcp";
const CONCURRENT_CALLS = 20;

interface McpContent {
  type: string;
  text?: string;
}

interface McpToolResult {
  content?: McpContent[];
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

  const dataLine = trimmed
    .split("\n")
    .find((line) => line.startsWith("data:"));

  if (dataLine === undefined) {
    throw new Error(`No MCP JSON payload in response: ${body}`);
  }

  return JSON.parse(dataLine.slice("data:".length).trim()) as McpResponse;
}

async function callGreet(name: string, id: number): Promise<string> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      origin: "http://localhost",
      host: "localhost",
      "mcp-method": "tools/call",
      "mcp-name": "greet",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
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

  expect(payload.error).toBeUndefined();
  expect(payload.id).toBe(id);

  const text = payload.result?.content?.find((part) => part.type === "text")?.text;

  if (typeof text !== "string") {
    throw new Error(`Missing text content for ${name}`);
  }

  return text;
}

describe("greet tool under concurrency", () => {
  it("keeps each request's own name across 20 concurrent calls", async () => {
    const names = Array.from({ length: CONCURRENT_CALLS }, (_, index) => `name-${index}`);

    const responses = await Promise.all(
      names.map((name, index) => callGreet(name, index + 1)),
    );

    expect(responses).toHaveLength(CONCURRENT_CALLS);

    responses.forEach((text, index) => {
      expect(text).toBe(`Hello, name-${index}!`);
    });

    expect(new Set(responses).size).toBe(CONCURRENT_CALLS);
  });
});
