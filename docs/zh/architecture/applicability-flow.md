---
title: 适用范围流程
status: active
---

# 适用范围流程


`scope` 控制一张卡片允许在哪些场景出现。通用经验保持通用，项目相关
经验保持收敛。

## 端到端路径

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

## 项目上下文

运行时会从当前工作目录推导项目上下文：

- 可用时读取仓库根目录和 Git remote；
- 从 Git 信息推导规范仓库身份：命名 worktree 会使用主 worktree 根目录作为稳定 key，
  同时把当前 worktree 目录名、主 checkout 名、包名和仓库 basename 保留为别名；
- 记录相对项目根目录的 module path；
- hook 日志只保存脱敏 hash，不保存原始本地路径。

自定义 `git worktree` 名称不会变成项目 key。规范 key 保持稳定，worktree 目录名、
主 checkout 名、包名和仓库 basename 仍可作为项目 scope 与排除的别名。

流程可能横跨控制仓库、源码仓库和目标 worktree，发起 cwd 并不稳定。
`scope.level: workflow` 标记这类卡片：项目 scope 不做 cwd 门禁，由窄触发词决定是否召回；
`workflow_projects` 只记录涉及的仓库，不作为 cwd 过滤条件。单项目经验仍使用
`project_key`/`project_keys` 和 `module_path`。

## 级别

- `global`：任何项目都可使用。
- `project`：只有当前 `projectKey` 匹配时才可使用。
- `project-family`：项目族匹配时可使用，例如同一个 GitHub owner 或组织。
- `workflow`：跨仓库流程，按窄触发词召回，不按 cwd 做项目门禁。

## 产品规则

不要在 setup 阶段要求用户手动分类每条经验。`init` 负责完成设置；reflect
生成的经验草稿会携带推断出的适用范围，`ome reflect decide` 可以在创建草稿前修正它。

手动编辑卡片是辅助路径。reflect 指南应先根据来源上下文推断适用范围；用户只在
推断范围错误时修正。
