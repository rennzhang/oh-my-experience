---
title: Experience Card Schema
status: active
---

# Experience Card Schema


## Card Shape

```yaml
schema: ome-card
id: browser-validation
status: active
title: Browser Validation
category: Testing
summary: When a UI-facing change can affect visible behavior, the common mistake is to stop at static checks or internal calls; validate the real user path in a browser and ignore backend-only work.
criteria:
  use_when:
    - UI or browser validation
    - visible frontend change
  ignore_when:
    - pure backend migration
    - UI wording is only an example
engine_hints:
  positive:
    - ui_surface
  negative:
    - ui_surface_noise
recall:
  policy: must
  risk: high
  confidence: medium
  triggers:
    - browser validation
    - UI verification
  topics:
    - frontend
    - test
scope:
  level: project
  project_key: github.com/example/app
  module_path: apps/web
applies_to: [inspect, verify]
language: en
```

````markdown
## What This Card Is For

When a UI-facing change can affect visible behavior, the common mistake is to
stop at static checks or internal calls; validate the real user path in a browser
and ignore backend-only work.

## Usage Criteria

Use:
- UI or browser validation
- visible frontend change

Do not use:
- pure backend migration
- UI wording is only an example

Recall policy: must.
Risk: high.

## Full Rule

```text
Open the real UI, exercise the user-visible path, check the viewport, and inspect
the browser console before calling a UI-facing change complete.
```
````

## Body Sections

Active cards are Markdown cards. The frontmatter is the compact machine index;
the body is the human-readable card and the source for the full reusable rule.

The body has three stable sections:

- `What This Card Is For`: a plain-language introduction.
- `Usage Criteria`: short key-value lines for human review.
- `Full Rule`: the complete retrospective rule in a fenced text block.

`ome experience show CARD_ID --section rule` reads the full rule from the card.
Hook context does not inject the full rule; it injects only a compact candidate
index: title, id, summary, scope, usage criteria, match reason, rule command,
and final-report link. The agent fetches the full rule only if the card applies.

Write `summary` as one complete sentence with three parts: when the card applies,
the common wrong turn, and the correct action or exclusion boundary. Keep it
short enough for hook context, but complete enough for model judgment.

## Language

This is a self-use library: model-facing OME prose is Chinese. Card content
defaults to Chinese; English content is allowed when the source wording is
English. There is no parallel bilingual frame to maintain.

The hook frame, menu, and field labels are fixed Chinese. User-authored card
content is not translated in the hot path. If a card is written in English, the
Chinese frame around it stays unchanged.

Cross-language recall is handled with triggers and aliases when it matters, not
with a hook-time translation layer. Direct source evidence may keep its original
language in retrospective audit records.

`auto` and `mixed` remain compatibility states. New cards should use `zh`, or
`en` when the source is English-only.

## Retrieval Fields

Retrieval fields should describe when the lesson is useful, not just what nouns
appear in the lesson.

- `criteria.use_when`: short workflow-entry phrases. Good entries are close to what a
  user would say when the lesson should apply, such as `run git status before
  commit` or `validate UI in browser`.
- `criteria.ignore_when`: common near misses. Use them for documentation
  examples, explain-only prompts, business uses of overloaded words, or tasks
  where the lesson is explicitly noise. Containing an exact normalized phrase
  is a hard exclusion; fuzzy overlap is negative evidence rather than an absolute
  match.
- `recall.triggers`: the compact trigger list used by the matcher.
- `recall.topics`: broad taxonomy such as `git`, `frontend`, or `runtime`.
  Topics help recall, but should not be the only reason a precise card matches.
- `scope.level`: where the card may apply. Use `global`, `project`,
  `project-family`, or `workflow`.
- `scope.project_key`: the project identity used for project matching, such as
  a repository key. The runtime also accepts canonical aliases derived from Git
  provenance: the main worktree name, the current worktree directory name, the
  package name, and the repository basename.
- `scope.level: workflow`: a cross-project workflow whose launch cwd is not
  meaningful. A workflow card is recallable from any project based on its
  triggers; `workflow_projects` records the involved repositories as metadata,
  not as a project gate. It cannot also declare `project_key`, `project_keys`,
  or `module_path`.
- `scope.workflow_projects`: optional metadata for a `workflow` card, such as
  the source and target repositories. It does not filter recall.
- `scope.module_path`: optional path inside the project, such as `apps/web`.
  Matching normalizes separators and case. For a card that still carries an
  absolute path from an older worktree, a relative current path may match by
  suffix after the project identity already matched.
