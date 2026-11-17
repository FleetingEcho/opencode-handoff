/**
 * opencode-handoff for OpenCode 2.3 — persistent handoff.md per project/branch,
 * shared with pi-handoff through ~/.agent/agent-handoff.
 *
 * V2 integration:
 * - session.prompt / session.context / session.compaction / experimental.idle
 * - tool execution hooks and the native `handoff` tool
 * - stateless experimental.generate.text (no side sessions or polling)
 * - per-session collectors, bounded async persistence, and explicit cleanup
 */

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { Plugin } from "@opencode/plugin";
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import { Collector } from "./collector";
import { activeGitBranches, detectBranch, resolveProjectRoot } from "./git";
import { Injector } from "./injector";
import { redact } from "./redact";
import { HandoffStore, PROJECT_KNOWLEDGE_CAP_CHARS, PROJECT_SECTIONS, listBranchDocs, migrateProjectKey, orphanSubdirStores, recordPinnedNote, storeHome, type ProjectCandidate, type ProjectSection } from "./store";
import { resolveModel, runProjectExtraction, runRefresh, type ModelRef } from "./summarizer";

const CHAR_THRESHOLD = Math.max(200, Number(process.env.OPENCODE_HANDOFF_THRESHOLD_CHARS ?? 24_000) || 24_000);
const TURN_THRESHOLD = (() => {
	const n = Math.floor(Number(process.env.OPENCODE_HANDOFF_THRESHOLD_TURNS ?? 20));
	return Number.isFinite(n) && n >= 0 ? n : 20;
})();
const REFRESH_TIMEOUT_MS = 120_000;
const SHUTDOWN_GRACE_MS = 2_000;
const PROJECT_SCAN_BRANCHES_PER_BATCH = 5;
const DEBUG = () => !!process.env.OPENCODE_HANDOFF_DEBUG;
const log = (message: string) => {
	if (DEBUG()) console.error(`[opencode-handoff] ${message}`);
};

export { CHAR_THRESHOLD, TURN_THRESHOLD };

export function shouldAutoRefresh(chars: number, turns: number): boolean {
	return (TURN_THRESHOLD > 0 && turns >= TURN_THRESHOLD) || chars >= CHAR_THRESHOLD;
}

interface SessionState {
	collector: Collector;
	injector: Injector;
	model: ModelRef | null;
	turnActive: boolean;
	assistantCaptured: boolean;
	turnStartPromptID?: string;
	finalizing?: Promise<void>;
	lastPromptID?: string;
}

interface RetryTurn {
	collector: Collector;
	sessionID: string;
	turn: number;
	outcome: "completed" | "error" | "aborted";
}

interface HandoffActionInput {
	action: "status" | "flush" | "project" | "project_refresh" | "project_propose" | "project_accept" | "project_reject" | "project_add" | "project_forget" | "pin" | "unpin" | "clear" | "pause" | "resume";
	section?: ProjectSection;
	all?: boolean;
	note?: string;
}

function textContent(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value.flatMap((part) => {
		if (part && typeof part === "object" && (part as any).type === "text" && typeof (part as any).text === "string") return [(part as any).text];
		return [];
	}).join("\n").trim();
}

function assistantTextForTurn(messages: readonly unknown[], promptID: string | undefined): string {
	if (!promptID) return "";
	let start = -1;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as any;
		if (message?.type === "user" && message.id === promptID) {
			start = index;
			break;
		}
	}
	if (start < 0) return "";
	const answers: string[] = [];
	for (const message of messages.slice(start + 1) as any[]) {
		if (message?.type !== "assistant") continue;
		const text = textContent(message.content);
		if (text) answers.push(text);
	}
	return answers.join("\n\n");
}

