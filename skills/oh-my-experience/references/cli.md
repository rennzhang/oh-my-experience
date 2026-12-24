# OME CLI Reference

This reference is for agents. The `ome` CLI is the source of truth for OME
data writes. Keep the public command surface focused on initialization, recall,
source scanning, retrospectives, experience governance, evaluation, diagnostics,
and uninstall.

## Usage Principles

- Do not bypass the CLI to write cards, reflect runs, indexes, hooks, or skill ownership files.
- Use `--json` when another script, hook, or agent will consume the output.
- Use default human output for user-facing explanations; do not hand internal JSON to users by default.
- Isolate `dataDir` when running tests, evals, or validation commands.
- Ask for explicit confirmation before deleting a library, overwriting hooks, overwriting skills, or deleting data.
- In package-local development, use `node bin/ome.js` instead of the global `ome` binary.
- The default first-success path is `ome init -> user sends a real task to the agent -> the agent receives automatic recall and can explain whether OME matched`. Do not require the user to run `ome match` manually as first-install validation; `match` is a debugging entrypoint for hooks, agents, eval, and troubleshooting.

## Init And Config

```bash
ome init
ome init --interactive
ome init --yes
ome init --provider claude
ome init --provider all
ome init --provider cursor
ome init --provider omp
ome init --provider agy
ome init --stop-review
ome init --no-stop-review
ome init --no-hook
ome init --reset-config
```

Rules:

- `ome init` can be rerun.
- A real interactive terminal opens the setup flow.
- CI, pipes, and agent runners skip interaction and use flags/defaults.
- Pre-invocation recall hooks are always required when a provider is enabled; optional post-turn `Stop` self-review hooks follow `hooks.stopReview.enabled` (default `false`) or explicit `--stop-review` / `--no-stop-review`.
- `--no-hook` initializes or updates the library only; it does not install an agent hook or OME skill.
- `--reset-config` restores runtime config without deleting experiences, source indexes, or reflect runs.
- Select `claude`, `cursor`, `omp`, or `agy` with `ome init --provider <agent>`. `ome init --provider all` connects Codex, Claude, Cursor, OMP, and Antigravity CLI.

Inspect or change `dataDir`:

```bash
ome config get
ome config preview dataDir ~/Documents/Oh-My-Experience
ome config set dataDir ~/Documents/Oh-My-Experience
```

Rules:

- `dataDir` controls the global experience library and runtime state.
- Project libraries always live at `<project-root>/.oh-my-experience/`; they are not configured through `ome config`.

Project libraries:

```bash
ome project status
ome project init
```

Rules:

- `ome project init` creates `.oh-my-experience/` only at the current project root.
- Project libraries are for cards that should travel with a repository; personal or private experiences stay in the global library.
- `ome project status --json` returns project context, project library path, existence, readability, warnings, experience counts, and `invalidCards`. Invalid project active/draft cards make `ok: false`.

OMP target selection is shared by init, hook status, doctor, and uninstall:
use `--omp-home <agent-directory>` for an explicit path. Otherwise the adapter
follows OMP's environment/profile resolution; see [setup.md](setup.md#omp-ohmypi).
OMP's own `--profile` CLI flag is not forwarded to OME; pass `--omp-home`
explicitly for that case. `source user-index` and `source sweep` use the same OMP home by default and accept `--omp-sessions <dir>`.

## Source Scanning

```bash
ome source status
ome source user-index build --provider all --codex-sessions ~/.codex/sessions --claude-sessions ~/.claude/projects --grok-sessions ~/.grok/sessions
ome source user-index build --provider all --no-record-sources
ome source user-index search "browser validation" --index <file>
ome source user-index show <hit-id> --index <file> --context 4
ome source user-index markers --index <file>
ome source user-index markers --index <file> --provider claude --limit 50
ome source scan codex --sessions <dir>
ome source scan spool --limit 20
ome source scan spool --query "browser validation" --source codex
ome source scan spool --query "browser validation" --max-session-bytes 4194304
ome source clean
ome source clean --yes
ome source connect spool --mode ask
ome source connect spool --mode enabled
spool status
spool sync
spool search "browser validation" --source codex --limit 10 --json
spool show <uuid> --json
```

