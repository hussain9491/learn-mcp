import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "delete",
    {
      inputSchema: z.looseObject({}),
    },
    async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
  );
}
