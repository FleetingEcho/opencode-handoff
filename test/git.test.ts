import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectBranch, resolveProjectRoot } from "../git";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("normal checkouts and worktree files resolve without spawning git per turn", () => {
	const parent = mkdtempSync(join(tmpdir(), "opencode-handoff-git-"));
	roots.push(parent);
	mkdirSync(join(parent, ".git"));
	writeFileSync(join(parent, ".git/HEAD"), "ref: refs/heads/main\n");
	expect(detectBranch(parent)).toBe("main");
	writeFileSync(join(parent, ".git/HEAD"), "ref: refs/heads/feature/fast\n");
	expect(detectBranch(parent)).toBe("feature/fast");

	const worktree = join(parent, "linked");
	const gitDir = join(parent, "admin", "worktree");
	mkdirSync(worktree);
	mkdirSync(gitDir, { recursive: true });
	writeFileSync(join(worktree, ".git"), "gitdir: ../admin/worktree\n");
	writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/linked-branch\n");
	expect(resolveProjectRoot(worktree)).toBe(worktree);
	expect(detectBranch(worktree)).toBe("linked-branch");
});

test("detached HEAD uses exactly seven characters, matching the shared pi convention", () => {
	const parent = mkdtempSync(join(tmpdir(), "opencode-handoff-detached-"));
	roots.push(parent);
	mkdirSync(join(parent, ".git"));
	writeFileSync(join(parent, ".git/HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
	expect(detectBranch(parent)).toBe("detached-0123456");
});
