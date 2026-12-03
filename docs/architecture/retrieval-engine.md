---
title: Retrieval Engine
status: active
---

# Retrieval Engine

## Product Importance

Retrieval quality is the core product asset. A good reflect workflow creates
cards, but a good retrieval engine makes those cards matter during real work.

The product optimizes for precise prompt-time candidates, not maximum recall.
A matched card is not a command; it is a compact candidate that the agent must
apply only when the workflow meaning fits the current task.

## Pipeline

```text
matcher.normalize
  -> matcher de-noise and segment
  -> matcher task envelope
  -> signal registry detection
  -> matcher query variants
  -> library stack: global dataDir + optional project library
  -> status, scope, and routing gates
  -> field-aware BM25F candidate ranking
  -> optional local short-summary semantic candidates
  -> bounded lexical evidence scoring
  -> exact negative hard rejects
  -> near-duplicate collapse and project preference
  -> confidence cutoff, abstention, and dynamic top-k
  -> retrieval context budget
  -> retrieval explain and telemetry
```

Implementation:

- `packages/core/src/matcher.ts`: prompt decomposition, language detection,
  command/path extraction, CJK bigram tokenization, code-token splitting, query
  variants, and query plan construction.
- `packages/core/src/signal-registry.ts`: the shared compile-time signal
  contract, including generic signals and bundled product-specific packs.
- `packages/core/src/retrieval.ts`: active-card filtering, project
  applicability filtering, dynamic result selection, near-duplicate collapse,
  reason output, timeout fail-open support, and budgeted context rendering.
- `packages/core/src/retrieval-scoring.ts`: BM25F ranking, bounded evidence
  scoring, intent and signal gates, and positive/negative evidence.
- `packages/core/src/retrieval-contract.ts`: retrieval version identifiers and
  shared default limits, thresholds, budgets, and score bounds.
- `packages/core/src/baseline.ts`: the always-on channel, its per-library and
  total budgets, session cadence, and the fail-open counter.
- `packages/core/src/operation-phases.ts`: the closed `applies_to` vocabulary.
- `packages/core/src/library-stack.ts`: global/project library discovery and
  active-card loading.
- `packages/core/src/similarity.ts`: lightweight card/candidate similarity used
  for merge suggestions and duplicate suppression without external embeddings.
- `packages/core/src/semantic-types.ts`: opt-in defaults, options, and scoped
  card identities shared by config and retrieval.
- `packages/core/src/semantic-model.ts`: explicit model installation and local
  asset verification.
- `packages/core/src/semantic-embedding.ts`: bounded local inference and the
  derived embedding cache.
- `packages/core/src/semantic-service.ts`: authenticated local worker discovery,
  serialized inference, request deadlines, and idle cleanup across CLI processes.

## Two Delivery Channels

Prompt-time recall has two independent channels that share card storage and
telemetry shape, but not their delivery rules:

| | Matched channel | Baseline channel |
|---|---|---|
| Membership | active, applicable, not `baseline` | active, `baseline: true` |
| Trigger | triggers, scope, engine hints, admission contract | schedule only |
| Content | compact card index | `rule` only |
| Budget | `additionalContextMaxChars` | `maxChars` + per-library `setMaxChars` |
| Cadence | every prompt | turn 1, then every `refreshEveryTurns` |

Baseline cards are filtered out before scoring, so they cannot appear in
`matched`, precision, or abstention metrics. The two budgets are separate, so a
long baseline set cannot evict matched cards and a match-heavy turn cannot evict
the standing reminders. The baseline counter is per-session state in the global
data directory; any read or write failure delivers instead of suppressing.

## Recall Tiers

- **L0 matched**: BM25F over card fields plus the admission contract. This is
  the precise path and may abstain.
- **L1 low-confidence index**: when nothing matches, or the top score is below
  `minScore + scoreMargin`, the hook renders a compact index of relevant active
  cards (`id`, title, one-line summary) within `retrieval.menu.maxChars`.
  A weak hit or domain-token match is required. Operation phases only affect
  ranking. Hard-gate rejects and already-rendered matches are excluded.
  The heading and one-line entries share the menu budget.
  This channel is not admission: it does not change `matched`,
  `renderedCardIds`, precision, or abstention, and it has its own budget.
