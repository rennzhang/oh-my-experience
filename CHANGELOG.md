# Changelog

All notable user-visible changes to Oh My Experience are tracked here.

This project uses concise release notes focused on behavior, packaging, docs, and
compatibility. Internal refactors are listed only when they affect users,
contributors, or release safety.

## Unreleased

## 0.7.4 — 2026-12-25

### Changed

- Tightened `hooks.stopReview.mode = "high-or-active"` to fire only when `must` / `high`-risk cards are recalled or when the turn performed substantive actions (file edits or subagent delegation), keeping read-only inspection turns quiet.
- Deduplicated non-`must`/`high` cards to at most one `Stop` self-review per session (`skipReason: "already-reviewed-in-session"`), preventing repetitive interruptions across multi-turn sessions while keeping `must`/`high` guardrails active on every turn.

### Fixed

- Whitelisted `--stop-review` and `--no-stop-review` in `ome init` argument validation (`packages/cli/src/main.ts`).
- Fixed CI `Tarball install smoke` (`npm pack --silent | tail -n 1`) so `prepack` stdout does not corrupt the tarball path.

## 0.7.3 — 2026-12-24

### Fixed

- Pass `hooks.stopReview.enabled` (`includeStop`) when `ome doctor` verifies managed OMP extensions and Antigravity CLI (`agy`) hooks so enabled `Stop` self-review installations pass health checks cleanly.

### Documentation

- Aligned English and Chinese docs (`config`, `cli`, `hook-events`, `hook-runtime`, `setup`), `README.md` / `README.zh-CN.md`, bundled skill references, and `llms*.txt` around required pre-invocation hooks, opt-in `Stop` self-review (`hooks.stopReview`, `--stop-review` / `--no-stop-review`, `hook-stop` telemetry), and all 5 providers (Codex, Claude, Cursor, OMP, AGY).

## 0.7.2 — 2026-12-24

### Added

- Opt-in post-turn `Stop` self-review hook across Codex (`Stop`), Claude (`Stop`), Antigravity (`PostAgentResponse`), and OMP (`session_stop`), controlled via `hooks.stopReview.enabled` (default `false`) and `hooks.stopReview.mode` (`all-recalled` or `high-or-active`).
- Configurable hook mounting in `ome init` and `ome hook install`: pre-invocation recall hooks remain required, while `Stop` hooks are opt-in via config (`hooks.stopReview.enabled`) or explicit `--stop-review` / `--no-stop-review` flags.
- Activity-aware `Stop` filtering and anti-loop guard: skips turns where recalled cards were already cited (`> OME · ...`), skips edit/delegation-only cards on read-only turns, skips casual zero-tool turns unless a `must` card was recalled, enforces single-fire per turn (`stop_hook_active` / `already-reviewed`), and records `kind: "hook-stop"` telemetry in `events.jsonl`.

## 0.7.1 — 2026-12-16

### Changed

- Rewrote `skills/oh-my-experience/references/reflect-retrospective.md` into a concise, plain-language retrospective guide (~80 lines) centered on rolling 30-day cross-provider scanning (`ai-history` first, with probe/scheduled-task noise filtering), parallel read-only multi-model or built-in subagent fan-out, and human-readable candidate delivery.
- Moved machine-readable audit fields, candidate JSON mapping, and legacy `user-index`/Spool fallback details into a dedicated appendix (`skills/oh-my-experience/references/reflect-audit-schema.md`).

## 0.7.0 — 2026-12-09

### Added

- Native OMP user indexing and incremental source sweeps across Codex, Claude,
  Grok, and OMP. Byte cursors advance on audited candidate or zero-candidate commits.
- Strict per-message evidence anchors, recoverable single-candidate actions and
  inbox queries, and a read-only lexical recall preview for draft edits.
- `ome ui` opens the local review workbench for global and project libraries.
  Review verified session context, edit and preview drafts, enable or archive
  cards, and undo a skip. The npm package and Bun binary embed the UI assets.
- Atomic library locks and offline `ome doctor --repair-locks`. Removing
  missing source pointers requires explicit acknowledgement of unchecked projects.

- Opt-in local semantic recall over card titles and short summaries, using a
  pinned multilingual MiniLM ONNX model. Existing applicability, routing, and
  exact exclusion gates still apply; separately embedded negative criteria
  provide a configurable similarity margin. Recall remains offline and
  deadline-bounded, falling back to sparse evidence when semantic inference is
  unavailable.
