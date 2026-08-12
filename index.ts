/**
 * opencode-handoff — a self-maintaining handoff.md per working directory,
 * stored outside the project.
 *
 * Each working directory gets its own store under ~/.agent/agent-handoff/,
 * named after the directory's absolute path (see resolveStoreRoot); and each
 * git branch gets its own subdirectory within it. Nothing is written into the
 * repository itself. The store is shared with the pi-handoff extension, so a
 * handoff written by one agent is read by the other — the point of the shared
 * ~/.agent namespace.
 *
 *   events.jsonl   append-only log, written by the collector (no LLM)
 *   handoff.md     the document, refreshed in the background as work happens
 *
 * The branch is detected at plugin start and re-checked on every new user
 * message (chat.message), so a mid-session `git checkout` swaps to that
 * branch's handoff before the turn is collected. A non-git directory uses a
 * single "default" branch.
 *
 * Recall: every LLM call gets the current document appended to the system
 * prompt via the `experimental.chat.system.transform` hook (never persisted).
 *
 * Pins are project-scoped: they live in project.md one level above the branch
 * dir, shared by every branch (and by other agents sharing this store, e.g.
 * pi-handoff), so a brand-new branch inherits them instead of starting blank.
 *
 * Interactive control is exposed as a `handoff` tool. Project extraction scans
 * changed branch handoffs into a durable review queue; acceptance and rejection
 * are explicit tool actions because OpenCode has no plugin confirmation dialog.
 *
 * `handoff` action=pause mutes recording for the rest of this plugin instance:
 * nothing is collected, so the paused stretch leaves no trace to filter out
 * later, while injection keeps working so the agent still READS the existing
 * documents. Work buffered before the pause survives and folds in after
 * action=resume. The flag is in-memory only, so restarting opencode always
 * resumes recording.
 *
 * Env: OPENCODE_HANDOFF_MODEL=provider/model-id  OPENCODE_HANDOFF_THRESHOLD_CHARS=24000
 *      OPENCODE_HANDOFF_THRESHOLD_TURNS=20 (0 disables the turn backstop)
 *      OPENCODE_HANDOFF_DIR=<dir>  OPENCODE_HANDOFF_DEBUG=1
 *      OPENCODE_HANDOFF_EXIT_CLEAR_LINES=0  (default off — store is shared)
 */

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tool, type Plugin, type PluginInput, type PluginOptions, type Hooks } from "@opencode-ai/plugin";
import type { Event, Message, OpencodeClient } from "@opencode-ai/sdk";
import { Collector } from "./collector";
import { Injector } from "./injector";
import { redact } from "./redact";
import { HandoffStore, PROJECT_KNOWLEDGE_CAP_CHARS, PROJECT_SECTIONS, listBranchDocs, migrateProjectKey, orphanSubdirStores, storeHome, type ProjectCandidate, type ProjectSection } from "./store";
import { runRefresh, runProjectExtraction, foldBudget, FOLD_BUDGET_FLOOR, FOLD_BUDGET_CAP, type ModelRef } from "./summarizer";

/** Character ceiling: force an early refresh once this many new chars accumulate,
 * even before the turn backstop fires — a safety valve for heavy/monster turns. */
const CHAR_THRESHOLD = Math.max(200, Number(process.env.OPENCODE_HANDOFF_THRESHOLD_CHARS ?? 24_000) || 24_000);
/** Turn backstop: auto-refresh every this many turns. 0 disables it (chars only). */
const TURN_THRESHOLD = (() => {
	const n = Math.floor(Number(process.env.OPENCODE_HANDOFF_THRESHOLD_TURNS ?? 20));
	return Number.isFinite(n) && n >= 0 ? n : 3;
})();
const REFRESH_TIMEOUT_MS = 120_000;
/** Max wait for an in-flight refresh to settle on shutdown (abort fires first; this is a backstop). */
const SHUTDOWN_GRACE_MS = 2_000;
const PROJECT_SCAN_BRANCHES_PER_BATCH = 6;
const DEBUG = () => !!process.env.OPENCODE_HANDOFF_DEBUG;
const log = (msg: string) => {
	if (DEBUG()) console.error(`[opencode-handoff] ${msg}`);
};

/** True when enough un-folded work has accumulated to justify an auto-refresh:
 * every TURN_THRESHOLD turns (the primary cadence) or CHAR_THRESHOLD chars
 * (a safety valve that fires early on heavy turns). The turn backstop is
 * disabled when TURN_THRESHOLD=0, leaving only the char ceiling. */
export function shouldAutoRefresh(chars: number, turns: number): boolean {
	return (TURN_THRESHOLD > 0 && turns >= TURN_THRESHOLD) || chars >= CHAR_THRESHOLD;
}

export { CHAR_THRESHOLD, TURN_THRESHOLD };

/** True if a process with `pid` is still running (best-effort: false if dead or unknown). */
function isPidAlive(pid: number): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0); // signal 0 = existence check, no signal sent
		return true;
	} catch (e: any) {
		// ESRCH: no such process → dead. EPERM: exists but no permission → alive.
		return e?.code === "EPERM";
	}
}

