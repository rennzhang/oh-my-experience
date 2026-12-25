---
title: Config Reference
status: active
---

# Config Reference


## Format

Writable config is JSON.

Default path:

```text
<dataDir>/config.json
```

## Suggested Shape

```json
{
  "dataDir": "/Users/example/.oh-my-experience",
  "privacy": {
    "saveRawPrompt": false
  },
  "retrieval": {
    "maxCards": 4,
    "minScore": 40,
    "additionalContextMaxChars": 6000,
    "hookTimeoutMs": 4000,
    "baseline": {
      "enabled": true,
      "maxChars": 800,
      "setMaxChars": 500,
      "refreshEveryTurns": 5
    },
    "menu": {
      "enabled": false,
      "maxCards": 16,
      "maxChars": 2500,
      "scoreMargin": 10
    },
    "semantic": {
      "enabled": false,
      "modelDir": null,
      "minSimilarity": 0.45,
      "negativeMargin": 0.05
    }
  },
  "hooks": {
    "providers": {
      "codex": {
        "enabled": false
      },
      "claude": {
        "enabled": false
      },
      "cursor": {
        "enabled": false
      },
      "omp": {
        "enabled": false
      },
      "agy": {
        "enabled": false
      }
    },
    "stopReview": {
      "enabled": false,
      "mode": "all-recalled"
    }
  },
  "sessions": {
    "store": "pointer",
    "retainDays": 30,
    "keepAppliedEvidence": true
  }
}
```

`privacy.saveRawPrompt` controls whether hook events include the submitted
prompt as a plaintext `rawPrompt` field. It is disabled by default. When it is
enabled, the raw prompt is written to the same global `events.jsonl` record as
the retrieval telemetry.

`retrieval.baseline` controls the always-on delivery channel (cards with
`baseline: true`):

- `enabled`: turn the channel off without editing cards.
- `maxChars`: total character budget for the rendered baseline cards. The
  framing paragraph is not counted.
- `setMaxChars`: per-library budget, so a long project set cannot evict the
  global set (or the other way around).
- `refreshEveryTurns`: deliver on turn 1, then every N turns per session. The
  counter resets when the delivered set changes, and a host without a session id
  receives the baseline every turn. Counter state lives in
  `state/baseline.json` under the global data directory; a missing or broken
  state file fails open by delivering.

Cards that do not fit the budget are omitted whole. `ome experience baseline`
lists membership and current budget usage.

`retrieval.menu` is the low-confidence recall index. When enabled, a turn with
no match, or a top match below `minScore + scoreMargin`, also receives a compact
index of *relevant* active cards (`id`, title, one-line summary). A card enters
only when it is a weak hit or shares a query domain token. Operation phases
only affect ranking. Hard-gate rejects and already-rendered matches are
excluded. The model can fetch an applicable rule with the
`ome experience show <id> --section rule` command in the heading. The menu's
own `maxChars` budget covers the entire output, including the heading.

`retrieval.semantic` adds local semantic candidates to the existing recall
pipeline. It is disabled by default; older config files receive these defaults
when loaded:

| Key | Default | Accepted values |
| --- | --- | --- |
| `enabled` | `false` | Boolean |
| `modelDir` | `null` | `null` for the managed model directory, or a nonempty directory path |
| `minSimilarity` | `0.45` | Number from 0 to 1 |
| `negativeMargin` | `0.05` | Number from 0 to 1 |

Model installation and activation are separate:

```bash
ome semantic install
ome semantic status
ome semantic index --cwd /path/to/project
ome config set retrieval.semantic.enabled true
```

`hooks.stopReview` controls the optional post-turn self-review hook (Codex
`Stop`, Claude `Stop`, Antigravity `PostAgentResponse`, and OMP `session_stop`).
Pre-invocation recall hooks are always installed for enabled providers;
`Stop` hooks are opt-in:

| Key | Default | Accepted values |
| --- | --- | --- |
| `hooks.stopReview.enabled` | `false` | Boolean. Controls whether `ome init` mounts post-turn `Stop` hooks and whether runtime evaluates `Stop` events. |
| `hooks.stopReview.mode` | `"all-recalled"` | `"all-recalled"` (check every relevant recalled card) or `"high-or-active"` (only `must` / `high`-risk cards, or turns with real file edits / subagent delegation). Non-`must`/`high` cards self-review at most once per session. |

After changing `hooks.stopReview.enabled`, rerun `ome init --provider <agent>`
(or pass `--stop-review` / `--no-stop-review`) to mount or remove the host's
post-turn hook entry.

`install` is the only semantic command that downloads model assets. Setting
`enabled` does not install anything, and prompt-time recall never downloads a
missing model. Set `modelDir` before installation to choose a different asset
directory. Use `ome config set retrieval.semantic.modelDir null` to restore the
managed location. `index` can warm the derived cache while recall is disabled;
it reads the actual global/project library stack without changing cards.

Explicit model downloads honor `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`
(and their lowercase forms). Proxy settings apply only to the download
transport; ordinary matching and indexing still use local files.

Similarity compares the task with a short card summary. Negative criteria supply
separate exclusion evidence: a semantic candidate must clear `minSimilarity`
and exceed its strongest semantic negative by `negativeMargin`. Existing scope,
intent, routing, and exact exclusion gates still apply. These settings do not
replace the card's applicability contract or the agent's final judgment.

Matching, hooks, and recall evaluation skip inference when lexical admission
already succeeds. Otherwise local inference shares a lazily started worker
across CLI processes; its model memory is released after 30 seconds idle.
This lifecycle needs no separate configuration or service installation and
does not change the opt-in default.

Disable with `ome config set retrieval.semantic.enabled false`. Disabled
semantic settings do not change the retrieval telemetry fingerprint; enabled
settings participate in the fingerprint so their events do not mix with the
default retrieval snapshot. See [semantic recall](../architecture/retrieval-engine.md#optional-semantic-candidates)
for local storage, runtime costs, and failure behavior.

`sessions.store` controls the retention posture for scanned source sessions:

- `pointer`: prefer source references and lightweight indexes.
- `recent`: reserved retention posture for source-aware workflows.
- `full`: reserved retention posture for explicit offline migration workflows.

Changing the store mode does not create transcript caches. Normal users do not
need a separate storage-maintenance command; use `ome doctor` when diagnosing
library health.

## Editing Rule

Users should prefer:

```bash
ome config preview <key> <value>
ome config set <key> <value>
```

Changing `dataDir` should go through `ome config preview` before applying the
new value. This prevents an accidental command from moving the writable library
location without a visible diff.

Setting any other key updates only the selected library. For example, use
`--data-dir` to configure a temporary evaluation fixture while keeping the
default library path.

Language is intentionally not stored in config. Human CLI output is English
only; documentation localization lives in docs routes such as `/zh/`.

## Global Versus Project Storage

`dataDir` is the global OME library and runtime state location. It controls
global active cards, retrospectives, source indexes, config, and hook events.

Project libraries are not configured here. They are discovered from the current
working directory at `<project-root>/.oh-my-experience/`. This keeps global
storage portable while still letting a repository carry its own active cards
when that is intentional.
