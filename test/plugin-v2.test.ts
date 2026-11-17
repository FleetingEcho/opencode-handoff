import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDOFF_SECTIONS, HandoffStore } from "../store";
import { setup } from "../index";

type Hook = (event: any) => unknown;

const roots: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
const previousDir = process.env.OPENCODE_HANDOFF_DIR;
let directory = "";

function mockContext(directory: string, generateText?: () => Promise<{ text: string }>) {
	const hooks = new Map<string, Hook>();
	const tools = new Map<string, any>();
	const transcripts = new Map<string, unknown[]>();
	const eventQueue: any[] = [];
	let eventWake: (() => void) | undefined;
	const publish = (event: unknown) => {
		eventQueue.push(event);
		const wake = eventWake;
		eventWake = undefined;
		wake?.();
	};
	const context = {
		app: { name: "opencode", version: "2.3.0", channel: "test" },
		location: { directory },
		options: {},
		experimental: {
			generate: {
				text: generateText ?? (async () => { throw new Error("generation was not expected in this lifecycle test"); }),
			},
		},
		session: {
			context: async ({ sessionID }: { sessionID: string }) => transcripts.get(sessionID) ?? [],
			hook: async (name: string, callback: Hook) => {
				hooks.set(name, callback);
				return { dispose: async () => {} };
			},
		},
		tool: {
			hook: async (name: string, callback: Hook) => {
				hooks.set(`tool.${name}`, callback);
				return { dispose: async () => {} };
			},
			transform: async (edit: (editor: any) => void) => {
				edit({
					add: (definition: any) => tools.set(definition.name, definition),
					namespace: () => {},
					list: () => [...tools.values()],
					get: (id: string) => tools.get(id),
					update: () => {},
					remove: (id: string) => tools.delete(id),
				});
				return { dispose: async () => {} };
			},
		},
		event: {
			subscribe: ({ signal }: { signal?: AbortSignal }) => (async function* () {
				let index = 0;
				while (!signal?.aborted) {
					if (index < eventQueue.length) {
						yield eventQueue[index++];
						continue;
					}
					await new Promise<void>((resolve) => {
						eventWake = resolve;
						signal?.addEventListener("abort", resolve, { once: true });
					});
				}
			})(),
		},
	};
	return { context, hooks, tools, transcripts, publish };
}

beforeEach(() => {
	const parent = mkdtempSync(join(tmpdir(), "opencode-handoff-plugin-v2-"));
	roots.push(parent);
	directory = join(parent, "work");
	mkdirSync(directory);
	process.env.OPENCODE_HANDOFF_DIR = join(parent, "stores");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (previousDir === undefined) delete process.env.OPENCODE_HANDOFF_DIR;
	else process.env.OPENCODE_HANDOFF_DIR = previousDir;
});

async function start(generateText?: () => Promise<{ text: string }>): Promise<{ hooks: Map<string, Hook>; tools: Map<string, any>; store: HandoffStore; transcripts: Map<string, unknown[]>; publish: (event: unknown) => void }> {
	const { context, hooks, tools, transcripts, publish } = mockContext(directory, generateText);
	const cleanup = await setup(context as never);
	if (cleanup) cleanups.push(cleanup);
	return { hooks, tools, transcripts, publish, store: HandoffStore.forCwdAndBranch(directory, "default") };
}

