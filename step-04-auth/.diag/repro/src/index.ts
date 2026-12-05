import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
const h = createMcpHandler(() => { const s = new McpServer({ name:"x", version:"1" }); s.registerTool("t", { inputSchema: z.object({ a: z.string() }) }, async () => ({ content: [{ type:"text", text:"ok" }] })); return s; }, { legacy: "reject" });
export default { fetch(req){ return h.fetch(req); } };