- `ome semantic install|status|index` separates explicit model downloads from
  activation through `ome config set retrieval.semantic.enabled true`.
  Indexing warms a derived global/project card-vector cache without modifying
  cards; all three commands support human and JSON output.
- Validated `retrieval.semantic` options default to `enabled: false`,
  `modelDir: null`, `minSimilarity: 0.45`, and `negativeMargin: 0.05`. Older
  configs keep working, and disabled semantic options preserve the existing
  retrieval telemetry fingerprint. Enabled options identify a separate
  retrieval snapshot. Recall evaluation uses local inference when enabled;
  no benchmark improvement is claimed.
- Semantic supplementation preserves reliable lexical matches and adds at most
  one clearly leading candidate when lexical recall abstains. Close semantic
  competitors abstain; pure discussion/explanation requires an explicit intent
  route. Model installation honors environment proxy settings.
- OMP's terminal UI and the Codex hook show the count of baseline cards
  delivered on the current turn. OMP clients over ACP receive the rules as
  hidden context and can inspect delivery in the hook log.
- The OME skill explains how to preserve the user's wording and scope when
  transferring a task and how to report actual card use in the handoff summary.
- Low-confidence recall menu: when `retrieval.menu.enabled` is true and a turn
  has no match (or only a weak one), the hook also injects a compact index of
  active cards (`id`, title, field, operation phases, description). The model
  applies and fetches the rule on demand. It has its own budget and never counts
  as a match; hook telemetry records a separate `menu` block.
- A paraphrase recall suite (`tests/fixtures/eval/paraphrase.json`) records the
  current lexical floor and protects the negative cases.
- The low-confidence menu now admits only relevant cards (weak hit, domain-token
  match, or operation-phase match) and excludes hard-gate rejects. It no longer
  dumps zero-signal cards or lets the character budget decide relevance; long
  descriptions are truncated before a relevant card is dropped.
- Project scope now resolves a stable Git provenance identity across named
  worktrees. Main-worktree, current-worktree, package, and repository aliases
  participate in project matching and exclusions; module paths normalize case
  and separators and accept an absolute-path suffix after project identity
  matches.
- `scope.level: workflow` marks cross-project procedures whose launch cwd is not
  stable. Workflow cards are recalled by their triggers rather than a cwd gate;
  `scope.workflow_projects` records involved repositories as metadata only.
- Optional Google Gemini Decisions (`gemini-decision-1`) prompt-time recall and
  rule clause focusing (`retrieval.decisions`, disabled by default). Supports
  `recall` and `fallback` modes, hard-gate enforcement, cooldown and fail-open
  local degradation, 5-minute result caching, per-session consecutive-turn card
  collapse, and `ome decisions setup|status|set-key|clear-key|probe` (as well as
  `ome init --decisions-*` flags) with keys stored outside `config.json` at
  `state/decisions-api-key` (`chmod 600`).
- Multi-card and clause-level `ome experience show <id[:summary,1,3]> ...`
  queries across the global/project library stack, compact single-line
  Decisions hook reminders (`> OME · [title](path) (clauses)`), dead-link
  degradation to plain titles, and `ome doctor` Decisions health checks plus
  throttled persistent outage notices.

### Changed

- The core `evaluateRecallSuite` API now returns a Promise so configured local
  inference is exercised by the same evaluator; programmatic callers must await
  the report. Ready semantic runs identify `hybrid-v1` in diagnostics and events.
- Matching, hooks, and recall evaluation now check lexical admission before
  starting local inference, reporting `skipped` when model work is unnecessary.
  Semantic requests share an authenticated local tokenizer/ONNX worker across
  CLI processes. It starts on demand, exits after 30 seconds idle, revalidates
  changed model assets, and terminates active native inference on deadline
  without terminating other requests for a queued timeout.
- English discussion intent is case-insensitive, keeping capitalized discussion
  requests within the same informational boundary.

- Prompt-time recall reads `indexes/experiences.json` when its source
  fingerprint matches the active Markdown files, instead of parsing every card
  on each prompt. Stale indexes fall back to Markdown, and malformed active
  cards are skipped with a library warning instead of disabling recall for the
  whole library. Card writes still refresh the index.

### Fixed

- Reinitializing a library preserves archived starter cards without reseeding
  active copies.

- Setting a runtime option in a temporary library preserves the default library
  path. Isolated recall evaluation keeps derived semantic vectors in the
  temporary fixture library and reads model assets from the configured location.

