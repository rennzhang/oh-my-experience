---
title: Hook Events
status: active
---

# Hook Events

This page documents the hook event currently wired into the installed OME hook
runtime.

## Normalized Event Names

```text
prompt.submit
stop.review  (opt-in via hooks.stopReview.enabled)
```

## Prompt Submit

Used for prompt-time recall when a user submits a prompt (always required when a provider is enabled).

Provider mappings:

| Provider | Pre-invocation (required) | Post-turn self-review (optional) |
| --- | --- | --- |
| Codex | `UserPromptSubmit` -> `prompt.submit` | `Stop` -> `stop.review` |
| Claude | `UserPromptSubmit` -> `prompt.submit` | `Stop` -> `stop.review` |
| Cursor | `beforeSubmitPrompt` -> `prompt.submit` | — |
| OMP (OhMyPi) | `before_agent_start` -> `prompt.submit` | `session_stop` -> `stop.review` |
| Antigravity CLI (`agy`) | `PreInvocation` -> `prompt.submit` | `PostAgentResponse` -> `stop.review` |

OMP maps `before_agent_start` to the same `prompt.submit` runtime event.
Its extension delivers the returned `additionalContext` without rewriting
`prompt` or `systemPrompt`; matching and event logging remain in the shared
runtime. An installed extension or rendered context alone does not prove the
model used the reminder.

Hook log event:

```json
{
  "id": "uuid",
  "kind": "hook",
  "schemaVersion": 2,
  "engineVersion": "sparse-v2",
  "scorerVersion": "bm25f-evidence-v2",
  "libraryFingerprint": "sha256",
  "cardSetFingerprint": "sha256",
  "globalCardSetFingerprint": "sha256",
  "configFingerprint": "sha256",
  "event": "prompt.submit",
  "provider": "codex",
  "sessionId": "optional-session-id",
  "turnId": "optional-turn-id",
  "promptHash": "sha256",
  "rawPrompt": "present only when privacy.saveRawPrompt is true",
  "taskEnvelope": {
    "summaryHash": "sha256",
    "taskTypes": ["ui"],
    "files": ["hashed-file-token"],
    "commands": ["hashed-command-token"],
    "risks": ["hashed-risk-token"],
    "surfaces": ["hashed-surface-token"],
    "keywords": ["hashed-keyword-token"],
    "length": 30
  },
  "projectContext": {
    "hasProject": true,
    "projectKeyHash": "sha256",
    "modulePathHash": "sha256",
    "source": "git"
  },
  "libraries": [
    { "scope": "global", "exists": true, "readable": true, "warningCount": 0 },
    { "scope": "project", "exists": true, "readable": true, "warningCount": 0 }
  ],
  "queryVariants": ["hashed-query-variant"],
  "candidateStage": {
    "available": true,
    "complete": true,
    "count": 1,
    "truncated": false,
    "unavailableReason": null,
    "cards": [
      {
        "id": "browser-validation",
        "libraryScope": "project",
        "score": 80,
        "rawScore": 12.7,
        "rankScore": 32.1,
        "postSelectionScore": 80,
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
  "selectionStage": {
    "selectedCardIds": ["browser-validation"],
    "cards": [
      {
        "id": "browser-validation",
        "libraryScope": "project",
        "score": 80,
        "rawScore": 12.7,
        "rankScore": 32.1,
        "postSelectionScore": 80,
        "priorityScore": 7,
        "evidenceFamilies": ["triggers", "signals"],
        "strongAnchor": true,
        "eligible": true,
        "selected": true,
        "rejectionReason": null,
        "reasons": [
          { "field": "ruleSignals", "term": "ui_surface", "weight": 48, "kind": "UI, frontend, or browser surface wording" }
        ]
      }
    ]
  },
  "matchedCards": [{ "id": "browser-validation", "libraryScope": "project", "score": 80 }],
  "matched": true,
  "renderedCardIds": ["browser-validation"],
  "rendered": true,
  "contextTruncated": false,
  "baseline": {
    "enabled": true,
    "available": true,
    "deliveredCardIds": ["baseline-discipline"],
    "omittedCardIds": [],
    "chars": 96,
    "setFingerprint": "sha256",
    "skipReason": null
  },
  "menu": {
    "enabled": true,
    "offered": true,
    "injected": true,
    "cardIds": ["browser-validation", "git-commit-safety"],
    "chars": 420,
    "available": 12,
    "reason": "low-confidence"
  },
  "deliveryStatus": "unknown",
  "injected": true,
  "durationMs": 42,
  "budgetUsedChars": 860,
  "error": null,
  "createdAt": "2026-05-28T00:00:00.000Z"
}
```

