# OME Retrospective Audit Schema & Internal Reference

> This appendix holds the machine-readable audit fields, candidate JSON mapping, and legacy source details so the main guide (`references/reflect-retrospective.md`) stays short and readable. Only read this when writing formal `ome reflect` JSON artifacts or troubleshooting Spool / legacy `user-index` runs.

## 1. Source Coverage Enum & Audit Fields

Before writing candidates via `ome reflect candidates <runId> --from-file <json>`, populate real values (not placeholders):

| Field | Meaning |
| --- | --- |
| `focusLens` | Topic focus string, or `""` when broad |
| `sourceCoverage` | `all-accessible` \| `bounded` \| `user-provided` \| `manual` \| `unknown` (never generate candidates on `unknown`) |
| `searchedSources` | Actual providers, tools (`ai-history`, `user-index`, `spool`), query families, and time window |
| `unavailableSources` | Unreachable sources |
| `noiseFilters` | Concrete filters applied (e.g. `< 2 KB` probes, scheduled tasks, subagents, test sessions) |
| `evidenceClusters` | Clustered recurring patterns |
| `userCorrections` | Original user rejections/corrections |
| `rejectedInterpretations` | Hypotheses disproved by raw turns |
| `activeCardOverlapQa` | Overlap check against active cards (`references/similarity-check.md`) |
| `remainingEvidenceGaps` | Honest coverage gaps |
| `userOnlyIndexBuilt` / `nativeSourcesCovered` / `queryFamilies` / `contextReplaySamples` | Structured flags for native `ome source user-index` runs |
| `spoolSupplement` | `unavailable` \| `skipped` \| `used` (never leave `unknown` after checking `ome source status`) |

## 2. Candidate Field Mapping & Recall Quality

| Field | Requirement |
| --- | --- |
| `summary` | One plain-language sentence stating when the rule applies and what to do |
| `rule` | Short, structured actionable steps in plain language (avoid one giant paragraph) |
| `criteria.use_when` | Natural phrases matching how the user actually asks |
| `criteria.ignore_when` | Clear non-trigger boundaries and past false-positive cases |
| `recall.triggers` | Short anchors attested in real user wording (not invented jargon) |
| `engine_hints` | Optional; only add valid signal IDs that reduce false positives/misses |
| `scope` | `global` or `project` (`project_key` / `project_keys`, optional `module_path`) |
| `applies_to` | Only the phases backed by evidence (`inspect`, `edit`, `verify`, `deliver`; keep narrow) |
| `sourceRefs` | Traceable session IDs and turn numbers |

## 3. Approval Lifecycle & Post-Activation Check

1. Lifecycle is strictly one-way: `candidate -> draft -> active -> archived`.
2. Write via CLI only: `ome reflect start` → `ome reflect candidates` → `ome reflect decide` → `ome reflect apply --dry-run` → `ome reflect apply` → `ome experience enable <id>`.
3. `experience-review.md` is the user-facing draft approval page (4 sections only: summary, trigger timing, reusable rule in an `agent-rule` fence, approval decision). Do not dump raw JSON or internal run IDs as the main user result.
4. After enabling an active card, verify recall with `ome match "<realistic user prompt>" --json` and `ome doctor`.

## 4. Legacy Native Index & Spool Fallback

When `ai-history` is not installed, fall back to:
- `ome source user-index build --provider all --json`
- `ome source user-index search "<query>" --index <file> --json`
- `ome source user-index markers --index <file>` (aborts, rejected tool calls, repeated identical user prompts)
- `ome source user-index show <hit-id> --index <file> --context 3 --json`
- Keep Spool optional (`ome source status`); missing Spool is not an evidence gap.