- `scope.exclude_projects`: optional project identities that must not recall
  this card. Matches any current project alias, package name, or directory name.
  A repo name such as `schoolroom` also matches a full `host/group/schoolroom`
  project key.
- `engine_hints.positive`: registered internal recall hints for task shapes OME
  can detect reliably. It is the required-any group: when several ids are
  listed, at least one positive signal must be present. Routing hints such as
  `ui_surface`, `goal_execute`, or
  `worktree_diff_operation` are gates as well as positive evidence: if the
  prompt does not contain that task shape, generic words such as "real" or
  "validation" cannot recall the card.
- `engine_hints.required_all`: optional strict conjunction. Every registered
  signal in this list must be present. Use it only when all listed task shapes
  are genuinely necessary; overusing it causes false negatives.
- `engine_hints.negative`: internal recall hints that suppress common false
  positives. A negative signal only suppresses the positive targets declared
  by its registry definition.

Engine hints are not the source of truth for human or model judgment. They are
heuristics. Hook context shows natural-language usage criteria and natural
match reasons, not internal hint ids.

Signal ids come from the shared registry rather than a scorer-local whitelist.
Each registry definition declares polarity, routing behavior, matching
patterns, negative targets, and ownership metadata:

- `source: generic` identifies a task shape suitable for the open-source core;
- `source: pack` and a non-empty `pack` identify a bundled domain or product
  pack.

This metadata keeps product-specific language out of the generic contract while
keeping built-in extensions organized. The registry is compiled into the
package; there is no runtime third-party signal registration API. Card files
store only the signal ids. Unknown ids should be reported by card validation
instead of being silently treated as working routing hints.

Bundled signal examples:

| Signal | Source | Pack | Use |
|---|---|---|---|
| `ui_surface` | generic | - | Real UI, browser, viewport, or frontend validation surface. |
| `ui_surface_noise` | generic | - | UI wording is explicitly described as noise; targets `ui_surface`. |
| `worktree_diff_operation` | generic | - | Dirty worktree, diff, stage, or commit-scope operation. |
| `provider_adapter_boundary` | generic | - | Provider hook/runtime boundary work. |
| `dispatch_runtime_development` | pack | `ai-dispatch` | Development of ai-dispatch provider, routing, resume, or stream runtime; ordinary dispatch use is excluded. |
| `control_plane_worker_divergence` | pack | `agent-ops` | Capacity, lease, or queue state diverges from live worker evidence. |
| `control_plane_divergence_ruled_out` | pack | `agent-ops` | An apparent capacity, lease, or worker mismatch was explicitly disproved; suppresses divergence routing. |
| `runtime_reference_context` | generic | - | Runtime wording appears only in docs, fixtures, simulations, UI copy, hypotheticals, or prohibitions; suppresses runtime-development and divergence routing. |
| `dispatch_tool_use_context` | pack | `ai-dispatch` | ai-dispatch is invoked as a tool to work on another target; suppresses runtime-development routing. |
| `external_model_review` | generic | - | External or multi-model review with source anchors and decision boundary. |
| `goal_execute` | pack | `agent-goal` | Agent goal or full-closure execution. |
| `goal_example_discussion` | pack | `agent-goal` | Goal wording only inside docs, examples, or explanations. |
| `ome_review_surface` | pack | `ome` | OME draft approval or experience-library governance. |
| `historical_session_lookup` | pack | `spool` | Historical session or conversation evidence lookup. |

The registry is the authoritative list. The examples above are illustrative,
not a second whitelist that consumers should copy.

Persisted frontmatter uses these groups:

```yaml
engine_hints:
  positive: [ui_surface, design_source_alignment] # at least one
  required_all: [explicit_execute, real_validation] # every item
  negative: [ui_surface_noise]
```

Examples:

- Do not make `git` alone a trigger for dirty-worktree safety. Use precise
  natural-language criteria and, when helpful, an engine hint such as
  `worktree_diff_operation`.
- Do not make `/goal` alone enough for a goal-execution card. Also block
  `goal_example_discussion` so docs examples do not recall the card.
- Do not make `Spool` enough for a session handoff card. Require
  `historical_session_lookup`.

## Lifecycle

Reflect candidates are not cards yet. Only `active` cards are recallable.

```text
candidate -> draft -> active -> archived
```

Field naming in Markdown frontmatter should use snake_case inside nested
objects. Runtime APIs may use camelCase internally, but reference docs should
present the persisted frontmatter form.

## Categories

`category` is first-class metadata, not a `sources` convention. Reflect
candidates should include a category when generated; if omitted, the CLI infers
one from title, topics, triggers, and lesson text. Users may override the
candidate category before applying a reflect run; new category names are stored
directly on candidates and cards.

