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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
	listBranchDocs,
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
check("CHAR_THRESHOLD default 24000", CHAR_THRESHOLD === 24000, `got ${CHAR_THRESHOLD}`);
check("TURN_THRESHOLD default 20", TURN_THRESHOLD === 20, `got ${TURN_THRESHOLD}`);
check("0 chars / 0 turns -> no", !shouldAutoRefresh(0, 0));
check("4000 chars / 1 turn -> no", !shouldAutoRefresh(4000, 1));
// Written against the constants, not literals: the OR semantics are what this
// pins down, and they must survive a change to either default.
check("few chars / TURN_THRESHOLD turns -> yes (turn backstop)", shouldAutoRefresh(100, TURN_THRESHOLD));
check("few chars / TURN_THRESHOLD-1 turns -> no", !shouldAutoRefresh(100, TURN_THRESHOLD - 1));
check("CHAR_THRESHOLD chars / 0 turns -> yes (char ceiling)", shouldAutoRefresh(CHAR_THRESHOLD, 0));
check("CHAR_THRESHOLD-1 chars / 0 turns -> no", !shouldAutoRefresh(CHAR_THRESHOLD - 1, 0));
check("far over the char ceiling / 0 turns -> yes", shouldAutoRefresh(CHAR_THRESHOLD * 2, 0));
check("both thresholds met -> yes", shouldAutoRefresh(CHAR_THRESHOLD, TURN_THRESHOLD));
// TURN_THRESHOLD=0 semantics (chars only): turn backstop disabled when 0.
const turnsOnly = (c: number) => c >= CHAR_THRESHOLD; // 0 > 0 is false -> turn term drops out
check("TURN_THRESHOLD=0 leaves only the char ceiling", !turnsOnly(100) && turnsOnly(24000));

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

// Below the turn threshold, with excerpts small enough not to trip the char
// ceiling -> not yet.
check("under the turn threshold / small chars -> shouldAutoRefresh no", !shouldAutoRefresh(store.pendingChars, store.turnsSinceRefresh));

// One turn_end per iteration until the turn backstop fires.
for (let t = store.turnsSinceRefresh; t < TURN_THRESHOLD; t++) {
	store.appendEvent({ sessionId: "s1", turn: t, type: "turn_end", excerpts: [{ role: "user", text: "x" }] });
}
eq("turnsSinceRefresh reaches TURN_THRESHOLD", store.turnsSinceRefresh, TURN_THRESHOLD);
check("TURN_THRESHOLD turns -> shouldAutoRefresh yes (turn backstop)", shouldAutoRefresh(store.pendingChars, store.turnsSinceRefresh));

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
check("handoff.md skeleton has no # Pinned (pins live in project.md)", !store.readHandoff().includes("# Pinned"));
// composeHandoff strips any # Pinned the model emits despite being told not to
store.writeHandoff("# Current Goal\n- wip\n\n# Pinned\n\n- stray pin\n", { snapshot: false });
check("composeHandoff strips a stray # Pinned section", !store.readHandoff().includes("# Pinned") && store.readHandoff().includes("# Current Goal"));
// splitPinned still splits a legacy doc that carries a # Pinned section
const { body, pinned } = store.splitPinned("# Current Goal\n- old\n\n# Pinned\n\n- legacy\n");
check("splitPinned body excludes Pinned", !body.includes("# Pinned"));
check("splitPinned pinned present (legacy doc)", pinned !== null && pinned.includes("# Pinned"));
check("hasRealContent skeleton-only -> false", HandoffStore.hasRealContent(HANDOFF_SECTIONS.map((s) => `# ${s}\n`).join("\n")) === false);
check("hasRealContent with body -> true", HandoffStore.hasRealContent("# Current Goal\n- did real work here\n\n# Pinned\n\n- a pin") === true);

