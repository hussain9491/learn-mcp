# Step 03 notes

## `summarize_notes` prompt

Added one user-controlled MCP prompt, `summarize_notes` (`src/prompts.ts`), with an **optional `tag` argument**. MCP prompt arguments are **string-only** (no numbers/booleans/objects; convert inside); `tag` is a trimmed, non-empty string ≤50 chars; omitting it summarizes all notes. The prompt is a **message template**: `prompts/get` returns `messages: [{ role: "user", content: { type: "text", text } }]`. It has **no side effects** (it doesn't read KV itself or change data), and its text instructs the model to **use the notes tools and resources** — `list_notes` (page `next_cursor`, filter `tags` for `tag`, server doesn't filter), `get_note`, and `note://{id}` via `resources/read` / `resources/list` — and **not** to call `create_note`/`delete_note`. Since `list_notes` has no tag filter, the message tells the model to filter results itself. Prompts are **user-controlled**: the user picks `summarize_notes`, supplies `tag`, and the resulting messages land in the conversation; the server authors the content. Client support varies; verify with the MCP Inspector.

## Why MCP prompts are rarely used today

Prompts are **still in the MCP spec and not deprecated** — servers `MUST` declare `prompts`, answer `prompts/list`, `prompts/get`, optional `prompts/list_changed`, `-32602`/`-32603`, can embed resources/links — but in practice **few servers use them and clients show them inconsistently**. MCP's own maintainers note prompts "have mostly fallen out of use." Reasons:

- **Uneven client support / UX.** Not every host surfaces `prompts/list`, slash commands, or menus; users can't rely on a prompt being visible, and rendering differs across claude.ai, Claude Desktop, ChatGPT, MCP Inspector. (This step still ships it for teaching; step 3 notes support varies, verify with Inspector.)
- **User effort.** A user can just type the request; a slash-command template adds a step and isn't reliably discoverable.
- **String-only arguments.** No numbers/booleans/structured input; weaker than a tool's typed `inputSchema`.
- **No side effects, one-shot.** A prompt only seeds a message; it can't itself read data or act; reusable *procedures* that involve tool calls are better expressed elsewhere.
- **Model-controlled tools + resources cover much.** Tools let the model decide, resources let the app attach context; many "canned workflow" needs are met by clear tool descriptions + resources + skills.

## How a skill served over MCP (step 10) differs from a prompt

A **skill** (`SKILL.md` + optional files/scripts; `skill://` resources) served over MCP is not the same primitive as a **prompt**. The repo's own guidance: prompts are still in the spec but rarely used; **step 10 teaches skills** for reusable procedures ("skills have largely taken over the job prompts were meant for"; AGENTS.md: keep prompts to step 3, teach skills step 10; MCP lists `resources`,`prompts`,`tools`,`elicitation` vs skills as resources).

- **Who picks it.**
  - **Prompt = user-controlled.** A person explicitly selects `summarize_notes` and supplies arguments; the server only authors content. The model doesn't choose to load it.
  - **Skill = model/agent-controlled (agent picks).** The agent sees a skill's `name` + `description`, decides a task matches, and loads it; it can also be user-invoked. Who authors it vs who picks it are separate: server provides; agent (or user) selects. (Stockroom step-10 shared + per-company skills.)
- **When it loads.**
  - **Prompt:** on demand, once, when the user invokes it; result injected as messages; nothing else is loaded.
  - **Skill:** loaded when the task warrants it (progressive disclosure); `SKILL.md` body read on trigger; bundled reference files/scripts read as needed; persists as reusable capability, not a single one-shot message. Content can `resource_link`/embed `note://` resources and reference tools; can carry instructions + scripts; per-company + shared variants.
- **Why it works better across clients.**
  - Skills-over-MCP is a **portable, standardized packaging** (`SKILL.md`, resources) served the same way regardless of client; not gated on a client implementing a prompts/slash-command UI. Skills are **resource-served** (`skill://` / `resources/read`), so any resource-capable client can read them. Richer than a string-only one-shot template (no forced string args, can include files/scripts/resources, can invoke tools, model can adapt). Reusable across clients/hosts and across sessions; central update on server. Not deprecated prompts being removed—different, better-fitting mechanism for reusable procedures; **prompts remain valid** (and we keep `summarize_notes` here as teaching).

**Net:** `summarize_notes` (user-picked, one-shot, string-only template) is correct for step 3; a `summarize-notes` **skill** (agent-picked, on-demand, resource-bundled, portable) is the step-10 successor.

---

## Tool / resource / prompt review — every feature

Rule applied (MCP 2026-07-28 + build-mcp-server `resources-and-prompts.md` + step 3): **tool** = model-controlled, *called*, can have side effects + typed params; **resource** = application-controlled, read-only data at a URI, *read* not called, host attaches; **prompt** = user-controlled, one-shot message template, no side effects. Primitive chosen by *who controls it* + *side effects*, not just "what it returns."

**Tools** (`src/tools.ts`, `registerTools`; model-controlled `tools/list` + `tools/call`, tight Zod `inputSchema`, `outputSchema` + `structuredContent`, `readOnlyHint`/`destructiveHint`, `isError`, `NOTES` KV):

- **`list_notes`** — **tool**. Read-only (`readOnlyHint`), model-controlled query; params `limit` (1..100, default 50) + `cursor`; returns note *summaries* (no body) + `next_cursor`. Not a resource: it's a paginated/filterable query; not a prompt. (Resource `resources/list` exposes the full read-only set separately.)
- **`get_note`** — **tool**. Read-only; model picks `id`; returns full note. *Also* readable as resource `note://{id}`; keep both (model-controlled read vs app-controlled attach; works on clients without resources). Not a prompt.
- **`create_note`** — **tool**. **Side effect** (KV `put`, returns generated `id`, note). `readOnlyHint:false`, `destructiveHint:false`; fires `notifications/resources/list_changed`. Can't be a resource (read-only) or a prompt (no side effects).
- **`delete_note`** — **tool**. **Destructive side effect** (KV `delete`); `readOnlyHint:false`, `destructiveHint:true`; not-found recoverable; fires `notifications/resources/list_changed`. Can't be a resource/prompt. (No `update_note` exists; edit = delete + create.)

