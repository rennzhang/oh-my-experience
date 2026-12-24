---
title: 安装配置指南
status: active
---

# 安装配置指南

首次使用优先阅读 [快速开始](quickstart.md)。本指南集中说明安装和配置细节。

## 安装 CLI

直接用 `npx` 运行最新发布版：

```bash
npx oh-my-experience@latest init
```

也可以全局安装命令：

```bash
npm install -g oh-my-experience
ome init
```

全局安装会把 `ome` 命令加入 shell。`ome init` 会启动初始化向导，选择经验库路径、
安装默认 provider 的 hook 和 skill，并写入内置示例卡，方便你马上验证召回。

本地源码开发：

```bash
git clone https://github.com/rennzhang/oh-my-experience.git
cd oh-my-experience
npm install
npm run build
node bin/ome.js init
```

**让 Agent 帮你初始化：**

```text
帮我完成 Oh My Experience 的初始化。

1. 运行 `npx oh-my-experience@latest init`，选择默认经验库路径。
2. 运行 `npx oh-my-experience@latest doctor`，确认经验库、配置和 hook 状态正常。
3. 运行 `npx oh-my-experience@latest hook status --provider codex`，检查 Codex hook 状态。

把每一步的结果告诉我；如果有写入 hook、修改配置或需要我确认的地方，先说明。
```

初始化完成后，把打印出来的第一段任务复制给 Agent，体验内置示例卡的回召效果。

后续可以重复运行 `ome init`。已经有经验库时，向导会沿用当前配置作为默认值。

## 脚本化初始化

非交互环境：

```bash
npx oh-my-experience@latest init -y --data-dir ~/.oh-my-experience
```

`-y` 会跳过交互确认，适合脚本、CI 或 Agent runner。显式传入
`--data-dir` 可以避免初始化到错误目录。

## 配置数据目录

之后可以迁移到任意专用本地目录：

```bash
ome config preview dataDir ~/Documents/Oh-My-Experience  # 预览变更
ome config set dataDir ~/Documents/Oh-My-Experience      # 执行迁移
ome doctor                                                # 确认迁移成功
```

`dataDir` 只控制全局经验库和运行状态，不移动项目经验库。项目经验库始终从
`<project-root>/.oh-my-experience/` 发现；当仓库需要携带自己的卡片时，用
`ome project init` 初始化。

## 安装 Agent 入口

```bash
ome hook status --provider codex     # 查看当前 hook 状态
ome init --provider claude            # 追加 Claude hook 和 skill
ome init --provider cursor            # 追加 Cursor hook 和 skill
ome init --provider omp               # 追加 OMP 扩展和 skill
ome init --provider agy               # 安装 Antigravity CLI hook 和 skill
ome init --provider all               # 接入所有支持的 agent
```

交互式 `ome init` 会让你选择 `codex`、`claude`、`cursor`、`omp`、`agy`、`all` 或 `none`。Codex 是当前验证
最充分的路径，但 OME 是基于 hook 的召回层，不是 Codex 专用工具。向导会在写入前展示
写入路径。对每个选中的 Agent，OME 都会必挂前置 prompt-time 召回 hook 和内置 skill。

### 可选回合后自检（Stop Hook）

后置自检钩子（Codex/Claude `Stop`、Antigravity CLI `PostAgentResponse`、OMP
`session_stop`）**默认关闭**（`hooks.stopReview.enabled: false`），属于按需开启的可选能力。
开启后，OME 会在 Agent 结束前按本轮真实工具活动检查召回卡（自动跳过已引用卡、纯只读轮次的编辑/派发类卡以及无工具闲聊轮次），并强制单次防循环：

```bash
ome config set hooks.stopReview.enabled true
ome config set hooks.stopReview.mode all-recalled   # 或 high-or-active
ome init --provider all --stop-review               # 挂载可选后置钩子
ome init --provider all --no-stop-review            # 仅保留前置必挂钩子，移除后置钩子
```

## OMP (OhMyPi)

```bash
ome init --provider omp --dry-run
ome init --provider omp
ome hook status --provider omp
ome doctor
```