## 0.6.0 — 2026-11-17

### Added

- `applies_to` on every card records which step of the work a lesson governs
  (`inspect`, `edit`, `verify`, `deliver`, `communicate`). Matched context
  renders it on the card header as `[applies: ...]`. It is an annotation, not a
  recall gate: score and admission are unchanged, and it is not indexed for
  lexical matching. Retrospective candidates can carry it through
  `applies_to` or `ome reflect add --applies-to`.
- Baseline cards: `baseline: true` moves an active card to a second delivery
  channel that is scheduled instead of matched. Baseline cards leave the
  candidate set before scoring, so matched, selection and precision metrics are
  untouched. Delivery renders `rule` only, on turn 1 then every
  `retrieval.baseline.refreshEveryTurns` (default 5), with separate per-library
  and total character budgets, whole-card omission, project-over-global dedupe,
  and a fail-open per-session counter in `state/baseline.json`.
- `ome experience baseline` lists membership and budget usage, and sets or
  clears the flag on an active card.
- `scope.project_keys` lets one card target several repositories with any-of
  semantics. `exclude_projects` still wins, and combining `project_keys` with
  `module_path` fails closed.

### Changed

- `ome doctor` now reports unknown `applies_to` values, cards that set both
  `scope.project_key` and `scope.project_keys`, the multi-repo plus
  `module_path` combination, unlabeled active cards, and baseline sets that are
  too large or can never fit their budget.
- Hook telemetry gains an optional `baseline` block. `schemaVersion` stays `2`
  because no existing field changed meaning.

### Compatibility

- Cards without the new fields keep working unchanged. Unknown frontmatter keys
  are still dropped on rewrite, so upgrade the CLI before editing cards that use
  `applies_to` or `baseline`.

## 0.5.1 — 2026-11-07

### Added

- Global cards can list `scope.exclude_projects` so they stay out of named
  repositories. `ome reflect add` accepts `--exclude-project`. Matching uses
  the current project key, package name, and directory name; a repo name
  also matches a full `host/group/repo` key.

## 0.5.0 — 2026-10-23

### Added

- Native OMP prompt-time recall through `ome init --provider omp`, including
  owned extension installation, health checks, idempotent updates and selective
  uninstall. It shares the existing recall runtime and experience library.

- `ome source user-index` supports Grok as a first-class provider through
  `--provider grok`, `--grok-sessions`, and `--grok-home`, so Grok chat history
  no longer needs a hand-built mirror directory.
- `ome source user-index build` now filters provider noise before indexing and
  reports what it dropped per source: tool results stored under the user role,
  subagent records, injected-wrapper-only messages, provider-generated
  interruption markers, and skipped headless or subagent sessions.
- Added `ome source user-index markers`, which enumerates structural painpoint
  markers (turn aborts, rejected tool calls, repeated user messages) and returns
  the nearest user message id for replay.
- Added `ome reflect verify-evidence <run-id> --index <file>`, which looks up
  every quote a candidate cites in a user-index and reports it as `verified`,
  `unverified`, or `not-a-quote`. Quotes stitched from several messages are
  checked fragment by fragment so only the missing half is reported. Nothing
  previously checked that a cited quote existed at all.
- `ome source user-index build` now records the covered sessions as pointers in
  the session catalog so the next retrospective can resume from a real
  watermark. Only pointers are written, never message text. Pass
  `--no-record-sources` to keep the build fully traceless.

### Changed

- Retrospective audits with `sourceCoverage: bounded` must now carry the same
  structured coverage fields as `all-accessible`. Previously any coverage value
  other than `all-accessible` silently skipped `userOnlyIndexBuilt`,
  `nativeSourcesCovered`, `queryFamilies`, `contextReplaySamples`, and
  `spoolSupplement`.
- The experience review page now sorts candidates from general to narrow by
  applicability level, evidence breadth, recall policy strength, and confidence,
  instead of rendering them in write order.
- `ome source user-index build` follows symlinked session directories and files
  instead of silently skipping them.

### Fixed

- `ome reflect candidates` no longer drops candidate fields that were authored
  flat instead of nested. `triggers`, `negativeTriggers`, `topics`, `risk`,
  `recallPolicy`, and `applicability` are now read as fallbacks for
  `recall.*`, `criteria.*`, and `scope`. Previously a flat `applicability` was
  ignored in favour of an empty `scope`, which silently reset every card to the
  default level and confidence and made the review page ordering meaningless,
  and a flat `triggers` left the trigger section empty.
