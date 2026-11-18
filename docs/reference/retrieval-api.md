---
title: Retrieval API
status: active
---

# Retrieval API


## Input

```json
{
  "prompt": "Fix UI and validate in browser",
  "provider": "codex",
  "cwd": "/path/to/project",
  "limit": 4,
  "budget": {
    "maxChars": 6000
  }
}
```

## Optional local semantic evidence

CLI matching, hooks, and recall evaluation use the asynchronous
`recallCardEntriesDetailed(cards, prompt, { dataDir, config, timeoutMs,
matchOptions })` entrypoint. It first applies the existing lexical admission
contract and only prepares semantic evidence when lexical recall abstains.
`config` is the `retrieval.semantic` object; `matchOptions` carries the usual
threshold, limit, project context, and timeout selection policy. One deadline
covers lexical matching, semantic preparation, and final selection.

The pure `matchCardEntriesDetailed` API remains synchronous. Callers explicitly
preparing evidence can still pass the result of
`await prepareSemanticRecall(cards, prompt, { dataDir, config })` as
`options.semantic`, with the same config as `options.semanticOptions`. This
lower-level preparation API always requests inference when enabled.

Evidence is keyed by `semanticCardIdentity(card)`, which includes the library
scope and card ID. The model reads titles and short summaries; it separately
compares the query against each exclusion condition. Validated semantic
similarity can satisfy relevance without a lexical anchor, but cannot bypass
project applicability, lifecycle, required signals, intent gates, or exact
exclusions. It also retains fuzzy-negative score penalties and the configured
admission threshold. Exclusion contrast only withholds semantic augmentation;
it does not revoke an independently valid lexical match.

Semantic supplementation runs only when no lexical candidate passes admission.
It can add at most one card: the nearest semantic topic must lead other logical
cards by at least `0.05` cosine. Ambiguous topics abstain. If the nearest card
fails an applicability or exclusion gate, a less relevant card is not promoted
in its place.
Pure discussion or explanation requests require the nearest card to explicitly
include that intent mode before it can be added through semantic evidence.

When enabled, `diagnostics.semantic` reports `ready`, `unavailable`, or `skipped`
and its reason. `skipped` means inference was unnecessary: a lexical match,
no applicable cards, a zero selection limit, or an exhausted lexical deadline.
Neither vector creation nor inference changes cards or stores raw queries.
Model installation is explicit; recall performs no network downloads.

When semantic preparation succeeds, diagnostics identify the engine as
`hybrid-v1` and the scorer as `bm25f-semantic-evidence-v1`. Disabled, skipped, or
unavailable inference retains the sparse identifiers and reports the semantic
availability separately. Hook events use these same
identifiers.

## Task Envelope

```json
{
  "summary": "Fix UI and validate in browser",
  "language": "en",
  "taskTypes": ["ui"],
  "surfaces": ["ui"],
  "risks": [],
  "operations": ["fix"],
  "constraints": [],
  "files": [],
  "commands": [],
  "intentModes": ["execute"],
  "ruleSignals": [
    {
      "id": "explicit_execute",
      "polarity": "positive",
      "weight": 8,
      "reason": "explicit execution wording"
    },
    {
      "id": "ui_surface",
      "polarity": "positive",
      "weight": 8,
      "reason": "UI, frontend, or browser surface wording"
    }
  ],
  "keywords": ["UI", "browser", "validate"],
  "negativeKeywords": [],
  "segments": ["Fix UI and validate in browser"],
  "length": 30
}
```

## Match Output

```json
{
  "rank": 1,
  "id": "browser-validation",
  "title": "Browser Validation",
  "score": 82,
  "rawScore": 12.4,
  "rankScore": 32.1,
  "postSelectionScore": 82,
  "evidenceFamilies": ["triggers", "signals"],
  "strongAnchor": true,
  "recallPolicy": "must",
  "risk": "high",
  "confidence": "high",
  "summary": "Open the real browser after UI changes.",
  "card": {
    "libraryScope": "project"
  },
  "reasons": [
    { "field": "triggers", "term": "browser validation", "weight": 52, "kind": "phrase-exact" },
    { "field": "ruleSignals", "term": "ui_surface", "weight": 48, "kind": "UI, frontend, or browser surface wording" }
  ],
  "similarCards": []
}
```

Cards whose active-card `scope` does not match the detected `projectContext`
are filtered out before scoring.

The CLI explain surface wraps the same data with envelope and query diagnostics:

```bash
ome match "Fix UI and validate in browser" --explain --json
```