- **L2 baseline**: scheduled standing rules, independent of matching.

The hook reads the persisted card index when its source fingerprint matches the
active Markdown files; otherwise it parses cards tolerantly and skips malformed
files instead of disabling recall for the whole library.

### Why No Database Yet

Measured on this repository's sparse data shape: a 900-card index loads in
~13 ms, while BM25 tokenization and scoring take ~1.6 s; at 30 cards the whole
hook is ~0.2 s and process startup dominates. These are sparse-path observations,
not semantic benchmarks. The optional semantic path uses a derived local file
cache rather than a vector database. Card Markdown and the existing card index
remain authoritative; model vectors can be recreated from them. Revisit storage
when measured card-set size or lookup cost justifies the migration surface.

## Optional Semantic Candidates

`retrieval.semantic.enabled` defaults to `false`. When enabled, OME adds local
embedding evidence to the existing retrieval pipeline. The model is
`Xenova/paraphrase-multilingual-MiniLM-L12-v2`, pinned to revision
`2c4055b12046f11709e9df2c122e59ffbdc2f900`, with 384-dimensional vectors and a
512-token input limit. It uses the quantized ONNX model and its tokenizer.
There is no Magpie or remote embedding-service dependency.

The positive embedding is exactly the card title, a newline, and its short
summary. It does not embed the full rule or copy session transcripts. Each
nonblank negative condition is embedded independently; the strongest negative
cosine is retained. Semantic admission requires a positive cosine of at least
`retrieval.semantic.minSimilarity` (default `0.45`) and a margin of at least
`retrieval.semantic.negativeMargin` (default `0.05`) over that negative evidence.
Existing active-status, recall-policy, project/module scope, intent, routing,
and exact exclusion gates remain in force. Baseline cards remain outside
matching. A similar summary is a candidate, not permission to ignore a card's
applicability contract.

Semantic evidence can establish independent relevance without a lexical anchor.
A failed semantic contrast check only declines that augmentation; it does not
veto an otherwise valid lexical match. Existing fuzzy-negative score penalties
still apply after semantic evidence is considered.

Lexical admission has priority. If any lexical candidate already passes the
existing contract, semantic neighbors add no context. Otherwise the nearest
semantic card may contribute evidence only when it leads the next logical card
by at least `0.05` cosine. At most one semantic-only card is added. Ambiguous
topics abstain; a nearest card rejected by routing or exclusions does not cause
an unrelated runner-up to be injected.
Pure discussion or explanation requests additionally require an explicit
matching `intentModes.include` on the semantic card. This restriction applies
only to semantic supplementation and preserves existing lexical decisions.

The library-scope plus card-id identity keeps global and project cards distinct.
Embedding reuse is keyed by the pinned model identity and exact text hash, so
editing titles, summaries, or exclusions invalidates the affected vectors
without rewriting cards. Derived card and negative vectors live under
`<dataDir>/cache/semantic/<model hash>/`; the cache stores hashes and vectors,
not a second set of editable cards. Query vectors and raw prompt text are not
persisted by semantic recall. The existing opt-in raw-prompt telemetry setting
is independent of this cache.

Installation is explicit with `ome semantic install`. It downloads only model
assets, checks their pinned sizes and SHA-256 hashes, and installs the verified
directory atomically. It does not enable recall. The managed directory is under
`<dataDir>/models/`; `retrieval.semantic.modelDir` can select a different local
directory. `ome semantic status` verifies assets without inference or network
access. `ome semantic index --cwd <project>` warms the cache for the actual
global/project library stack, even while the feature is disabled; it performs
no card writes. Enabling uses the existing config setter:

```bash
ome config set retrieval.semantic.enabled true
```

After installation, recall and indexing operate offline. CLI matching, hooks,
and evaluation check lexical admission first. Reliable lexical matches, no
applicable cards, zero selection limits, and exhausted lexical deadlines skip
model work and report the reason as `diagnostics.semantic.status: "skipped"`.

