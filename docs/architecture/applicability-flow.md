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

A session may run in a control repository while the actual work happens in one
or more other worktrees. `scope.entry_projects` lists those control
repositories. The work scope still comes from `project_key`/`project_keys` and
`module_path`; entry matches widen where the card may be recalled without
turning it into a global card. For a source-build-target pipeline, list the
source and target repositories in `project_keys` and the launching control
repository in `entry_projects`.

## Levels

- `global`: usable everywhere.
- `project`: usable only when `projectKey` matches the current project.
- `project-family`: usable when the project family matches, such as the same
  GitHub owner or organization.

## Product Rule

Do not ask users to classify every lesson by hand during setup. `init` handles
setup; reflect candidates carry inferred scope, and `ome reflect decide` can
correct it before draft creation.

Manual card editing stays secondary. The reflect guide should infer scope from
source context first; users only correct it when the inferred scope is wrong.
