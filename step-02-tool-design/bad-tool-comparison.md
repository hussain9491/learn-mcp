# Bad vs good tool design

Comparing a deliberately badly designed tool (`registerBadTool` in `src/bad-tool.ts`, **not registered** on the server) against the good `delete_note` in `src/tools.ts`. Both can delete a note; only one gets called correctly.

## Side by side

| Aspect | Bad: `delete` | Good: `delete_note` |
| --- | --- | --- |
| Name | `delete` — vague; collides with "delete anything"; sibling tools not disambiguated | `delete_note` — `verb_noun`, unique, says exactly what it acts on |
| Description | none | "Permanently delete one note by id. Cannot be undone. Use only when the user clearly asks… call list_notes first if unsure… returns recoverable error if no note has that id." |
| Input schema | `z.looseObject({})` — accepts anything, nothing required, nothing validated | `{ id: string, trimmed, 1–128 chars }`, required; tight schema rejects bad calls before the handler runs |
| Which note | unspecified; model can't know what to pass | explicit `id`, produced by `list_notes`/`create_note`; "not guessable; look it up first" |
| Annotations | none → host assumes worst case, can't auto-tune permissions | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: false`, `title` |
| Output | bare `"ok"`, no `outputSchema`/`structuredContent` | `outputSchema` + `structuredContent { deleted, id }` + short text |
| Errors | throws / bare `"ok"` even when nothing was deleted; no recovery hint | `isError: true` recoverable: not-found → "…nothing was deleted; use list_notes…", KV failure → "nothing was deleted; verify id" |

## Why the good version gets called correctly more often

Tool schemas and descriptions **are prompt engineering** — they land in the model's context and decide whether the model picks the right tool with the right arguments. Concretely, `delete_note` beats `delete` because:

1. **The model knows it exists and when to use it.** `delete_note`'s name plus description state *what* it deletes, *when* to call it ("only when the user clearly asks"), and *what not to do* (don't guess ids; `list_notes` first). `delete` has no signal at all, so the model either never picks it, picks it for the wrong thing, or calls it hoping anything works.
2. **Tight schema prevents bad calls.** Required `id`, length limits, trim, and no extra keys mean invalid calls fail early with a clear message instead of silently no-op'ing. `z.looseObject({})` validates nothing, so `{}` or `{ note: "..." }` or a random id sail through to a handler that can't act.
3. **Safe-by-default execution.** `destructiveHint: true` + `readOnlyHint: false` tell Claude/ChatGPT to require explicit user confirmation and not auto-approve; `idempotentHint`/`openWorldHint` refine retry/network behavior. With no annotations, hosts assume the worst (or stay vague) and the user gets no accurate permission UX.
4. **Recoverable errors close the loop.** On not-found or invalid input, `delete_note` returns `isError: true` + a message naming the fix ("use list_notes…", "nothing was deleted"). `delete` returning `"ok"` or throwing leaves the model with no next step and can imply success when nothing happened.
5. **Structured output is machine-checkable.** `outputSchema` + `structuredContent { deleted, id }` lets callers verify exactly what happened; bare `"ok"` can't.

The bad version isn't a different capability — it's the same action with **no contract**. Models call what they can see clearly; remove the name, description, schema, annotations and error contract and correct calls drop.