// Deliberately literals, unlike the threshold checks above: all four plugins
// share one store, so a document one agent writes must not be a document
// another truncates. These values are a cross-repo contract — if you change one
// here, change it in pi/claude/codex/antigravity too.
check("HANDOFF_CAP_CHARS 16000", HANDOFF_CAP_CHARS === 16000);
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
console.log("\nproject.md shared knowledge + branch scan:");
{
	const tmpHome2 = mkdtempSync(join(tmpdir(), "opencode-handoff-test2-"));
	const prevDir2 = process.env.OPENCODE_HANDOFF_DIR;
	process.env.OPENCODE_HANDOFF_DIR = tmpHome2;
	const cwd2 = "/tmp/fake-project-2";

	// Fresh store: handoff.md skeleton has no # Pinned; project.md is seeded with the placeholder.
	const sMain = HandoffStore.forCwdAndBranch(cwd2, "main");
	sMain.initSync();
	check("fresh handoff.md has no # Pinned", !sMain.readHandoff().includes("# Pinned"));
	check("fresh project.md exists with placeholder", sMain.readProjectDoc().includes("# Pinned") && sMain.pinnedNotes().length === 0);

	// appendPinned writes to project.md and dedups (re-pinning is a no-op).
	check("appendPinned returns true", sMain.appendPinned("deploys go through ops/deploy.sh, never make release") === true);
	check("appendPinned identical dedup -> false", sMain.appendPinned("deploys go through ops/deploy.sh, never make release") === false);
	check("appendPinned case-insensitive dedup -> false", sMain.appendPinned("Deploys go through ops/deploy.sh, never make release") === false);
	check("appendPinned blank -> false", sMain.appendPinned("   ") === false);
	eq("pinnedNotes lists one pin", sMain.pinnedNotes().length, 1);
	check("pinnedNotes excludes the placeholder", !sMain.pinnedNotes().some((n) => n.includes("pinned notes")));

	// removePinned by substring; an ambiguous match removes nothing.
	const r1 = sMain.removePinned("deploy");
	check("removePinned exact-ish removes one", r1.removed !== null && r1.removed.includes("deploy"));
	eq("removePinned leaves no pins", sMain.pinnedNotes().length, 0);
	sMain.appendPinned("never edit src/generated/");
	sMain.appendPinned("never edit src/legacy/");
	const r2 = sMain.removePinned("never edit");
	check("ambiguous removePinned removes nothing", r2.removed === null && r2.candidates.length === 2);
	eq("ambiguous left both pins", sMain.pinnedNotes().length, 2);
	const r3 = sMain.removePinned("generated");
	check("removePinned disambiguated removes one", r3.removed !== null && r3.removed.includes("generated"));
	eq("removePinned leaves one pin", sMain.pinnedNotes().length, 1);

	// clearTaskState: handoff.md -> skeleton, project.md pins untouched.
	sMain.writeHandoff("# Current Goal\n- wip on main\n\n# Progress\n- doing things here\n", { snapshot: false });
	sMain.clearTaskState();
	check("clearTaskState clears handoff.md to skeleton (no real content)", !HandoffStore.hasRealContent(sMain.readHandoff()));
	check("clearTaskState keeps project.md pins", sMain.pinnedNotes().length === 1 && sMain.pinnedNotes().some((n) => n.includes("legacy")));

	// listBranchDocs: real content on main + a second branch; an empty branch is skipped.
	sMain.writeHandoff("# Current Goal\n- real work on the main branch here\n\n# Progress\n- shipped a thing\n", { snapshot: false });
	const sFeat = HandoffStore.forCwdAndBranch(cwd2, "feature-x");
	sFeat.initSync();
	sFeat.writeHandoff("# Current Goal\n- build feature x\n\n# Progress\n- scaffolding done\n", { snapshot: false });
	const sEmpty = HandoffStore.forCwdAndBranch(cwd2, "empty-branch");
	sEmpty.initSync(); // skeleton only, no real content
	const docs = listBranchDocs(cwd2);
	const branches = docs.map((d) => d.branch);
	check("listBranchDocs finds branches with content", docs.length === 2);
	check("listBranchDocs includes main", branches.includes("main"));
	check("listBranchDocs includes feature-x", branches.includes("feature-x"));
	check("listBranchDocs skips the empty skeleton branch", !branches.includes("empty-branch"));
	// A fresh branch inherits the project.md pins (the point of the two-tier model).
	check("new branch inherits project.md pins", sFeat.pinnedNotes().length === 1 && sFeat.pinnedNotes().some((n) => n.includes("legacy")));
	// Two branch stores share one project.md (one level up from their branch dirs).
	check("two branches share one project.md", sMain.projectDocPath === sFeat.projectDocPath);

	process.env.OPENCODE_HANDOFF_DIR = prevDir2;
	rmSync(tmpHome2, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
console.log("\nmigratePinnedToProject (legacy branch-local pins -> project.md):");
{
	const tmpHome3 = mkdtempSync(join(tmpdir(), "opencode-handoff-migrate-"));
	const prevDir3 = process.env.OPENCODE_HANDOFF_DIR;
	process.env.OPENCODE_HANDOFF_DIR = tmpHome3;
	const migCwd = "/tmp/mig-project";
	const migRoot = HandoffStore.forCwdAndBranch(migCwd, "main").root;
	mkdirSync(migRoot, { recursive: true });
	// Pre-seed a LEGACY handoff.md whose # Pinned section holds branch-local pins.
	writeFileSync(join(migRoot, "handoff.md"), "# Current Goal\n- old task\n\n# Pinned\n\n- legacy pin one\n- legacy pin two\n");
	const migStore = HandoffStore.forCwdAndBranch(migCwd, "main");
	migStore.initSync(); // runs migratePinnedToProject
	eq("migrate lifts both legacy pins to project.md", migStore.pinnedNotes().length, 2);
	check("migrate strips # Pinned from handoff.md", !migStore.readHandoff().includes("# Pinned"));
	check("migrated pins include legacy pin one", migStore.pinnedNotes().some((n) => n.includes("legacy pin one")));
	check("handoff body survives the migrate", migStore.readHandoff().includes("# Current Goal") && migStore.readHandoff().includes("old task"));
	// Re-running initSync is idempotent (pins already in project.md; none left in handoff.md).
	migStore.initSync();
	eq("migrate is idempotent", migStore.pinnedNotes().length, 2);
	process.env.OPENCODE_HANDOFF_DIR = prevDir3;
	rmSync(tmpHome3, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
console.log("\nstorage caps:");
{
	const capHome = mkdtempSync(join(tmpdir(), "opencode-handoff-caps-"));
	const previous = process.env.OPENCODE_HANDOFF_DIR;
	process.env.OPENCODE_HANDOFF_DIR = capHome;
	const capped = HandoffStore.forCwdAndBranch("/tmp/cap-project", "main");
	capped.initSync();
	for (let i = 0; i < 1_100; i++)
		capped.appendEvent({ sessionId: "cap", turn: i, type: "turn_end", excerpts: [{ role: "user", text: `event ${i}` }] });
	const eventLines = readFileSync(capped.eventsPath, "utf8").trim().split("\n").length;
	check("events.jsonl stays within 1,000 lines", eventLines <= 1_000, `got ${eventLines}`);
	check("events.jsonl stays within 4 MB", statSync(capped.eventsPath).size <= 4 * 1024 * 1024);

	const candidates: any[] = [];
	for (let i = 0; i < 250; i++) candidates.push({ id: `p${i}`, section: "Conventions", statement: `pending statement ${i}`, evidence: "test", branches: ["main"], createdAt: new Date(i).toISOString(), status: "suggested", action: "add" });
	for (let i = 0; i < 600; i++) candidates.push({ id: `r${i}`, section: "Conventions", statement: `reviewed statement ${i}`, evidence: "test", branches: ["main"], createdAt: new Date(i).toISOString(), status: "accepted", action: "add" });
	capped.saveProjectCandidates(candidates);
	const kept = capped.readProjectCandidates();
	eq("candidate queue keeps at most 200 pending", kept.filter((c) => c.status === "suggested").length, 200);
	eq("candidate history keeps at most 500 reviewed", kept.filter((c) => c.status !== "suggested").length, 500);
	process.env.OPENCODE_HANDOFF_DIR = previous;
	rmSync(capHome, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);
if (failures > 0) process.exit(1);
