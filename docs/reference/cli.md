---
title: CLI Reference
status: active
---

# CLI Reference

This page lists the public `ome` command surface. The CLI is intentionally
small: setup, recall, retrospective review, library governance, source scan,
diagnostics, and uninstall.

## Output Contract

Default output is for humans. It should summarize what changed, what is
healthy, and the next useful command without dumping internal JSON.

Use `--json` when a command is consumed by scripts, hooks, tests, or another
agent. JSON failures still exit non-zero and print a parseable
`{ ok: false, error: { message } }` object.

`ome init` opens the setup flow in an interactive terminal. In CI, shell pipes,
or agent runners, it skips prompts and uses flags/defaults. Use
`ome init --interactive` when you want to force the guided setup flow.

## Common Path

```bash
ome init
ome doctor
ome uninstall
```

## Setup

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

`ome init` is safe to run more than once. It installs the OME library and, for
each selected agent, the required prompt-time recall hook plus bundled OME
skill. Optional post-turn `Stop` self-review hooks follow
`hooks.stopReview.enabled` (default `false`) and can be explicitly toggled with
`--stop-review` or `--no-stop-review`. `--no-hook` initializes or updates the
library only; it does not install hooks or skills. `--reset-config` restores
runtime config without deleting experiences, source indexes, or retrospective
runs.