Rules:

- Spool is optional. If it is unavailable, continue with Codex, Claude, or local sources.
- `source user-index` builds a temporary user-only index from Codex, Claude, Grok, and OMP JSONL sources. The agent owns evidence judgments.
- `source user-index build` writes to the system temp directory by default. Pass the returned `indexPath` to `search`, `show`, and `markers`. It writes to a chosen path only when `--out` / `--output` is explicit.
- `source user-index build` filters provider noise before indexing and reports what it dropped per source: `filtered.toolResults` (tool output stored under the user role), `filtered.subagentRecords`, `filtered.injectedContext` (messages that were only injected wrappers), `filtered.interruptionMarkers` (provider-generated interruption text), and `skippedSessions` (headless and subagent sessions). Read these counts; a source reporting a suspiciously small share of messages belongs in `unavailableSources` or `remainingEvidenceGaps`.
- `source user-index build` records the covered sessions as pointers in the long-term session catalog, so the next retrospective can resume from a real watermark. Only pointers are written: provider, session id, source path, cwd, timestamps, and message counts, never message text. Pass `--no-record-sources` when the build must leave no trace.
- `source user-index search` only locates lexical hits; the agent still owns query-family expansion.
- `source user-index show` replays raw context around a hit. Candidate-card evidence should anchor on user wording first, with surrounding context used only for causality and counterexamples.
- `source user-index markers` enumerates structural painpoint markers (`abort`, `tool_rejected`, `repeated_user_message`) and returns each hit with the nearest user message id for replay. It locates friction; it is not evidence by itself, and every occurrence must be triaged.
- Spool mode is only `off`, `ask`, or `enabled`. Use `enabled` when the user asks to turn it on; use `ask` for per-run confirmation.
- Deep scans build the Codex/Claude `user-index` first. The agent then expands meaning and runs multiple `source user-index search` / `show` queries. Spool is only a secondary supplemental source.
- When current history matters, record `spool status`, run `spool sync`, and write the before/after state into `searchedSources`.
- Spool search is lexical. The agent must split synonyms, near-synonyms, opposite phrasing, and boundary queries, then record query families in `searchedSources`.
- Sparse hits for one broad concept or one query do not prove absence. Try more semantic entries, local Codex full-text search, or an existing source index.
- If a broad query hits oversized sessions, produces too much output, or partially fails, use narrower queries, `spool show --json <uuid>`, or representative scans, and write the degradation into the audit.
- Raise `--max-session-bytes` only after confirming a specific large session is worth indexing. Do not make it the default broad-scan switch.
- When the user gives a session id, do not pass it to `ome reflect start`; read the source record during source audit.
- `source scan` writes a pointer source index only. It does not save raw summaries by default. After scanning, record actual searched sources in `searchedSources`.
- `ome source clean` is dry-run by default. Use `ome source clean --yes` only after confirmation to remove historical summaries and materialized residue.
- Incremental scans use `ome source sweep --provider all --json`. Keep its `batchId` and cite each direct quote with the delivered message ID and content hash. Commit with `ome reflect candidates <run-id> --from-file <file> --sweep-batch <id>` and a complete audit. For a complete audit with zero candidates use `ome source sweep-mark --batch <id> --zero-candidates --audit-file <file>`. A prepared batch can be marked failed using `--error <message>` without advancing the cursor.

## Reflect Runs

Create a reflect container:

```bash
ome reflect start
ome reflect start --scope project
ome reflect start --focus "<focus>"
```

Rules:

- `--focus` is an analysis lens, not a source bound.
- Unless the user explicitly limits the source set, `sourceCoverage` remains `all-accessible`.
- Do not treat a focused scan as permission to read only a few related sessions.

Inspect reflect runs:

```bash
ome reflect list
ome reflect show <run-id>
```

Quick manual lesson entry:

