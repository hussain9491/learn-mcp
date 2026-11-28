import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function currentTime(timezone: string | undefined): string {
  const now = new Date();

  if (timezone === undefined) {
    return now.toISOString();
  }

  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);

    const values: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== "literal") {
        values[part.type] = part.value;
      }
    }

    const year = Number(values.year);
    const month = Number(values.month);
    const day = Number(values.day);
    const hour = Number(values.hour);
    const minute = Number(values.minute);
    const second = Number(values.second);

    const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    const withoutMs = now.getTime() - now.getMilliseconds();
    const offsetMinutes = Math.round((asUtc - withoutMs) / 60000);
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const absOffset = Math.abs(offsetMinutes);
    const offset = `${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;

    return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}${offset}`;
  } catch {
    throw new Error(`Invalid IANA timezone: ${timezone}`);
  }
}

export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting.",
      inputSchema: z.object({
        name: z.string().trim().min(1).describe("Name to greet"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}!` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description: "Return the current time. Defaults to UTC; optional IANA timezone.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("IANA timezone, e.g. UTC, America/New_York, Asia/Karachi"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => ({
      content: [{ type: "text", text: currentTime(timezone) }],
    }),
  );
}