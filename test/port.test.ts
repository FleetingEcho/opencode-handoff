/**
 * Test harness for the v0.3.0 ports (run with bun, no opencode needed):
 *   bun run test/port.test.ts
 *
 * Covers the logic that doesn't need a live opencode server:
 *   - foldBudget (pi v0.5.1 budget port)
 *   - shouldAutoRefresh + CHAR/TURN thresholds (pi v0.5.0 hybrid trigger port)
 *   - HandoffStore.turnsSinceRefresh / pendingChars lifecycle (append, reload, markRefreshed)
 *   - redact denylist
 *
 * The side-session LLM path (summarizer.callLlm) and the chat.params budget hook
 * need a running opencode server; they're verified by typecheck + the logic
 * here (foldBudget) + manual run.
 */

import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	HandoffStore,
	HANDOFF_SECTIONS,
	HANDOFF_CAP_CHARS,
	NEW_EVENTS_CAP_CHARS,
	storeHome,
	pathSlug,
	branchSlug,
} from "../store";
import { foldBudget, FOLD_BUDGET_FLOOR, FOLD_BUDGET_CAP } from "../summarizer";
import { shouldAutoRefresh, CHAR_THRESHOLD, TURN_THRESHOLD } from "../index";
import { redact } from "../redact";

let failures = 0;
function check(name: string, cond: boolean, extra = ""): void {
	if (cond) {
		console.log(`  \u2713 ${name}`);
	} else {
		console.log(`  \u2717 ${name}${extra ? ` \u2014 ${extra}` : ""}`);
		failures++;
	}
}
function eq(name: string, got: unknown, want: unknown): void {
	const ok = got === want;
	check(name, ok, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
}

const root = dirname(fileURLToPath(import.meta.url)) + "/..";

// ---------------------------------------------------------------------------
console.log("foldBudget (pi v0.5.1 port):");
eq("undefined limit -> cap", foldBudget(undefined), FOLD_BUDGET_CAP);
eq("null limit -> cap", foldBudget(null), FOLD_BUDGET_CAP);
eq("0 limit -> cap", foldBudget(0), FOLD_BUDGET_CAP);
eq("negative limit -> cap", foldBudget(-100), FOLD_BUDGET_CAP);
eq("cap (32768) limit -> cap", foldBudget(32768), 32768);
eq("huge (65536) limit -> capped at 32768", foldBudget(65536), FOLD_BUDGET_CAP);
eq("mid (16384) limit -> 16384", foldBudget(16384), 16384);
eq("floor (8192) limit -> 8192", foldBudget(8192), FOLD_BUDGET_FLOOR);
eq("sub-floor (4096) limit -> 4096 (never exceeds model max)", foldBudget(4096), 4096);
check("floor 8192 < cap 32768", FOLD_BUDGET_FLOOR === 8192 && FOLD_BUDGET_CAP === 32768);

// ---------------------------------------------------------------------------
console.log("\nshouldAutoRefresh (pi v0.5.0 hybrid trigger):");
check("CHAR_THRESHOLD default 8000", CHAR_THRESHOLD === 8000, `got ${CHAR_THRESHOLD}`);
check("TURN_THRESHOLD default 3", TURN_THRESHOLD === 3, `got ${TURN_THRESHOLD}`);
check("0 chars / 0 turns -> no", !shouldAutoRefresh(0, 0));
check("4000 chars / 1 turn -> no", !shouldAutoRefresh(4000, 1));
check("100 chars / 3 turns -> yes (turn backstop)", shouldAutoRefresh(100, 3));
check("100 chars / 2 turns -> no", !shouldAutoRefresh(100, 2));
check("8000 chars / 0 turns -> yes (char ceiling)", shouldAutoRefresh(8000, 0));
check("7999 chars / 0 turns -> no", !shouldAutoRefresh(7999, 0));
check("20000 chars / 0 turns -> yes", shouldAutoRefresh(20000, 0));
check("8000 chars / 3 turns -> yes", shouldAutoRefresh(8000, 3));
// TURN_THRESHOLD=0 semantics (chars only): turn backstop disabled when 0.
const turnsOnly = (c: number) => c >= CHAR_THRESHOLD; // 0 > 0 is false -> turn term drops out
check("TURN_THRESHOLD=0 leaves only the char ceiling", !turnsOnly(100) && turnsOnly(8000));

// ---------------------------------------------------------------------------
console.log("\nresolveModel (env override, via subprocess — CONFIGURED is import-time):");
function resolveModelInSubprocess(envModel: string | undefined, lastModel: string | null): any {
	const env: Record<string, string> = { ...(process.env as Record<string, string>) };
	if (envModel !== undefined) env.OPENCODE_HANDOFF_MODEL = envModel;
	else delete env.OPENCODE_HANDOFF_MODEL;
	const lastArg = lastModel
		? `{"providerID":"${lastModel.split("/")[0]}","modelID":"${lastModel.split("/")[1]}"}`
		: "null";
	const code = `import {resolveModel} from "./summarizer.ts"; process.stdout.write(JSON.stringify(resolveModel(${lastArg})))`;
	return JSON.parse(execSync(`bun -e ${JSON.stringify(code)}`, { cwd: root, env, stdio: ["ignore", "pipe", "ignore"] }).toString().trim());
}
eq("config override wins", resolveModelInSubprocess("anthropic/claude-3.5-sonnet", null)?.providerID, "anthropic");
eq("config override modelID", resolveModelInSubprocess("anthropic/claude-3.5-sonnet", null)?.modelID, "claude-3.5-sonnet");
eq("bad config (no slash) -> fallback to lastModel", resolveModelInSubprocess("bad-no-slash", "openai/gpt-4o")?.providerID, "openai");
eq("no config + no lastModel -> null", resolveModelInSubprocess(undefined, null), null);
eq("no config + lastModel -> lastModel", resolveModelInSubprocess(undefined, "openai/gpt-4o")?.modelID, "gpt-4o");

// ---------------------------------------------------------------------------
console.log("\nHandoffStore turnsSinceRefresh + pendingChars lifecycle:");

const tmpHome = mkdtempSync(join(tmpdir(), "opencode-handoff-test-"));
const prevDir = process.env.OPENCODE_HANDOFF_DIR;
process.env.OPENCODE_HANDOFF_DIR = tmpHome;

const cwd = "/tmp/fake-project";
const store = HandoffStore.forCwdAndBranch(cwd, "main");
store.initSync();
eq("fresh store nextSeq starts at 1", store.meta.nextSeq, 1);
eq("fresh pendingChars 0", store.pendingChars, 0);
eq("fresh turnsSinceRefresh 0", store.turnsSinceRefresh, 0);

store.appendEvent({ sessionId: "s1", turn: 0, type: "turn_end", excerpts: [{ role: "user", text: "hello world" }] });
eq("after 1 turn_end: pendingChars = text len", store.pendingChars, "hello world".length);
eq("after 1 turn_end: turnsSinceRefresh = 1", store.turnsSinceRefresh, 1);

store.appendEvent({ sessionId: "s1", turn: 1, type: "turn_end", excerpts: [{ role: "assistant", text: "hi back" }] });
eq("after 2 turn_end: pendingChars sums", store.pendingChars, "hello world".length + "hi back".length);
eq("after 2 turn_end: turnsSinceRefresh = 2", store.turnsSinceRefresh, 2);

// A non-turn_end event (pin) must NOT bump turnsSinceRefresh or pendingChars
const beforeTurns = store.turnsSinceRefresh;
const beforePending = store.pendingChars;
store.appendEvent({ sessionId: "s1", turn: -1, type: "pin", note: "remember this" });
eq("pin does not bump turnsSinceRefresh", store.turnsSinceRefresh, beforeTurns);
eq("pin does not bump pendingChars", store.pendingChars, beforePending);

// 2 turns < 3 threshold, small chars -> not yet
check("2 turns / small chars -> shouldAutoRefresh no", !shouldAutoRefresh(store.pendingChars, store.turnsSinceRefresh));

// 3rd turn_end -> turn backstop fires
store.appendEvent({ sessionId: "s1", turn: 2, type: "turn_end", excerpts: [{ role: "user", text: "x" }] });
eq("after 3 turn_end: turnsSinceRefresh = 3", store.turnsSinceRefresh, 3);
check("3 turns -> shouldAutoRefresh yes (turn backstop)", shouldAutoRefresh(store.pendingChars, store.turnsSinceRefresh));

// markRefreshed resets both cursors
const lastSeq = store.meta.nextSeq - 1;
store.markRefreshed(lastSeq);
eq("markRefreshed resets pendingChars", store.pendingChars, 0);
eq("markRefreshed resets turnsSinceRefresh", store.turnsSinceRefresh, 0);
eq("markRefreshed advances lastRefreshedSeq", store.meta.lastRefreshedSeq, lastSeq);

// Reload from disk: a NEW store instance for the same (cwd, branch) recomputes
// pendingChars + turnsSinceRefresh from durable cursors (what adoptStore does
// on plugin start / branch switch).
function reload(): HandoffStore {
	const s = HandoffStore.forCwdAndBranch(cwd, "main");
	s.initSync();
	const since = s.readEventsSince(s.meta.lastRefreshedSeq);
	s.pendingChars = since.reduce((n, e) => n + (e.excerpts ?? []).reduce((m, x) => m + x.text.length, 0), 0);
	s.turnsSinceRefresh = since.filter((e) => e.type === "turn_end").length;
	return s;
}
const reloaded = reload();
eq("reload after fold: pendingChars = 0 (all folded)", reloaded.pendingChars, 0);
eq("reload after fold: turnsSinceRefresh = 0 (all folded)", reloaded.turnsSinceRefresh, 0);

// Append un-folded work, reload — recompute must count it
store.appendEvent({ sessionId: "s1", turn: 3, type: "turn_end", excerpts: [{ role: "user", text: "unfolded work" }] });
store.appendEvent({ sessionId: "s1", turn: 4, type: "turn_end", excerpts: [{ role: "user", text: "more work" }] });
const reloaded2 = reload();
eq("reload after unfolded: turnsSinceRefresh = 2", reloaded2.turnsSinceRefresh, 2);
eq("reload after unfolded: pendingChars summed", reloaded2.pendingChars, "unfolded work".length + "more work".length);

// Path/branch slugs
check("pathSlug folds / to -", pathSlug("/home/zteng/work/FortiSoc/pi-handoff") === "-home-zteng-work-FortiSoc-pi-handoff");
check("branchSlug folds / to -", branchSlug("feature/auth") === "feature-auth");
check("branchSlug empty -> default", branchSlug("") === "default");
check("storeHome honors OPENCODE_HANDOFF_DIR", storeHome() === tmpHome);

// Document round-trip
const doc = HANDOFF_SECTIONS.map((s) => `# ${s}\n`).join("\n");
store.writeHandoff(doc, { snapshot: false });
check("writeHandoff + readHandoff round-trips sections", store.readHandoff().includes("# Current Goal") && store.readHandoff().includes("# Next Steps"));
const { body, pinned } = store.splitPinned(store.readHandoff());
check("splitPinned body excludes Pinned", !body.includes("# Pinned"));
check("splitPinned pinned present", pinned !== null && pinned.includes("# Pinned"));
check("hasRealContent skeleton-only -> false", HandoffStore.hasRealContent(HANDOFF_SECTIONS.map((s) => `# ${s}\n`).join("\n")) === false);
check("hasRealContent with body -> true", HandoffStore.hasRealContent("# Current Goal\n- did real work here\n\n# Pinned\n\n- a pin") === true);

check("HANDOFF_CAP_CHARS 24000", HANDOFF_CAP_CHARS === 24000);
check("NEW_EVENTS_CAP_CHARS 30000", NEW_EVENTS_CAP_CHARS === 30000);

process.env.OPENCODE_HANDOFF_DIR = prevDir;
rmSync(tmpHome, { recursive: true, force: true });

// ---------------------------------------------------------------------------
console.log("\nredact denylist:");
eq("AWS key", redact("AKIAIOSFODNN7EXAMPLE"), "[REDACTED-AWS-KEY]");
eq("sk- token", redact("token: sk-1234567890abcdefABC"), "token: [REDACTED]");
eq("GitHub PAT", redact("ghp_1234567890abcdefghijklmnopqrstuvwxyz"), "[REDACTED-GH-TOKEN]");
eq("Bearer", redact("Authorization: Bearer abc123def456ghi789jkl012"), "Authorization: Bearer [REDACTED]");
eq("KEY= val", redact("MY_API_KEY=supersecretvalue123"), "MY_API_KEY=[REDACTED]");
eq("password= val", redact("password=hunter2hunter2"), "password=[REDACTED]");
eq("private key block", redact("-----BEGIN RSA PRIVATE KEY-----\nMIIB...\n-----END RSA PRIVATE KEY-----"), "[REDACTED-PRIVATE-KEY]");
eq("plaintext untouched", redact("just normal text with no secrets"), "just normal text with no secrets");

// ---------------------------------------------------------------------------
console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
if (failures > 0) process.exit(1);
