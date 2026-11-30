import { McpServer, ProtocolError, ProtocolErrorCode, ResourceTemplate, type Resource } from "@modelcontextprotocol/server";
import { NOTE_PREFIX, noteKey, noteUri, parseStoredNote, type Note } from "./tools";

const RESOURCE_NAME = "note";
const NOTE_URI_TEMPLATE = "note://{id}";
const MIME_TYPE = "text/plain";
const LIST_LIMIT = 1000;

function noteText(note: Note): string {
  return `${note.title}\n\n${note.body}`;
}

function noteIdFromVariables(variables: Record<string, string | string[]>): string {
  const raw = variables.id;
  const id = Array.isArray(raw) ? raw[0] : raw;
  if (id === undefined || id.trim() === "" || id.includes("/") || id.includes("..")) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid note id in URI`, { id });
  }
  return id;
}

export function registerResources(server: McpServer, notesKv: KVNamespace): void {
  server.registerResource(
    RESOURCE_NAME,
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      list: async () => {
        const page = await notesKv.list({ prefix: NOTE_PREFIX, limit: LIST_LIMIT });
        const resources: Resource[] = [];
        for (const key of page.keys) {
          const raw = await notesKv.get(key.name);
          if (raw === null) continue;
          const note = parseStoredNote(raw);
          if (note === null) continue;
          resources.push({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `Note (${note.category})${note.tags.length > 0 ? `; tags: ${note.tags.join(", ")}` : ""}`,
            mimeType: MIME_TYPE,
            annotations: { audience: ["user", "assistant"], lastModified: note.updated_at },
          });
        }
        return { resources };
      },
    }),
    {
      title: "Note",
      description: "A saved note; read returns the note's text. Each note is at note://{id}.",
      mimeType: MIME_TYPE,
    },
    async (uri, variables) => {
      const id = noteIdFromVariables(variables);

      let raw: string | null;
      try {
        raw = await notesKv.get(noteKey(id));
      } catch (error) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to read note "${id}": ${error instanceof Error ? error.message : String(error)}`,
          { uri: uri.href },
        );
      }

      if (raw === null) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource not found: ${uri.href}`, { uri: uri.href });
      }

      const note = parseStoredNote(raw);
      if (note === null) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Resource not found or unreadable: ${uri.href}`, { uri: uri.href });
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: MIME_TYPE,
            text: noteText(note),
          },
        ],
      };
    },
  );
}
