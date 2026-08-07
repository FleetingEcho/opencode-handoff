/**
 * Status-line test (run with bun, no opencode needed):
 *   bun run test/tui.test.ts
 *
 * Mounts the real tui plugin in an opentui test renderer, then drives it the way
 * the server plugin does — by rewriting state.json — and asserts the rendered
 * line. This exists because the failure mode it guards is silent: a status line
 * built on a non-reactive value renders correctly ONCE and then never changes
 * again, which no typecheck and no "does it load" smoke test would catch.
 *
 * Timing note: the plugin polls on a 500ms interval, so each step waits real
 * wall-clock time. The test renderer's `waitForFrame` only advances render
 * passes, not the clock, and would time out here.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { render } from "@opentui/solid";
import type { HandoffState } from "../store";

let failures = 0;
function eq(name: string, got: unknown, want: unknown): void {
	if (got === want) {
		console.log(`  ✓ ${name}`);
	} else {
		console.log(`  ✗ ${name} — got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
		failures++;
	}
}

// The store dir must be set before ../store is imported (storeHome reads env).
const home = mkdtempSync(join(tmpdir(), "handoff-tui-"));
process.env.OPENCODE_HANDOFF_DIR = home;

const { resolveStoreRoot } = await import("../store");
const root = resolveStoreRoot(process.cwd(), "main").root;
mkdirSync(root, { recursive: true });

const BASE: HandoffState = {
	busy: false,
	errors: 0,
	lastOutcome: "refreshed",
	lastModelSource: "active model anthropic/sonnet-4",
	model: "sonnet-4",
	backlog: false,
	branch: "main",
	enabled: true,
	pendingChars: 12,
	turnsSinceRefresh: 1,
	updatedAt: new Date().toISOString(),
};
const write = (patch: Partial<HandoffState>) =>
	writeFileSync(join(root, "state.json"), JSON.stringify({ ...BASE, ...patch, updatedAt: new Date().toISOString() }));

write({});

const mod = (await import("../tui")).default;

let slot: any = null;
const api: any = {
	state: { vcs: { branch: "main" } },
	slots: { register: (s: any) => ((slot = s), "entry") },
	lifecycle: { signal: new AbortController().signal, onDispose: () => () => {} },
};
await mod.tui(api, undefined, {} as any);

const t = await createTestRenderer({ width: 72, height: 4 });
const theme = { textMuted: "#888888", success: "#00ff00", error: "#ff0000" };
await render(() => slot.slots.app_bottom({ theme: { current: theme } }), t.renderer);

/** Rewrite state.json, let the poll interval fire, and read back the rendered line. */
async function step(patch: Partial<HandoffState>): Promise<string> {
	write(patch);
	await Bun.sleep(900); // > POLL_MS
	await t.flush();
	return t.captureCharFrame().split("\n").find((l) => l.includes("Handoff"))?.trim() ?? "(no line)";
}

console.log("status line:");
await t.flush();
eq(
	"idle -> Synced",
	t.captureCharFrame().split("\n").find((l) => l.includes("Handoff"))?.trim(),
	"[Handoff] sonnet-4 ✓ Synced branch:main",
);
eq("refresh in flight -> Syncing", await step({ busy: true }), "[Handoff] sonnet-4 ↻ Syncing branch:main");
eq("backlog alone -> Syncing (never hides under Synced)", await step({ backlog: true }), "[Handoff] sonnet-4 ↻ Syncing branch:main");
eq("errors -> ' · N err' suffix", await step({ errors: 3 }), "[Handoff] sonnet-4 ✓ Synced branch:main · 3 err");
eq("disabled -> off", await step({ enabled: false }), "[Handoff] sonnet-4 ○ off branch:main");
eq("recovers -> Synced", await step({}), "[Handoff] sonnet-4 ✓ Synced branch:main");
eq("branch is shown", await step({ branch: "feature/x" }), "[Handoff] sonnet-4 ✓ Synced branch:feature/x");
eq("no model yet -> no-model", await step({ model: null }), "[Handoff] no-model ✓ Synced branch:main");

rmSync(home, { recursive: true, force: true });
console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
process.exit(failures > 0 ? 1 : 0);
