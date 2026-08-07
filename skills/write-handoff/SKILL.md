---
name: write-handoff
description: Compact the current conversation into a handoff document for another agent to pick up.
argument-hint: "What will the next session be used for?"
---

Write a handoff document summarising the current conversation so a fresh agent can continue the work.

The opencode-handoff plugin already auto-maintains one for this working directory (read it first). It lives **outside the project**, in a per-project, per-git-branch directory under `~/.agent/agent-handoff/` named after the project root's absolute path (the git repo top-level) and the current branch — ask the agent to run the `handoff` tool with action `status` to print the exact path, then read `<store>/handoff.md`. Standing rules shared by every branch live one level up in `<store>/../project.md`. (The store is shared with the pi-handoff extension, so a handoff or pin written by either agent is read by the other.)

Do **not** overwrite that file — the plugin owns it. If the automatic document is already accurate, say so and stop; otherwise run the `handoff` tool with action `flush` to refresh it from the latest events, or write your manual version to a path the user chooses.

Include a "suggested skills" section in the document, which suggests skills that the agent should invoke.

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs) or already present in handoff.md — reference them by path or URL instead.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.

If the user passed arguments, treat them as a description of what the next session will focus on and tailor the doc accordingly.

> Note: opencode's v1 plugin API doesn't auto-register skills from a plugin directory. This file is a reference for the workflow; it isn't loaded automatically. The reliable interactive surface is the `handoff` tool (status | flush | pin | unpin | distill | reset | on | off). `distill` scans every branch's handoff and returns candidate standing facts for review — nothing is auto-pinned; pin the ones you want.
