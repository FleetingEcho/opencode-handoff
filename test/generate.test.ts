import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDOFF_SECTIONS, HandoffStore } from "../store";
import { runRefresh } from "../summarizer";

const roots: string[] = [];
const previousDir = process.env.OPENCODE_HANDOFF_DIR;

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (previousDir === undefined) delete process.env.OPENCODE_HANDOFF_DIR;
	else process.env.OPENCODE_HANDOFF_DIR = previousDir;
});

test("refresh uses stateless generation without sessions, tools, or polling", async () => {
	const parent = mkdtempSync(join(tmpdir(), "opencode-handoff-generate-"));
	roots.push(parent);
	process.env.OPENCODE_HANDOFF_DIR = join(parent, "stores");
	const store = new HandoffStore(join(parent, "project", "main"), parent, "main", "test");
	store.initSync();
	store.appendEvent({
		sessionId: "primary-session",
		turn: 0,
		type: "turn_end",
		excerpts: [{ role: "user", text: "Finish the V2 migration and retain context" }],
		changedFiles: ["index.ts"],
	});

	const document = HANDOFF_SECTIONS.map((section) => `# ${section}\n- updated`).join("\n\n");
	let prompt = "";
	let model: unknown;
	let options: unknown;
	let calls = 0;
	const experimental = {
		generate: {
			text: async (input: { prompt: string; model: unknown }, requestOptions: unknown) => {
				calls++;
				prompt = input.prompt;
				model = input.model;
				options = requestOptions;
				return { text: `<document>\n${document}\n</document>` };
			},
		},
	};

	const result = await runRefresh(store, experimental as never, { providerID: "test-provider", modelID: "small-model" }, 5_000);
	expect(calls).toBe(1);
	expect(model).toEqual({ providerID: "test-provider", id: "small-model" });
	expect(prompt).toContain("You maintain the handoff document");
	expect(prompt).toContain("Finish the V2 migration");
	expect((options as { signal: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
	expect(result.remaining).toBe(false);
	expect(store.readHandoff()).toContain("# Next Steps\n- updated");
	expect(store.meta.lastRefreshedSeq).toBe(1);
});

test("a clear rejects stale generation even when the skeleton is unchanged", async () => {
	const parent = mkdtempSync(join(tmpdir(), "opencode-handoff-clear-"));
	roots.push(parent);
	process.env.OPENCODE_HANDOFF_DIR = join(parent, "stores");
	const store = new HandoffStore(join(parent, "project", "main"), parent, "main", "test");
	store.initSync();
	store.appendEvent({ sessionId: "session", turn: 0, type: "turn_end", excerpts: [{ role: "user", text: "Old goal must not be resurrected after clear" }] });

	let release!: (value: { text: string }) => void;
	const pendingResponse = new Promise<{ text: string }>((resolve) => { release = resolve; });
	const staleDocument = HANDOFF_SECTIONS.map((section) => `# ${section}\n- stale`).join("\n\n");
	const ctx = { generate: { text: async () => pendingResponse } };
	const refreshing = runRefresh(store, ctx as never, { providerID: "test", modelID: "model" }, 5_000);
	await new Promise((resolve) => setTimeout(resolve, 0));

	store.appendEvent({ sessionId: "session", turn: -1, type: "clear" });
	store.clearTaskState();
	store.markRefreshed(store.meta.nextSeq - 1);
	release({ text: `<document>\n${staleDocument}\n</document>` });

	await expect(refreshing).rejects.toThrow("cleared during refresh");
	expect(HandoffStore.hasRealContent(store.readHandoff())).toBe(false);
	expect(store.readHandoff()).not.toContain("stale");
});