```json
{
  "ok": true,
  "threshold": 40,
  "limit": 4,
  "diagnostics": {
    "engineVersion": "sparse-v2",
    "scorerVersion": "bm25f-evidence-v2",
    "threshold": 40,
    "limit": 4,
    "inputCardCount": 1,
    "applicableCardCount": 1,
    "baselineExcludedCardIds": [],
    "evaluatedCardCount": 1,
    "timedOut": false,
    "complete": true,
    "candidateListTruncated": false,
    "abstained": false,
    "abstainReason": null,
    "selectedCardIds": ["browser-validation"],
    "candidates": [
      {
        "id": "browser-validation",
        "libraryScope": "project",
        "score": 82,
        "rawScore": 12.4,
        "rankScore": 32.1,
        "postSelectionScore": 82,
        "priorityScore": 7,
        "evidenceFamilies": ["triggers", "signals"],
        "strongAnchor": true,
        "eligible": true,
        "selected": true,
        "rejectionReason": null,
        "reasons": []
      }
    ]
  },
  "queryVariants": ["Fix UI and validate in browser", "ui test browser validate"],
  "projectContext": {
    "projectKey": "github.com/example/app",
    "modulePath": "apps/web",
    "source": "git"
  },
  "libraries": [
    { "scope": "global", "exists": true, "readable": true },
    { "scope": "project", "exists": true, "readable": true }
  ],
  "matches": [
    {
      "rank": 1,
      "id": "browser-validation",
      "score": 82,
      "rawScore": 12.4,
      "rankScore": 32.1,
      "postSelectionScore": 82,
      "evidenceFamilies": ["triggers", "signals"],
      "strongAnchor": true,
      "card": {
        "libraryScope": "project"
      },
      "reasons": [
        { "field": "ruleSignals", "term": "ui_surface", "weight": 48, "kind": "UI, frontend, or browser surface wording" }
      ],
      "similarCards": [
        {
          "id": "browser-validation-overlap",
          "title": "Browser smoke checklist",
          "score": 82,
          "reason": "title, triggers, or topics are highly similar"
        }
      ]
    }
  ],
  "additionalContext": "# OME 命中的经验卡\\n\\n命中卡只是可选提醒，不要求照做。\\n- 选择：可以整张采用、只取有用部分，或忽略不贴合本次任务的卡。\\n- 行动前：如果有帮助，用一句话说明 OME 提醒你考虑了什么，然后继续。\\n- 收尾：如果用了卡，说明用了几张，并只附上实际采用的 `采用后链接`；没用就省略这一行。\\n..."
}
```

`libraries` describes the global/project library stack used for the match.
Project cards include `libraryScope: project`; their rendered full-card command
uses `ome experience show CARD_ID --scope project --section rule`.

`similarCards` lists near-duplicates that were omitted from the ranked output.
The renderer can mention them as omitted related cards, but it should not inject
duplicate full lessons.

Score fields have separate contracts:

- `score` is the corpus-size-stable `0-100` evidence score used for the
  configured threshold;
- `rawScore` is the BM25F sparse value used only as a ranking channel;
- `rankScore` is the deterministic reciprocal-rank-fusion result;
- `postSelectionScore` is the evidence score after the selection pipeline;
- `priorityScore` appears in candidate diagnostics as a non-relevance
  tie-breaker derived from card metadata.

`diagnostics` makes rejection and abstention inspectable without logging a raw
prompt. It reports the retrieval versions, counts, completeness, selected ids,
and a bounded candidate list. `candidateListTruncated` explicitly says whether
that list omitted rows while `evaluatedCardCount` retains the total. Rejected candidates retain `rejectionReason` and
positive/negative reasons. When no candidate clears the evidence contract,
`abstained` is true and `matches` is empty; the engine does not fill the limit
with weak cards.

`ruleSignals` are registered internal recall hints derived from the prompt.
Positive engine hints provide evidence or routing gates; negative hints suppress
only their declared targets. They are heuristic signals, not the final usage
standard. Hook context renders natural-language criteria and match reasons
instead of exposing hint ids.

`additionalContext` uses a fixed Chinese instruction frame and contains only
compact index information. Card rule bodies are not injected. Matched cards are
optional reminders, not proof that the agent used them. The frame gives the
agent choice: apply a whole card, use useful parts, or ignore matches that do
not fit. The agent should fetch the rule only when a card applies, and mention
only cards it actually used in the final response. That disclosure line should
state the number of OME experience cards used and include only the rendered
`采用后链接` values.
Card titles are rendered as Markdown links to the relevant experience card
paths.
When a card declares `applies_to`, its header carries the phase label:

```text
1. [high risk][must][applies: edit, verify] Browser Validation (browser-validation)
```

The label is informational. It does not affect score, ranking, or eligibility.

Baseline cards never enter this channel. `diagnostics.baselineExcludedCardIds`
lists the active `baseline: true` cards that were removed before scoring, so a
missing match for such a card is explainable.

## Low-Confidence Menu

`buildRecallMenu(cards, prompt, options)` and
`buildRecallMenuFromCandidates(candidates, prompt, options)` render a compact index of
active cards for turns where matching is weak. The hook calls the candidate
variant so it reuses the scores it already computed.

The hook enables it only when `retrieval.menu.enabled` is true and either no
card passed admission or the top match is below
`minScore + retrieval.menu.scoreMargin`. Candidates are filtered before
rendering: a weak hit (admitted card or nonzero evidence score), a domain-token
match on `category`, or an operation-phase match between the prompt intent and
`applies_to`. Hard-gate rejects (negative triggers, blocked/required signals,
intent exclusions) never enter. Each entry is rendered as
`[field · operation phases] title (id)` followed by a description line;
`未标注` means the card has no `applies_to` annotation yet. The model must fetch
the rule with `ome experience show <id> --section rule` when a card applies. The
menu has its own `maxChars` budget: a long description is truncated to fit; only
a card whose header cannot fit is omitted.

The menu is not a match: `matched`, `selectionStage`, `renderedCardIds`, and
precision/abstention metrics remain unchanged. Hook telemetry records it in the
separate `menu` block.

## Budgeted Context

```json
{
  "cards": ["browser-validation"],
  "additionalContext": "...",
  "truncated": false,
  "budgetUsedChars": 1200
}
```
