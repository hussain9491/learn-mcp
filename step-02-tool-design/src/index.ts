import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools";

const SERVER_NAME = "learn-mcp-step-01";
const SERVER_VERSION = "0.1.0";

function createServer(notesKv: KVNamespace): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerTools(server, notesKv);

  return server;
}

// Stateless: a fresh McpServer per request; notes live in KV, not Worker memory.
const handler = createMcpHandler(() => createServer(env.NOTES), { route: "/mcp" });

export default {
  fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