OMP uses `ome init --provider omp`. `--omp-home <agent-directory>` selects
its installation target for init, hook status, doctor, and uninstall;
`--provider all` includes OMP. See [OMP setup](../guides/setup.md#omp-ohmypi)
for profile and environment-based directory resolution. Native OMP history is
available through `source user-index` and `source sweep`.

Antigravity CLI uses `ome init --provider agy`. OME adds a `PreInvocation`
hook in `~/.gemini/config/hooks.json` and installs its skill in
`~/.gemini/antigravity-cli/skills`. Use `ome hook status --provider agy`
to inspect the hook. `--agy-home <dir>` selects an alternate `.gemini` root
for setup, status, doctor, and uninstall. `--provider all` includes `agy`.

## Recall

```bash
ome match "<task>"
ome match "<task>" --json
ome match "<task>" --explain
ome match "<task>" --cwd /path/to/project --explain
```

`ome match` is for hooks, agents, evaluation, and troubleshooting. Normal
first-run proof should be a real agent task where the installed hook recalls
cards automatically; users should not need to run `match` by hand.

Only active cards are recalled. Drafts created by a retrospective do not affect
prompt-time recall until they are promoted.

When the current working directory is inside a project, recall reads the global
`dataDir` and the optional project library at
`<project-root>/.oh-my-experience/`. Use `--cwd` when a script needs to test a
specific project context.

## Optional Semantic Recall

```bash
ome semantic install
ome semantic status
ome semantic status --json
ome semantic index
ome semantic index --cwd /path/to/project --json
ome config set retrieval.semantic.enabled true
ome match "<task>" --explain --json
ome config set retrieval.semantic.enabled false
```

Semantic recall defaults to disabled. `install` downloads and verifies the
pinned local multilingual embedding model into the configured model directory;
it does not enable recall, change config, install hooks, or modify cards.
`retrieval.semantic.modelDir` selects a custom asset directory; `null` uses
`<dataDir>/models/<pinned identity>`.

`status` reads and verifies the local model assets without network access or
inference. `index` reads the same global/project library stack as recall and
warms the derived embedding cache under the global data directory. `--cwd`
chooses the project context for `index`; no project or global cards are written.
Indexing works while semantic recall is disabled and excludes inactive,
`recall: off`, and baseline cards. Editing a title, summary, or exclusion causes
the corresponding text to be embedded again on the next use.

All three commands print a human summary by default and accept `--json` or
`--format json`. Model command JSON includes `status` (`ready` or `unavailable`),
`reason`, `modelId`, `modelDir`, `dimensions`, `maxTokens`, per-file `assets`,
and the current `enabled` flag. Index JSON includes `status`, `reason`,
`modelId`, `modelDir`, `cardCount`, `textCount`, `cacheHits`, `embeddedTexts`,
`cacheDir`, `enabled`, `projectContext`, `libraries`, and `warnings`. An
unavailable status or index exits non-zero while retaining that structured
diagnostic; thrown errors use the normal JSON error contract.

Only `install` downloads assets. Status, indexing, matching, hooks, and recall
evaluation use local files and never download a missing model. A missing,
corrupt, incompatible, or slow model leaves the lexical recall path available;
semantic diagnostics explain why it was unavailable. Matching, hooks, and recall
evaluation first check lexical admission and report `skipped` when model work is
unnecessary. Semantic-only work reuses a local tokenizer/ONNX worker across CLI
processes; it starts on demand and exits after 30 seconds idle. No service setup
is needed.

Standalone preparation has a 5-second default deadline, indexing has a
120-second default, and hooks share their existing `retrieval.hookTimeoutMs`
deadline across lexical and semantic work. Expired active inference terminates
its worker; a queued timeout does not terminate another caller's request. Cold
model startup and uncached card embeddings can consume that budget before
semantic candidates are ready, so pre-indexing and worker reuse reduce different
parts of the cost.

When semantic recall is enabled, `ome eval recall` exercises the configured
local deterministic embedding inference alongside lexical retrieval; it does
not request remote model generation. No benchmark improvement is implied by
enabling the feature. See the [retrieval architecture](../architecture/retrieval-engine.md#optional-semantic-candidates)
for the model, storage, exclusions, and runtime costs.

## Sources

```bash
ome source status
ome source user-index build --provider all
ome source user-index build --provider all --no-record-sources
ome source user-index search "browser validation" --index <file>
ome source user-index show <hit-id> --index <file> --context 4
ome source user-index markers --index <file>
ome source user-index build --provider omp --omp-sessions <dir>
ome source sweep --provider all --quiet-minutes 15 --json
ome source sweep-mark --batch <id> --zero-candidates --audit-file <audit.json>
ome source sweep-mark --batch <id> --error "source access failed"
ome source scan codex --sessions <dir>
ome source scan spool --limit 20
ome source scan spool --query "browser validation" --source codex
ome source scan spool --query "browser validation" --max-session-bytes 4194304
ome source clean
ome source clean --yes
ome source clean --prune-missing --project-root <dir> --yes --confirm-unchecked-projects
ome source connect spool --mode ask
ome source connect spool --mode enabled
```

`ome source user-index` is the native evidence workbench for retrospectives. It
builds a temporary user-only index from Codex, Claude, Grok, and OMP sessions,
supports repeated lexical searches, and replays source context for agent
judgment. It does not generate experience cards, and the index itself is always
ephemeral.

The build filters provider noise before indexing and reports what it dropped per
source: tool results stored under the user role, subagent records,
injected-wrapper-only messages, provider-generated interruption markers, and
skipped headless or subagent sessions. It also records the covered sessions as
pointers in the long-term session catalog, which gives the next retrospective a
real watermark. Only pointers are written, never message text; pass
`--no-record-sources` when the build must leave no trace.

`ome source user-index markers` enumerates structural painpoint markers (turn
aborts, rejected tool calls, repeated user messages) and returns the nearest user
message id for replay.

Spool is optional. If it is unavailable, native Codex/Claude user indexing and
local recall still work. Source scans write pointer indexes; they do not copy
full original transcripts. `ome source clean` is a dry run by default and `--yes`
applies the cleanup of legacy summaries and materialized markers.

`source sweep` prepares a batch of complete JSONL records after the last byte
watermark. OMP defaults to the active agent profile's `sessions` directory.
Use the same `--scope` for preparation and commit. Commit reviewed evidence
with `reflect candidates --sweep-batch <id>`, or confirm that a complete audit
found zero candidates using `sweep-mark`. An error leaves watermarks in place.
If a candidate commit is interrupted, repeat the same command with the same
candidate payload and audit to resume it.

Missing source pointers are kept during routine cleanup. Use `--prune-missing`
to preview and repeat `--project-root` to include known project libraries.
Deletion requires both `--yes` and `--confirm-unchecked-projects`. Unchecked
project libraries can still reference those pointers.

Spool scans skip sessions whose `spool show --json` output is too large for the
current safety limit. Use a narrower query first; if the session is expected to
be large and still worth indexing, raise `--max-session-bytes` explicitly.

## Retrospectives

```bash
ome reflect start
ome reflect start --scope project
ome reflect start --focus "browser validation and delivery gates"
ome reflect list
ome reflect show <run-id>
ome reflect add <run-id> --title "Browser validation" --summary "..." --rule "..."
ome reflect add <run-id> --title "Repo release gate" --summary "..." --rule "..." --triggers "release validation" --scope-level project --project-key github.com/example/repo
ome reflect add <run-id> --title "No-spec UI polish" --summary "..." --rule "..." --triggers "ui polish" --exclude-project schoolroom,github.com/example/schoolroom
ome reflect candidates <run-id> --from-file <file>
ome reflect candidates <run-id> --scope project --from-file <file>
ome reflect candidates <run-id> --from-file <file> --audit-file <audit.json>
ome reflect candidates <run-id> --from-file <file> --strict-anchors --index <index-file>
ome reflect candidates <run-id> --from-file <file> --sweep-batch <id>
ome reflect verify-evidence <run-id> --index <index-file>
ome reflect decide <run-id> <candidate-id> --action approve --category "Product UI"
ome reflect apply <run-id> --dry-run
ome reflect apply <run-id>
```

`ome reflect verify-evidence` looks up every quote a candidate cites in a
user-index and reports it as `verified`, `unverified`, or `not-a-quote`.
`unverified` means the quote is not in that index verbatim, which also happens
when the session was rotated away or the quote was elided while being authored,
so read it as a prompt to re-check the source rather than a verdict.

Strict writes require an `evidenceAnchors` entry for each `[direct|provider:sessionId]`
quote. The anchor includes `provider`, `sessionId`, `messageId` (the emitted
message `id`), `contentHash`, `quote`, and an optional `lineHint`. A quote
must fit inside one delivered user message. Sweep commits require a complete audit.

`ome reflect start --focus <text>` sets the analysis lens for the run. It does
not narrow source coverage, skip source audit, or lower the evidence bar unless
the user explicitly constrained the source set.

`ome reflect candidates` requires a source audit before it writes candidates.
Use `--allow-incomplete-audit` only for an explicit incomplete review; the
generated draft approval page will show the incomplete audit status.

Add `--scope project` when the retrospective should write candidates, drafts,
and draft approval pages into the current project's `.oh-my-experience/` library.

## Local Review Workbench

```bash
ome ui [--port <n>] [--cwd <path>] [--open|--no-open] [--json]
```

Review candidates and drafts, replay verified evidence when the original session
is available, and preview lexical recall without writing events or running a
semantic model. Save a draft, approve and enable, skip and undo, or archive. Use
`ome reflect apply` for merge decisions. `--cwd` selects the project context;
an initialized project library appears alongside the global library.

The server listens only on `127.0.0.1`, on port `4587` by default. Use `--port 0`
for an available port. Interactive terminals try to open a browser by default;
`--no-open` and `--json` disable opening. JSON mode prints one startup line
with `ok`, `url`, `host`, `port`, and `cwd`. Stop the server with Ctrl+C or SIGTERM.

## Project Libraries

```bash
ome project status
ome project init
```

`ome project init` creates `<project-root>/.oh-my-experience/` with the standard
experience lifecycle folders. It does not change `dataDir`.

`ome project status --json` reports the detected `projectContext`, project
library path, whether the project library exists, whether it is readable, and
any warnings. When the library exists, it also reports `experiences` and
`invalidCards`; invalid active or draft project cards make `ok: false` because
project libraries participate in prompt-time recall.

## Experience Library

```bash
ome experience list
ome experience list --scope project
ome experience list --status draft
ome experience list --compact --json
ome experience show <card-id>
ome experience show <card-id> --scope project --section rule
ome experience show <card-id> --section rule
ome experience enable <card-id>
ome experience enable <card-id> --scope project
ome experience archive <card-id> --reason "superseded"
ome experience migrate-legacy --scope project --dry-run
ome experience migrate-legacy --scope project --backup
ome experience baseline
ome experience baseline --scope project
ome experience baseline <card-id>
ome experience baseline <card-id> --off
```

The lifecycle stays explicit: `candidate -> draft -> active -> archived`.
`list --json` returns full cards by default. Add `--compact` or `--index` when
a script only needs the title index (`id`, `title`, `status`, `category`).

`experience baseline` without an id lists the always-on set, per-library and
total character usage against the configured budgets, and any card that can
never fit. With an id it sets or clears `baseline: true` on an active card.
`ome reflect add ... --applies-to edit,verify` records operation phases on a
candidate.

After enabling a draft, agents and maintainers should run a recall smoke with
realistic future task wording:

```bash
ome match "<real task wording>" --json
```

This confirms the new active card can actually be recalled. It is a debugging
and validation path for agents and maintainers, not the normal first-run
instruction for end users.

`experience list --json` is a governance command, so it reports invalid card
files instead of stopping at the first parse error. The response includes
`invalidCards` with `status`, `path`, and `message`. Runtime recall remains
strict for active cards; invalid active cards must still be fixed before they
can be recalled.

Use `ome experience migrate-legacy --dry-run` to preview migration of old
pre-`schema: ome-card` cards into the current schema. Add `--scope project`
for project libraries. Run without `--dry-run` only after reviewing the
migration list. Migration rewrites cards in place by default and does not
create backups; add `--backup` only when you explicitly want a temporary copy.

## Evaluation

```bash
ome eval recall --suite <file>
ome eval recall --suite tests/fixtures/eval/core.json --limit 4
ome eval recall --suite my-suite.json --use-current-library
ome eval recall --compare before.json after.json
```

`ome eval recall` is deterministic and does not call an AI model. By default,
it uses fixture cards in a temporary dataDir and never writes evaluation cards
into the user's real library.

## Diagnostics

```bash
ome doctor
ome doctor --repair-index
ome doctor --repair-locks [--yes]
ome hook status
ome hook run
ome stats
ome version
ome -v
which -a ome
```

`ome doctor` checks dataDir writability, config schema, card lifecycle
integrity, active index consistency, reflect state, hook status, event JSONL
validity, package runtime requirements, and conflicting `ome` binaries on
PATH. Invalid active or draft cards are errors. Invalid archived cards are
reported as governance warnings because archived cards are history and never
enter runtime recall.

Before upgrading the lock format, stop all writers sharing that data directory,
including old CLI processes, hooks, and scheduled runs. Use
`ome doctor --repair-locks` to inspect residual locks and add `--yes` to remove
them. A live owner aborts the repair. Restart writers after repair.

`ome hook run` is the runtime entrypoint used by installed Codex, Claude, Cursor, OMP, and Antigravity CLI
hooks. It is kept public so installed hooks can execute it, but normal setup
should happen through `ome init`.

## Config

```bash
ome config get
ome config preview dataDir ~/Documents/Oh-My-Experience
ome config set dataDir ~/Documents/Oh-My-Experience
```

## Uninstall

```bash
ome uninstall
ome uninstall --provider all
ome uninstall --keep-hooks
ome uninstall --keep-skill
ome uninstall --delete-library --yes
```

`ome uninstall` removes selected prompt-time hooks and matching OME skills, but
keeps the experience library by default. Deleting the library is irreversible
and requires `--delete-library --yes` or `--delete-library --force`.

## Language Behavior

Human CLI output is English only, including on non-English systems. Localized
documentation can still live under locale paths such as `/zh/`.

JSON output field names stay stable English.
