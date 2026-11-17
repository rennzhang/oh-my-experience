import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cardPath,
  cardSourceFingerprint,
  initializeDataDir,
  layout,
  loadConfig,
  readFreshCardIndex,
  rebuildCardIndex,
  removeStarterCards,
  saveConfig,
  writeCard,
} from "../dist/packages/core/src/index.js";
import { runHook } from "../dist/packages/hook-runtime/src/run.js";

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ome-${name}-`));
}

function card(id, overrides = {}) {
  const now = new Date().toISOString();
  return {
    id,
    status: "active",
    title: `Card ${id}`,
    category: "测试",
    summary: `Summary for ${id}.`,
    rule: `Rule for ${id}.`,
    triggers: [`${id} trigger`],
    negativeTriggers: [],
    topics: [`${id}-topic`],
    appliesTo: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function lastHookEvent(dataDir) {
  return fs.readFileSync(layout(dataDir).events, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.kind === "hook")
    .at(-1);
}

test("the persisted index is reused only while its card fingerprint matches", () => {
  const dataDir = tmpDir("index-freshness");
  initializeDataDir({ dataDir });
  removeStarterCards(dataDir);
  writeCard(dataDir, card("alpha"));
  rebuildCardIndex(dataDir);

  const first = readFreshCardIndex(dataDir);
  assert.ok(first);
  assert.equal(first.experiences.length, 1);
  assert.equal(first.sourceFingerprint, cardSourceFingerprint(dataDir));

  fs.appendFileSync(cardPath(dataDir, "active", "alpha"), "\n<!-- edited externally -->\n");
  assert.equal(readFreshCardIndex(dataDir), null);
});

test("an invalid active card is skipped instead of blanking the whole hook", async () => {
  const dataDir = tmpDir("tolerant-cards");
  initializeDataDir({ dataDir });
  removeStarterCards(dataDir);
  writeCard(dataDir, card("good", { triggers: ["good trigger"] }));
  fs.writeFileSync(
    cardPath(dataDir, "active", "broken"),
    "---\nid: broken\nstatus: active\n---\n# broken\n",
    "utf8",
  );

  const output = await runHook({
    dataDir,
    input: { prompt: "good trigger", session_id: "tolerant-session" },
  });
  const context = output.hookSpecificOutput?.additionalContext || "";
  assert.match(context, /Card good/);
  const event = lastHookEvent(dataDir);
  assert.ok((event.libraries.find((library) => library.scope === "global")?.warningCount || 0) >= 1);
});

test("the low-confidence menu is opt-in and appears only when matching is weak", async () => {
  const dataDir = tmpDir("menu");
  initializeDataDir({ dataDir });
  removeStarterCards(dataDir);
  writeCard(dataDir, card("menu-card", { summary: "Use this when the menu test runs." }));

  const disabled = await runHook({
    dataDir,
    input: { prompt: "completely unrelated", session_id: "menu-disabled" },
  });
  assert.deepEqual(disabled, {});
  assert.equal(lastHookEvent(dataDir).menu.reason, "disabled");

  const config = loadConfig(dataDir);
  saveConfig(dataDir, {
    ...config,
    retrieval: { ...config.retrieval, menu: { ...config.retrieval.menu, enabled: true } },
  });

  const unrelated = await runHook({
    dataDir,
    input: { prompt: "completely unrelated", session_id: "menu-unrelated" },
  });
  assert.doesNotMatch(unrelated.hookSpecificOutput?.additionalContext || "", /# OME 低置信召回目录/);
  assert.equal(lastHookEvent(dataDir).menu.reason, "empty");
  assert.equal(lastHookEvent(dataDir).menu.injected, false);

  const weak = await runHook({
    dataDir,
    input: { prompt: "测试", session_id: "menu-weak" },
  });
  const weakContext = weak.hookSpecificOutput?.additionalContext || "";
  assert.match(weakContext, /# OME 低置信召回目录/);
  assert.match(weakContext, /- \[测试 · 未标注\] Card menu-card \(menu-card\)/);
  assert.match(weakContext, /描述：Use this when the menu test runs\./);
  assert.match(weakContext, /menu-card/);
  const weakEvent = lastHookEvent(dataDir);
  assert.equal(weakEvent.menu.injected, true);
  assert.equal(weakEvent.menu.reason, "low-confidence");
  assert.ok(weakEvent.menu.cardIds.includes("menu-card"));

  const strong = await runHook({
    dataDir,
    input: { prompt: "menu-card trigger", session_id: "menu-strong" },
  });
  const strongContext = strong.hookSpecificOutput?.additionalContext || "";
  assert.match(strongContext, /# OME 命中的经验卡/);
  assert.doesNotMatch(strongContext, /# OME Card Index/);
  assert.equal(lastHookEvent(dataDir).menu.injected, false);
});

test("the menu keeps phase and domain matches but excludes hard-gate rejects", async () => {
  const dataDir = tmpDir("menu-relevance");
  initializeDataDir({ dataDir });
  removeStarterCards(dataDir);
  writeCard(dataDir, card("phase-card", {
    category: "Other",
    appliesTo: ["edit"],
    summary: "Only the edit phase applies here.",
  }));
  writeCard(dataDir, card("domain-card", {
    category: "Git 操作",
    summary: "Only git domain applies here.",
  }));
  writeCard(dataDir, card("blocked-card", {
    category: "测试",
    appliesTo: ["edit"],
    negativeTriggers: ["测试"],
  }));
  const config = loadConfig(dataDir);
  saveConfig(dataDir, {
    ...config,
    retrieval: { ...config.retrieval, menu: { ...config.retrieval.menu, enabled: true } },
  });

  const phase = await runHook({
    dataDir,
    input: { prompt: "帮我修改这段代码", session_id: "menu-phase" },
  });
  assert.match(phase.hookSpecificOutput?.additionalContext || "", /phase-card/);

  const domain = await runHook({
    dataDir,
    input: { prompt: "git 分支怎么合", session_id: "menu-domain" },
  });
  assert.match(domain.hookSpecificOutput?.additionalContext || "", /domain-card/);

  const blocked = await runHook({
    dataDir,
    input: { prompt: "测试", session_id: "menu-blocked" },
  });
  assert.doesNotMatch(blocked.hookSpecificOutput?.additionalContext || "", /blocked-card/);
  assert.equal(lastHookEvent(dataDir).menu.reason, "empty");
});

test("the menu truncates a description instead of dropping a relevant card", async () => {
  const dataDir = tmpDir("menu-truncate");
  initializeDataDir({ dataDir });
  removeStarterCards(dataDir);
  writeCard(dataDir, card("truncate-card", {
    summary: "A".repeat(200),
  }));
  const config = loadConfig(dataDir);
  saveConfig(dataDir, {
    ...config,
    retrieval: {
      ...config.retrieval,
      menu: { ...config.retrieval.menu, enabled: true, maxCards: 16, maxChars: 120 },
    },
  });

  const output = await runHook({
    dataDir,
    input: { prompt: "测试", session_id: "menu-truncate" },
  });
  const context = output.hookSpecificOutput?.additionalContext || "";
  assert.match(context, /- \[测试 · 未标注\] Card truncate-card \(truncate-card\)/);
  assert.match(context, /…/);
  assert.equal(lastHookEvent(dataDir).menu.cardIds.includes("truncate-card"), true);
});
