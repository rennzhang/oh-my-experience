---
title: Hook Runtime
status: active
---

# Hook Runtime

## Goal

Support Codex, Claude, Cursor, OMP (OhMyPi), and Antigravity CLI (`agy`) prompt-time recall — plus optional post-turn `Stop` self-review — through one provider-neutral runtime.

The shared flow:

```text
provider hook input
  -> provider adapter
  -> normalized prompt.submit event (required)
  -> retrieval engine
  -> context budget
  -> provider output adapter
  -> hook log

optional post-turn stop input (when hooks.stopReview.enabled is true)
  -> activity-aware filter (already-cited / irrelevant-to-turn / casual-turn)
  -> single-fire anti-loop check (stop_hook_active / already-reviewed)
  -> provider stop payload + hook-stop log
```

## Normalized Events

Pre-invocation recall uses `prompt.submit` and is always required. Post-turn
self-review (`stop.review`) is opt-in via `hooks.stopReview.enabled` (default
`false`) or `ome init --stop-review` / `--no-stop-review`. The canonical
payload schema lives in [Hook Events](../reference/hook-events.md).

## Codex Adapter

Codex hook input maps to `prompt.submit`.

The output adapter returns the Codex-specific additional context structure.

## Claude Adapter

Claude `UserPromptSubmit` maps to `prompt.submit` and returns Claude hook JSON
with `additionalContext`.

Install path:

```bash
ome init --provider claude
```

## Cursor Adapter

Cursor `beforeSubmitPrompt` maps to `prompt.submit`. Native install writes
`~/.cursor/hooks.json`. The runtime uses `workspace_roots` for project context
because user-level Cursor hooks run from `~/.cursor`.

Install path:

```bash
ome init --provider cursor
```

At prompt time, the shared runtime detects the current working directory,
derives a project context, and applies each card's `scope` before scoring.

If a project library exists at `<project-root>/.oh-my-experience/`, the runtime
loads it together with the global `dataDir` library. The read path is fail-open:
if the project library is missing or unreadable, global recall still works.

## Hot-Path Constraints

Hook runtime must:

- fail open on internal errors;
- avoid LLM, network, and long-running source scan work;
- avoid writing active cards;
- avoid storing raw prompt by default;
- record structured events for stats and debugging;
- record sanitized project context for stats and debugging;
- write hook events to the global `dataDir`, not to the project library;
- finish under `retrieval.hookTimeoutMs` so large libraries fail open instead
  of blocking the agent prompt path.

## Logging

Hook events should store:

- event type;
- provider;
- prompt hash;
- task envelope;
- matched card ids;
- injected or not;
- latency;
- warning or timeout class.

Raw prompt storage is opt-in only.
