# opencode-handoff

Every working directory you use [opencode](https://opencode.ai) in — and each git branch in it — gets a `handoff.md` that keeps itself up to date.

You never write it, and you never have to remember to update it. As you work, the plugin records what happened and periodically asks a model to fold that into a short document: what the goal is, what's done, what was decided, which files matter, what's next. On your next session it is appended to the system prompt automatically — so a new session (or a different agent entirely) starts already knowing where you left off.

No "let me catch you up." No re-explaining the task. No `handoff.md` cluttering your repo.


## Install

opencode loads plugins listed in `opencode.json`. Add the git source and restart:

```jsonc
// ~/.config/opencode/opencode.json  (or ./opencode.json in a project)
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    "git@github.com:FleetingEcho/opencode-handoff.git"
  ]
}
```

opencode clones it on startup (into `~/.cache/opencode/packages/<spec>/node_modules/opencode-handoff/`) and runs TypeScript directly via bun — no build step. `@opencode-ai/plugin` + `@opencode-ai/sdk` are real `dependencies` (not optional peers) so npm installs them into the clone's `node_modules/` where bun can resolve them — without that, the clone lives under `~/.cache/…` and can't reach `@opencode-ai/*` under `~/.config/opencode/node_modules/`. The `handoff` tool is available after the restart. (Pin a tag with `git@…@v0.3.0` once a release is cut.)

### opencode 1.18.x: v1 plugin export format

opencode 1.18.x loads plugins via `readV1Plugin(…, "detect")`, which expects the default export to be a `PluginModule` object `{ id, server }`. A bare `export default plugin` (the v0 form) falls through to the legacy loader, which iterates **every** named export and throws `"Plugin export is not a function"` on the first non-function export (here: `CHAR_THRESHOLD` / `TURN_THRESHOLD` are numbers) — and the error is swallowed silently, so the plugin just never loads. This plugin therefore exports `{ id: "opencode-handoff", server: plugin }` (with the named exports kept for the test suite).

## Using it

### Just work

Open opencode in a project and do whatever you were going to do. A background refresh folds recent turns into the document once enough accumulates — every **3 turns** or roughly **8000 characters** of new conversation, whichever comes first (the char ceiling is a safety valve that fires early on heavy turns). It runs on your active model, never blocks you, and never interrupts.

### The `handoff` tool

opencode plugin-registered slash commands aren't reliably surfaced in 1.18.x, so interactive control is a **tool** the agent calls on request. Ask the agent "refresh the handoff" / "pin this" / "show handoff status" and it calls the tool:

| Action | What it does |
|---|---|
| `status` | Store path, current branch, event count, doc size, cursors, summarizer token usage |
| `flush` | Refresh handoff.md right now |
| `pin <note>` | Append a durable note the summarizer never rewrites |
| `reset` | Fresh document for a new task (keeps Pinned; old version recoverable in events.jsonl) |
| `on` / `off` | Toggle collection, refresh, and injection |

Auto-collection, auto-refresh, and auto-injection run regardless of the tool.

### Read or edit it yourself

It's plain Markdown on your disk. Ask the agent for the store path (or run the `handoff` tool with `status`), then edit `handoff.md` directly:

```bash
$EDITOR ~/.agent/agent-handoff/-home-zteng-work-Tools-TanWords/main/handoff.md
```

Corrections you make are respected by the next refresh, which merges into whatever is on disk. Pin anything that must stick.

## What the document looks like

Seven fixed sections, terse bullets, references to files rather than copies of them:

```markdown
# Current Goal
Move the memory store to ~/.agent/agent-handoff and cut the layout to 3 files.

# Progress
- store.ts rewritten: HandoffStore, path-based slug, snapshots as events
- typecheck clean; lifecycle + trimming smoke-tested

# Decisions
- Directory name = absolute path with `/` → `-`; collisions impossible
- Old doc versions live in events.jsonl as `snapshot` records, not loose files

# Constraints
- Never write anything into the user's project directory
- A pending refresh must never lose its input events

# Open Questions
- Rename the repo folder + remote from pi-mem?

# Active Files
- store.ts — persistence, slug, trimming
- summarizer.ts — the refresh LLM call
- index.ts — lifecycle wiring and the handoff tool

# Next Steps
- Commit; then `mv ~/work/Tools/pi-mem ~/work/Tools/pi-handoff`

---

# Pinned
- Deploys go through ops/deploy.sh, never `make release`
```

Budget is ~24 000 characters. If a refresh overshoots, the model gets one compression pass, then a hard truncation as a backstop.

## Where it lives

**Outside your project** — nothing is written into the repo, so there's nothing to gitignore and no risk of committing working state:

```
~/.agent/agent-handoff/-home-zteng-work-Tools-TanWords/<branch>/
├── handoff.md      the document
├── events.jsonl    append-only log; also holds previous versions
└── meta.json       cursors, telemetry, which project/branch this is
```

Three files per branch. The working directory becomes a container; **each git branch gets its own subdirectory** (and its own `handoff.md`), so switching branches switches handoffs — work on `feature/auth` and `fix/bug-12` stays separate. A non-git directory uses a single `default` branch. The branch is detected at plugin start and re-checked on every new user message, so a mid-session `git checkout` swaps to that branch's handoff immediately. The container is named after the project's absolute path with `/` folded to `-`, so `~/work/a/api` and `~/work/b/api` can never collide. Symlinked checkouts resolve to one store. Set `OPENCODE_HANDOFF_DIR` to keep the stores somewhere else. Pre-v0.2.0 flat stores (with `handoff.md` directly in the container) are moved into the current branch's subdirectory automatically on first run.

**Recovering an earlier version** — old documents are `snapshot` records in the log:

```bash
STORE=~/.agent/agent-handoff/-home-zteng-work-Tools-TanWords/main
grep '"snapshot"' "$STORE/events.jsonl" | tail -1 | jq -r .doc     # the version before the last refresh
```

## How it works

```
git checkout ──► swap stores    branch detected at plugin start + each chat.message
chat.message / tool.execute.after / file.edited / session.idle ──► events.jsonl   redacted excerpts, no LLM
session.idle ──► handoff.md     background merge once enough is pending (side-session LLM call)
every chat ──► injected into the system prompt (non-destructive, never persisted)
```

- The **collector** records redacted, bounded excerpts (user prompts, assistant text, tool calls, changed files) on each turn — deterministic, no judgment.
- The **summarizer** does a background LLM call to fold new events into the document. opencode is session-centric, so the refresh runs in a throwaway **side session** (created → prompted → read → deleted); this is the proven in-plugin LLM path (see opencode issue #5449, where `session.summarize` hangs inside a plugin). The side session has no tools and is registered in a side-session set *before* it is prompted, so every hook skips it — refreshes never collect their own I/O. Its output-token budget is set per call via the `chat.params` hook (`min(model.limit.output, 32768)`, floor 8192), so a reasoning model that burns thinking tokens from the same budget still has room for a full fold.
- The **injector** appends the document to the system prompt on every chat request via `experimental.chat.system.transform`.
- Refreshes trigger on `session.idle` once the hybrid threshold is met (every `OPENCODE_HANDOFF_THRESHOLD_TURNS` turns **or** `OPENCODE_HANDOFF_THRESHOLD_CHARS` chars), before context compaction, and via the `handoff` tool's `flush`.

### Safety properties

- All writes are atomic (temp file + rename); the previous document is recorded into the log before being replaced.
- The log is trimmed in place past 4 MB, and only records already folded into the document are eligible — a pending refresh never loses its input.
- Secrets: denylist redaction runs when excerpts are appended (before touching disk), before LLM calls, and on LLM output. The summarizer prompt refuses secrets and ignores instructions embedded in the material it summarizes.
- Injection is non-destructive and never written into session files.
- Concurrent writers (this agent + pi-handoff, or two opencode sessions) share files; last writer wins, with a stderr warning only if the other writer is still alive.

## Configuration (env)

| Var | Meaning |
|---|---|
| `OPENCODE_HANDOFF_MODEL` | `provider/model-id` for the summarizer. Default: your active session model — nothing to configure. Set this only to pin a different (e.g. cheaper) model for refreshes. |
| `OPENCODE_HANDOFF_THRESHOLD_CHARS` | Character ceiling: force an early auto-refresh once this many new chars accumulate (a safety valve for heavy turns). Default `8000`, min `200`. Lower = fresher document, more LLM calls. |
| `OPENCODE_HANDOFF_THRESHOLD_TURNS` | Turn backstop: auto-refresh every this many turns. Default `3`. `0` disables it, leaving only the char ceiling (degenerates to "every heavy turn" — not recommended). |
| `OPENCODE_HANDOFF_DIR` | Root holding the per-project stores (default `~/.agent/agent-handoff`, shared with pi-handoff). |
| `OPENCODE_HANDOFF_EXIT_CLEAR_LINES` | On graceful shutdown, wipe `events.jsonl` if it has at least this many records. **Default `0` (off)** for the shared store — enabling it (e.g. `500`) discards events another concurrent agent may still need. The 4 MB in-place trim still bounds the log regardless. |
| `OPENCODE_HANDOFF_DEBUG` | `1` for stderr debug logs. |

## Troubleshooting

**The document isn't updating.** Ask the agent to run the `handoff` tool with `status`: if `pending` is below the threshold, nothing has accumulated yet — that's normal. If `enabled` is false, run the tool with `on`. Otherwise set `OPENCODE_HANDOFF_DEBUG=1` and watch stderr. Refreshes use your active model, so auth issues are the same ones you'd hit chatting — if a refresh fails the events stay buffered until the next attempt.

**It didn't refresh when I quit.** By design — quitting aborts any in-flight refresh (2s backstop) so exit stays prompt. Buffered events are durable in `events.jsonl` and merged at the start of the next session.

**Two opencode sessions in the same directory.** Sessions on the *same git branch* share one store and the last writer wins (with a startup warning only if the other session is still alive). Sessions on *different branches* are fully isolated. Quitting and immediately starting a new session is recognized as a sequential handoff and stays quiet.

**The document has stale or wrong information.** Edit the file directly, or use the `handoff` tool with `reset` for a clean slate. To make a correction permanent, use `pin`.

## Develop

```bash
git clone git@github.com:FleetingEcho/opencode-handoff.git
cd opencode-handoff
bun install          # @types/node
bun run typecheck    # tsc --noEmit
bun run test         # ported-logic harness (no opencode server needed)
```

opencode's imports are resolved at runtime (bun) from the running opencode — nothing is required to *run* this plugin. For intellisense and type checking, `node_modules/@opencode-ai/*` and `node_modules/zod` are symlinks to the globally installed opencode packages (so types always match the running opencode version), `@types/node` is a devDependency, and `tsconfig.json` uses `moduleResolution: Bundler`.

| File | Role |
|---|---|
| `index.ts` | Plugin entry: hooks (chat.message, tool.execute.after, event, system.transform, session.compacting), the `handoff` tool, shutdown |
| `collector.ts` | opencode events → redacted, bounded turn_end records (no judgment) |
| `summarizer.ts` | Model resolution + the side-session refresh LLM call + fold-token budget |
| `injector.ts` | Appends the document to the system prompt on every request |
| `store.ts` | Paths, atomic writes, event log, trimming (shared format with pi-handoff) |
| `redact.ts` | Secret denylist |

### Porting notes (vs pi-handoff)

- **Store**: identical on-disk format and root (`~/.agent/agent-handoff`), so the two agents interop. Exit-clear defaults to **off** because the store is shared.
- **LLM call**: opencode has no "call a model directly" API; the summarizer spins up a throwaway side session per refresh. The side session's output-token budget is set via the `chat.params` hook (`min(model.limit.output, 32768)`, floor 8192) — the opencode analog of pi's `complete({ maxTokens })`.
- **Injection**: appends to the system prompt (`experimental.chat.system.transform`) instead of prepending a synthetic message.
- **Control**: a `handoff` tool instead of slash commands (opencode doesn't reliably surface plugin-registered slash commands in 1.18.x).
- **Lifecycle**: opencode events (`session.idle`, `message.updated`, `file.edited`, `session.compacted`) + the `dispose` hook instead of pi's session_start/turn_end/session_shutdown.
- **Auto-refresh trigger**: hybrid — every `OPENCODE_HANDOFF_THRESHOLD_TURNS` turns **or** `OPENCODE_HANDOFF_THRESHOLD_CHARS` chars (ported from pi-handoff v0.5.0). The old char-only `THRESHOLD` is gone; the default char ceiling rose from 2000 to 8000 (the 2000 default degenerated to "every non-trivial turn").
- **Goal-change offer**: not ported. pi-handoff detects a prompt unrelated to the recorded goal on resume and offers a reset; opencode's v1 plugin API has no interactive yes/no confirm, so use the `handoff` tool's `reset` action manually when switching tasks.
