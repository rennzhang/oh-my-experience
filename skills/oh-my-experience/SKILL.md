---
name: oh-my-experience
description: >-
  Use this skill when an AI coding agent needs to work with Oh My Experience for execution lessons: set up a local OME library, install or inspect Codex, Claude, Cursor, or OMP (OhMyPi) hooks, recall active experience cards before medium or complex work, scan coding sessions for experience drafts, create or inspect draft approval pages, review and govern an existing experience library, run recall evaluation, or troubleshoot OME data directories, hooks, stats, Spool source scans, and doctor failures.
---

# Oh My Experience

Oh My Experience (OME) turns real AI coding sessions into approved, prompt-time experience recall.

Use the `ome` / `oh-my-experience` CLI as the source of truth. Do not reimplement storage, matching, hook writes, retrospective lifecycle, or card mutation in the skill.

When handing a task to another model or session through any route, read the
local cross-session handoff card before sending, if your library has one. Use
the recalled card ID or look for “跨会话派发任务时带上适用的 OME 经验” in
`ome experience list --status active --compact --json`, then run
`ome experience show <id> --section rule`.

Write the handoff in the user's language. Keep their wording and requirements
where they already make sense. Add only context the recipient needs, such as a
file path or one applicable card's read command, in the same paragraph. Let the
recipient choose implementation details the user left open. For an independent
review, give the task, evidence, and constraints without the parent's findings.

Before dispatching, if a card changed the handoff, briefly tell the user what
OME reminded you to consider. In the final user-facing handoff summary, report
how many OME cards you applied and link only those cards. Credit a recipient's
confirmed adoption separately if it matters to the result. Count cards by
their effect on the work. Receipt, recall, and reading alone do not count.
Omit the disclosure when no card was applied or when the user requires an exact
output format such as JSON-only.

## Pick The Workflow

Read only the reference needed for the user request:

| User intent | Reference |
| --- | --- |
| Need exact CLI commands, flags, JSON behavior, lifecycle commands, or safe command routing | [cli.md](references/cli.md) |
| Decide what must stay English versus follow user/card language | [language-policy.md](references/language-policy.md) |
| Install, initialize, configure, hook setup | [setup.md](references/setup.md) |
| Recall prior lessons for the current task, inspect match quality | [recall.md](references/recall.md) |
| Check similar active cards before adding or governing cards | [similarity-check.md](references/similarity-check.md) |
| Scan sessions, run retrospectives, create draft approval pages, refine experiences, confirm library add | [reflect-retrospective.md](references/reflect-retrospective.md) |
| Review, refine, merge, archive, or de-conflict existing experience cards | [experience-library-review.md](references/experience-library-review.md) |
| Doctor failures, hook status, stats, eval, dogfood validation | [troubleshoot-eval.md](references/troubleshoot-eval.md) |

When the user asks to scan, summarize, extract, or preserve
experience from sessions, sources, or prior work, read `references/reflect-retrospective.md`
completely and follow it strictly. Do not rely on remembered snippets, command
examples, or a partial checklist for retrospective work.

When the user asks to review the existing experience library, improve active
cards, audit recall quality, merge/delete/rewrite cards, reduce recall
pollution, prevent card rot, or review one specific card, read
`references/experience-library-review.md` completely and follow it strictly.

When the task requires running `ome` commands, read `references/cli.md` for
the current AI-facing command contract instead of copying command snippets from
other references.

If the task spans multiple lifecycle stages, read the references in lifecycle order:

```text
setup -> recall -> retrospective -> draft -> active -> eval -> maintenance
```

## Non-Negotiable Rules

- Keep the lifecycle explicit: `candidate -> draft -> active -> archived`.
- Never create or edit active cards directly; create retrospective runs with `ome reflect start`, manage existing runs with `ome reflect ...`, then use `ome experience enable`.
- Use `--scope project` only when the user wants cards written to the current project's `.oh-my-experience/` library.
- Never install or overwrite real Codex, Claude, Cursor, or OMP hooks unless the user explicitly confirms.
- Never store raw prompt text in events unless the user explicitly opts into that behavior.
- Keep Spool optional. If Spool is unavailable, Codex session scanning and local recall still need to work.
- Keep scheduling outside the built-in skill workflow. Periodic retrospectives are an advanced docs pattern and require explicit user approval for the chosen host.
- Use JSON output for scripts or agent-to-agent consumption; use human output for user-facing terminal guidance.
- Prefer isolated temp data dirs for tests and eval. Do not pollute the user's real OME library with fixtures.
- UI, skill, and docs must go through CLI/core write paths; they must not create a second truth.

## Minimal Commands

```bash
ome init
ome match "<task>" --explain
ome doctor
```

For package-local development, replace `ome` with `node bin/ome.js` after `npm install && npm run build`.