```bash
ome reflect add <run-id> --title "Browser validation" --summary "..." --rule "..."
ome reflect add <run-id> --title "Browser validation" --category "Testing" --summary "..." --rule "..."
ome reflect add <run-id> --title "No-spec UI polish" --summary "..." --rule "..." --triggers "ui polish" --exclude-project schoolroom,github.com/example/schoolroom
```

## Candidate Writes And Audit

Write candidates:

```bash
ome reflect candidates <run-id> --from-file <file>
ome reflect candidates <run-id> --scope project --from-file <file>
ome reflect candidates <run-id> --from-file <file> --audit-file <audit.json>
```

Use incomplete audit only when explicitly accepted:

```bash
ome reflect candidates <run-id> --from-file <file> --allow-incomplete-audit --incomplete-audit-reason "source access limited"
```

Candidate writes require source audit. The audit must cover at least:

- `focusLens`
- `sourceCoverage`
- `searchedSources`
- `unavailableSources`
- `noiseFilters`
- `evidenceClusters`
- `userCorrections`
- `rejectedInterpretations`
- `activeCardOverlapQa`
- `remainingEvidenceGaps`

`sourceCoverage: unknown` must not write candidates by default.

Check the quotes a candidate cites against the corpus before reviewing it:

```bash
ome reflect verify-evidence <run-id> --index <index-file>
```

Each evidence entry comes back as `verified`, `unverified`, or `not-a-quote`.
`not-a-quote` is for `[signal]` entries that state a statistic instead of
quoting the user. `unverified` means the quote is not in that index verbatim;
treat it as a prompt to re-read the source, because it also happens when the
session was rotated away or when the quote was elided while being authored.
Quotes stitched from several messages with `……` are checked fragment by
fragment, and only the missing fragments are reported.

## Draft Approval Lifecycle

Candidate decisions:

```bash
ome reflect decide <run-id> <candidate-id> --action approve
ome reflect decide <run-id> <candidate-id> --action approve --category "Product UI"
```

Apply to draft:

```bash
ome reflect apply <run-id> --dry-run
ome reflect apply <run-id> --scope project --dry-run
ome reflect apply <run-id>
ome reflect apply <run-id> --scope project
```

Enable active:

```bash
ome experience enable <card-id>
ome experience enable <card-id> --scope project
```

Rules:

- Keep the lifecycle explicit: `candidate -> draft -> active -> archived`.
- Retrospectives only create review/candidate material first. Do not directly create active cards.
- Do not enable a draft before user approval.

## Local Review Workbench

```bash
ome ui [--port <n>] [--cwd <path>] [--open|--no-open] [--json]
```

Use the workbench for human review of candidates and drafts, verified evidence
context, and read-only lexical recall preview. Review actions use the library
lifecycle above. Merges still use `ome reflect apply`. `--cwd` makes the current
project library available when initialized.

The server binds to `127.0.0.1:4587` by default. For automation, use
`--port 0 --no-open --json`, read the first stdout line for `url` and `port`,
and stop the process with SIGINT or SIGTERM.

## Card Inspection And Governance

```bash
ome experience list
ome experience list --scope project
ome experience list --status draft
ome experience list --compact --json
ome experience show <card-id>
ome experience show <card-id> --section rule
ome experience show <card-id> --scope project --section rule
ome experience archive <card-id> --reason "superseded"
ome experience migrate-legacy --scope project --dry-run
ome experience migrate-legacy --scope project --backup
ome experience baseline
ome experience baseline <card-id>
ome experience baseline <card-id> --off
```

`experience baseline` lists the always-on set with per-library and total budget
usage. Setting the flag requires an active card; it moves the card out of
matching and into scheduled delivery, so use it only for standing discipline,
never for a task-specific lesson.

Categories come from candidates, approval comments, and card content. Do not ask
users to maintain a separate category command. Starter lessons are installed by
`init`; later governance uses normal library review and archive commands.

`list --json` returns full cards by default. Use `--compact` or `--index` when
you only need an index and want to avoid loading full rule text.