export async function setup(ctx: PluginContext) {
	const directory = ctx.location.directory;
	let store!: HandoffStore;
	let currentBranch = "";
	const sessions = new Map<string, SessionState>();
	let lastModel: ModelRef | null = null;
	let lastModelSource: string | null = null;
	let turnCounter = 0;
	let paused = false;

	let busy = false;
	let inFlight: Promise<unknown> | null = null;
	let errors = 0;
	let lastError: string | null = null;
	let lastRefreshOutcome: "refreshed" | "skipped" | "failed" = "skipped";
	let activeAbort: AbortController | null = null;
	const collectorWrites = new Set<Promise<unknown>>();
	/** Failed durable appends remain independent of subsequent prompts and deleted sessions. */
	const retryQueue: RetryTurn[] = [];

	function isPidAlive(pid: number): boolean {
		if (!pid || pid <= 0) return false;
		try {
			process.kill(pid, 0);
			return true;
		} catch (error: any) {
			return error?.code === "EPERM";
		}
	}

	function invalidateAll(): void {
		for (const state of sessions.values()) state.injector.invalidate();
	}

	function sessionState(sessionID: string): SessionState {
		let state = sessions.get(sessionID);
		if (!state) {
			state = { collector: new Collector(store), injector: new Injector(store), model: null, turnActive: false, assistantCaptured: false };
			sessions.set(sessionID, state);
		}
		return state;
	}

	function adoptStore(branch: string): HandoffStore {
		const projectRoot = resolveProjectRoot(directory);
		migrateProjectKey(directory, projectRoot);
		const next = HandoffStore.forCwdAndBranch(projectRoot, branch);
		next.initSync();
		store = next;
		currentBranch = branch;
		const since = next.readEventsSince(next.meta.lastRefreshedSeq);
		next.pendingChars = since.reduce((n, event) => n + (event.excerpts ?? []).reduce((m, excerpt) => m + excerpt.text.length, 0), 0);
		next.turnsSinceRefresh = since.filter((event) => event.type === "turn_end").length;
		for (const state of sessions.values()) {
			state.collector = new Collector(next);
			state.injector = new Injector(next);
			state.turnActive = false;
			state.assistantCaptured = false;
			state.turnStartPromptID = undefined;
			state.finalizing = undefined;
		}
		log(`adoptStore: branch=${branch} root=${next.root} events=${next.meta.nextSeq - 1} pending=${next.pendingChars}`);
		return next;
	}

	function claimOwnership(): void {
		store.meta.sessionId = `opencode-${process.pid}`;
		store.meta.pid = process.pid;
		store.meta.endedAt = "";
		store.saveMetaSync();
	}

	function checkConcurrentWriter(): void {
		if (!store.meta.endedAt && isPidAlive(store.meta.pid)) {
			const recent = Date.now() - Date.parse(store.meta.updatedAt || "1970-01-01") < 60_000;
			if (recent) log(`another agent updated this handoff recently (pid ${store.meta.pid}); writes are locked and summaries use revision checks`);
		}
	}

	async function maybeSwapBranch(): Promise<void> {
		const branch = detectBranch(directory, currentBranch || "default");
		if (branch === currentBranch) return;
		for (const [sid, state] of sessions) {
			if (state.turnActive && !paused) await finalizeTurn(sid, "aborted", false);
		}
		if (activeAbort) activeAbort.abort(new Error("opencode-handoff: branch switch"));
		if (inFlight) await inFlight.catch(() => {});
		store.meta.endedAt = new Date().toISOString();
		store.saveMetaSync();
		adoptStore(branch);
		claimOwnership();
		checkConcurrentWriter();
		log(`branch switch -> ${branch}`);
	}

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

	function drain(opts: { force?: boolean; anyPending?: boolean; timeoutMs?: number; signal?: AbortSignal; model?: ModelRef | null } = {}): Promise<unknown> | null {
		if (paused && !opts.force) return null;
		if (busy) {
			if (opts.force && inFlight && !opts.signal?.aborted) {
				const current = inFlight;
				return current.then(() => drain(opts));
			}
			return inFlight;
		}
		const wanted = opts.force
			? store.pendingChars > 0 || !!opts.anyPending
			: shouldAutoRefresh(store.pendingChars, store.turnsSinceRefresh);
		if (!wanted) return null;
		const model = resolveModel(opts.model ?? lastModel);
		if (!model) return null;
		const target = store;
		const ac = new AbortController();
		activeAbort = ac;
		const onAbort = () => ac.abort(opts.signal?.reason);
		if (opts.signal) {
			if (opts.signal.aborted) onAbort();
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}
		const p = runExclusive(async () => {
			let batchRemaining = false;
			do {
				try {
					const result = await runRefresh(target, ctx.experimental, model, opts.timeoutMs ?? REFRESH_TIMEOUT_MS, ac.signal);
					batchRemaining = !!result.remaining;
					if (result.modelSource) lastModelSource = result.modelSource;
					lastRefreshOutcome = result.skipped ? "skipped" : "refreshed";
					errors = 0;
					lastError = null;
				} catch (error) {
					lastRefreshOutcome = "failed";
					if (!ac.signal.aborted) {
						errors++;
						lastError = error instanceof Error ? error.message : String(error);
						log(`refresh failed: ${lastError}`);
					}
					break;
				}
			} while (!ac.signal.aborted && (shouldAutoRefresh(target.pendingChars, target.turnsSinceRefresh) || (!!opts.force && batchRemaining)));
		});
		inFlight = p.catch(() => {});
		void p.then(() => {
			if (activeAbort === ac) activeAbort = null;
			inFlight = null;
			opts.signal?.removeEventListener("abort", onAbort);
		}, () => {
			if (activeAbort === ac) activeAbort = null;
			inFlight = null;
			opts.signal?.removeEventListener("abort", onAbort);
		});
		return p;
	}

	async function flushNow(signal?: AbortSignal, model?: ModelRef | null): Promise<string> {
		await drainRetryQueue();
		const errorsBefore = errors;
		const done = drain({ force: true, anyPending: true, signal, model });
		if (!done) return "nothing to flush (no new events or no model yet)";
		await done;
		if (signal?.aborted) return "flush aborted; buffered events were kept";
		if (errors > errorsBefore || lastRefreshOutcome === "failed") return `refresh failed — buffered events were kept${lastError ? `: ${lastError}` : ""}`;
		return lastRefreshOutcome === "skipped" ? "nothing to flush (no new events)" : `handoff.md refreshed${lastModelSource ? ` via ${lastModelSource}` : ""}`;
	}

	async function clearHandoff(): Promise<void> {
		activeAbort?.abort(new Error("opencode-handoff: clear"));
		if (inFlight) await inFlight.catch(() => {});
		// An explicit clear discards the old task, including retry-only buffers
		// whose durable append failed before this operation.
		retryQueue.length = 0;
		store.appendEvent({ sessionId: store.meta.sessionId, turn: -1, type: "clear" });
		store.clearTaskState();
		invalidateAll();
		store.markRefreshed(store.meta.nextSeq - 1);
		store.saveMetaSync();
	}

	function pendingProjectText(): string {
		const pending = store.readProjectCandidates().filter((candidate) => candidate.status === "suggested");
		if (!pending.length) return "opencode-handoff project: no suggestions awaiting review";
		return [
			`opencode-handoff project — ${pending.length} suggestion(s) awaiting review:`,
			...pending.map((candidate, index) => `${index + 1}. [${candidate.id} ${candidate.action ?? "add"}/${candidate.section}] ${candidate.target ? `${candidate.target} → ` : ""}${candidate.statement}\n   evidence: ${candidate.evidence || "derived from branch handoff"}\n   branches: ${candidate.branches.join(", ") || "unspecified"}`),
			"Use project_accept or project_reject with the number, id prefix, or a unique statement substring.",
		].join("\n");
	}

	function selectProjectCandidate(selector: string): { candidate?: ProjectCandidate; error?: string } {
		const pending = store.readProjectCandidates().filter((candidate) => candidate.status === "suggested");
		const number = Number.parseInt(selector, 10);
		if (/^\d+$/.test(selector) && number >= 1 && number <= pending.length) return { candidate: pending[number - 1] };
		const needle = selector.trim().toLowerCase();
		const hits = pending.filter((candidate) => candidate.id.startsWith(needle) || candidate.statement.toLowerCase().includes(needle));
		if (hits.length === 1) return { candidate: hits[0] };
		return { error: hits.length ? `selector is ambiguous (${hits.length} matches)` : "no pending suggestion matches" };
	}

	async function refreshProjectKnowledge(includeArchived: boolean, model: ModelRef | null, signal?: AbortSignal): Promise<string> {
		if (inFlight) await inFlight.catch(() => {});
		const operation = runExclusive(async () => {
			const storedDocs = listBranchDocs(resolveProjectRoot(directory));
			const active = includeArchived ? null : activeGitBranches(directory);
			const docs = active === null ? storedDocs : storedDocs.filter((doc) => doc.branch === currentBranch || doc.branch === "default" || active.has(doc.branch));
			if (!docs.length) return "no branch handoff has durable content yet";
			const oldHashes = store.projectScanHashes();
			const nextHashes = { ...oldHashes };
			const changed = docs.filter((doc) => oldHashes[doc.branch] !== createHash("sha256").update(doc.doc).digest("hex"));
			if (!changed.length) return "all branch handoffs already scanned";
			let candidates = store.readProjectCandidates();
			const currentKnowledge = store.readProjectKnowledge().split("\n").filter((line) => line.startsWith("- "));
			const protectedPins = store.pinnedNotes();
			const considered = new Set(candidates.map((candidate) => candidate.statement));
			let added = 0;
			let invalidated = 0;
			let modelSource = "unknown model";
			for (let offset = 0; offset < changed.length; offset += PROJECT_SCAN_BRANCHES_PER_BATCH) {
				const batch = changed.slice(offset, offset + PROJECT_SCAN_BRANCHES_PER_BATCH);
				const result = await runProjectExtraction(batch, currentKnowledge, [...considered], protectedPins, ctx.experimental, model, REFRESH_TIMEOUT_MS, signal);
				modelSource = result.modelSource;
				const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
				for (const candidate of result.candidates) {
					if (candidate.action === "invalidate") {
						const prior = candidates.find((item) => item.status === "suggested" && item.statement.toLowerCase() === candidate.target?.toLowerCase());
						if (prior) {
							prior.status = "rejected";
							byId.set(prior.id, prior);
							invalidated++;
						}
						continue;
					}
					const id = createHash("sha256").update(`${candidate.action}\0${candidate.target ?? ""}\0${candidate.statement}`.toLowerCase()).digest("hex").slice(0, 16);
					if (byId.has(id)) continue;
					byId.set(id, { ...candidate, action: candidate.action as ProjectCandidate["action"], id, createdAt: new Date().toISOString(), status: "suggested" });
					considered.add(candidate.statement);
					added++;
				}
				candidates = [...byId.values()];
				store.saveProjectCandidates(candidates);
				for (const doc of batch) nextHashes[doc.branch] = createHash("sha256").update(doc.doc).digest("hex");
				store.saveProjectScanHashes(nextHashes);
			}
			const archived = storedDocs.length - docs.length;
			return `scanned ${changed.length} changed handoff(s) via ${modelSource}; ${added} new suggestion(s)${invalidated ? `, ${invalidated} withdrawn` : ""}${archived ? `; ${archived} archived/deleted branch store(s) skipped` : ""}`;
		});
		inFlight = operation.catch(() => {});
		try {
			const result = await operation;
			return result ?? "another handoff operation is still running";
		} finally {
			inFlight = null;
		}
	}

	async function drainRetryQueue(): Promise<void> {
		while (retryQueue.length > 0) {
			const next = retryQueue[0];
			try {
				const pending = next.collector.onTurnEndAsync(next.turn, next.sessionID, next.outcome);
				collectorWrites.add(pending);
				try {
					await pending;
				} finally {
					collectorWrites.delete(pending);
				}
				retryQueue.shift();
			} catch (error) {
				log(`retry could not persist ${next.sessionID} turn: ${error instanceof Error ? error.message : error}`);
				break;
			}
		}
	}

	async function finalizeTurn(sessionID: string, outcome: "completed" | "error" | "aborted", scheduleRefresh = true): Promise<void> {
		const state = sessions.get(sessionID);
		if (!state?.turnActive || paused) return;
		if (state.finalizing) return state.finalizing;
		const operation = (async () => {
			if (!state.assistantCaptured) {
				try {
					const messages = await ctx.session.context({ sessionID });
					const text = assistantTextForTurn(messages, state.turnStartPromptID);
					if (text) {
						state.collector.onAssistantText(text);
						state.assistantCaptured = true;
					}
				} catch {
					// User prompts and tool records remain useful without assistant text.
				}
			}
			const turn = turnCounter++;
			try {
				const pending = state.collector.onTurnEndAsync(turn, sessionID, outcome);
				collectorWrites.add(pending);
				try {
					await pending;
				} finally {
					collectorWrites.delete(pending);
				}
				state.turnActive = false;
				state.assistantCaptured = false;
				state.turnStartPromptID = undefined;
				await drainRetryQueue();
				if (scheduleRefresh) drain({ model: state.model ?? lastModel })?.catch(() => {});
			} catch (error) {
				// Detach the failed record from the next admitted prompt. It now has
				// its own retry lifecycle and no dependence on this session remaining open.
				retryQueue.push({ collector: state.collector, sessionID, turn, outcome });
				state.collector = new Collector(store);
				state.turnActive = false;
				state.assistantCaptured = false;
				state.turnStartPromptID = undefined;
				log(`could not persist ${sessionID} turn: ${error instanceof Error ? error.message : error}`);
			}
		})();
		state.finalizing = operation;
		try {
			await operation;
		} finally {
			if (state.finalizing === operation) state.finalizing = undefined;
		}
	}

	adoptStore(detectBranch(directory));
	checkConcurrentWriter();
	claimOwnership();

	await ctx.session.hook("prompt", async (event) => {
		try {
			await maybeSwapBranch();
			if (paused) return;
			const state = sessionState(event.sessionID);
			if (state.lastPromptID === event.messageID) return;
			if (state.finalizing) await state.finalizing;
			state.lastPromptID = event.messageID;
			if (!state.turnActive) state.turnStartPromptID = event.messageID;
			state.turnActive = true;
			const text = event.prompt.text.trim();
			if (text) state.collector.onUserPrompt(text);
		} catch (error) {
			log(String(error));
		}
	});

	await ctx.session.hook("context", (event) => {
		try {
			const state = sessionState(event.sessionID);
			state.model = { providerID: event.model.providerID, modelID: event.model.id };
			lastModel = state.model;
			const addendum = state.injector.buildSystemAddendum();
			if (addendum) event.system.push({ type: "text", text: addendum } as never);
		} catch (error) {
			log(String(error));
		}
	});

	await ctx.session.hook("compaction", (event) => {
		try {
			const state = sessionState(event.sessionID);
			const addendum = state.injector.buildSystemAddendum();
			if (addendum) event.system.push({ type: "text", text: addendum } as never);
		} catch (error) {
			log(String(error));
		}
	});

	await ctx.session.hook("experimental.idle", async (event) => {
		if (event.background.length > 0 || paused) return;
		await finalizeTurn(event.sessionID, "completed");
	});

	await ctx.tool.hook("execute.after", (event) => {
		try {
			if (paused || !sessions.get(event.sessionID)?.turnActive) return;
			const state = sessionState(event.sessionID);
			if (event.status === "completed") {
				state.collector.onToolResult(event.tool, event.input, textContent(event.result.content), false);
			} else {
				state.collector.onToolResult(event.tool, event.input, event.error.message, true);
			}
		} catch (error) {
			log(String(error));
		}
	});

	await ctx.tool.transform((editor) => {
		editor.add({
			name: "handoff",
			description:
				"Inspect and curate persistent branch task state and project-wide knowledge. " +
				"Actions: status, flush, project (review pending), project_refresh, project_propose, project_accept, project_reject, project_add, project_forget, pin, unpin, clear, pause, resume. " +
				"Use project_propose for reusable architecture, conventions, workflows, durable decisions and pitfalls; user review is required. " +
				"Use pin for hard standing rules and explicit user preferences that automated summaries must never rewrite. " +
				"Do not pin current progress, branch-specific state, duplicated documentation, or secrets. " +
				"Only use pause/resume when the user explicitly asks to stop or restart recording; existing documents remain injected while paused.",
			input: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["status", "flush", "project", "project_refresh", "project_propose", "project_accept", "project_reject", "project_add", "project_forget", "pin", "unpin", "clear", "pause", "resume"] },
					section: { type: "string", enum: PROJECT_SECTIONS, description: "project.md section; defaults to Conventions" },
					all: { type: "boolean", description: "For project_refresh: include archived/deleted branch stores" },
					note: { type: "string", description: "Fact, pin, substring, or candidate selector required by the selected action" },
				},
				required: ["action"],
				additionalProperties: false,
			},
			execute: async (input, toolContext) => {
				const args = input as HandoffActionInput;
				const txt = (content: string) => ({ content });
				const sessionModel = sessions.get(toolContext.sessionID)?.model ?? lastModel;
				switch (args.action) {
					case "status": {
						const kb = (n: number) => n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}k`;
						let size = 0;
						try { size = statSync(store.handoffPath).size; } catch { /* best effort */ }
						const project = store.parseProjectDoc(store.readProjectDoc());
						return txt([
							`opencode-handoff — store: ${store.root}`,
							`  OpenCode: ${ctx.app.version} (V2 plugin)`,
							`  branch: ${currentBranch}`,
							`  project: ${store.meta.projectPath || directory}`,
							`  sessions tracked: ${sessions.size}; recording: ${paused ? "paused (injection remains active)" : "yes"}; queue: ${busy ? "running" : "idle"}`,
							`  events: ${store.meta.eventLineCount}/1000 lines · latest seq ${store.meta.nextSeq - 1} · pending ${kb(store.pendingChars)} · ${store.turnsSinceRefresh} turns (fold ≥${TURN_THRESHOLD} turns or ≥${kb(CHAR_THRESHOLD)} chars)`,
							`  handoff.md: ${kb(size)} (refreshed at seq ${store.meta.lastRefreshedSeq})`,
							`  pinned: ${project.pins.length} project-level note(s) in ${store.projectDocPath}`,
							`  project knowledge: ${project.knowledge.split("\n").filter((line) => line.startsWith("- ")).length} fact(s) · ${store.suggestedProjectCandidateCount()} suggestion(s)`,
							...project.pins.map((pin) => `    ${pin}`),
							`  summarizer: ${store.meta.summarizerUsage.calls} calls${lastModelSource ? `, last via ${lastModelSource}` : ""}${lastError ? `; last error: ${lastError}` : ""}`,
						].join("\n"));
					}
					case "flush":
						return txt(`opencode-handoff: ${await flushNow(toolContext.signal, sessionModel)}`);
					case "project":
						return txt(pendingProjectText());
					case "project_refresh":
						return txt(`opencode-handoff project: ${await refreshProjectKnowledge(!!args.all, sessionModel, toolContext.signal)}`);
					case "project_propose": {
						const statement = args.note ? redact(args.note.replace(/\s+/g, " ").trim()).slice(0, 240).trim() : "";
						if (!statement) return txt("opencode-handoff: project_propose requires note");
						const id = createHash("sha256").update(statement.toLowerCase()).digest("hex").slice(0, 16);
						const candidates = store.readProjectCandidates();
						if (candidates.some((candidate) => candidate.id === id) || store.readProjectKnowledge().toLowerCase().includes(statement.toLowerCase())) return txt("opencode-handoff: project knowledge already recorded or proposed");
						candidates.push({ id, section: args.section ?? "Conventions", statement, evidence: "Proposed by the active agent from current work; awaiting user review.", branches: [currentBranch || "default"], createdAt: new Date().toISOString(), status: "suggested", action: "add" });
						store.saveProjectCandidates(candidates);
						return txt(`Queued project knowledge ${id} for user review.`);
					}
					case "project_accept":
					case "project_reject": {
						if (!args.note?.trim()) return txt(`opencode-handoff: ${args.action} requires a candidate number, id, or unique substring`);
						const selected = selectProjectCandidate(args.note);
						if (!selected.candidate) return txt(`opencode-handoff project: ${selected.error}`);
						const candidates = store.readProjectCandidates();
						const candidate = candidates.find((item) => item.id === selected.candidate!.id)!;
						if (args.action === "project_reject") candidate.status = "rejected";
						else {
							const applied = store.applyProjectCandidate(candidate);
							candidate.status = applied.applied ? "accepted" : "rejected";
							if (!applied.applied) {
								store.saveProjectCandidates(candidates);
								return txt(`opencode-handoff project: could not apply — ${applied.reason}`);
							}
						}
						store.saveProjectCandidates(candidates);
						if (args.action === "project_accept") invalidateAll();
						return txt(`opencode-handoff project: ${args.action === "project_accept" ? "applied" : "rejected"} ${candidate.id}`);
					}
					case "project_add": {
						if (!args.note?.trim()) return txt("opencode-handoff: project_add requires note");
						if (store.appendProjectKnowledge(args.section ?? "Conventions", args.note)) {
							invalidateAll();
							return txt("opencode-handoff project: added");
						}
						return txt(store.readProjectKnowledge().length >= PROJECT_KNOWLEDGE_CAP_CHARS ? "opencode-handoff project: knowledge is at its 16k limit" : "opencode-handoff project: already present");
					}
					case "project_forget": {
						if (!args.note?.trim()) return txt("opencode-handoff: project_forget requires a unique substring");
						const result = store.removeProjectKnowledge(args.note);
						if (result.removed) {
							invalidateAll();
							return txt(`opencode-handoff project: removed ${result.removed}`);
						}
						return txt(result.candidates.length > 1 ? `opencode-handoff project: ambiguous — nothing removed:\n${result.candidates.join("\n")}` : "opencode-handoff project: no matching knowledge");
					}
					case "pin": {
						if (!args.note) return txt("opencode-handoff: action=pin requires a 'note'");
						if (!recordPinnedNote(store, args.note)) return txt(`opencode-handoff: already pinned — no change. Current pins:\n${store.pinnedNotes().join("\n") || "(none)"}`);
						invalidateAll();
						return txt(`Pinned to ${store.projectDocPath} — shared with other agents and injected from the next request.`);
					}
					case "unpin": {
						if (!args.note) return txt("opencode-handoff: action=unpin requires a note substring");
						const { removed, candidates } = store.removePinned(args.note);
						if (removed) {
							invalidateAll();
							return txt(`Unpinned ${removed}`);
						}
						return txt(candidates.length > 1
							? `"${args.note}" matches ${candidates.length} pins — nothing removed. Be more specific:\n${candidates.join("\n")}`
							: `No pin matches "${args.note}". Current pins:\n${store.pinnedNotes().join("\n") || "(none)"}`);
					}
					case "clear":
						await clearHandoff();
						return txt("opencode-handoff: clear. Fresh handoff.md ready; project knowledge and pins are unaffected.");
					case "pause": {
						if (paused) return txt("opencode-handoff: already paused");
						for (const [sid, state] of sessions) if (state.turnActive) await finalizeTurn(sid, "aborted", false);
						paused = true;
						activeAbort?.abort(new Error("opencode-handoff: paused"));
						return txt("opencode-handoff: paused. Existing documents remain injected and pre-pause events were preserved.");
					}
					case "resume":
						if (!paused) return txt("opencode-handoff: already recording");
						paused = false;
						return txt("opencode-handoff: recording again — nothing from the paused stretch was written.");
				}
			},
		});
	});

	const eventController = new AbortController();
	const eventLoop = (async () => {
		try {
			for await (const event of ctx.event.subscribe({
				types: ["session.execution.failed", "session.execution.interrupted", "session.compaction.ended", "session.deleted"],
				signal: eventController.signal,
			})) {
				if (event.location?.directory && event.location.directory !== directory) continue;
				try {
					if (event.type === "session.deleted") {
						await finalizeTurn(event.data.sessionID, "aborted", false);
						sessions.delete(event.data.sessionID);
						continue;
					}
					if (event.type === "session.compaction.ended") {
						const state = sessions.get(event.data.sessionID);
						if (paused) {
							state?.injector.invalidate();
							continue;
						}
						const pending = store.appendEventAsync({ sessionId: event.data.sessionID, turn: -1, type: "compact" });
						collectorWrites.add(pending);
						try {
							await pending;
						} finally {
							collectorWrites.delete(pending);
						}
						const refreshed = drain({ force: true, model: state?.model ?? lastModel });
						if (refreshed) void refreshed.then(() => state?.injector.invalidate(), () => state?.injector.invalidate());
						else state?.injector.invalidate();
						continue;
					}
					await finalizeTurn(event.data.sessionID, event.type === "session.execution.failed" ? "error" : "aborted");
				} catch (error) {
					log(`event handler failed (${event.type}): ${error instanceof Error ? error.message : error}`);
				}			}
		} catch (error) {
			if (!eventController.signal.aborted) log(`event subscription failed: ${error}`);
		}
	})();

	return async () => {
		for (const [sid, state] of sessions) {
			if (state.turnActive) await finalizeTurn(sid, "aborted", false);
		}
		await drainRetryQueue();
		eventController.abort();
		await Promise.allSettled([...collectorWrites]);
		await eventLoop;
		activeAbort?.abort(new Error("opencode-handoff: shutdown"));
		if (inFlight) await Promise.race([inFlight, sleep(SHUTDOWN_GRACE_MS)]);
		store.meta.endedAt = new Date().toISOString();
		store.saveMetaSync();
		store.clearEventsOnShutdownIfLarge();
		sessions.clear();
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms).unref?.();
	});
}

export default Plugin.define({ id: "opencode-handoff", setup });
export { setup as opencodeHandoff };
