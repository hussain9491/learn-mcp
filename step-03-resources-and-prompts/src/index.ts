import { env } from "cloudflare:workers";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import { registerTools } from "./tools";
import { registerResources } from "./resources";
import { registerPrompts } from "./prompts";

const SERVER_NAME = "learn-mcp-step-01";
const SERVER_VERSION = "0.1.0";

function createServer(notesKv: KVNamespace, notify: ServerNotifier): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerTools(server, notesKv, notify);
  registerResources(server, notesKv);
  registerPrompts(server);

  return server;
}

// Stateless: a fresh McpServer per request; notes live in KV, not Worker memory.
// `handler.notify` is the handler's notify controls (publishes to `subscriptions/listen` streams on this handler).
const handler: StatelessMcpHandler = createMcpHandler(() => createServer(env.NOTES, handler.notify), { route: "/mcp" });

export default {
  fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
