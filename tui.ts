/**
 * opencode-handoff TUI plugin — live status line.
 *
 * opencode splits plugins into two target-exclusive modules: `server` (index.ts,
 * which collects/refreshes/injects) and `tui` (this file, which renders). They
 * can't share a closure, so the server plugin persists its in-memory refresh
 * state to `state.json` in the store dir on every transition + a 1s heartbeat
 * while busy (see `writeState` in index.ts). This plugin polls that file and
 * renders a status line matching pi-handoff's footer:
 *
 *   [Handoff] {model} {state} branch:{branch}{ · N err}
 *
 *   ○ off       collection/refresh/injection disabled
 *   ↻ Syncing   a refresh is in flight, OR enough un-folded work has piled up
 *               that one is due — a backlog never hides under "Synced"
 *   ✓ Synced    document current (a small not-yet-folded buffer is normal)
 *
 * Slot: `app_bottom` — the app-root bottom row, so the line stays visible on the
 * home screen AND inside a session. (`home_footer` would be wrong twice over: it
 * only renders on the home screen, and it is `single_winner` against opencode's
 * builtin `internal:home-footer`, which registers first at the same order and
 * therefore always wins.) `app_bottom` is append mode, so nothing is displaced.
 *
 * ---------------------------------------------------------------------------
 * Why this file uses neither JSX nor solid-js — both are load-bearing:
 *
 * 1. No `@jsxImportSource` pragma. A pragma has to resolve `@opentui/solid` from
 *    disk, which forces ~70MB of @opentui/* + babel + typescript into every
 *    install of this plugin — and opencode installs a plugin's dependencies
 *    BEFORE it will load the plugin, so that is startup latency on every launch.
 *    A *bare* `@opentui/solid` import, by contrast, is rewritten to opencode's
 *    own embedded copy by its runtime-module bun plugin, costing nothing to
 *    install. (The rewrite works on import specifiers in the source text; a
 *    pragma is not one, which is why it cannot be used here.)
 *
 * 2. No `solid-js` import, and therefore no signals. `solid-js`'s "." export
 *    resolves to `dist/server.js` under the node condition — the SSR build,
 *    whose `createSignal` is an inert stub — while @opentui/solid renders with
 *    `dist/solid.js`. Importing solid-js bare risks landing in a second,
 *    non-reactive runtime, where the status line renders once and then freezes.
 *    Instead the elements are built once and mutated directly from the poll
 *    timer via `setProp`, which needs no reactive graph at all.
 *
 * The server and this tui plugin are the SAME git source, split via `package.json`
 * `exports` (`./server` + `./tui`); opencode resolves each by kind. Listed in
 * `tui.json` `plugin`, not `opencode.json`.
 */

import { execSync } from "node:child_process";
import type { TuiPlugin, TuiPluginModule, TuiSlotContext, TuiSlotPlugin } from "@opencode-ai/plugin/tui";
import { createElement, insertNode, setProp, type DomNode } from "@opentui/solid";
import { readStateSync, resolveStoreRoot } from "./store";

const id = "opencode-handoff";

/** How often state.json is re-read. The server heartbeats every 1s while busy. */
const POLL_MS = 500;
/** Minimum spacing between `git` fallback calls (only used when opencode reports no branch). */
const GIT_RECHECK_MS = 5_000;
/** A `busy: true` older than this means the process died mid-refresh — ignore it. */
const BUSY_STALE_MS = 5_000;

/** What the status line shows. Diffed field-wise so an unchanged poll touches nothing. */
type View = {
	model: string;
	state: string;
	tail: string;
	tone: "muted" | "success" | "error";
};

function sameView(a: View | null, b: View | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.model === b.model && a.state === b.state && a.tail === b.tail && a.tone === b.tone;
}

/**
 * Fallback branch detection, used only when opencode itself reports no vcs
 * branch (non-git directory, or detached HEAD — where opencode has nothing to
 * report but the server plugin keys its store off "detached-<sha>"). Mirrors
 * index.ts rather than importing it, which would pull in the whole server graph.
 */
function detectBranch(cwd: string): string {
	const run = (args: string) => {
		try {
			return execSync(args, { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 2000 }).trim();
		} catch {
			return "";
		}
	};
	const out = run("git rev-parse --abbrev-ref HEAD");
	if (!out || out === "HEAD") {
		const sha = run("git rev-parse --short HEAD");
		return sha ? `detached-${sha}` : "default";
	}
	return out;
}