/**
 * Best-effort current git branch of `cwd`. Returns "default" when not in a repo
 * or on any error, and "detached-<short-sha>" for detached HEAD. Cheap (no FS
 * walk); called once per turn, so a mid-session `git checkout` is picked up.
 */
function detectBranch(cwd: string): string {
	const run = (args: string) =>
		execSync(args, { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 2000 }).trim();
	try {
		// symbolic-ref exits non-zero on a detached HEAD — that is the normal
		// case, not an error, so it gets its own try. Using the FULL symbolic ref
		// (refs/heads/<name>) is deterministic where the short name can flip on
		// tag/branch name ambiguity, so we strip the prefix ourselves.
		let ref = "";
		try {
			ref = run("git symbolic-ref -q HEAD");
		} catch {
			// detached
		}
		if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
		if (ref) return ref.replace(/^refs\//g, ""); // exotic ref (notes, worktree...) — still deterministic
		// detached HEAD
		try {
			const sha = run("git rev-parse --short HEAD");
			return sha ? `detached-${sha}` : "default";
		} catch {
			return "default";
		}
	} catch {
		return "default";
	}
}

/**
 * Nearest ancestor of `cwd` (inclusive) containing a `.git` entry, or null.
 *
 * `.git` may be a directory (ordinary clone) or a FILE holding `gitdir: …`
 * (linked worktree, submodule); either way the directory holding it is that
 * checkout's top level, which is what we key the store on. Pure filesystem —
 * no subprocess, and unaffected by git's safe.directory refusal or a missing
 * git binary, both of which silently downgrade `git rev-parse` to a per-
 * subdirectory store.
 */
function findGitRoot(cwd: string): string | null {
	let dir = resolve(cwd);
	// Stop at the filesystem root: dirname("/") === "/" (and "C:\\" on Windows).
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** cwd -> project root cache: repo membership of a directory doesn't change mid-session. */
const projectRootCache = new Map<string, string>();

/**
 * The identity of "the project": the git repo/worktree top-level when `cwd`
 * is inside one, else `cwd` itself. Opening the agent from a SUBDIRECTORY of
 * the repo must not mint a second project with its own handoffs and pins —
 * the repo is the project, wherever inside it you stood when you launched.
 * Cached per cwd; a `git init` mid-session is picked up on the next session.
 *
 * The `.git` walk decides it whenever one is found; `git rev-parse` is only a
 * fallback for the exotic cases the walk can't see (GIT_DIR / GIT_WORK_TREE
 * pointing elsewhere). Doing it in that order also spares the common case a
 * subprocess.
 */
function resolveProjectRoot(cwd: string): string {
	const hit = projectRootCache.get(cwd);
	if (hit) return hit;
	const gitRoot = findGitRoot(cwd);
	let root = gitRoot ?? cwd;
	if (!gitRoot) {
		try {
			const top = execSync("git rev-parse --show-toplevel", {
				cwd,
				stdio: ["ignore", "pipe", "ignore"],
				encoding: "utf8",
				timeout: 2000,
			}).trim();
			if (top) root = top;
		} catch {
			// not a repo — the working directory itself is the project
		}
	}
	projectRootCache.set(cwd, root);
	return root;
}

/** Branches that still exist locally or as remote-tracking refs. Null means
 * branch discovery failed, in which case extraction conservatively scans all. */
function activeGitBranches(cwd: string): Set<string> | null {
	try {
		const raw = execSync("git for-each-ref --format=%(refname) refs/heads refs/remotes", {
			cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 3000,
		});
		const out = new Set<string>();
		for (const ref of raw.split("\n").map((s) => s.trim()).filter(Boolean)) {
			if (ref.startsWith("refs/heads/")) out.add(ref.slice("refs/heads/".length));
			else if (ref.startsWith("refs/remotes/")) {
				const remoteBranch = ref.slice("refs/remotes/".length).replace(/^[^/]+\//, "");
				if (remoteBranch && remoteBranch !== "HEAD") out.add(remoteBranch);
			}
		}
		return out;
	} catch {
		return null;
	}
}

/** Flatten a Part array to its text parts (TextPart only). */
function partsToText(parts: unknown[] | undefined): string {
	if (!Array.isArray(parts)) return "";
	const out: string[] = [];
	for (const p of parts as any[]) {
		if (p && p.type === "text" && typeof p.text === "string") out.push(p.text);
	}
	return out.join("\n").trim();
}

const plugin: Plugin = async (input: PluginInput, _options?: PluginOptions): Promise<Hooks> => {
	const directory = input.directory;
	const client: OpencodeClient = input.client;

	let store!: HandoffStore;
	let collector!: Collector;
	let injector!: Injector;
	/** Git branch the current store is scoped to ("" until adoptStore). */
	let currentBranch = "";
	/** Session IDs of throwaway summarizer side sessions — filtered out of all
	 * collection/injection so refreshes never feed themselves. */
	const sideSessionIds = new Set<string>();
	let lastModel: ModelRef | null = null;
	let turnCounter = 0;
	/**
	 * Session-scoped mute (`handoff` action=pause). Deliberately in-memory and
	 * never persisted: it dies with this plugin instance, so a pause can't
	 * outlive the opencode run it was meant for. Suppresses collection and
	 * refresh only — injection stays on, so the agent keeps reading handoff.md
	 * and project.md.
	 */
	let paused = false;
	/** Last output-token budget applied to a summarizer side session (set by the
	 * chat.params hook, surfaced in `handoff status`). */
	let lastFoldBudget: number | null = null;

	// Refresh queue state — deliberately in-memory only. Persisted lock state
	// wedges the queue after a crash; every session starts fresh at idle.
	let busy = false;
	let inFlight: Promise<unknown> | null = null;
	let errors = 0;
	let lastModelSource: string | null = null;
	let lastRefreshOutcome: "refreshed" | "skipped" | "failed" = "skipped";
	let activeAbort: AbortController | null = null;

	// ----------------------------------------------------- store adoption

	/** Create + init the store for (directory, branch), wire collector/injector, recompute pending. */
	function adoptStore(branch: string): HandoffStore {
		const projectRoot = resolveProjectRoot(directory);
		// One-time: a pre-repo-key store opened from this directory carries
		// forward to the repo-root container rather than starting blank next to it.
		migrateProjectKey(directory, projectRoot);
		const s = HandoffStore.forCwdAndBranch(projectRoot, branch);
		s.initSync();
		store = s;
		currentBranch = branch;
		// pending chars + turn count derived from durable cursors (survive restarts & branch switches)
		const since = s.readEventsSince(s.meta.lastRefreshedSeq);
		s.pendingChars = since.reduce((n, e) => n + (e.excerpts ?? []).reduce((m, x) => m + x.text.length, 0), 0);
		s.turnsSinceRefresh = since.filter((e) => e.type === "turn_end").length;
		collector = new Collector(s);
		injector = new Injector(s);
		log(`adoptStore: branch=${branch} root=${s.root} events=${s.meta.nextSeq - 1} pending=${s.pendingChars}`);
		return s;
	}

	/** Claim this store as the live owner (on init and branch switch). */
	function claimOwnership(): void {
		store.meta.sessionId = `opencode-${process.pid}`;
		store.meta.pid = process.pid;
		store.meta.endedAt = ""; // we're the live owner now
		store.saveMetaSync();
	}

	/** Warn (stderr-only) if a different live agent is concurrently writing this store. */
	function checkConcurrentWriter(): void {
		// The store is shared (with pi-handoff and any other agent), so a prior
		// owner that ended gracefully is a sequential handoff — never warn for
		// it. Only warn when the prior owner never shut down AND its process is
		// still alive. We key off pid+endedAt, not a session id, since one
		// opencode process owns all sessions in this project.
		if (!store.meta.endedAt && isPidAlive(store.meta.pid)) {
			const recent = Date.now() - Date.parse(store.meta.updatedAt || "1970-01-01") < 60_000;
			if (recent) {
				log(`another agent updated this handoff <1m ago (pid ${store.meta.pid}) — short writes are locked and competing summaries use revision checks`);
			}
		}
	}

	/** Re-detect the git branch; if it changed, swap to that branch's store. Call at turn start. */
	async function maybeSwapBranch(): Promise<void> {
		const b = detectBranch(directory);
		if (b === currentBranch) return;
		// Abandon any in-flight refresh on the old branch — its events are
		// durable in events.jsonl and fold in next time that branch loads.
		if (activeAbort) activeAbort.abort(new Error("opencode-handoff: branch switch"));
		if (inFlight) await inFlight.catch(() => {});
		store.meta.endedAt = new Date().toISOString();
		store.saveMetaSync();
		adoptStore(b);
		claimOwnership();
		checkConcurrentWriter();
		log(`branch switch -> ${b} (store ${store.root})`);
	}

	adoptStore(detectBranch(directory));
	checkConcurrentWriter();
	claimOwnership();

	// ------------------------------------------------------------- queue

	/** Serialize an arbitrary store op with the refresh queue. */
	async function runExclusive<T>(fn: () => Promise<T>): Promise<T | null> {
		if (busy && inFlight) await inFlight.catch(() => {});
		if (busy) return null;
		busy = true;
		try {
			return await fn();
		} finally {
			busy = false;
		}
	}

	function drain(opts: { force?: boolean; anyPending?: boolean; timeoutMs?: number } = {}): Promise<unknown> | null {
		// While paused only an explicit force may fold — in practice just a
		// `handoff` flush the user asked for; every automatic caller checks
		// `paused` before reaching this point.
		if (paused && !opts.force) return null;
		if (busy) return inFlight; // coalesce; pending work still tracked via pendingChars/turnsSinceRefresh
		const wanted = opts.force
			? store.pendingChars > 0 || !!opts.anyPending
			: shouldAutoRefresh(store.pendingChars, store.turnsSinceRefresh);
		if (DEBUG()) console.error(`[opencode-handoff] drain(force=${!!opts.force},anyPending=${!!opts.anyPending}) paused=${paused} busy=${busy} pending=${store.pendingChars} turns=${store.turnsSinceRefresh} (fold ≥${TURN_THRESHOLD} turns or ≥${CHAR_THRESHOLD} chars) wanted=${wanted} lastModel=${lastModel ? lastModel.providerID+'/'+lastModel.modelID : 'null'}`);
		if (!wanted) return null;

		// Pin the store: a mid-turn branch switch reassigns the outer `store` var,
		// but an in-flight drain must keep targeting the branch it started on.
		const s = store;
		const ac = new AbortController();
		activeAbort = ac;
		const p = runExclusive(async () => {
			let batchRemaining = false;
			do {
				try {
					const r = await runRefresh(s, client, lastModel, directory, opts.timeoutMs ?? REFRESH_TIMEOUT_MS, ac.signal, sideSessionIds);
					batchRemaining = !!r?.remaining;
					if (r?.modelSource) lastModelSource = r.modelSource;
					lastRefreshOutcome = r?.skipped ? "skipped" : "refreshed";
					errors = 0;
				} catch (e) {
					lastRefreshOutcome = "failed";
					if (!ac.signal.aborted) {
						errors++;
						log(`refresh failed: ${e instanceof Error ? e.message : e}`);
					}
					break;
				}
			} while (!ac.signal.aborted && (shouldAutoRefresh(s.pendingChars, s.turnsSinceRefresh) || (!!opts.force && batchRemaining)));
		});
		inFlight = p.catch(() => {});
		void p.finally(() => {
			inFlight = null;
			if (activeAbort === ac) activeAbort = null;
		});
		return p;
	}

	async function flushNow(): Promise<string> {
		const done = drain({ force: true, anyPending: true });
		if (!done) return "nothing to flush (no new events or no model yet)";
		await done;
		// A flush is always an explicit request, so it is honoured while paused —
		// this tool is the only control surface opencode gives the user. It can
		// only fold pre-pause events, since nothing is collected during a pause.
		const pausedNote = paused ? " (recording is paused; only events from before the pause were folded)" : "";
		switch (lastRefreshOutcome) {
			case "refreshed": return `handoff.md refreshed${lastModelSource ? ` via ${lastModelSource}` : ""}${pausedNote}`;
			case "skipped": return "nothing to flush (no new events or no model yet)";
			case "failed": return `refresh failed (set OPENCODE_HANDOFF_DEBUG=1 for details)${errors ? ` — ${errors} error(s)` : ""}`;
		}
	}

	function clearHandoff(): void {
		store.appendEvent({ sessionId: store.meta.sessionId, turn: -1, type: "clear" });
		store.clearTaskState(); // pins live in project.md and are not this branch's task state
		injector.invalidate(); // the document the snapshot described is gone
		store.markRefreshed(store.meta.nextSeq - 1); // pre-clear events are not re-merged
		store.saveMetaSync();
	}

	function pendingProjectText(): string {
		const pending = store.readProjectCandidates().filter((c) => c.status === "suggested");
		if (!pending.length) return "opencode-handoff project: no suggestions awaiting review";
		return [
			`opencode-handoff project — ${pending.length} suggestion(s) awaiting review:`,
			...pending.map((c, i) => `${i + 1}. [${c.id} ${c.action ?? "add"}/${c.section}] ${c.target ? `${c.target} → ` : ""}${c.statement}\n   evidence: ${c.evidence || "derived from branch handoff"}\n   branches: ${c.branches.join(", ") || "unspecified"}`),
			"Use project_accept or project_reject with the number, id prefix, or a unique statement substring.",
		].join("\n");
	}

	function selectProjectCandidate(selector: string): { candidate?: ProjectCandidate; error?: string } {
		const pending = store.readProjectCandidates().filter((c) => c.status === "suggested");
		const n = Number.parseInt(selector, 10);
		if (/^\d+$/.test(selector) && n >= 1 && n <= pending.length) return { candidate: pending[n - 1] };
		const needle = selector.trim().toLowerCase();
		const hits = pending.filter((c) => c.id.startsWith(needle) || c.statement.toLowerCase().includes(needle));
		if (hits.length === 1) return { candidate: hits[0] };
		return { error: hits.length ? `selector is ambiguous (${hits.length} matches)` : "no pending suggestion matches" };
	}

	async function refreshProjectKnowledge(includeArchived: boolean): Promise<string> {
		if (inFlight) await inFlight.catch(() => {});
		const result = await runExclusive(async () => {
			const storedDocs = listBranchDocs(resolveProjectRoot(directory));
			const active = includeArchived ? null : activeGitBranches(directory);
			const docs = active === null ? storedDocs : storedDocs.filter((d) => d.branch === currentBranch || d.branch === "default" || active.has(d.branch));
			if (!docs.length) return "no branch handoff has durable content yet";
			const oldHashes = store.projectScanHashes();
			const nextHashes = { ...oldHashes };
			const changed = docs.filter((d) => oldHashes[d.branch] !== createHash("sha256").update(d.doc).digest("hex"));
			if (!changed.length) return "all branch handoffs already scanned";
			let candidates = store.readProjectCandidates();
			const currentKnowledge = store.readProjectKnowledge().split("\n").filter((line) => line.startsWith("- "));
			const considered = new Set(candidates.map((c) => c.statement));
			let added = 0;
			let invalidated = 0;
			let modelSource = "unknown model";
			for (let offset = 0; offset < changed.length; offset += PROJECT_SCAN_BRANCHES_PER_BATCH) {
				const batch = changed.slice(offset, offset + PROJECT_SCAN_BRANCHES_PER_BATCH);
				const res = await runProjectExtraction(batch, currentKnowledge, [...considered], store.pinnedNotes(), client, lastModel, directory, REFRESH_TIMEOUT_MS, undefined, sideSessionIds);
				modelSource = res.modelSource;
				const byId = new Map(candidates.map((c) => [c.id, c]));
				for (const c of res.candidates) {
					if (c.action === "invalidate") {
						const prior = candidates.find((item) => item.status === "suggested" && item.statement.toLowerCase() === c.target?.toLowerCase());
						if (prior) { prior.status = "rejected"; invalidated++; }
						continue;
					}
					const id = createHash("sha256").update(`${c.action}\0${c.target ?? ""}\0${c.statement}`.toLowerCase()).digest("hex").slice(0, 16);
					if (byId.has(id)) continue;
					byId.set(id, { ...c, action: c.action as ProjectCandidate["action"], id, createdAt: new Date().toISOString(), status: "suggested" });
					considered.add(c.statement); added++;
				}
				candidates = [...byId.values()];
				store.saveProjectCandidates(candidates);
				for (const doc of batch) nextHashes[doc.branch] = createHash("sha256").update(doc.doc).digest("hex");
				store.saveProjectScanHashes(nextHashes);
			}
			const archived = storedDocs.length - docs.length;
			return `scanned ${changed.length} changed handoff(s) via ${modelSource}; ${added} new suggestion(s)${invalidated ? `, ${invalidated} withdrawn` : ""}${archived ? `; ${archived} archived/deleted branch store(s) skipped` : ""}`;
		});
		return result ?? "another handoff operation is still running";
	}

	// ------------------------------------------------------------- hooks

	const hooks: Hooks = {};

	/** New user message (turn start): re-detect the branch, then capture the prompt + model. */
	hooks["chat.message"] = async (inp, output) => {
		try {
			if (inp.sessionID && sideSessionIds.has(inp.sessionID)) return;
			// Re-detect the git branch each turn (opencode emits no event on
			// `git checkout`); swap before capturing so this turn's prompt lands
			// in the new branch's store.
			await maybeSwapBranch();
			// Buffering the prompt while paused would flush it into the FIRST
			// post-resume turn — exactly the gap content the pause leaves out.
			if (paused) return;
			if (inp.model) lastModel = { providerID: inp.model.providerID, modelID: inp.model.modelID };
			if (DEBUG()) console.error(`[opencode-handoff] chat.message sid=${inp.sessionID?.slice(0,12)} branch=${currentBranch} model=${inp.model ? inp.model.providerID+'/'+inp.model.modelID : 'undefined'} parts=${output.parts?.length}`);
			const text = partsToText(output.parts as any);
			if (text) collector.onUserPrompt(text);
		} catch (e) {
			log(String(e));
		}
	};

	/** Tool finished: record name + args digest + output. */
	hooks["tool.execute.after"] = async (inp, output) => {
		try {
			if (paused) return;
			if (inp.sessionID && sideSessionIds.has(inp.sessionID)) return;
			const meta = output.metadata as any;
			const isError = (meta?.exitCode ?? 0) !== 0 || meta?.error === true;
			collector.onToolResult(inp.tool, inp.args, output.output ?? "", isError);
		} catch (e) {
			log(String(e));
		}
	};

	/** Inject the handoff into the system prompt on every chat request. */
	hooks["experimental.chat.system.transform"] = async (inp, output) => {
		if (DEBUG()) console.error(`[opencode-handoff] system.transform fired sid=${inp.sessionID?.slice(0,12)} paused=${paused} systemLen=${output.system?.length}`);
		try {
			// Injection deliberately survives a pause: pausing stops WRITING the
			// handoff, it does not blind the agent to what is already recorded.
			if (inp.sessionID && sideSessionIds.has(inp.sessionID)) return;
			const add = injector.buildSystemAddendum();
			if (add) {
				output.system.push(add);
				if (DEBUG()) console.error(`[opencode-handoff] injected handoff into system prompt (${add.length} chars) for sid=${inp.sessionID?.slice(0,12)}`);
			} else if (DEBUG()) console.error(`[opencode-handoff] system.transform: nothing to inject (add=null)`);
		} catch (e) {
			log(String(e));
		}
	};

	/** Set the output-token budget for summarizer side sessions only (ported from
	 * pi-handoff v0.5.1). opencode's `session.prompt` has no per-call maxTokens,
	 * but this hook exposes `maxOutputTokens` per request — the actionable analog
	 * of pi's `complete({ maxTokens })`. We cap at 32768 (a 32k fold runs ~85s vs
	 * the 120s timeout) and never exceed the model's own `limit.output` (opencode
	 * routes this straight to the provider, so exceeding it risks a 400). The main
	 * session is untouched — only sids in `sideSessionIds` are tuned. */
	hooks["chat.params"] = async (inp, output) => {
		try {
			if (!sideSessionIds.has(inp.sessionID)) return;
			const limit = (inp.model as any)?.limit?.output as number | undefined;
			const budget = foldBudget(limit);
			output.maxOutputTokens = budget;
			lastFoldBudget = budget;
			if (DEBUG()) console.error(`[opencode-handoff] chat.params side-session budget=${budget} (limit.output=${limit ?? "unknown"}) sid=${inp.sessionID?.slice(0,12)}`);
			// A model whose output limit is below the fold floor can't hold a full fold
			// (reasoning models burn thinking tokens from the same budget) → it will
			// likely truncate and fail validation. Surface it so the user knows to
			// pick a bigger summarizer model (OPENCODE_HANDOFF_MODEL or opencode config).
			if (budget < FOLD_BUDGET_FLOOR) {
				log(`summarizer model ${lastModel ? lastModel.providerID + "/" + lastModel.modelID : "?"} output limit ${limit} is below the ${FOLD_BUDGET_FLOOR}-token fold floor — folds may truncate; set OPENCODE_HANDOFF_MODEL to a model with a larger output limit`);
			}
		} catch (e) {
			log(String(e));
		}
	};

	/** Before compaction: flush so no work lives only in soon-to-be-compacted
	 * turns, and carry the handoff into the compaction context. */
	hooks["experimental.session.compacting"] = async (_inp, output) => {
		try {
			// Carry the documents into the compaction context even while paused;
			// only the fold is suppressed, and pre-pause events stay durable in
			// events.jsonl.
			if (!paused) await drain({ force: true })?.catch(() => {});
			const add = injector.buildSystemAddendum();
			if (add) output.context.push(add);
			// The conversation this snapshot was allowed to go stale against is
			// about to be replaced, so the next request must rebuild it. The cache
			// is cold after a compaction anyway, making this the free moment.
			injector.invalidate();
		} catch (e) {
			log(String(e));
		}
	};

	/** System events: assistant text, file edits, turn boundaries, compaction. */
	hooks.event = async ({ event }: { event: Event }) => {
		try {
			if (paused) return;
			switch (event.type) {
				case "message.updated": {
					const info = (event as any).properties?.info as Message | undefined;
					if (!info || info.role !== "assistant") return;
					if (sideSessionIds.has(info.sessionID)) return;
					if (!info.time?.completed) return; // still streaming
					lastModel = { providerID: info.providerID, modelID: info.modelID };
					if (DEBUG()) console.error(`[opencode-handoff] message.updated role=${info.role} model=${info.providerID}/${info.modelID} completed=${!!info.time?.completed}`);
					break;
				}
				case "file.edited": {
					// No sessionID on this event; the summarizer side session has no
					// tools, so it can never originate a file edit — safe to always track.
					const file = (event as any).properties?.file as string | undefined;
					if (file) collector.trackFileEdit(file);
					break;
				}
				case "session.idle": {
					const sid = (event as any).properties?.sessionID as string | undefined;
					if (sid && sideSessionIds.has(sid)) return;
					// Fetch the last assistant message's text at the turn boundary —
					// message.updated carries no parts, so this is the reliable place.
					if (sid) {
						try {
							const r = await client.session.messages({ path: { id: sid }, query: { directory, limit: 12 } } as any);
							const list = ((r as any).data ?? []) as Array<{ info: { role: string }; parts: any[] }>;
							for (let i = list.length - 1; i >= 0; i--) {
								if (list[i].info?.role === "assistant") {
									const text = partsToText(list[i].parts);
									if (text) collector.onAssistantText(text);
									break;
								}
							}
						} catch {
							// best-effort — assistant text is supplementary; user+tools already captured
						}
					}
					collector.onTurnEnd(turnCounter++);
					drain()?.catch(() => {}); // never block the event loop

					break;
				}
				case "session.compacted": {
					store.appendEvent({ sessionId: store.meta.sessionId, turn: -1, type: "compact" });
					break;
				}
			}
		} catch (e) {
			log(String(e));
		}
	};

	// ------------------------------------------------------------- handoff tool

	hooks.tool = {
		handoff: tool({
			description:
				"Inspect and curate persistent memory: handoff.md is branch task state; project.md contains reviewed project-wide knowledge plus protected pinned rules. " +
				"Actions: status, flush, project (review pending suggestions), project_refresh, project_propose, project_accept, project_reject, project_add, project_forget, pin, unpin, clear, pause, resume. " +
				"Only use pause/resume when the USER asks to stop or restart recording; pause mutes collection for the rest of this opencode run, and the existing documents keep being injected while it is paused. " +
				"Use project_propose for reusable architecture, conventions, workflows, decisions with rationale, and recurring pitfalls; these wait for user review. " +
				"WHEN TO PIN, on your own initiative: you are encouraged to pin without being asked when you learn something GENERAL about this project — true on every branch, still true after the current task, and costly to rediscover. Good pins: the actual command to run tests or the dev server when it is not obvious; where a shared library/component lives; deploy and release rules; hard prohibitions ('never edit src/generated/'); a stated user preference about how to work in this repo. " +
				"Do NOT pin: anything about the current task or its progress (the handoff records that automatically), anything specific to one branch, one-off decisions, transient state, anything already stated in AGENTS.md/CLAUDE.md/README (it is already in your context), or secrets. " +
				"Pins are permanent, apply to every branch, and are never rewritten by the summarizer — so prefer one durable sentence over a running commentary, and when in doubt, do not pin. " +
				"Auto-collection, auto-refresh, and auto-injection run regardless of this tool.",
			args: {
				action: tool.schema
					.enum(["status", "flush", "project", "project_refresh", "project_propose", "project_accept", "project_reject", "project_add", "project_forget", "pin", "unpin", "clear", "pause", "resume"])
					.describe("What to do with the handoff document."),
				section: tool.schema.enum(PROJECT_SECTIONS).optional().describe("project.md section for project_propose/project_add; defaults to Conventions."),
				all: tool.schema.boolean().optional().describe("For project_refresh: include archived/deleted branch stores."),
				note: tool.schema
					.string()
					.optional()
					.describe("Note, fact, substring, or candidate selector required by the selected action."),
			},
			async execute(args, _ctx) {
				switch (args.action) {
					case "status": {
						const m = store.meta;
						const kb = (n: number) => (n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}k`);
						let size = 0;
						try {
							size = statSync(store.handoffPath).size;
						} catch {
							// ignore
						}
						const pins = store.pinnedNotes();
						return [
							`opencode-handoff — store: ${store.root}`,
							`  branch: ${currentBranch}`,
							`  project: ${m.projectPath || directory}`,
							`  recording: ${paused ? "paused (this opencode run; injection still active)" : "yes"}   queue: ${busy ? "running" : "idle"}`,
							`  events: ${m.eventLineCount}/1000 lines · latest seq ${m.nextSeq - 1} · pending ${kb(store.pendingChars)} · ${store.turnsSinceRefresh} turns (fold ≥${TURN_THRESHOLD} turns or ≥${kb(CHAR_THRESHOLD)} chars)`,
							`  handoff.md: ${kb(size)} (refreshed at seq ${m.lastRefreshedSeq})`,
							`  pinned: ${pins.length} project-level note(s) in ${store.projectDocPath}`,
							`  project knowledge: ${store.readProjectKnowledge().split("\n").filter((line) => line.startsWith("- ")).length} fact(s) · ${store.readProjectCandidates().filter((c) => c.status === "suggested").length} suggestion(s)`,
							...pins.map((n) => `    ${n}`),
							...(() => {
								const orphans = orphanSubdirStores(resolveProjectRoot(directory));
								return orphans.length ? [`  orphaned: ${orphans.length} store(s) keyed to a subdirectory of this repo are not being read:`, ...orphans.map((path) => `    ${path}`)] : [];
							})(),
							`  summarizer: ${m.summarizerUsage.calls} calls, ${m.summarizerUsage.totalTokens} tokens${lastModelSource ? `, last via ${lastModelSource}` : ""}${lastFoldBudget != null ? `, fold budget ${lastFoldBudget} tokens` : ""}`,
						].join("\n");
					}
					case "flush":
						return `opencode-handoff: ${await flushNow()}`;
					case "project":
						return pendingProjectText();
					case "project_refresh":
						return `opencode-handoff project: ${await refreshProjectKnowledge(!!args.all)}`;
					case "project_propose": {
						const statement = args.note ? redact(args.note.replace(/\s+/g, " ").trim()).slice(0, 240).trim() : "";
						if (!statement) return "opencode-handoff: project_propose requires note";
						const id = createHash("sha256").update(statement.toLowerCase()).digest("hex").slice(0, 16);
						const candidates = store.readProjectCandidates();
						if (candidates.some((c) => c.id === id) || store.readProjectKnowledge().toLowerCase().includes(statement.toLowerCase())) return "opencode-handoff: project knowledge already recorded or proposed";
						candidates.push({ id, section: (args.section as ProjectSection | undefined) ?? "Conventions", statement, evidence: "Proposed by the active agent from current work; awaiting user review.", branches: [currentBranch || "default"], createdAt: new Date().toISOString(), status: "suggested", action: "add" });
						store.saveProjectCandidates(candidates);
						return `Queued project knowledge ${id} for user review.`;
					}
					case "project_accept":
					case "project_reject": {
						if (!args.note?.trim()) return `opencode-handoff: ${args.action} requires a candidate number, id, or unique substring`;
						const selected = selectProjectCandidate(args.note);
						if (!selected.candidate) return `opencode-handoff project: ${selected.error}`;
						const candidates = store.readProjectCandidates();
						const candidate = candidates.find((c) => c.id === selected.candidate!.id)!;
						if (args.action === "project_reject") candidate.status = "rejected";
						else {
							const applied = store.applyProjectCandidate(candidate);
							candidate.status = applied.applied ? "accepted" : "rejected";
							if (!applied.applied) { store.saveProjectCandidates(candidates); return `opencode-handoff project: could not apply — ${applied.reason}`; }
						}
						store.saveProjectCandidates(candidates);
						return `opencode-handoff project: ${args.action === "project_accept" ? "applied" : "rejected"} ${candidate.id}`;
					}
					case "project_add": {
						if (!args.note?.trim()) return "opencode-handoff: project_add requires note";
						if (store.appendProjectKnowledge((args.section as ProjectSection | undefined) ?? "Conventions", args.note)) return "opencode-handoff project: added";
						return store.readProjectKnowledge().length >= PROJECT_KNOWLEDGE_CAP_CHARS ? "opencode-handoff project: knowledge is at its 16k limit" : "opencode-handoff project: already present";
					}
					case "project_forget": {
						if (!args.note?.trim()) return "opencode-handoff: project_forget requires a unique substring";
						const result = store.removeProjectKnowledge(args.note);
						if (result.removed) return `opencode-handoff project: removed ${result.removed}`;
						return result.candidates.length > 1 ? `opencode-handoff project: ambiguous — nothing removed:\n${result.candidates.join("\n")}` : "opencode-handoff project: no matching knowledge";
					}
					case "pin": {
						if (!args.note) return "opencode-handoff: action=pin requires a 'note'";
						if (!store.appendPinned(args.note))
							return `opencode-handoff: already pinned — no change. Current pins:\n${store.pinnedNotes().join("\n") || "(none)"}`;
						store.appendEvent({ sessionId: store.meta.sessionId, turn: -1, type: "pin", note: args.note });
						return `Pinned to ${store.projectDocPath} — applies on every branch of this project and is visible to other agents sharing this store. It appears in context from the next request on.`;
					}
					case "unpin": {
						if (!args.note) return "opencode-handoff: action=unpin requires a 'note' (a substring of the pin to remove)";
						const { removed, candidates } = store.removePinned(args.note);
						if (removed) return `Unpinned ${removed}`;
						if (candidates.length > 1)
							return `"${args.note}" matches ${candidates.length} pins — nothing removed (ambiguous matches never delete). Be more specific:\n${candidates.join("\n")}`;
						return `No pin matches "${args.note}". Current pins:\n${store.pinnedNotes().join("\n") || "(none)"}`;
					}
					case "clear":
						clearHandoff();
						return "opencode-handoff: clear. Fresh handoff.md ready for the next task (pins are unaffected).";
					case "pause": {
						// In-memory only: the mute dies with this plugin instance, and
						// nothing is collected while it holds, so the paused stretch
						// leaves no trace to filter out on resume. Events buffered
						// BEFORE the pause stay durable and fold in afterwards.
						if (paused) return "opencode-handoff: already paused — use action=resume to start recording again";
						paused = true;
						if (activeAbort) activeAbort.abort(new Error("opencode-handoff: paused"));
						return "opencode-handoff: paused — this conversation is not being recorded until action=resume. The existing handoff and project knowledge are still injected, and work buffered before now is kept.";
					}
					case "resume": {
						if (!paused) return "opencode-handoff: already recording";
						paused = false;
						return "opencode-handoff: recording again — nothing from the paused stretch was written.";
					}
				}
			},
		}),
	};

	// ------------------------------------------------------------- shutdown

	hooks.dispose = async () => {
		try {
			busy = false;
			// Mark this owner as ended gracefully so a fast restart isn't mistaken
			// for a concurrent writer. Best-effort: a crash skips this.
			store.meta.endedAt = new Date().toISOString();
			store.saveMetaSync();
			// Quitting aborts any in-flight refresh (2s backstop) so exit stays prompt.
			// Buffered events are durable in events.jsonl and merged next session.
			if (activeAbort) activeAbort.abort(new Error("opencode-handoff: shutdown"));
			if (inFlight) await Promise.race([inFlight, sleep(SHUTDOWN_GRACE_MS)]);
			// Drop the event log for a clean slate if enabled (default OFF for the
			// shared store — see EVENTS_EXIT_CLEAR_LINES in store.ts).
			store.clearEventsOnShutdownIfLarge();
		} catch {
			// never throw while shutting down
		}
	};

	function sleep(ms: number): Promise<void> {
		return new Promise((r) => {
			setTimeout(r, ms).unref?.();
		});
	}

	log(`started: branch=${currentBranch} root=${store.root} events=${store.meta.nextSeq - 1} pending=${store.pendingChars}`);
	// Stores left behind by launches from inside the repo before repo-root keying.
	// stderr only — opencode gives a plugin no user-facing notification channel,
	// and `handoff status` repeats it where the user will actually look.
	{
		const orphans = orphanSubdirStores(resolveProjectRoot(directory));
		if (orphans.length > 0)
			log(`${orphans.length} older handoff store(s) keyed to a subdirectory of this repo are not being read: ${orphans.join(", ")} — this run uses the repo root; import anything worth keeping with handoff project_add, or delete those directories under ${storeHome()}`);
	}
	return hooks;
};

// opencode 1.18.x loads plugins via readV1Plugin (detect), which expects the
// default export to be a PluginModule object ({ id, server }) — NOT a bare
// function. A bare function falls through to getLegacyPlugins, which iterates
// EVERY named export and throws "Plugin export is not a function" on the first
// non-function export (here: CHAR_THRESHOLD / TURN_THRESHOLD are numbers).
// Wrapping as { id, server } takes the v1 path and skips that legacy loop;
// id is also required for path-based (source: "file") plugin specs.
export default { id: "opencode-handoff", server: plugin };
export { plugin as opencodeHandoff };
