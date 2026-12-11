# Changelog

## [Unreleased]

## [0.10.0] - 2026-12-11

### Changed

- Build and test against `@opencode/plugin` 2.5.1 (type-check and all tests pass); the minimum supported OpenCode stays 2.3.0.
- Migrate the entry point, lifecycle, tool registration, and hooks to the native OpenCode 2.3 V2 plugin API.
- Replace throwaway summarizer sessions and polling with stateless `experimental.generate.text` calls and request cancellation.
- Isolate collectors by session, retain partial buffers until durable append succeeds, and drain pending appends during cleanup.
- Read `.git/HEAD` directly where possible and match pi-handoff's stable seven-character detached-HEAD naming.
- Cache parsed event logs and candidates by file identity, serialize refresh batches once, and yield during contested file-lock waits.

### Fixed

- Redact pin text consistently in both `project.md` and shared `events.jsonl`.
- Preserve facts from partial or manually edited `project.md` documents while adding missing section headings.
- Preserve aborted/error turns with explicit incomplete markers instead of folding them into later work.
- Handle null/primitive JSONL values and model output limits safely.
- Make pin and project-knowledge changes invalidate injected snapshots immediately.

### Compatibility

- Requires OpenCode **2.3.0 or newer**.
- Existing `handoff.md`, `project.md`, candidate metadata, schema-v2 events, locks, and on-disk limits remain unchanged and shared with pi-handoff.
