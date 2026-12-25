---
title: 配置参考
status: active
---

# 配置参考


## 格式

可写配置使用 JSON。

默认路径：

```text
<dataDir>/config.json
```

## 建议结构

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

`privacy.saveRawPrompt` 控制 hook 事件是否把提交的 prompt 以明文
`rawPrompt` 字段写入日志。它默认关闭；开启后，原始 prompt 会和召回遥测
一起写入全局 `events.jsonl` 的同一条记录。

`sessions.store` 控制已扫描来源 session 的保留姿态：

- `pointer`：优先保留来源引用和轻量索引。
- `recent`：为 source-aware workflow 预留的保留姿态。
- `full`：为明确的离线迁移 workflow 预留的保留姿态。

修改 store mode 不会创建 transcript cache。普通用户不需要单独的存储维护命令；
诊断经验库健康时使用 `ome doctor`。

`retrieval.baseline` 控制常驻投递通道（`baseline: true` 的卡）：

- `enabled`：整条通道的开关，不需要改卡。
- `maxChars`：基线卡渲染后的总字符预算；框架提示不计入。
- `setMaxChars`：单个经验库的预算，避免项目库的长集合把全局集合整套挤掉（反之亦然）。
- `refreshEveryTurns`：首轮投递，之后每 N 轮一次，按 session 计数。投递集合变化时
  计数重置；宿主不给 session id 时每轮投递。计数状态保存在全局 dataDir 的
  `state/baseline.json`；状态文件缺失或损坏时按“投递”处理（fail open）。

`retrieval.menu` 是低置信召回目录。开启后，没有命中或最高分低于
`minScore + scoreMargin` 的轮次会额外注入一份**相关** active 卡索引（id、标题、一句摘要）。
弱命中或领域词匹配的卡可以进入，操作阶段只参与排序。硬拒绝及已渲染的命中卡会被排除。
每卡只占一行，包含标题、简短适用条件和 ID。模型可用页头的
`ome experience show <id> --section rule` 查看适用卡片的规则。独立的
`maxChars` 预算包含页头、换行和卡片条目。

放不进预算的卡整张省略。`ome experience baseline` 会列出成员和当前预算占用。

`hooks.stopReview` 控制可选的回合后自检钩子（Codex `Stop`、Claude `Stop`、Antigravity `PostAgentResponse`、OMP `session_stop`）。前置召回钩子始终必挂，后置自检钩子默认关闭：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `hooks.stopReview.enabled` | `false` | 是否允许挂载并执行后置自检钩子 |
| `hooks.stopReview.mode` | `"all-recalled"` | `"all-recalled"`（检查所有相关召回卡）或 `"high-or-active"`（仅在命中 `must` / 高风险卡，或本轮有真实文件修改/子代理派发时触发）；中/低风险卡在同一会话内最多自检 1 次。 |

修改 `hooks.stopReview.enabled` 后，重跑 `ome init --provider <agent>`（或显式传 `--stop-review` / `--no-stop-review`）即可同步宿主里的后置钩子挂载状态。

## 编辑规则

用户应优先使用：

```bash
ome config preview <key> <value>
ome config set <key> <value>
```

修改 `dataDir` 应该先走 `ome config preview`，再应用新值。这可以避免一次误操作就在没有
可见 diff 的情况下移动可写库位置。

设置其他配置项只会更新当前选中的库。可以通过 `--data-dir` 配置临时评估库，
默认库路径保持原值。

语言不写入配置。CLI 人类输出固定英文；中文文档通过 `/zh/` 这类文档路径提供。

## 全局存储与项目存储

`dataDir` 是全局 OME 经验库和运行状态位置。它控制全局 active 卡、复盘、来源索引、
配置和 hook events。

项目经验库不在这里配置。它根据当前工作目录，从
`<project-root>/.oh-my-experience/` 发现。这样全局存储可以保持可迁移，同时仓库也可以
在明确需要时携带自己的 active 卡。