- Sessions whose provider writes every file under the same name now keep
  distinct ids taken from the owning directory. Grok stores each session as
  `<session-id>/chat_history.jsonl`, so the whole history previously collapsed
  into a single `chat_history` entry in the session catalog and the watermark
  could not support incremental scans.
- A Chinese negation span now ends where the next request clause begins instead
  of running to the next punctuation mark. Prompts like `先不要动 给我方案` are
  written without punctuation between the clauses, so the span starting at
  `不要` used to swallow the actual request and no card could match it.

## 0.4.0 - 2026-08-20

### Added

- Added a native Cursor provider adapter: `ome init --provider cursor` writes
  `~/.cursor/hooks.json` `beforeSubmitPrompt` and installs the bundled skill to
  `~/.cursor/skills/oh-my-experience`.
- Cursor hook payloads now normalize `workspace_roots`, `generation_id`, and
  host identity so global Cursor hooks keep project-aware recall.

### Changed

- `ome init --provider all` now installs Codex, Claude, and Cursor.
- Unknown hook providers fail closed instead of silently installing Codex.
- `ome doctor` checks Cursor native hooks and warns when Cursor and Claude both
  have OME prompt-time hooks, because Cursor may run both.

## 0.3.0 - 2026-07-18

### Added

- Added retrieval telemetry v2 with engine, scorer, card-set, configuration,
  candidate, selection, and rendered-card evidence for comparable observations.
- Added deterministic signal definitions, all-of signal contracts, held-out and
  pairwise evaluation suites, and stricter trigger-contract validation.
- Added optional plaintext raw-prompt event logging through
  `privacy.saveRawPrompt`; it remains disabled by default.

### Changed

- Reworked recall scoring and selection around explicit evidence families,
  stable retrieval contracts, duplicate collapse, diversity, and abstention.
- Made stats distinguish the current comparable snapshot from cumulative
  historical events instead of mixing incompatible telemetry generations.
- Made the built-in coding-principles starter lesson describe a neutral
  engineering standard rather than an assumed user preference.

### Fixed

- Preserved project-card precedence when global and project libraries contain
  the same logical card, while keeping telemetry identities unambiguous.
- Made evaluation failures return a failing CLI exit code and expanded
  diagnostics for rejected candidates and incomplete telemetry.
- Updated the dependency lock and documentation build stack so the audited
  dependency tree has no known vulnerabilities at release time.

## 0.2.4 - 2026-06-19

### Changed

- Simplified prompt-time recall guidance into a compact Markdown frame that
  treats matched cards as optional reminders, gives agents explicit choice over
  whole-card, partial, or ignored matches, and keeps the pre-action reminder
  focused on what OME surfaced.
- Removed response-language instructions from the hook frame so disclosure
  semantics stay explicit without restating the agent's normal language behavior.
- Moved retrospective/source-scan overlap guidance out of the generic hook
  frame and kept it in the source-scan and retrospective guidance surfaces.

## 0.2.3 - 2026-06-18

### Added

- Added lightweight OME skill references for language policy and active-card
  similarity checks, covering pre-ingest deduplication and library governance.

### Changed

- Clarified prompt-time recall guidance so agents may use all matched cards,
  select only fitting cards or card parts, or ignore all matches when none fit.
- Documented OME language layers: fixed framework instructions stay English,
  approved card content targets English or Chinese, source evidence may keep its
  original language, and user-visible OME recall prose follows English or
  Chinese response language.
- Required retrospectives to record similarity-check recommendations before
  presenting candidate cards.

### Fixed

- Corrected Chinese schema docs to mark Chinese card examples as `language: zh`.
- Added release coverage for Chinese card content inside the English hook frame
  and replaced obsolete mounted-card wording checks with real legacy templates.

## 0.2.2 - 2026-06-16

### Changed

- Treat clean-refactor and implementation-chain cleanup wording as architecture
  quality signals so architecture-gated cards can be recalled by natural user
  prompts such as "the cleanest effective change".
- Documented the post-enable recall smoke gate for agents and maintainers in
  the skill reference and English/Chinese CLI docs.

### Fixed

- Included the retrospective run id and draft approval link in human
  `ome reflect decide` output, avoiding ambiguous blank review output.

## 0.2.1 - 2026-06-16

