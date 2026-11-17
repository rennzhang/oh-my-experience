---
title: Scope Flow
status: active
---

# Scope Flow


`scope` controls where a card is allowed to appear. It lets global lessons stay
broad while project-specific lessons stay scoped.

## End-To-End Path

```text
session/source-scan/retrospective
  -> candidate.scope
  -> reflect decision can override scope
  -> draft preserves scope
  -> active index stores scope
  -> hook runtime detects projectContext
  -> retrieval filters by scope
  -> scoring and context rendering
```

## Project Context

The runtime derives project context from the current working directory:

- repository root and Git remote when available;
- canonical repository identity from Git metadata, including the main worktree
  root for named worktrees, plus package metadata and the current directory
  name as aliases;
- module path relative to the project root;
- sanitized hashes in hook logs, not raw local paths.

A custom `git worktree` name does not become the project key. The canonical key
stays stable, while the worktree directory name, main checkout name, package
name, and repository basename remain accepted aliases for project scope and
exclusions.

A procedure may span a control repository, a source repository, and a target
worktree, and the launch cwd is not stable. `scope.level: workflow` marks such a
card: project scope does not gate recall, while narrow triggers decide when it
is relevant. `workflow_projects` records the involved repositories as metadata;
it is not a cwd filter. Project-specific lessons continue to use
`project_key`/`project_keys` and `module_path`.

## Levels

- `global`: usable everywhere.
- `project`: usable only when `projectKey` matches the current project.
- `project-family`: usable when the project family matches, such as the same
  GitHub owner or organization.
- `workflow`: usable for a cross-repository procedure; recall is trigger-driven
  rather than cwd-driven.

## Product Rule

Do not ask users to classify every lesson by hand during setup. `init` handles
setup; reflect candidates carry inferred scope, and `ome reflect decide` can
correct it before draft creation.

Manual card editing stays secondary. The reflect guide should infer scope from
source context first; users only correct it when the inferred scope is wrong.