OMP 从 Agent 目录加载 `extensions/ome-recall.ts` 和
`skills/oh-my-experience`，默认目录为 `~/.omp/agent`。扩展监听
`before_agent_start`，调用已有 `ome hook run`，把返回的
`additionalContext` 作为 OMP 上下文消息（`display: false`）加入当前回合。
不改用户 prompt 或 system prompt，
也不另写一套匹配逻辑。

`--omp-home <Agent目录>` 可显式指定安装目标。未指定时，OME 跟随 OMP
的环境变量。配置根目录为 home 下 `PI_CONFIG_DIR` 指定的目录名，默认 `.omp`，
即通常的 `~/.omp`。命名 `OMP_PROFILE` 使用
`<配置根目录>/profiles/<profile>/agent`，不使用 `PI_CODING_AGENT_DIR`。
空值或 `default` profile 优先使用 `PI_CODING_AGENT_DIR`，否则使用
`<配置根目录>/agent`。未设置 `OMP_PROFILE` 时兼容 `PI_PROFILE`。
要使用任意绝对目录，请直接传 `--omp-home`。

OMP 自己的 `--profile` 参数不会传给 OME。用该参数启动 OMP 时，安装和检查
需要显式指定对应的 Agent 目录：

```bash
ome init --provider omp --omp-home ~/.omp/profiles/work/agent --dry-run
ome init --provider omp --omp-home ~/.omp/profiles/work/agent
ome hook status --provider omp --omp-home ~/.omp/profiles/work/agent
ome doctor --omp-home ~/.omp/profiles/work/agent
ome uninstall --provider omp --omp-home ~/.omp/profiles/work/agent
```

安装后重启 OMP 或重新加载扩展。`hook status` 和 `doctor` 只检查安装状态；
实际召回仍要在 OMP 中用真实任务验证。初始化和卸载的 `--provider all`
均包含 OMP；状态按宿主分别检查，OMP 使用 `hook status --provider omp`。
卸载只移除所选 Agent 目录下的 OME 扩展和 skill，默认保留经验库。

## 卸载

```bash
ome uninstall                         # 移除 hook 和 skill，保留经验库
ome uninstall --provider all          # 移除所有 provider hook 和 skill
ome uninstall --delete-library --yes  # 删除所有本地数据
```

默认卸载只移除 prompt-time 召回入口，经验库数据保留。只在明确想清除所有卡片、
reflect run 和日志时才用 `--delete-library`。

## Spool（可选）

OME 可以接入 Spool CLI，把 Claude、Codex、Gemini 等多 Agent 历史统一索引。
不装不影响核心功能。交互式 `ome init` 只有在检测到 Spool CLI 时才询问是否启用；
如果没检测到，只展示这个以后安装的命令：

```bash
npm install -g @spool-lab/cli
```

OME 不会在首次设置中安装 Spool。脚本化 init（`-y`、dry-run）不会询问 Spool。
详见 [来源扫描](source-scan.md)。

## Google Gemini Decisions（可选）

OME 默认使用纯本地词法召回。如果你希望接入 Google AI Studio 免费的 `gemini-decision-1`（免费额度：`200 RPM` / `50,000 TPM` / `10,000 RPD`）提升语义召回准确度与细则聚焦能力：

1. 前往 <https://aistudio.google.com/api-keys> 申请免费 API Key。
2. 运行交互式配置向导并自动探活：

```bash
ome decisions setup
```

或使用脚本化一键配置：

```bash
printf '%s\n' "$GEMINI_API_KEY" | ome decisions setup --key - --proxy http://127.0.0.1:7897 --yes
# 或在首次 init 时一并配置：
ome init -y --provider all --decisions-key "$GEMINI_API_KEY" --decisions-proxy http://127.0.0.1:7897
```

密钥位置与降级策略：

- Key 单独保存在 `<dataDir>/state/decisions-api-key`（权限 `chmod 600`）或读取环境变量 `GEMINI_API_KEY` / `GOOGLE_API_KEY`，**绝不写入 `config.json`**。
- 当 Key 失效、触发 `429` 限流、代理不通或超时时，OME 会自动 fail open 回退本地召回并冷却 `60s`，可通过 `ome doctor`、`ome decisions status` 与 `ome decisions probe` 查看详细原因和修复命令。