`baseline` is optional and only present for events produced after the baseline
channel shipped. It records the always-on channel separately from matching:
`deliveredCardIds` are the cards that actually made it into the rendered block,
`omittedCardIds` are the cards that did not fit the budget, `skipReason` is
`disabled`, `empty`, `cadence`, or `budget`, and `chars` counts card blocks only,
not the framing paragraph.

Baseline delivery never changes `matched`, `selectionStage`, `renderedCardIds`,
`rendered`, or `contextTruncated`. A turn that only delivers baseline cards
reports `matched: false` and an empty `renderedCardIds`; the baseline block is
not a match and must not be counted as one.

`menu` is optional. It records the low-confidence index: `offered` means the
trigger condition fired, `injected` means entries fit the budget, `cardIds` are
the rendered candidates, and `reason` is `disabled`, `not-needed`,
`low-confidence`, or `empty`. Menu delivery does not change `matched`,
`selectionStage`, `renderedCardIds`, or `rendered`; it is a separate recall
channel and must not be counted as a match.

Required fields after normalization:

- `event`
- `provider`
- `schemaVersion`
- `engineVersion`
- `scorerVersion`
- `promptHash`
- `taskEnvelope`
- `candidateStage`
- `selectionStage`
- `renderedCardIds`
- `deliveryStatus`
- `createdAt`

Hook logs always store a prompt hash, sanitized task envelope, hashed query
variants, and matched-card evidence. When `privacy.saveRawPrompt` is explicitly
enabled, the same event also stores the submitted prompt as plaintext in
`rawPrompt`. The field is absent by default.

Schema v2 separates stages and avoids claiming more than the runtime can know:

- `matched` and `selectionStage` mean that retrieval selected cards;
- `rendered` and `renderedCardIds` mean those cards were included in the
  generated additional context;
- `contextTruncated` means selected cards were omitted by the context budget;
- `candidateStage.count` is the evaluated total, while `truncated` says whether the bounded `cards` list omitted rows;
- `deliveryStatus` is `unknown`, because OME cannot observe whether the host or
  model consumed the generated context;
- `injected` is a deprecated compatibility alias for `rendered`; it does not
  prove delivery;
- candidate diagnostics may be marked unavailable or incomplete when the
  runtime cannot collect the full candidate stage within the hook budget.

Engine/scorer versions and card-set/configuration fingerprints allow stats to
separate the current comparable snapshot from cumulative historical events.
The comparable `current` view is intentionally global-library only: it filters
on the current global card-set and retrieval configuration and excludes project
cards from its match/render counts. `cumulative` retains every schema generation
and project-card event for historical analysis. Compatibility fields such as
`coverageRate` and `renderRate` mirror the global `current` view.

Hook logs are written to the global `dataDir`. Project libraries are read for
recall, but prompt-time match and hook paths do not write project events.

## Stop Self-Review (`hook-stop`)

Opt-in post-turn self-review (`hooks.stopReview.enabled: true`) writes a
separate `kind: "hook-stop"` record to the global `events.jsonl`:

```json
{
  "id": "uuid",
  "kind": "hook-stop",
  "schemaVersion": 1,
  "provider": "codex",
  "sessionId": "optional-session-id",
  "turnId": "optional-turn-id",
  "mode": "all-recalled",
  "decision": "block",
  "skipReason": null,
  "recalledCardIds": ["browser-validation"],
  "reviewedCardIds": ["browser-validation"],
  "latencyMs": 4,
  "createdAt": "2026-12-24T03:00:00.000Z"
}
```

Possible `decision` values are `"block"` (single-fire self-review prompt
returned) and `"skip"`. Common `skipReason` values include `"disabled"`, `"reentry"`, `"already-reviewed"`,
`"already-reviewed-in-session"`, `"no-recalled-cards"`, `"mode-filtered"`,
`"already-cited"`, `"irrelevant-to-turn"`, and `"casual-turn"`.