When old cards are missing `schema: ome-card`, do not edit active cards by hand.
Run `ome experience migrate-legacy --scope project --dry-run` first, then execute
only after user confirmation. Migration rewrites in place by default; add
`--backup` only when the user explicitly wants a temporary backup.

## Match And Recall Debugging

```bash
ome match "<task>"
ome match "<task>" --json
ome match "<task>" --explain
ome match "<task>" --cwd <project-root> --explain
```

`ome match` is for agents, hooks, eval, and troubleshooting. It is not the next
step for ordinary users after setup. For users, prefer sending a real task and
letting the installed hook recall automatically. Show `match` only for
explanation, validation, or debugging.

Use `match` before and after retrospectives:

- Before: check whether an active card already covers the scenario.
- After: verify that the future trigger scenario can be phrased clearly. After the user approves, applies, and enables the active card, run a recall smoke with real task wording and confirm `matches` contains the target card.
- In a project directory, recall reads the global `dataDir` and optional project library.
- When a project card matches, the rendered full-card command in additional context includes `--scope project`.

## Optional Local Semantic Recall

```bash
ome semantic install
ome semantic status --json
ome semantic index --cwd <project-root> --json
ome config set retrieval.semantic.enabled true
ome config set retrieval.semantic.enabled false
```

Semantic recall defaults to disabled. Installation explicitly downloads and
verifies the pinned local model; status, indexing, matching and hooks do not
download missing assets. Indexing can run while disabled and never changes
cards. Enable only when authorized; use an isolated data directory for trials.
The semantic channel supplements lexical abstention with at most one distinct,
applicable card. Reliable lexical matches skip inference. Needed inference
reuses a local worker across CLI processes; it exits after 30 seconds idle.
Model failures and deadlines remain visible in diagnostics. Expired queued
requests do not terminate another caller's active inference.

## Evaluation

```bash
ome eval recall --suite <file>
ome eval recall --suite tests/fixtures/eval/core.json --limit 4
ome eval recall --suite tests/fixtures/eval/core.json --experiences tests/fixtures/eval/core.cards.json
ome eval recall --suite my-suite.json --use-current-library
ome eval recall --compare before.json after.json
```

Rules:

- `ome eval recall` is deterministic and never calls a remote generation model. When semantic recall is enabled, it exercises the installed local embedding model and reports semantic availability for each case.
- It uses a temporary fixture library by default and does not write the real library.
- Use `--use-current-library` only when the user explicitly wants to evaluate the current active library.
- Hook runtime validation should use real `ome hook run` or project tests; do not expose a separate `eval hook` command.

## Hook

```bash
ome hook status
ome hook run
```

Rules:

- Install and uninstall hooks/skills through `ome init` / `ome uninstall`.
- `ome hook run` is the runtime entrypoint for installed Codex, Claude, Cursor, OMP, and Antigravity CLI hooks.
- Hook runtime derives project context from the prompt payload and applies card `scope`.
- If a project library exists, the hook reads project active cards; hook events still write to global `dataDir`.
- Do not change hooks as a side effect of retrospective work. Retrospectives and setup are separate lifecycle stages.

## Doctor And Status

```bash
ome stats
ome doctor
ome doctor --repair-index
ome version
ome -v
which -a ome
```

`ome doctor` should check:

- `dataDir` writability
- config schema
- card lifecycle integrity
- active index consistency
- reflect state
- hook status
- event JSONL
- package runtime requirements
- conflicting `ome` binaries on `PATH`

Decision boundaries:

- Invalid active/draft cards are errors and block `doctor.ok`.
- Invalid archived cards are governance warnings. Archived cards do not enter runtime recall, but they should still appear in `checked.invalidCards` and warnings.

`--repair-index` rebuilds `indexes/experiences.json` and then checks again. Use
it only after index inconsistency or manual experience-file edits.

## Uninstall

```bash
ome uninstall
ome uninstall --provider claude
ome uninstall --provider all
ome uninstall --keep-hooks
ome uninstall --keep-skill
ome uninstall --delete-library --yes
```

`ome uninstall` keeps the experience library by default. Library deletion is irreversible and requires explicit user confirmation.
