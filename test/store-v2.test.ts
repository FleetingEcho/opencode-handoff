import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector } from "../collector";
import { HANDOFF_SECTIONS, HandoffStore, PROJECT_SECTIONS, recordPinnedNote } from "../store";

const roots: string[] = [];
const previousDir = process.env.OPENCODE_HANDOFF_DIR;

function tempStore(): HandoffStore {
	const parent = mkdtempSync(join(tmpdir(), "opencode-handoff-v2-"));
	roots.push(parent);
	process.env.OPENCODE_HANDOFF_DIR = join(parent, "stores");
	const store = new HandoffStore(join(parent, "project", "main"), parent, "main", "test");
	store.initSync();
	return store;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (previousDir === undefined) delete process.env.OPENCODE_HANDOFF_DIR;
	else process.env.OPENCODE_HANDOFF_DIR = previousDir;
});

describe("OpenCode 2.3 shared-store hardening", () => {
	test("uses the same redacted pin in project.md and events.jsonl", () => {
		const store = tempStore();
		const raw = "Never print TOKEN=supersecretvalue during deployment";
		expect(recordPinnedNote(store, raw)).toBe(true);
		expect(recordPinnedNote(store, raw)).toBe(false);
		const events = store.readEventsSince(-1).filter((event) => event.type === "pin");
		expect(events).toHaveLength(1);
		expect(events[0].note).toContain("TOKEN=[REDACTED]");
		expect(events[0].note).not.toContain("supersecretvalue");
		expect(store.readProjectDoc()).toContain("TOKEN=[REDACTED]");
		expect(store.readProjectDoc()).not.toContain("supersecretvalue");
	});

	test("preserves knowledge and pins while adding missing project sections", () => {
		const store = tempStore();
		writeFileSync(store.projectDocPath, "# Architecture\n- Keep this legacy fact\n\n# Pinned Rules\n\n- Keep this pin\n");
		store.initSync();
		expect(store.readProjectKnowledge()).toContain("Keep this legacy fact");
		expect(store.pinnedNotes()).toEqual(["- Keep this pin"]);
		for (const section of PROJECT_SECTIONS) expect(store.readProjectDoc()).toContain(`# ${section}`);
	});

	test("tolerates null, primitive, and malformed event records", () => {
		const store = tempStore();
		writeFileSync(store.eventsPath, [
			"null",
			"42",
			"[]",
			JSON.stringify({ schemaVersion: 2, seq: 7, sessionId: "old", turn: -1, timestamp: new Date().toISOString(), type: "snapshot", doc: HANDOFF_SECTIONS.map((s) => `# ${s}\n- recovered`).join("\n") }),
			"{broken",
		].join("\n") + "\n");
		expect(() => store.initSync()).not.toThrow();
		expect(store.readEventsSince(-1).map((event) => event.seq)).toEqual([7]);
		expect(store.readSnapshots()[0]?.doc).toContain("recovered");
	});

	test("yields during lock contention and then persists the append", async () => {
		const store = tempStore();
		const lockPath = join(store.root, ".write-lock");
		mkdirSync(lockPath);
		let settled = false;
		const pending = store.appendEventAsync({ sessionId: "session", turn: 0, type: "turn_end", excerpts: [{ role: "user", text: "Durable work" }] }).then((event) => {
			settled = true;
			return event;
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(settled).toBe(false);
		} finally {
			rmSync(lockPath, { recursive: true, force: true });
		}
		expect((await pending).seq).toBe(1);
		expect(store.readEventsSince(-1)).toHaveLength(1);
	});

	test("retains collected excerpts until a failed append can be retried", async () => {
		let calls = 0;
		let persisted: any;
		const fakeStore = {
			appendEventAsync: async (record: unknown) => {
				calls++;
				if (calls === 1) throw new Error("simulated lock timeout");
				persisted = record;
				return { type: "turn_end", seq: 1 };
			},
		};
		const collector = new Collector(fakeStore as never);
		collector.onUserPrompt("This must not be lost on lock timeout");
		await expect(collector.onTurnEndAsync(0, "session")).rejects.toThrow("simulated lock timeout");
		const event = await collector.onTurnEndAsync(0, "session");
		expect(event.seq).toBe(1);
		expect(calls).toBe(2);
		expect(persisted.excerpts[0].text).toBe("This must not be lost on lock timeout");
	});
});