test("V2 setup registers tools and isolates interleaved session collection", async () => {
	const { hooks, tools, store, transcripts } = await start();
	const prompt = hooks.get("prompt")!;
	const idle = hooks.get("experimental.idle")!;
	const toolAfter = hooks.get("tool.execute.after")!;

	await prompt({ sessionID: "session-a", messageID: "a1", prompt: { text: "Task only for session A" } });
	await prompt({ sessionID: "session-b", messageID: "b1", prompt: { text: "Task only for session B" } });
	transcripts.set("session-a", [
		{ id: "a1", type: "user" },
		{ type: "assistant", content: [{ type: "text", text: "First explanation A" }] },
		{ type: "assistant", content: [{ type: "text", text: "Latest answer A" }] },
	]);
	transcripts.set("session-b", [{ id: "b1", type: "user" }, { type: "assistant", content: [{ type: "text", text: "Latest answer B" }] }]);
	await toolAfter({
		sessionID: "session-a",
		tool: "write",
		input: { path: "src/a.ts" },
		status: "completed",
		result: { content: [{ type: "text", text: "wrote A" }] },
	});
	await idle({ sessionID: "session-a", background: [] });
	await idle({ sessionID: "session-b", background: [] });

	store.initSync();
	const events = store.readEventsSince(-1).filter((event) => event.type === "turn_end");
	expect(events).toHaveLength(2);
	const a = events.find((event) => event.sessionId === "session-a")!;
	const b = events.find((event) => event.sessionId === "session-b")!;
	expect(a.excerpts?.some((item) => item.text.includes("Task only for session A"))).toBe(true);
	expect(a.excerpts?.some((item) => item.text.includes("Task only for session B"))).toBe(false);
	expect(a.excerpts?.some((item) => item.text.includes("First explanation A"))).toBe(true);
	expect(a.excerpts?.some((item) => item.text.includes("Latest answer A"))).toBe(true);
	expect(b.excerpts?.some((item) => item.text.includes("Latest answer B"))).toBe(true);
	expect(b.excerpts?.some((item) => item.text.includes("Task only for session A"))).toBe(false);
	expect(a.changedFiles).toContain("src/a.ts");

	expect(tools.has("handoff")).toBe(true);
	const status = await tools.get("handoff").execute({ action: "status" }, { sessionID: "session-a", signal: new AbortController().signal });
	expect(status.content).toContain("OpenCode: 2.3.0 (V2 plugin)");

	const document = HANDOFF_SECTIONS.map((section) => `# ${section}\n${section === "Current Goal" ? "- Verify the injected document" : ""}`).join("\n");
	store.writeHandoff(document, { snapshot: false });
	const system: unknown[] = [];
	await hooks.get("context")!({ sessionID: "session-a", model: { providerID: "test", id: "model" }, system, messages: [], tools: {}, options: {} });
	expect(system).toHaveLength(1);
	expect((system[0] as any).text).toContain("Verify the injected document");
});

test("turn finalization never copies an older answer into a failing turn", async () => {
	const { hooks, store, transcripts, publish } = await start();
	await hooks.get("prompt")!({ sessionID: "boundary", messageID: "turn-a", prompt: { text: "Task A" } });
	transcripts.set("boundary", [{ id: "turn-a", type: "user" }, { type: "assistant", content: [{ type: "text", text: "Answer A" }] }]);
	await hooks.get("experimental.idle")!({ sessionID: "boundary", background: [] });

	await hooks.get("prompt")!({ sessionID: "boundary", messageID: "turn-b", prompt: { text: "Task B" } });
	transcripts.set("boundary", [
		{ id: "turn-a", type: "user" },
		{ type: "assistant", content: [{ type: "text", text: "Answer A" }] },
		{ id: "turn-b", type: "user" },
	]);
	publish({ type: "session.execution.failed", data: { sessionID: "boundary" } });
	await new Promise((resolve) => setTimeout(resolve, 20));

	store.initSync();
	const events = store.readEventsSince(-1).filter((event) => event.type === "turn_end");
	expect(events).toHaveLength(2);
	expect(events[0].excerpts?.some((item) => item.text.includes("Answer A"))).toBe(true);
	expect(events[1].excerpts?.some((item) => item.text.includes("Task B"))).toBe(true);
	expect(events[1].excerpts?.some((item) => item.text.includes("Answer A"))).toBe(false);
});