**Resources** (`src/resources.ts`, `registerResources`; read-only, application-controlled `resources/list` + `resources/read` + `resources/templates/list`, `listChanged`, `-32602` not-found, `-32603`, no empty `contents`):

- **`note://{id}` resource template** — **resource**. Read-only data at a stable URI; one per note; `mimeType: text/plain`, text = `title\n\nbody`; `name`/`title`, `description`, `annotations {audience,lastModified}`; `id` validated. Not a tool (no side effects; app picks what to attach); not a prompt. `note` scheme = custom (not `file://`, no traversal; id from KV `note:<id>`, server-generated UUID).
- **`resources/list`** — **protocol op** on resources (lists concrete `note://<id>` + advertises `note://{id}` template; pagination; KV source of truth). Not separately a tool/resource.
- **`resources/read`** — **protocol op**: `note://<id>` → note text. Not separately a tool/prompt.
- **`resources/templates/list`** — **protocol op**: `note://{id}`.
- **`notifications/resources/list_changed`** — **notification**, not a primitive; `handler.notify.resourcesChanged()` on `create_note`/`delete_note`; best-effort to `subscriptions/listen` `resourcesListChanged` on same handler; no payload; re-list. (Separate `notifications/resources/updated` not used.)
- **`note` vs `get_note`** — two views of same KV note; app-controlled resource + model-controlled read-only tool. Not a move *now* (see suggestions).

**Prompts** (`src/prompts.ts`, `registerPrompts`; user-controlled `prompts/list` + `prompts/get`, `listChanged`, `-32602`/`-32603`, string-only args, no side effects):

- **`summarize_notes`** — **prompt**. User picks + optional string `tag`; `prompts/get` returns one `user` text message instructing `list_notes`+`next_cursor`, tag filtering (server doesn't filter), `get_note`, `note://{id}` `resources/read`, no `create_note`/`delete_note`, concise summary + ids; **no KV read/no side effects**. Not a tool (model wouldn't need a server round-trip to build a message; can't act) and not a resource. (See prompts-rarely-used + skills section above.)

**Not a live primitive / not on the server**:

- **`registerBadTool` / `delete` (`src/bad-tool.ts`)** — deliberately badly designed comparison artifact; **not registered** in `src/index.ts`, no KV, no schema, no description; see `bad-tool-comparison.md`. Not a feature to classify/move into production.
- **KV `NOTES`**, `note:` keys, `handler.notify`, stateless `createMcpHandler`, `SERVER_NAME`/`SERVER_VERSION`, `noteKey`/`noteUri`/`parseStoredNote`/`noteSchema` — infrastructure, not MCP tools/resources/prompts. KV isn't exposed as raw storage.

**Nothing is in the wrong primitive.** Writes are tools; reads are tools *and* resources; summary is a prompt; changes are notifications. 

### Suggestions — anything that should move

1. **`summarize_notes` → step-10 skill.** Keep the step-3 **prompt**, but the better across-client home is a `summarize-notes` **skill served over MCP** (agent-picked, on-demand, `SKILL.md` + bundled resources, can call `list_notes`/`get_note`, `note://`, no string-only limit; shared + per-company). Prompts aren't deprecated; just rarer. (Detailed above.)
2. **Reduce read duplication only if you accept losing a path.** `list_notes`↔`resources/list`, `get_note`↔`note://{id}`. Keep both; *don't* move `get_note` out unless every client supports resources. Could instead **not** split: keep reads as tools only (works everywhere) — but then you lose app-controlled attach. 
3. **Move tag/category filtering server-side.** `list_notes` only has `limit`+`cursor`; `summarize_notes` tells the model to filter `tags` itself. Add optional `tag`/`category` to `list_notes` (+ KV metadata) and share it with `resources/list`, simplifying the prompt and cutting context. Not a primitive change.
4. **Add `update_note` only if editing is needed.** Currently no update; edit = `delete_note`+`create_note`. If added, it's a **tool** (`readOnlyHint:false`, `destructiveHint` per field, confirmation), emits list-changed + `resourceUpdated(note://<id>)`. Not required now.
5. **Consider `resourceUpdated`.** `list-changed` only tells "re-list"; `notifications/resources/updated` per `note://<id>` (and per-resource `subscribe`) would tell subscribers a specific note changed. Not required; best-effort anyway. Strong cross-instance reliability would move to Durable Objects/Queues (steps 11–12).
6. **`note://{id}` output.** Keep `text/plain` text; could additionally expose `application/json` full-note variant or a separate `note-json://{id}` for structured clients. Not a primitive move.
7. **`registerBadTool`.** Move/keep strictly as non-shipped comparison; ensure it can't be accidentally registered. 
8. **Minor:** `SERVER_NAME` is stale `"learn-mcp-step-01"` in `src/index.ts` (step-3 copy); rename to `learn-mcp-step-03`. Not a primitive change. (Not renamed here; no code change requested.)

**Bottom line:** correct split today; the only "moves" worth considering are `summarize_notes`→skill (step 10), `list_notes`/`resources/list` + `get_note`/`note` consolidation **or** server-side tag filtering, optional `update_note` + `resourceUpdated`, and shipping `registerBadTool` out of `src/`.
