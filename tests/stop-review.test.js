import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initializeDataDir, setConfigValue } from "../dist/packages/core/src/config.js";
import { runHook } from "../dist/packages/hook-runtime/src/run.js";
import { installHook as installCodexHook, uninstallHook as uninstallCodexHook } from "../dist/packages/adapters/agents/codex/src/hook-install.js";
import { installClaudeHook, uninstallClaudeHook } from "../dist/packages/adapters/agents/claude/src/hook-install.js";
import { installAgyHook, uninstallAgyHook } from "../dist/packages/adapters/agents/agy/src/hook-install.js";
import { installOmpHook } from "../dist/packages/adapters/agents/omp/src/hook-install.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readStopEvents(dataDir) {
  const file = path.join(dataDir, "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.kind === "hook-stop");
}

test("stop review blocks once in all-recalled mode, skips reentry, and logs hook-stop events", async () => {
  const dataDir = tempDir("ome-stop-review-");
  try {
    initializeDataDir({ dataDir });
    // Default disabled -> skip
    await runHook({
      dataDir,
      provider: "codex",
      input: { provider: "codex", prompt: "/goal build and verify end to end", session_id: "sess-1", turn_id: "t1", cwd: dataDir },
    });
    const skipped = await runHook({
      dataDir,
      provider: "codex",
      input: { hook_event_name: "Stop", session_id: "sess-1", turn_id: "t1", stop_hook_active: false },
    });
    assert.deepEqual(skipped, {});

    // Enable all-recalled -> blocks once with recalled cards
    setConfigValue(dataDir, "hooks.stopReview.enabled", "true");
    setConfigValue(dataDir, "hooks.stopReview.mode", "all-recalled");
    const blocked = await runHook({
      dataDir,
      provider: "codex",
      input: { hook_event_name: "Stop", session_id: "sess-1", turn_id: "t1", stop_hook_active: false },
    });
    assert.equal(blocked.decision, "block");
    assert.match(blocked.reason, /\[OME 交卷前自检（仅此 1 次）\]/);
    assert.match(blocked.reason, /严禁为了交差硬改代码/);

    // Second stop in same turn -> skipped as already-reviewed
    const second = await runHook({
      dataDir,
      provider: "codex",
      input: { hook_event_name: "Stop", session_id: "sess-1", turn_id: "t1", stop_hook_active: false },
    });
    assert.deepEqual(second, {});

    // Native reentry -> skipped as reentry
    const reentry = await runHook({
      dataDir,
      provider: "codex",
      input: { hook_event_name: "Stop", session_id: "sess-1", turn_id: "t1", stop_hook_active: true },
    });
    assert.deepEqual(reentry, {});

    const events = readStopEvents(dataDir);
    assert.equal(events.length, 4);
    assert.equal(events[0].skipReason, "disabled");
    assert.equal(events[1].decision, "block");
    assert.ok(events[1].recalledCardIds.length > 0);
    assert.equal(events[2].skipReason, "already-reviewed");
    assert.equal(events[3].skipReason, "reentry");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("stop review returns provider-specific payload for agy and omp and respects high-or-active mode", async () => {
  const dataDir = tempDir("ome-stop-providers-");
  try {
    initializeDataDir({ dataDir });
    setConfigValue(dataDir, "hooks.stopReview.enabled", "true");
    setConfigValue(dataDir, "hooks.stopReview.mode", "high-or-active");

    // AGY: PreInvocation then Stop (must/high starter goal card triggers even without tool calls)
    await runHook({
      dataDir,
      provider: "agy",
      input: {
        hookEventName: "PreInvocation",
        invocationNum: 0,
        lastUserInput: "/goal finish everything end to end",
        conversationId: "agy-conv-1",
        transcriptPath: "/tmp/antigravity-acp/brain/agy-conv-1/transcript.jsonl",
        cwd: dataDir,
      },
    });
    const agyStop = await runHook({
      dataDir,
      provider: "agy",
      input: {
        hookEventName: "Stop",
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        executionNum: 0,
        conversationId: "agy-conv-1",
      },
    });
    assert.equal(agyStop.decision, "continue");
    assert.match(agyStop.reason, /\[OME 交卷前自检（仅此 1 次）\]/);

    // OMP: before_agent_start then session_stop
    await runHook({
      dataDir,
      provider: "omp",
      input: { provider: "omp", prompt: "/goal finish everything end to end", session_id: "omp-1", cwd: dataDir },
    });
    const ompStop = await runHook({
      dataDir,
      provider: "omp",
      input: { provider: "omp", event: "session_stop", session_id: "omp-1", stop_hook_active: false, hadToolCalls: true },
    });
    assert.equal(ompStop.continue, true);
    assert.match(ompStop.additionalContext, /\[OME 交卷前自检（仅此 1 次）\]/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("codex, claude, agy, and omp hook installers keep pre-hooks required and make Stop hooks optional via includeStop", () => {
  const root = tempDir("ome-stop-install-");
  try {
    const codexHome = path.join(root, "codex");
    const claudeHome = path.join(root, "claude");
    const agyHome = path.join(root, "agy");
    const ompHome = path.join(root, "omp");

    // Default (includeStop omitted / false): pre-hook installed, Stop NOT installed
    installCodexHook({ codexHome, dataDir: root });
    const codexDefault = JSON.parse(fs.readFileSync(path.join(codexHome, "hooks.json"), "utf8"));
    assert.equal(codexDefault.hooks.UserPromptSubmit.length, 1);
    assert.equal(codexDefault.hooks.Stop, undefined);

    // Enable includeStop: true -> Stop installed; re-install with false -> Stop removed while pre-hook stays
    installCodexHook({ codexHome, dataDir: root, includeStop: true });
    const codexJson = JSON.parse(fs.readFileSync(path.join(codexHome, "hooks.json"), "utf8"));
    assert.equal(codexJson.hooks.Stop.length, 1);
    installCodexHook({ codexHome, dataDir: root, includeStop: false });
    const codexDisabled = JSON.parse(fs.readFileSync(path.join(codexHome, "hooks.json"), "utf8"));
    assert.equal(codexDisabled.hooks.UserPromptSubmit.length, 1);
    assert.equal(codexDisabled.hooks.Stop.length, 0);
    uninstallCodexHook({ codexHome, dataDir: root });

    installClaudeHook({ claudeHome, dataDir: root });
    const claudeDefault = JSON.parse(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"));
    assert.equal(claudeDefault.hooks.UserPromptSubmit.length, 1);
    assert.equal(claudeDefault.hooks.Stop, undefined);
    installClaudeHook({ claudeHome, dataDir: root, includeStop: true });
    const claudeJson = JSON.parse(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"));
    assert.equal(claudeJson.hooks.Stop.length, 1);
    uninstallClaudeHook({ claudeHome, dataDir: root });
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8"));
    assert.equal(claudeAfter.hooks.Stop.length, 0);

    installAgyHook({ agyHome, t3Home: null, dataDir: root });
    const agyDefault = JSON.parse(fs.readFileSync(path.join(agyHome, "config", "hooks.json"), "utf8"));
    assert.equal(agyDefault["oh-my-experience"].PreInvocation.length, 1);
    assert.equal(agyDefault["oh-my-experience"].Stop, undefined);
    installAgyHook({ agyHome, t3Home: null, dataDir: root, includeStop: true });
    const agyJson = JSON.parse(fs.readFileSync(path.join(agyHome, "config", "hooks.json"), "utf8"));
    assert.equal(agyJson["oh-my-experience"].Stop.length, 1);
    uninstallAgyHook({ agyHome, t3Home: null, dataDir: root });
    const agyAfter = JSON.parse(fs.readFileSync(path.join(agyHome, "config", "hooks.json"), "utf8"));
    assert.equal(agyAfter["oh-my-experience"], undefined);

    installOmpHook({ ompHome, dataDir: root });
    const ompDefault = fs.readFileSync(path.join(ompHome, "extensions", "ome-recall.ts"), "utf8");
    assert.doesNotMatch(ompDefault, /pi\.on\("session_stop"/);
    installOmpHook({ ompHome, dataDir: root, includeStop: true });
    const ompCode = fs.readFileSync(path.join(ompHome, "extensions", "ome-recall.ts"), "utf8");
    assert.match(ompCode, /pi\.on\("session_stop"/);
    assert.match(ompCode, /lastAssistantText/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stop review skips already-cited cards, irrelevant edit-only cards on read-only turns, and casual turns", async () => {
  const dataDir = tempDir("ome-stop-filter-");
  try {
    initializeDataDir({ dataDir });
    setConfigValue(dataDir, "hooks.stopReview.enabled", "true");
    setConfigValue(dataDir, "hooks.stopReview.mode", "all-recalled");

    const statePath = path.join(dataDir, "state", "stop-review-state.json");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const writeState = (sessionId, cards) => {
      fs.writeFileSync(statePath, JSON.stringify({
        version: 1,
        sessions: {
          [`omp:${sessionId}`]: {
            provider: "omp",
            sessionId,
            turnId: "t1",
            updatedAt: new Date().toISOString(),
            reviewed: false,
            cards,
          },
        },
      }));
    };

    // 1. Already cited in assistant reply -> skip with already-cited
    writeState("s-cited", [{
      id: "card-a",
      title: "完成声明必须有真实证据",
      policy: "should",
      risk: "high",
      summary: "先自证再交付",
      appliesTo: ["verify", "deliver"],
      topics: ["delivery"],
    }]);
    const citedRes = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-cited",
        stop_hook_active: false,
        hadToolCalls: true,
        hadFileEdits: true,
        lastAssistantText: "已部署并实测通过。\n\n> OME · [完成声明必须有真实证据](/tmp/card-a.md)",
      },
    });
    assert.deepEqual(citedRes, {});

    // 2. Read-only turn with edit-only card -> skip with irrelevant-to-turn
    writeState("s-readonly", [{
      id: "card-ui",
      title: "前端编排交付：主编排用 2× Retina 截图逐张把关",
      policy: "should",
      risk: "medium",
      summary: "前端页面改版后抓 2× 截图",
      category: "Product UI",
      appliesTo: ["edit", "verify", "deliver"],
      topics: ["product-ui"],
    }]);
    const readonlyRes = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-readonly",
        stop_hook_active: false,
        hadToolCalls: true,
        hadFileEdits: false,
        hadDelegation: false,
        lastAssistantText: "盘点结果如下...",
      },
    });
    assert.deepEqual(readonlyRes, {});

    // 3. Zero-tool casual turn with non-must card -> skip with casual-turn
    writeState("s-casual", [{
      id: "card-plan",
      title: "方案阶段：先校正问题定义，再给多版方案",
      policy: "should",
      risk: "medium",
      summary: "讨论方案给多版取舍",
      appliesTo: ["inspect", "deliver"],
      topics: ["planning"],
    }]);
    const casualRes = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-casual",
        stop_hook_active: false,
        hadToolCalls: false,
        hadFileEdits: false,
        hadDelegation: false,
        lastAssistantText: "确实，最近硬盘涨价很猛。",
      },
    });
    assert.deepEqual(casualRes, {});

    const events = readStopEvents(dataDir);
    assert.deepEqual(
      events.map((e) => e.skipReason),
      ["already-cited", "irrelevant-to-turn", "casual-turn"],
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("doctor accepts OMP extension installed with includeStop when stopReview is enabled", async () => {
  const { runDoctor } = await import("../dist/packages/core/src/doctor.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ome-stop-doctor-"));
  const dataDir = path.join(root, "data");
  const ompHome = path.join(root, "omp");
  try {
    initializeDataDir({ dataDir });
    setConfigValue(dataDir, "hooks.providers.omp.enabled", "true");
    setConfigValue(dataDir, "hooks.stopReview.enabled", "true");
    installOmpHook({ ompHome, dataDir, bin: "/usr/local/bin/ome", includeStop: true });

    const report = runDoctor(dataDir, { ompHome });
    const ompErrors = report.errors.filter((e) => e.includes("OMP hook"));
    assert.deepEqual(ompErrors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("high-or-active skips read-only tool turns and deduplicates medium/low cards once per session", async () => {
  const dataDir = tempDir("ome-stop-v3-");
  try {
    initializeDataDir({ dataDir });
    setConfigValue(dataDir, "hooks.stopReview.enabled", "true");
    setConfigValue(dataDir, "hooks.stopReview.mode", "high-or-active");

    const { recordPromptRecallForStop } = await import("../dist/packages/hook-runtime/src/stop-review.js");
    const medCard = {
      id: "card-plan",
      title: "方案阶段：先校正问题定义，再给多版方案",
      policy: "should",
      risk: "medium",
      summary: "讨论方案给多版取舍",
      appliesTo: ["inspect", "deliver"],
      topics: ["planning"],
    };
    const mustCard = {
      id: "card-must",
      title: "必须交付结论本身",
      policy: "must",
      risk: "high",
      summary: "直接交付结论本身",
      appliesTo: ["deliver"],
      topics: ["delivery"],
    };

    // Turn 1: read-only tool call with medium card under high-or-active -> skip (mode-filtered)
    recordPromptRecallForStop(dataDir, { provider: "omp", sessionId: "s-v3", turnId: "t1", cards: [medCard] });
    const readonlySkip = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-v3",
        stop_hook_active: false,
        hadToolCalls: true,
        hadFileEdits: false,
        hadDelegation: false,
        lastAssistantText: "已查完现状并给出分析。",
      },
    });
    assert.deepEqual(readonlySkip, {});

    // Turn 2: actual file edit with same medium card -> blocks once
    recordPromptRecallForStop(dataDir, { provider: "omp", sessionId: "s-v3", turnId: "t2", cards: [medCard] });
    const editBlock = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-v3",
        stop_hook_active: false,
        hadToolCalls: true,
        hadFileEdits: true,
        hadDelegation: false,
        lastAssistantText: "已修改文件。",
      },
    });
    assert.equal(editBlock.continue, true);

    // Turn 3: same medium card again in same session -> skip (already-reviewed-in-session)
    recordPromptRecallForStop(dataDir, { provider: "omp", sessionId: "s-v3", turnId: "t3", cards: [medCard] });
    const repeatSkip = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-v3",
        stop_hook_active: false,
        hadToolCalls: true,
        hadFileEdits: true,
        hadDelegation: false,
        lastAssistantText: "继续修改文件。",
      },
    });
    assert.deepEqual(repeatSkip, {});

    // Turn 4 & 5: must/high card still blocks across turns in the same session
    recordPromptRecallForStop(dataDir, { provider: "omp", sessionId: "s-v3", turnId: "t4", cards: [mustCard] });
    const mustBlock1 = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-v3",
        stop_hook_active: false,
        hadToolCalls: false,
        hadFileEdits: false,
        hadDelegation: false,
        lastAssistantText: "先说明一下过程。",
      },
    });
    assert.equal(mustBlock1.continue, true);

    recordPromptRecallForStop(dataDir, { provider: "omp", sessionId: "s-v3", turnId: "t5", cards: [mustCard] });
    const mustBlock2 = await runHook({
      dataDir,
      provider: "omp",
      input: {
        provider: "omp",
        event: "session_stop",
        session_id: "s-v3",
        stop_hook_active: false,
        hadToolCalls: false,
        hadFileEdits: false,
        hadDelegation: false,
        lastAssistantText: "再说明一下过程。",
      },
    });
    assert.equal(mustBlock2.continue, true);

    const events = readStopEvents(dataDir);
    assert.deepEqual(
      events.map((e) => [e.decision, e.skipReason]),
      [
        ["skip", "mode-filtered"],
        ["block", null],
        ["skip", "already-reviewed-in-session"],
        ["block", null],
        ["block", null],
      ],
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