test("failed appends survive later prompts and session deletion without losing boundaries", async () => {
	const { hooks, tools, store, transcripts, publish } = await start();
	const prompt = hooks.get("prompt")!;
	const idle = hooks.get("experimental.idle")!;
	const failAppend = () => { rmSync(store.eventsPath, { recursive: true, force: true }); mkdirSync(store.eventsPath); };
	const restoreAppend = () => { rmSync(store.eventsPath, { recursive: true, force: true }); writeFileSync(store.eventsPath, ""); };

	await prompt({ sessionID: "retry-delete", messageID: "failed-a", prompt: { text: "Task A survives delete" } });
	transcripts.set("retry-delete", [{ id: "failed-a", type: "user" }, { type: "assistant", content: [{ type: "text", text: "Answer A" }] }]);
	failAppend();
	await idle({ sessionID: "retry-delete", background: [] });

	await prompt({ sessionID: "retry-delete", messageID: "failed-b", prompt: { text: "Task B survives delete" } });
	transcripts.set("retry-delete", [
		{ id: "failed-a", type: "user" },
		{ type: "assistant", content: [{ type: "text", text: "Answer A" }] },
		{ id: "failed-b", type: "user" },
	]);
	failAppend();
	await idle({ sessionID: "retry-delete", background: [] });
	publish({ type: "session.deleted", data: { sessionID: "retry-delete" } });
	await new Promise((resolve) => setTimeout(resolve, 20));
	restoreAppend();

	await tools.get("handoff").execute({ action: "flush" }, { sessionID: "retry-delete", signal: new AbortController().signal });
	store.initSync();
	const events = store.readEventsSince(-1).filter((event) => event.type === "turn_end");
	expect(events).toHaveLength(2);
	expect(events[0].excerpts?.some((item) => item.text.includes("Task A survives delete"))).toBe(true);
	expect(events[1].excerpts?.some((item) => item.text.includes("Task B survives delete"))).toBe(true);
	expect(events[1].excerpts?.some((item) => item.text.includes("Answer A"))).toBe(false);
});