const tui: TuiPlugin = async (api, _options, _meta) => {
	// opencode launches in the project dir; same process as the server plugin,
	// so process.cwd() matches the server's `input.directory`.
	const cwd = process.cwd();

	let view: View | null = null;
	/** Mounted rows, each re-painted on change. More than one exists only if the
	 * host mounts the slot more than once; they all show the same state. */
	const mounted: Array<(v: View | null) => void> = [];

	// Branch → store root, recomputed only when the branch actually changes
	// (resolveStoreRoot stats the filesystem, so it must not run every tick).
	let knownBranch: string | null = null;
	let root = "";
	// `git` fallback state, throttled — see detectBranch.
	let gitBranch = "";
	let gitCheckedAt = 0;

	function currentBranch(): string {
		const fromApi = api.state.vcs?.branch;
		if (fromApi) return fromApi;
		const now = Date.now();
		if (!gitBranch || now - gitCheckedAt > GIT_RECHECK_MS) {
			gitCheckedAt = now;
			gitBranch = detectBranch(cwd);
		}
		return gitBranch || "default";
	}

	function read(): View | null {
		const branch = currentBranch();
		if (branch !== knownBranch) {
			// A mid-session `git checkout` moves the server to another branch's
			// store; follow it, or the line would show stale state forever.
			knownBranch = branch;
			root = resolveStoreRoot(cwd, branch).root;
		}
		const s = readStateSync(root);
		if (!s) return null; // no store yet — the server plugin hasn't written state.json
		const syncing = (s.busy && Date.now() - Date.parse(s.updatedAt) < BUSY_STALE_MS) || s.backlog;
		return {
			model: s.model ?? "no-model",
			state: !s.enabled ? "○ off" : syncing ? "↻ Syncing" : "✓ Synced",
			tail: `branch:${s.branch || "default"}${s.errors > 0 ? ` · ${s.errors} err` : ""}`,
			tone: !s.enabled ? "muted" : s.errors > 0 ? "error" : syncing ? "muted" : "success",
		};
	}

	function poll(): void {
		const next = read();
		if (sameView(view, next)) return;
		view = next;
		for (const paint of mounted) paint(view);
	}

	poll();
	const timer = setInterval(poll, POLL_MS);
	timer.unref?.();
	api.lifecycle.onDispose(() => {
		clearInterval(timer);
		mounted.length = 0;
	});

	/** Build the row once; `paint` mutates it in place on every change. */
	function line(ctx: TuiSlotContext): DomNode {
		const label = createElement("text");
		const state = createElement("text");
		const tail = createElement("text");

		const row = createElement("box");
		setProp(row, "width", "100%");
		setProp(row, "flexDirection", "row");
		setProp(row, "flexShrink", 0);
		setProp(row, "gap", 1);
		setProp(row, "paddingLeft", 2);
		setProp(row, "paddingRight", 2);
		insertNode(row, label);
		insertNode(row, state);
		insertNode(row, tail);

		const paint = (v: View | null): void => {
			const theme = ctx.theme.current; // re-read so a theme switch recolors
			// Collapse entirely until there is something to say. The element is
			// still returned (never null) — a slot entry whose first render is
			// empty is dropped for the rest of the session.
			setProp(row, "visible", v !== null);
			if (!v) return;
			setProp(label, "fg", theme.textMuted);
			setProp(state, "fg", v.tone === "success" ? theme.success : v.tone === "error" ? theme.error : theme.textMuted);
			setProp(tail, "fg", theme.textMuted);
			setProp(label, "content", `[Handoff] ${v.model}`);
			setProp(state, "content", v.state);
			setProp(tail, "content", v.tail);
		};

		paint(view);
		mounted.push(paint);
		return row;
	}

	const slot: TuiSlotPlugin = {
		order: 100,
		slots: {
			app_bottom(ctx) {
				return line(ctx) as unknown as ReturnType<NonNullable<TuiSlotPlugin["slots"]>["app_bottom"]>;
			},
		},
	};
	api.slots.register(slot);
};

const plugin: TuiPluginModule = { id, tui };
export default plugin;