### Changed

- Clarified hook guidance for OME retrospective and source-scan tasks: matched
  subject-area cards are active-card overlap signals, not source evidence or
  final used-card disclosures.
- Documented the same retrospective recall boundary in English and Chinese
  source-scan, retrieval API, retrieval architecture, skill, and LLM-facing docs.
- Softened README and LLM intro wording so prompt-time recall is described as
  conditional on a relevant approved lesson.

## 0.2.0 - 2026-06-16

### Added

- Added native Codex/Claude `ome source user-index build/search/show` commands
  for temporary user-only evidence indexing and original context replay.
- Added retrospective audit fields for user-only index coverage, native source
  coverage, query families, context replay samples, and Spool supplement status.

### Changed

- Made qualified retrospective guidance start from native Codex/Claude user-only
  evidence, with Spool kept as an optional supplemental source.
- Updated English, Chinese, skill, and LLM-facing docs to explain that agents own
  semantic query expansion, counterexample search, and final synthesis.

### Fixed

- Hardened user-index privacy and correctness around private temp files,
  unsupported provider errors, stale source context, and explicit Spool audit
  values.

## 0.1.5 - 2026-06-16

### Changed

- Reduced the built-in starter library to three broadly useful lessons: goal
  execution, real-entry validation, and root-cause/KISS implementation.
- Replaced the first-run demo with a visible `/tmp/ome-todo-demo` Todo app task
  that exercises automatic recall, browser validation, and the retrospective
  lifecycle.
- Added a hook-context instruction for agents to state the applicable OME
  reminder in one short sentence before acting.
- Clarified the internal release path: npm publishing uses GitHub Trusted
  Publishing from release tags, while Cloudflare Pages deploys docs from `main`.

### Fixed

- Removed old checkout, FizzBuzz, and word-count first-run examples from README,
  docs, and tests.
- Prevented future local `npm publish` confusion by adding a maintainer release
  runbook and updating release script guidance.

## 0.1.4 - 2026-06-15

### Added

- Added a first-run goal-execution starter card so new libraries can demonstrate
  prompt-time recall before users create their own cards.
- Added Codex and Claude skill installation alongside prompt-time hooks.

### Changed

- Reworked README and docs around a real agent-task demo instead of asking users
  to run recall debugging commands as the first proof.
- Simplified human CLI output to fixed English while keeping localized public
  docs under locale routes.
- Made Spool an explicit optional setup source that OME does not install during
  first setup.

### Fixed

- Reduced false positive recall for goal-related documentation, explanation,
  OKR, and business-goal prompts.
- Corrected `--no-hook` next-step output so it no longer claims automatic recall
  is connected when no hook was installed.
- Aligned example docs with the real built-in starter card ID and full card
  rule.

## 0.1.3 - 2026-06-15

### Fixed

- Updated the CLI help tagline to match the draft approval terminology used in
  the release docs and onboarding flow.

## 0.1.2 - 2026-06-15

### Changed

- Reworked the reflect flow language around experience drafts, draft approval,
  and explicit library confirmation.
- Updated English and Chinese docs, skill references, and LLM docs to match the
  simplified reflect lifecycle.
- Refined OME starter lesson wording from review-surface language to draft
  approval language.

### Fixed

- Changed human CLI output for draft approval pages to use Markdown-safe links
  so paths with spaces or special characters stay clickable.

## 0.1.1 - 2026-06-15

### Changed

- Renamed source acquisition docs and navigation from import wording to source
  scan wording.
- Documented Spool oversized-session handling and the explicit
  `--max-session-bytes` safety knob.

### Fixed

- Fixed deleted source-scan guide links in the English and Chinese docs
  sidebars.
- Removed stale import wording from source scanning diagnostics and dataDir
  migration errors.

## 0.1.0 - 2026-06-15

### Added

- Initial local-first experience library for reviewed AI coding-agent lessons.
- Prompt-time recall for Codex and Claude hooks.
- CLI flows for initialization, matching, source scanning, reflect review, card governance, doctor checks, stats, and recall evaluation.
- Built-in starter lessons for first-run validation.
- English and Simplified Chinese documentation.
- Contributor and security guidance for public collaboration.

### Changed

- Moved README brand assets under `docs/public/brand/` so the repository root stays focused on source, docs, tests, and release files.

### Removed

- Removed the unused Python `pyproject.toml` metadata from the Node.js CLI package root.
