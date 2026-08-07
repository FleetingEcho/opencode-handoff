# opencode-handoff

Every project you use [opencode](https://opencode.ai) in — and each git branch in it — gets a `handoff.md` that keeps itself up to date. Standing rules that are true on every branch live one level up in a shared `project.md`, so a brand-new branch inherits them instead of starting blank — and a rule pinned by either opencode-handoff or pi-handoff applies in both.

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

opencode clones it on startup (into `~/.cache/opencode/packages/<spec>/node_modules/opencode-handoff/`) and runs TypeScript directly via bun — no build step. `@opencode-ai/plugin` is the sole runtime dependency: it's the only value import (`tool`), and the clone lives under `~/.cache/…` where it can't reach `@opencode-ai/*` under `~/.config/opencode/node_modules/`, so it must be installed into the clone's own `node_modules/`. `@opencode-ai/sdk` is a **devDependency** (type-only `import type`) — it's never installed into a consumer's clone and isn't needed at runtime. The `handoff` tool is available after the restart. (No release tag yet — pin one with `git@…@v0.5.0` once a release is cut.)

### opencode 1.18.x: v1 plugin export format

opencode 1.18.x loads plugins via `readV1Plugin(…, "detect")`, which expects the default export to be a `PluginModule` object `{ id, server }`. A bare `export default plugin` (the v0 form) falls through to the legacy loader, which iterates **every** named export and throws `"Plugin export is not a function"` on the first non-function export (here: `CHAR_THRESHOLD` / `TURN_THRESHOLD` are numbers) — and the error is swallowed silently, so the plugin just never loads. This plugin therefore exports `{ id: "opencode-handoff", server: plugin }` (with the named exports kept for the test suite).

## Using it

### Just work

Open opencode in a project and do whatever you were going to do. A background refresh folds recent turns into the document once enough accumulates — every **3 turns** or roughly **8000 characters** of new conversation, whichever comes first (the char ceiling is a safety valve that fires early on heavy turns). It runs on your active model, never blocks you, and never interrupts.

### The `handoff` tool

There is no slash command. opencode doesn't reliably surface plugin-registered slash commands in 1.18.x, so control is a tool the agent calls — you ask for it in plain language and the agent invokes it.

| Just say | Action | What it does |
|---|---|---|
| "reset the handoff" | `reset` | Fresh document for a new task. Pins are untouched (they're project-level); the old version is snapshotted into events.jsonl first |
| "show handoff status" | `status` | Store path, branch, event count, doc size, cursors, token usage, and the current pins |
| "flush the handoff" | `flush` | Refresh handoff.md right now instead of waiting for the threshold |
| "pin this: <note>" | `pin` | Record a standing project rule — never rewritten, and applies on every branch. Re-pinning the same note is a no-op |
| "unpin the deploy rule" | `unpin` | Remove a pin by substring. An ambiguous match removes nothing and lists the candidates |
| "distill every branch into candidate pins" | `distill` | Scan every branch's handoff and extract candidate standing facts — returned as a numbered list for review; nothing is auto-pinned, so follow up with "pin 1, 3" for the ones you want |
| "turn the handoff off" / "on" | `on` / `off` | Toggle collection, refresh, and injection |

Auto-collection, auto-refresh, and auto-injection run regardless of the tool.

**Pinning policy.** Pin only what is true on every branch, still true after the current task, and costly to rediscover — the actual test/build command when it isn't obvious, where a shared component lives, deploy rules, hard prohibitions, stated preferences. Never pin task progress (the handoff records that), branch-specific state, anything already in `AGENTS.md`/`README`, or secrets. Pins are permanent, so prefer one durable sentence, and when in doubt, do not pin.

**`distill` is review-only.** opencode's plugin API has no interactive yes/no confirm, so `distill` returns the candidate facts as a numbered list and pins **nothing** automatically — tell the agent which numbers to pin (or pin them yourself) and it calls `pin` for each. Nothing lands in `project.md` without your explicit yes.

Forgot to pin while the knowledge was fresh? `distill` re-reads **every branch's handoff** of this project and drafts candidate standing facts for you to approve. Ask the agent, e.g.:

> distill every branch's handoff into candidate pins

It returns a numbered list like `1. Tests run with bun test from the repo root`. Pick the ones worth keeping:

> pin 1, 3, and 5

The agent calls `pin` for each. Skip a candidate by simply not naming it. `distill` scans only branches whose handoff has real content (skeletons are skipped), so it pays off most once you've done work on a couple of branches. If it errors with "no model yet", send any message first so a model is known, then retry.

### Read or edit it yourself

It's plain Markdown on your disk. Ask the agent for the store path (or run the `handoff` tool with `status`), then edit `handoff.md` directly:

```bash
$EDITOR ~/.agent/agent-handoff/-home-zteng-work-Tools-TanWords/main/handoff.md
```

Corrections you make are respected by the next refresh, which merges into whatever is on disk. Pin anything that must stick — pins live in `project.md` (one level up, shared by every branch), not in `handoff.md`.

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
```

Standing rules — the old `# Pinned` section — now live in a separate `project.md` one level up, shared by every branch (and by pi-handoff):

```markdown
# Pinned
- Deploys go through ops/deploy.sh, never `make release`
```

Budget is ~24 000 characters. If a refresh overshoots, the model gets one compression pass, then a hard truncation as a backstop.

## Where it lives

**Outside your project** — nothing is written into the repo, so there's nothing to gitignore and no risk of committing working state:

```
~/.agent/agent-handoff/-home-zteng-work-Tools-TanWords/
├── project.md          standing pinned rules — shared by every branch
└── <branch>/
    ├── handoff.md      the document
    ├── events.jsonl    append-only log; also holds previous versions
    └── meta.json       cursors, telemetry, which project/branch this is
```

**Two tiers, because the content has two lifetimes.** Task state — goal, progress, next steps — is per-branch; that isolation is the point. Standing rules are per-*project*: true no matter which branch you're on, so pins live one level up in `project.md` and a brand-new branch inherits them instead of starting blank.

The project root becomes the container; **each git branch gets its own subdirectory** (and its own `handoff.md`), so switching branches switches handoffs — work on `feature/auth` and `fix/bug-12` stays separate, but your pins follow you everywhere. A non-git directory uses a single `default` branch. The branch is detected at plugin start and re-checked on every new user message, so a mid-session `git checkout` swaps to that branch's handoff immediately.

The container is named after the **project root's** absolute path with `/` folded to `-` — the git repo/worktree top-level when you're inside a repo, so opencode opened from any subdirectory of the same repo lands on the same store (same handoffs, same pins); outside git, the working directory itself is the key. Two repos can never collide. Symlinked checkouts resolve to one store. Set `OPENCODE_HANDOFF_DIR` to keep the stores somewhere else. Older layouts migrate automatically on first run: pre-v0.2.0 flat stores (with `handoff.md` directly in the container) and pre-v0.5.0 cwd-keyed stores (opened from a subdirectory) carry forward to the repo-root container — never clobbering an existing one. Legacy branch-local `# Pinned` sections are lifted into `project.md` once, deduplicated.

The store is shared with pi-handoff (same root, same format), so a handoff or pin written by one agent is read by the other.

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
distill ──► project.md   cross-branch extraction → candidate pins (review-only, side-session LLM call)
every chat ──► injected into the system prompt (non-destructive, never persisted)
```

- The **collector** records redacted, bounded excerpts (user prompts, assistant text, tool calls, changed files) on each turn — deterministic, no judgment.
- The **summarizer** does a background LLM call to fold new events into the document. opencode is session-centric, so the refresh runs in a throwaway **side session** (created → prompted → read → deleted); this is the proven in-plugin LLM path (see opencode issue #5449, where `session.summarize` hangs inside a plugin). The side session has no tools and is registered in a side-session set *before* it is prompted, so every hook skips it — refreshes never collect their own I/O. Its output-token budget is set per call via the `chat.params` hook (`min(model.limit.output, 32768)`, floor 8192), so a reasoning model that burns thinking tokens from the same budget still has room for a full fold.
- The **injector** appends the document *and* the project-level pins to the system prompt on every chat request via `experimental.chat.system.transform` — so pins apply on every branch, even a brand-new one whose handoff is still empty.
- **`distill`** (the `handoff` tool) reads every branch's handoff of the project in one side-session LLM call and returns candidate standing facts; nothing is auto-pinned (opencode has no interactive yes/no confirm — see [Using it](#the-handoff-tool)).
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
bun install          # dev deps: @types/node, @opencode-ai/sdk, @opentui/*, solid-js
bun run typecheck    # tsc --noEmit
bun run test         # logic harness (no opencode server needed): two-tier store, distill parser, fold budget
```

opencode's imports are resolved at runtime (bun) from the running opencode — nothing is required to *run* this plugin. `@opencode-ai/plugin` (the one runtime dependency) is resolvable by bun from the running opencode; for intellisense and type checking, `@opencode-ai/sdk` and the `@opentui/*` packages are devDependencies (types only), `@types/node` is a devDependency, and `tsconfig.json` uses `moduleResolution: Bundler`.

| File | Role |
|---|---|
| `index.ts` | Plugin entry: hooks (chat.message, tool.execute.after, event, system.transform, session.compacting), the `handoff` tool, shutdown |
| `collector.ts` | opencode events → redacted, bounded turn_end records (no judgment) |
| `summarizer.ts` | Model resolution + the side-session refresh & distill LLM calls + fold-token budget |
| `injector.ts` | Appends the document + project.md pins to the system prompt on every request |
| `store.ts` | Paths, project-key migration, branch scan, project.md pins, atomic writes, event log, trimming (shared format with pi-handoff) |
| `redact.ts` | Secret denylist |
| `tui.ts` | Live status line — a separate `tui` module (server/tui can't share a closure); polls `state.json` written by the server plugin |
| `test/port.test.ts` | Logic harness: two-tier store, pin dedup/unpin, `listBranchDocs`, `migratePinnedToProject`, `resetTaskState`, `parseDistillCandidates` (no opencode server needed) |

### Porting notes (vs pi-handoff)

- **Store**: identical on-disk format and root (`~/.agent/agent-handoff`), so the two agents interop. Exit-clear defaults to **off** because the store is shared.
- **LLM call**: opencode has no "call a model directly" API; the summarizer spins up a throwaway side session per refresh. The side session's output-token budget is set via the `chat.params` hook (`min(model.limit.output, 32768)`, floor 8192) — the opencode analog of pi's `complete({ maxTokens })`.
- **Injection**: appends to the system prompt (`experimental.chat.system.transform`) instead of prepending a synthetic message.
- **Control**: a `handoff` tool instead of slash commands (opencode doesn't reliably surface plugin-registered slash commands in 1.18.x).
- **Lifecycle**: opencode events (`session.idle`, `message.updated`, `file.edited`, `session.compacted`) + the `dispose` hook instead of pi's session_start/turn_end/session_shutdown.
- **Auto-refresh trigger**: hybrid — every `OPENCODE_HANDOFF_THRESHOLD_TURNS` turns **or** `OPENCODE_HANDOFF_THRESHOLD_CHARS` chars (ported from pi-handoff v0.5.0). The old char-only `THRESHOLD` is gone; the default char ceiling rose from 2000 to 8000 (the 2000 default degenerated to "every non-trivial turn").
- **Goal-change offer**: not ported. pi-handoff detects a prompt unrelated to the recorded goal on resume and offers a reset; opencode's v1 plugin API has no interactive yes/no confirm, so use the `handoff` tool's `reset` action manually when switching tasks.
- **Two-tier pins (`project.md`)**: ported from pi-handoff. Pins moved out of per-branch `handoff.md` into a project-level `project.md` shared by every branch (and by pi-handoff), so a new branch inherits them. Legacy branch-local `# Pinned` sections migrate into `project.md` once on first init (deduplicated). The summarizer treats pins as read-only context and no longer emits a `# Pinned` section; `composeHandoff` strips any stray one.
- **`unpin` + dedup pin**: `appendPinned` is dedup-aware (re-pinning is a no-op) and `removePinned` removes by substring (ambiguous matches remove nothing). Both are exposed as `handoff` tool actions.
- **`distill`**: ported. Scans every branch's handoff (`listBranchDocs`) in one side-session LLM call (`runDistill`) and extracts candidate standing facts. opencode has no interactive yes/no confirm, so — unlike pi-handoff's one-by-one `ctx.ui.confirm` loop — distill returns the candidates as a numbered list and pins nothing automatically; the user picks and the agent calls `pin` for each. The candidate parser is a pure, unit-tested `parseDistillCandidates`.
- **Repo-root project key**: ported. The store is now keyed by the git repo/worktree top-level (`resolveProjectRoot`), so opening opencode from a subdirectory of a repo lands on the same store as opening from the root. A pre-key (cwd-keyed) store carries forward once via `migrateProjectKey`. The improved `detectBranch` (full `symbolic-ref`) is ported too.
- **`reset`**: now `resetTaskState` — resets only the branch's `handoff.md`; `project.md` pins are untouched (they're project-scoped, not task state).