When inference is needed, clients lazily share a detached local worker for the
same canonical data/model directories and runtime build. Its tokenizer and ONNX
session survive individual CLI exits. Inference is serialized behind a bounded
queue over authenticated private sockets (named pipes on Windows); no service
installation or startup task is required. The worker exits after 30 seconds
without work, removing its metadata and socket and releasing model memory.

Verified model asset metadata is checked on each request. A file identity,
size, mtime, or ctime change discards the loaded session and repeats pinned
SHA-256 verification. Edits that restore file size and mtime still invalidate
through ctime. Card-vector files retain their exact-text invalidation contract.

Missing, corrupt, or incompatible assets, inference errors, and deadline expiry
report unavailable semantic evidence and leave sparse retrieval available.
Clients enforce their own deadline outside native ONNX execution: expiry of an
active request terminates its authenticated worker; expiry while waiting does
not terminate another caller's active request. Later requests can start a new
worker after a crash or termination. The default standalone preparation
deadline is 5 seconds, the explicit index deadline is 120 seconds, and hooks
share their remaining `retrieval.hookTimeoutMs` budget (4 seconds by default).
Cold startup or an uncached library can still exhaust that budget. Pre-indexing
reduces card embedding work; worker reuse amortizes model startup until idle exit.

Costs include about 135 MB of pinned model/tokenizer downloads, additional local
runtime dependencies, model memory while the worker is alive, and a growing
derived vector cache. `status` reads model assets to verify checksums. There is
no remote per-query charge. Quality and latency still require evaluation on
representative prompts; this feature makes no benchmark-gain claim. Enabled
recall evaluation runs local deterministic embedding inference, not remote
model generation.

Set `retrieval.semantic.enabled` back to `false` to return to the sparse path.
The disabled setting leaves the previous retrieval telemetry fingerprint
unchanged. Enabled options participate in that fingerprint, keeping sparse and
semantic snapshots separate.


## Requirements

The retrieval engine must handle:

- English prompts;
- Chinese prompts;
- mixed Chinese and English;
- command names, file paths, package names, and code symbols;
- long prompts with multiple tasks;
- front-end, back-end, deployment, Git, docs, test, and security surfaces;
- must-level cards that should win over weak lexical similarity;
- very long user prompts where the core intent must be distilled without
  storing raw prompt text in logs.

Card language affects retrieval quality because `summary`, criteria, triggers,
and topics are part of the lexical recall surface. When a user naturally works
in Chinese, Chinese cards often recall better than translated English cards: the
future prompt is more likely to reuse the same wording, and the card keeps the
same boundaries the user originally corrected.

## Retrieval v2 Strategy

Retrieval v2 (`sparse-v2`) is local, deterministic, and does not require an
embedding model, vector database, or external search service in its default
configuration. Optional semantic candidates supplement it as described above.
It separates two questions that older sparse scorers often mix together:

1. **Which candidate should rank first?** Field-aware BM25F supplies a sparse
   ranking channel.
2. **Is there enough task evidence to return the card at all?** A bounded
   `0-100` evidence score answers this.

BM25F uses repeated term frequency, a corpus-wide average length for each
field, and standard inverse document frequency. Its raw value is useful for
relative ordering, but it changes when the card library changes. OME therefore
does not compare the raw BM25F value with the configured recall threshold. The
threshold applies to the bounded evidence score, whose scale remains stable
when irrelevant cards are added or removed.

The evidence score combines independent, explainable channels such as exact
trigger phrases, field coverage, technical tokens, CJK lexical evidence, and
registered task signals. Recall policy, risk, and confidence remain card
metadata; they must not turn weak lexical overlap into relevance.

The full strategy is:

- normalize case and punctuation;
- split long prompts into goal, constraints, explicit commands, mentioned
  files, provider surfaces, risk signals, and free keywords;
- retain repeated terms and command/path/code tokens;
- use CJK bigrams and phrase matching;
- match ASCII terms with token boundaries, so `github` does not count as
  `git`;
- only treat text as a command when it has command-shaped syntax, for example
  ``git status`` or ``ome match``;
