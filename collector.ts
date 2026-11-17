/**
 * Collector — turns opencode plugin events into redacted, bounded turn_end
 * records in the shared events.jsonl.
 *
 * Performs NO semantic judgment: decisions/progress extraction is the
 * refresher's job. Everything the collector does is deterministic.
 *
 * OpenCode 2.3 sources (wired in index.ts):
 *   session.hook("prompt")          → one session's user input
 *   session.context                → assistant steps bounded by the prompt ID
 *   tool.hook("execute.after")      → tool details for that session
 *   experimental.idle/failure      → preserve the completed or incomplete turn
 *
 * Stateless background generation creates no sessions or collection events.
 */

import { redact } from "./redact";
import type { HandoffEvent, HandoffStore } from "./store";

const USER_EXCERPT_MAX = 2_000;
const ASSISTANT_EXCERPT_MAX = 2_000;
const TOOL_EXCERPT_MAX = 500;
const TOOL_ARGS_DIGEST_MAX = 160;
const TURN_EXCERPTS_MAX = 12_000;
const CHANGED_FILES_MAX = 200;

type Excerpt = NonNullable<HandoffEvent["excerpts"]>[number];

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return text.slice(0, max) + `… [+${text.length - max} chars]`;
}

/** Best-effort one-line digest of a tool's arguments. */
function argsDigest(args: unknown): string {
	if (args == null) return "";
	let s: string;
	try {
		s = typeof args === "string" ? args : JSON.stringify(args);
	} catch {
		return "(unserializable args)";
	}
	s = redact(s);
	// Pull out a path/file/command if present, else truncate the whole.
	const m = s.match(/"?(?:path|file|command|pattern|query|url)"?\s*[:=]\s*"([^"]+)"/i);
	if (m) return truncate(m[1], TOOL_ARGS_DIGEST_MAX);
	return truncate(s, TOOL_ARGS_DIGEST_MAX);
}

interface TurnRecord {
	record: Omit<HandoffEvent, "seq" | "schemaVersion" | "timestamp">;
	users: number;
	assistants: number;
	tools: number;
	files: string[];
}

export class Collector {
	private pendingUser: string[] = [];
	private assistantTexts: string[] = [];
	private toolExcerpts: Excerpt[] = [];
	private turnChangedFiles = new Set<string>();

	constructor(private store: HandoffStore) {}

	/** chat.message: buffer the user's prompt for the next turn_end. */
	onUserPrompt(text: string): void {
		const t = redact(text.trim());
		if (t) this.pendingUser.push(truncate(t, USER_EXCERPT_MAX));
	}

	/** message.updated (assistant, completed): buffer assistant text for the next turn_end. */
	onAssistantText(text: string): void {
		const t = redact(text.trim());
		if (t) this.assistantTexts.push(truncate(t, ASSISTANT_EXCERPT_MAX));
	}

	/** tool.execute.after: record one tool call (name + args digest + output). */
	onToolResult(toolName: string, args: unknown, output: string, isError: boolean): void {
		// Track write/edit targets as changed files.
		const p = typeof (args as any)?.path === "string" ? (args as any).path : undefined;
		if (p && (toolName === "write" || toolName === "edit" || toolName === "str_replace" || toolName === "file_edit") && !isError) {
			this.turnChangedFiles.add(p);
		}
		const digest = argsDigest(args);
		const head = digest ? `→ ${toolName} ${digest}` : `→ ${toolName}`;
		const flat = redact((output || "").trim()) || "(no text output)";
		const body = truncate(flat, TOOL_EXCERPT_MAX);
		this.toolExcerpts.push({
			role: "tool",
			toolName,
			text: `${head}\n${isError ? "[error] " : ""}${body}`,
		});
	}

	/** file.edited: track a changed file for the current turn. */
	trackFileEdit(path: string): void {
		if (path) this.turnChangedFiles.add(path);
	}

	/** Build one bounded record without clearing buffers until persistence succeeds. */
	private buildTurnRecord(turn: number, sessionId: string, outcome: "completed" | "error" | "aborted"): TurnRecord {
		const excerpts: Excerpt[] = [];
		if (outcome !== "completed") {
			excerpts.push({
				role: "tool",
				toolName: "opencode-handoff",
				text: `[turn ${outcome}; tool changes below may have happened, but do not treat the assistant response as completed work]`,
			});
		}
		for (const userText of this.pendingUser) excerpts.push({ role: "user", text: userText });
		for (const text of this.assistantTexts) excerpts.push({ role: "assistant", text });
		excerpts.push(...this.toolExcerpts);

		let keptChars = 0;
		const bounded: Excerpt[] = [];
		for (const excerpt of excerpts) {
			const remaining = TURN_EXCERPTS_MAX - keptChars;
			if (remaining <= 0) break;
			const marker = "… [turn excerpt capped]";
			const text = excerpt.text.length <= remaining
				? excerpt.text
				: remaining > marker.length
					? excerpt.text.slice(0, remaining - marker.length) + marker
					: excerpt.text.slice(0, remaining);
			bounded.push({ ...excerpt, text });
			keptChars += text.length;
		}
		if (bounded.length < excerpts.length)
			bounded.push({ role: "tool", toolName: "opencode-handoff", text: `[${excerpts.length - bounded.length} additional excerpts omitted from this turn]` });

		return {
			record: {
				sessionId,
				turn,
				type: "turn_end",
				excerpts: bounded,
				changedFiles: [...this.turnChangedFiles].slice(0, CHANGED_FILES_MAX),
			},
			users: this.pendingUser.length,
			assistants: this.assistantTexts.length,
			tools: this.toolExcerpts.length,
			files: [...this.turnChangedFiles].slice(0, CHANGED_FILES_MAX),
		};
	}

	private commitTurn(turn: TurnRecord): void {
		this.pendingUser.splice(0, turn.users);
		this.assistantTexts.splice(0, turn.assistants);
		this.toolExcerpts.splice(0, turn.tools);
		for (const file of turn.files) this.turnChangedFiles.delete(file);
	}

	onTurnEnd(turn: number, sessionId = this.store.meta.sessionId, outcome: "completed" | "error" | "aborted" = "completed"): HandoffEvent {
		const record = this.buildTurnRecord(turn, sessionId, outcome);
		const event = this.store.appendEvent(record.record);
		this.commitTurn(record);
		return event;
	}

	/** Preserve every buffered excerpt if the lock wait or disk write fails. */
	async onTurnEndAsync(turn: number, sessionId = this.store.meta.sessionId, outcome: "completed" | "error" | "aborted" = "completed"): Promise<HandoffEvent> {
		const record = this.buildTurnRecord(turn, sessionId, outcome);
		const event = await this.store.appendEventAsync(record.record);
		this.commitTurn(record);
		return event;
	}
}
