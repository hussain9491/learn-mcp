import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const PROMPT_NAME = "summarize_notes";
const TAG_MAX_LENGTH = 50;

export function registerPrompts(server: McpServer, identity: import("./identity").McpIdentity | null = null): void {
  void identity;
  server.registerPrompt(
    PROMPT_NAME,
    {
      title: "Summarize notes",
      description:
        "Summarize my saved notes. Optionally filter to notes carrying a given tag. Uses the notes tools and note:// resources; reads only, no changes.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1)
          .max(TAG_MAX_LENGTH)
          .optional()
          .describe("Optional tag. When set, summarize only notes whose tags include this tag. Prompt arguments are strings."),
      }),
    },
    ({ tag }) => {
      const tagClause = tag !== undefined ? `\nOnly include notes whose \`tags\` array contains "${tag}" (match case-insensitively); the server does not filter by tag, so filter the results yourself.` : "";
      const text = `Summarize my saved notes${tag !== undefined ? ` for tag "${tag}"` : ""}.

Use this server's notes tools and resources; do not invent notes and do not modify anything:
1. Call \`list_notes\` and page through every result with \`next_cursor\`.${tagClause}
2. Get each relevant note's full text with \`get_note\` (by \`id\`), or read its resource at \`note://{id}\` with \`resources/read\`; \`resources/list\` lists every note resource (template \`note://{id}\`).
3. Do NOT call \`create_note\` or \`delete_note\`, and do not change note data.

Produce a concise summary: key points, themes, and any action items/follow-ups; reference notes by id; say clearly if there are no matching notes.`;

      return {
        messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
      };
    },
  );
}