- apply field weights over title, triggers, aliases, topics, category, summary,
  intent modes, and declared engine hints;
- filter cards by status and scope before scoring;
- resolve positive and negative task signals through one registry rather than
  duplicating routing lists inside the matcher and scorer;
- treat declared routing hints as gates while keeping natural-language
  `criteria.use_when` as the human-readable applicability contract;
- hard-reject a card when the normalized prompt contains an exact
  `criteria.ignore_when` phrase; fuzzy negative evidence may lower confidence,
  but cannot override an exact exclusion;
- load global and project cards into one candidate set when a project library
  exists;
- fuse the BM25F order and evidence order with deterministic reciprocal rank
  fusion, then use only the bounded evidence score for the configured threshold
  and abstention decision;
- collapse near-duplicate cards so the hook context does not repeat the same
  lesson;
- also collapse a starter card into an approved card when they share the same
  explicit rule signal; two approved cards are not collapsed merely because
  they share a broad signal;
- prefer the project-library representative when an equivalent global card is
  present;
- return a dynamic number of cards: every result must independently clear the
  confidence boundary, and a weak tail is not used to fill the configured
  maximum;
- return no cards when evidence is insufficient.

No external search service is required.

## Current Limits

The default engine is sparse, local, and deterministic. Optional short-summary
embeddings broaden the candidate evidence but do not establish full workflow
understanding. Broad overlap remains a failure mode: a card can look relevant
while the actual workflow is different.

Mitigations are layered:

- keep the default hot-path limit small, without forcing the result list to
  reach that limit;
- gate cards with stable routing signals when a trigger word is ambiguous;
- write `use_when` and `ignore_when` as natural language so the agent can make
  the final judgment;
- hard-reject exact `ignore_when` matches;
- apply the threshold to the corpus-size-stable evidence score;
- collapse near-duplicates before rendering context;
- treat documentation/example prompts as near misses for workflow cards such as
  UI validation and `/goal` execution;
- require evals to track precision and over-recall, not only recall.

Recall engine changes are not considered safe unless both the core fixture and
the noisy-library path pass. The noisy-library test keeps one real card among
many broad decoys and verifies that the final context stays precise.

## Signal Registry And Engine Hints

OME runs on the agent hot path, so the production retrieval path stays local,
deterministic, and explainable. It uses a two-stage model:

1. Build lexical candidates from card fields and query variants.
2. Apply natural-language criteria, negative criteria, and engine hints before
   final ranking.

Engine hints use prompt-derived signals as heuristics. Signal definitions live
in one registry. Each definition declares its id, polarity, routing behavior,
patterns, negative targets, and ownership metadata:

- `source: generic` means the signal describes a reusable task shape suitable
  for the open-source core;
- `source: pack` plus a `pack` name means the signal belongs to an optional
  bundled product or workflow pack, such as OME- or agent-goal-specific
  wording.

The current registry is built into the package at compile time. `pack` is
ownership and organization metadata, not a runtime third-party registration
API.

Card `engine_hints` refer to registered ids. Positive hints can provide strong
evidence or a routing gate. Negative hints can suppress only their declared
targets, so one domain's near miss does not penalize unrelated cards. Unknown
signal ids are invalid configuration evidence and should be surfaced by
validation rather than silently becoming a second routing system.

Signals do not replace the card's natural-language `criteria.use_when` and
`criteria.ignore_when`. The latter remain the public applicability contract.

Examples:

- A Git safety card uses a worktree/diff operation hint. Mentioning GitHub as a
  research source is not enough.
- A goal execution card uses a goal-execution hint. Documentation text such as
  "show what happens when the user says /goal" is blocked by
  `goal_example_discussion`.
- A Spool handoff card uses `historical_session_lookup` as a strong positive
  hint. Saying that Spool is an optional scan source is not enough.
- A browser validation card uses `ui_surface` as a strong positive hint and is
  suppressed when UI words are explicitly described as noise, documentation,
  examples, or explanation-only content.
- An architecture-quality card uses `architecture_quality` when the user asks
  for cohesive modules, clean logic, low coupling, or root-cause fixes. A
  provider-boundary card should not win merely because the prompt contains the
  words "retrieval scoring".