## Provenance

Active cards keep the card surface small. Dates, raw sources, `origin`, and
`source_refs` stay in retrospective runs, operation logs, backups, and generated
indexes when needed; they are not part of the main active-card Markdown surface.

## Topics And Scope

`topics` describe what the card is about, such as `frontend`, `git`, `runtime`,
or `review`. They are used for matching and filtering.

`scope` describes where the card may be recalled:

- `global`: usable in any project, unless `scope.exclude_projects` lists the
  current project.
- `project`: recall only when the current project key matches.
- `project-family`: recall when the project family matches, such as the same
  GitHub owner.
- `workflow`: recall by narrow triggers for a procedure that spans repositories;
  cwd is not a gate.
- `exclude_projects`: keep an otherwise matching card out of named
  repositories. This is the project-identity equivalent of `ignore_when`.
- A `global` card that also sets `project_key` or `project_keys` is a
  contradiction: `ome doctor` reports it and runtime never matches, so a typo
  cannot silently widen a scoped card to every repository.
- `scope.project_keys`: several project identities with any-of semantics. Use it
  instead of `scope.project_key` when one lesson genuinely covers more than one
  repository. Setting both fields is a `ome doctor` error; recall reads
  `project_keys` and ignores the single value.
- `scope.project_keys` cannot be combined with `scope.module_path`, even with a
  single entry: `ome doctor` reports it and runtime never matches. Use
  `scope.project_key` for one repository plus a module path, or drop the path.
- A `workflow` card is for a procedure that spans repositories and may be
  launched from any control repository. Use `workflow_projects` only as
  metadata; do not use it as a cwd gate. Because the cwd does not identify the
  card, its title and summary must name the product or workflow and the
  relevant source/target roles; the model may see only those fields in the
  menu.
- A `global` card must not declare `workflow_projects`; a `workflow` card must
  not declare `project_key`, `project_keys`, or `module_path`.
- `exclude_projects` is evaluated before any positive scope, so a card cannot
  re-include a project it excludes.

The hook uses this metadata at prompt time to keep broad cards broad and scoped
cards scoped.

## Operation Phases

`applies_to` records which step of the work a lesson governs. It is an
annotation for the model, not a recall gate: matching still uses triggers,
scope, and engine hints.

```yaml
applies_to: [edit, verify]   # first entry is the primary phase
```

Closed vocabulary:

| Value | Meaning |
|---|---|
| `inspect` | reading, investigating, confirming the source of truth |
| `edit` | writing files, refactoring, deleting |
| `verify` | running, testing, validating through the real entry |
| `deliver` | finishing, committing, reporting the artifact |
| `communicate` | answering, explaining, document wording |

Rules:

- Empty means unlabeled, not "applies nowhere". Unlabeled cards are delivered
  without the label and are only an informational `ome doctor` warning.
- Unknown values are a `ome doctor` error, the same way unknown signal ids are.
- More than three values is a warning: the card is probably trying to cover too
  much. Split it when the triggers differ per phase, keep it multi-valued when
  one trigger set governs every listed step.
- `applies_to` never changes score or eligibility, and it is not indexed for
  lexical matching.
- Retrospectives should set it from the steps the session actually performed,
  and leave it empty when the evidence does not show a step.

Matched context renders it on the card header as
`[applies: edit, verify]`; the baseline block renders it after the scope tag.

## Baseline Cards

`baseline: true` moves an active card to the second delivery channel: it is
injected on a schedule instead of competing for a match.

```yaml
baseline: true
```

- Baseline cards are removed from the matching candidate set before scoring, so
  they never appear in `matched`, `selectionStage`, precision, or abstention.
- Membership follows the card: a card in the global library is always-on; a
  card in a project library is always-on inside that project. The same id in
  both places is delivered once, and the project card wins.
- Delivery cadence follows `retrieval.baseline.refreshEveryTurns` in the global
  config and the session id from the host. Turn 1 always delivers, then 1, 6,
  11 with the default `5`. Without a session id OME delivers every turn.
- Only `title`, `id`, `applies_to`, and `rule` are rendered. Summary and usage
  criteria are matching-only fields and are ignored here.
- `recallPolicy: off` disables baseline delivery too. `recall.triggers`,
  `engine_hints`, and `intent_modes` do not participate.
- Each library has its own character budget, plus one total budget. A card that
  does not fit is omitted whole, never truncated mid-rule.
- A draft or archived card with `baseline: true` is ignored and reported as a
  doctor warning.