test("one compaction append failure does not stop later event collection", async () => {
	const { hooks, store, publish } = await start();
	await hooks.get("prompt")!({ sessionID: "compaction-session", messageID: "c1", prompt: { text: "Before failed compaction" } });
	await hooks.get("experimental.idle")!({ sessionID: "compaction-session", background: [] });
	rmSync(store.eventsPath);
	mkdirSync(store.eventsPath);
	publish({ type: "session.compaction.ended", data: { sessionID: "compaction-session" } });
	await new Promise((resolve) => setTimeout(resolve, 30));

	rmSync(store.eventsPath, { recursive: true });
	writeFileSync(store.eventsPath, "");
	await hooks.get("prompt")!({ sessionID: "compaction-session", messageID: "c2", prompt: { text: "After failed compaction" } });
	publish({ type: "session.execution.failed", data: { sessionID: "compaction-session" } });

	for (let attempt = 0; attempt < 50; attempt++) {
		if (store.readEventsSince(-1).some((event) => event.sessionId === "compaction-session" && event.type === "turn_end" && event.excerpts?.some((item) => item.text.includes("After failed compaction")))) break;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	expect(store.readEventsSince(-1).some((event) => event.sessionId === "compaction-session" && event.excerpts?.some((item) => item.text.includes("After failed compaction")))).toBe(true);
});

test("cleanup finalizes an active turn even if idle never arrives", async () => {
	const { hooks, store, transcripts } = await start();
	await hooks.get("prompt")!({ sessionID: "early-shutdown", messageID: "e1", prompt: { text: "Final prompt before shutdown" } });
	transcripts.set("early-shutdown", [{ id: "e1", type: "user" }, { type: "assistant", content: [{ type: "text", text: "Response captured without idle" }] }]);
	await cleanups.pop()!();

	store.initSync();
	const events = store.readEventsSince(-1).filter((event) => event.sessionId === "early-shutdown");
	expect(events).toHaveLength(1);
	expect(events[0].excerpts?.some((item) => item.text.includes("Final prompt before shutdown"))).toBe(true);
	expect(events[0].excerpts?.some((item) => item.text.includes("Response captured without idle"))).toBe(true);
});

test("a forced flush processes turns that arrived during an automatic refresh", async () => {
	const releases: Array<(value: { text: string }) => void> = [];
	let calls = 0;
	const generateText = () => {
		calls++;
		return new Promise<{ text: string }>((resolve) => releases.push(resolve));
	};
	const { hooks, tools, store } = await start(generateText);
	const prompt = hooks.get("prompt")!;
	const idle = hooks.get("experimental.idle")!;
	await hooks.get("context")!({ sessionID: "flush-session", model: { providerID: "test", id: "model" }, system: [], messages: [], tools: {}, options: {} });

	for (let index = 0; index < 21; index++) {
		await prompt({ sessionID: "flush-session", messageID: `m${index}`, prompt: { text: `Turn ${index} with enough durable work` } });
		await idle({ sessionID: "flush-session", background: [] });
		if (index === 19) {
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(calls).toBe(1);
		}
	}
	const flushing = tools.get("handoff").execute({ action: "flush" }, { sessionID: "flush-session", signal: new AbortController().signal });
	await new Promise((resolve) => setTimeout(resolve, 20));
	const doc = HANDOFF_SECTIONS.map((section) => `# ${section}\n- refreshed`).join("\n\n");
	releases[0]({ text: `<document>\n${doc}\n</document>` });

	for (let attempt = 0; attempt < 50 && calls < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
	expect(calls).toBe(2);
	releases[1]({ text: `<document>\n${doc}\n</document>` });
	expect((await flushing).content).toContain("handoff.md refreshed");
	store.initSync();
	expect(store.meta.lastRefreshedSeq).toBe(21);
});

test("a flush queued behind project extraction runs instead of reporting no work", async () => {
	const releases: Array<(value: { text: string }) => void> = [];
	let calls = 0;
	const generateText = () => {
		calls++;
		return new Promise<{ text: string }>((resolve) => releases.push(resolve));
	};
	const { hooks, tools, store } = await start(generateText);
	await hooks.get("context")!({ sessionID: "project-session", model: { providerID: "test", id: "model" }, system: [], messages: [], tools: {}, options: {} });
	await hooks.get("prompt")!({ sessionID: "project-session", messageID: "p1", prompt: { text: "Pending work before project extraction" } });
	await hooks.get("experimental.idle")!({ sessionID: "project-session", background: [] });
	store.writeHandoff(HANDOFF_SECTIONS.map((section) => `# ${section}\n${section === "Decisions" ? "- Durable shared architectural fact" : ""}`).join("\n"), { snapshot: false });

	const extracting = tools.get("handoff").execute({ action: "project_refresh" }, { sessionID: "project-session", signal: new AbortController().signal });
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(calls).toBe(1);
	const flushing = tools.get("handoff").execute({ action: "flush" }, { sessionID: "project-session", signal: new AbortController().signal });
	releases[0]({ text: JSON.stringify([{ action: "add", section: "Conventions", statement: "A durable shared project convention", target: "", evidence: "Long-lived architecture in current handoff", branches: ["default"] }]) });
	await extracting;

	for (let attempt = 0; attempt < 50 && calls < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
	expect(calls).toBe(2);
	const doc = HANDOFF_SECTIONS.map((section) => `# ${section}\n- refreshed`).join("\n\n");
	releases[1]({ text: `<document>\n${doc}\n</document>` });
	expect((await flushing).content).toContain("handoff.md refreshed");
});

test("cleanup drains collector writes waiting on the file lock", async () => {
	const { hooks, store } = await start();
	store.initSync();
	const lockPath = join(store.root, ".write-lock");
	await hooks.get("prompt")!({ sessionID: "shutdown-session", messageID: "s1", prompt: { text: "Preserve on shutdown" } });
	mkdirSync(lockPath);

	let idleSettled = false;
	const idle = Promise.resolve(hooks.get("experimental.idle")!({ sessionID: "shutdown-session", background: [] })).then(() => { idleSettled = true; });
	await new Promise((resolve) => setTimeout(resolve, 40));
	expect(idleSettled).toBe(false);

	const cleanup = cleanups.pop()!;
	let cleanupSettled = false;
	const stopping = Promise.resolve(cleanup()).then(() => { cleanupSettled = true; });
	await new Promise((resolve) => setTimeout(resolve, 40));
	expect(cleanupSettled).toBe(false);

	rmSync(lockPath, { recursive: true, force: true });
	await Promise.all([idle, stopping]);
	store.initSync();
	expect(store.readEventsSince(-1).filter((event) => event.sessionId === "shutdown-session")).toHaveLength(1);
});