The design follows the same direction used by modern retrieval systems:
candidate generation should be broad enough, but final context should pass
field-aware filtering, routing, and confidence selection. OME keeps the current
production path sparse and deterministic. Vector or semantic reranking is an
optional future extension only if held-out evals demonstrate a real gap; it is
not a runtime dependency or a fallback for weak sparse evidence.

## Prompt Decomposition

User prompts are often long and contain several logical layers. The retrieval
engine does not treat the whole prompt as one bag of text.

Envelope fields:

- `summary`: de-noised short task summary;
- `language`: `zh`, `en`, or `mixed`;
- `taskTypes`: UI, hook, git, review, runtime, test, storage, security, docs,
  package, import, config, server;
- `surfaces`: provider and product surfaces such as Codex, Claude, Spool, CLI,
  hook, dataDir, Obsidian;
- `operations`: action words such as implement, review, validate, install,
  migrate, package, dispatch;
- `files`: file paths or extensions mentioned by the user;
- `commands`: command snippets such as `git push`, `npm test`, `ome match`;
- `constraints`: must/should/not, safety, privacy, validation, no-goal;
- `intentModes`: coarse interaction modes such as execute, discuss, or explain;
- `ruleSignals`: prompt-derived signals used by declared engine hints;
- `keywords`: compact multilingual lexical terms;
- `segments`: short prompt slices used for query variants.

Card `rule` and Markdown body content are intentionally not part of the hot
retrieval index. The hook injects a compact card index. If the agent decides a
candidate fits the task, it must fetch the rule with `ome experience show
CARD_ID --section rule`.

The envelope may contain raw prompt fragments in memory during the hook run,
but telemetry schema v2 persists only hashes or derived non-sensitive labels.
It never stores the raw prompt.

## Explainability

Every match should be explainable:

```json
{
  "id": "browser-validation",
  "title": "Browser Validation",
  "score": 82,
  "rawScore": 12.4,
  "rankScore": 32.1,
  "postSelectionScore": 82,
  "evidenceFamilies": ["triggers", "signals"],
  "strongAnchor": true,
  "recallPolicy": "must",
  "reasons": [
    { "field": "triggers", "term": "browser validation", "weight": 5 },
    { "field": "topics", "term": "frontend", "weight": 2 }
  ]
}
```

`ome match --explain --json` exposes the reason model, task envelope, project
context, query variants, ranked cards, and rendered additional context. Its
`diagnostics` object records engine/scorer versions, threshold and limit, input,
applicable, and evaluated counts, timeout/completeness, candidate-list truncation, abstention reason,
selected ids, and bounded candidate diagnostics. Candidate rows distinguish
`score`, `rawScore`, `rankScore`, `postSelectionScore`, and `priorityScore`, and
include evidence families, strong-anchor status, eligibility, selection, and a
rejection reason.

The explain output also includes the library stack. A project match shows
`libraryScope: project`, and the rendered full-card command includes
`--scope project`.

## Context Budget

The retrieval engine returns both matches and a budgeted context plan. It
prefers concise, high-impact lessons over long card bodies.

The rendered hook context stays neutral:

```text
# OME 命中的经验卡

命中卡只是可选提醒，不要求照做。
- 选择：可以整张采用、只取有用部分，或忽略不贴合本次任务的卡。
- 行动前：如果有帮助，用一句话说明 OME 提醒你考虑了什么，然后继续。
- 收尾：如果用了卡，说明用了几张，并只附上实际采用的 `采用后链接`；没用就省略这一行。
1. [Product UI][inspect, edit, verify][high risk][must] Browser validation (browser-validation)
   摘要：...
   适用：...
   不适用：...
   命中原因：...
   完整规则：ome experience show browser-validation --section rule
   采用后链接：[Browser validation](<experiences/active/browser-validation.md>)
```

Budgeting considers:

- max cards;
- max characters or token estimate;
- ranked selected cards;
- duplicate lessons and collapsed similar-card hints;
- language preference;
- provider context format.
