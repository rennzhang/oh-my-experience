import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearDecisionsApiKey,
  commitSessionCollapsedCards,
  DECISIONS_DEFAULTS,
  DECISIONS_RETRIEVAL_ENGINE_VERSION,
  describeDecisionsReason,
  extractCardRuleClauses,
  HookEventSchema,
  initializeDataDir,
  isTrivialDecisionPrompt,
  layout,
  loadConfig,
  recallCardEntriesDetailed,
  renderAdditionalContext,
  resolveDecisionsApiKey,
  resolveSessionCollapsedCards,
  RETRIEVAL_ENGINE_VERSION,
  runDoctor,
  saveConfig,
  saveDecisionsApiKey,
  SEMANTIC_DEFAULTS,
  semanticCardIdentity,
  setConfigValue,
  writeCard,
  writeDecisionsCooldown,
} from "../dist/packages/core/src/index.js";
import { runHook } from "../dist/packages/hook-runtime/src/run.js";

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ome-decisions-${name}-`));
}

function card(id, overrides = {}) {
  return {
    id,
    title: "Keep a single authoritative ledger",
    category: "engineering",
    status: "active",
    path: `experiences/active/${id}.md`,
    summary: "Repair the underlying mechanism and remove obsolete execution paths.",
    triggers: ["authoritative ledger protocol"],
    negativeTriggers: [],
    topics: ["ledger"],
    applicability: { level: "global", projectKey: null, projectKeys: [], workflowProjects: [], modulePath: null, excludeProjects: [], confidence: "medium", rationale: "" },
    intentModes: { include: [], exclude: [] },
    appliesTo: [],
    baseline: false,
    requiredSignals: [],
    requiredAllSignals: [],
    blockedSignals: [],
    aliases: {},
    language: "auto",
    recallPolicy: "should",
    risk: "medium",
    confidence: "medium",
    libraryScope: "global",
    ...overrides,
  };
}

function mockDecisionsFetch(handler) {
  return async (url, init) => handler(url, init);
}

test("decisions recall admits paraphrases and suppresses spurious lexical hits in recall mode", async () => {
  const dataDir = tmpDir("recall-mode");
  initializeDataDir({ dataDir });
  saveDecisionsApiKey(dataDir, "test-free-key-123");

  const target = card("repair", {
    title: "Fix root cause cleanly",
    triggers: ["t3-code"],
  });
  const decoy = card("decoy", {
    title: "Cross-session dispatch reminder",
    triggers: ["t3-code"],
  });

  let capturedBody = null;
  const result = await recallCardEntriesDetailed([target, decoy], "请帮我检查 t3-code 这里的系统根因", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall" },
    decisionsFetchImpl: mockDecisionsFetch(async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      assert.equal(init.headers["x-goog-api-key"], "test-free-key-123");
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            answers: {
              c0: { noul: 0.92, confidence: 0.95 },
              c1: { noul: 0.12, confidence: 0.90 },
            },
            usageMetadata: { inputTokenCount: 120, outputTokenCount: 0, totalTokenCount: 120 },
          };
        },
        async text() { return ""; },
      };
    }),
  });

  assert.equal(capturedBody.model, "gemini-decision-1");
  assert.deepEqual(result.diagnostics.selectedCardIds, ["repair"]);
  assert.equal(result.diagnostics.engineVersion, DECISIONS_RETRIEVAL_ENGINE_VERSION);
  assert.equal(result.diagnostics.decisions?.status, "ready");
  assert.equal(result.diagnostics.decisions?.inputTokenCount, 120);
  assert.ok(result.matches[0].evidenceFamilies.includes("decisions"));
});

test("decisions cannot bypass scope, negativeTriggers, or requiredSignals", async () => {
  const dataDir = tmpDir("hard-gates");
  initializeDataDir({ dataDir });
  saveDecisionsApiKey(dataDir, "test-free-key-456");

  const blocked = card("scoped", {
    applicability: { level: "project", projectKey: "other-repo", projectKeys: [], workflowProjects: [], modulePath: null, excludeProjects: [], confidence: "medium", rationale: "" },
  });
  const neg = card("neg", { negativeTriggers: ["pure discussion"] });
  const req = card("req", { requiredSignals: ["goal_execute"] });

  let called = false;
  const result = await recallCardEntriesDetailed([blocked, neg, req], "pure discussion only", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall" },
    decisionsFetchImpl: mockDecisionsFetch(async () => {
      called = true;
      return {
        ok: true,
        status: 200,
        async json() {
          return { answers: { c0: { noul: 0.99, confidence: 0.99 } } };
        },
        async text() { return ""; },
      };
    }),
  });

  assert.equal(called, false);
  assert.deepEqual(result.matches, []);
  assert.equal(result.diagnostics.decisions?.status, "skipped");
});

test("decisions automatically degrades to local lexical recall on missing key, 429 cooldown, and timeout", async () => {
  const dataDir = tmpDir("degrade");
  initializeDataDir({ dataDir });
  const target = card("ledger", { triggers: ["authoritative ledger protocol"] });

  // 1. Missing key degrades cleanly to local lexical hit.
  const noKey = await recallCardEntriesDetailed([target], "Apply the authoritative ledger protocol.", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall" },
  });
  assert.deepEqual(noKey.diagnostics.selectedCardIds, ["ledger"]);
  assert.equal(noKey.diagnostics.engineVersion, RETRIEVAL_ENGINE_VERSION);
  assert.equal(noKey.diagnostics.decisions?.status, "degraded");
  assert.equal(noKey.diagnostics.decisions?.reason, "missing-api-key");

  // 2. HTTP 429 degrades to local recall AND activates cooldown so next turn avoids network wait.
  saveDecisionsApiKey(dataDir, "test-free-key-789");
  let callCount = 0;
  const rateLimited = await recallCardEntriesDetailed([target], "Apply the authoritative ledger protocol.", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", cooldownMs: 30000 },
    decisionsFetchImpl: mockDecisionsFetch(async () => {
      callCount += 1;
      return { ok: false, status: 429, async json() { return {}; }, async text() { return "rate limited"; } };
    }),
  });
  assert.deepEqual(rateLimited.diagnostics.selectedCardIds, ["ledger"]);
  assert.equal(rateLimited.diagnostics.decisions?.status, "degraded");
  assert.equal(rateLimited.diagnostics.decisions?.reason, "http-429-rate-limit");
  assert.equal(callCount, 1);

  const duringCooldown = await recallCardEntriesDetailed([target], "Apply the authoritative ledger protocol.", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", cooldownMs: 30000 },
    decisionsFetchImpl: mockDecisionsFetch(async () => {
      callCount += 1;
      throw new Error("should not call during cooldown");
    }),
  });
  assert.equal(callCount, 1);
  assert.deepEqual(duringCooldown.diagnostics.selectedCardIds, ["ledger"]);
  assert.match(duringCooldown.diagnostics.decisions?.reason || "", /^cooldown:http-429-rate-limit$/);

  // 3. Abort/timeout degrades cleanly after cooldown clears.
  const dir2 = tmpDir("timeout");
  initializeDataDir({ dataDir: dir2 });
  saveDecisionsApiKey(dir2, "test-free-key-timeout");
  const timedOut = await recallCardEntriesDetailed([target], "Apply the authoritative ledger protocol.", {
    dataDir: dir2,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", timeoutMs: 300 },
    decisionsFetchImpl: mockDecisionsFetch(async (_url, init) => {
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason || new DOMException("Aborted", "AbortError")));
      });
    }),
  });
  assert.deepEqual(timedOut.diagnostics.selectedCardIds, ["ledger"]);
  assert.equal(timedOut.diagnostics.decisions?.status, "degraded");
  assert.match(timedOut.diagnostics.decisions?.reason || "", /^timeout:/);
});

test("fallback mode skips remote call on lexical match and only rescues misses", async () => {
  const dataDir = tmpDir("fallback-mode");
  initializeDataDir({ dataDir });
  saveDecisionsApiKey(dataDir, "test-free-key-fb");
  const target = card("ledger", { triggers: ["authoritative ledger protocol"] });

  let calls = 0;
  const fetcher = mockDecisionsFetch(async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return { answers: { c0: { noul: 0.88, confidence: 0.9 } } };
      },
      async text() { return ""; },
    };
  });

  const lexicalHit = await recallCardEntriesDetailed([target], "Apply the authoritative ledger protocol.", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "fallback" },
    decisionsFetchImpl: fetcher,
  });
  assert.equal(calls, 0);
  assert.deepEqual(lexicalHit.diagnostics.selectedCardIds, ["ledger"]);
  assert.equal(lexicalHit.diagnostics.decisions?.status, "skipped");
  assert.equal(lexicalHit.diagnostics.decisions?.reason, "local-match");

  const rescued = await recallCardEntriesDetailed([target], "归拢异常账本并清理旧路径", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "fallback" },
    decisionsFetchImpl: fetcher,
  });
  assert.equal(calls, 1);
  assert.deepEqual(rescued.diagnostics.selectedCardIds, ["ledger"]);
  assert.equal(rescued.diagnostics.decisions?.status, "ready");
});

test("config switches, key storage permissions, and hook telemetry degradation work without leaking secrets", async () => {
  const dataDir = tmpDir("hook-switch");
  initializeDataDir({ dataDir });

  assert.equal(loadConfig(dataDir).retrieval.decisions.enabled, false);
  setConfigValue(dataDir, "retrieval.decisions.enabled", "true");
  setConfigValue(dataDir, "retrieval.decisions.mode", "fallback");
  setConfigValue(dataDir, "retrieval.decisions.minProbability", "0.72");

  const updated = loadConfig(dataDir);
  assert.equal(updated.retrieval.decisions.enabled, true);
  assert.equal(updated.retrieval.decisions.mode, "fallback");
  assert.equal(updated.retrieval.decisions.minProbability, 0.72);

  // Switch back to recall mode with missing key -> hook still succeeds via auto-degrade.
  saveConfig(dataDir, {
    ...updated,
    retrieval: {
      ...updated.retrieval,
      decisions: { ...updated.retrieval.decisions, mode: "recall" },
    },
  });

  const secretKey = "super-secret-decisions-key-never-log";
  const keyFile = saveDecisionsApiKey(dataDir, secretKey);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(resolveDecisionsApiKey(dataDir).key, secretKey);
  assert.equal(clearDecisionsApiKey(dataDir), true);
  assert.equal(resolveDecisionsApiKey(dataDir).status.configured, false);

  const output = await runHook({
    dataDir,
    input: { prompt: "/goal execute the synthetic cache migration", session_id: "dec-s1", turn_id: "dec-t1" },
  });
  assert.ok(output.hookSpecificOutput?.additionalContext);

  const logRaw = fs.readFileSync(layout(dataDir).events, "utf8");
  assert.equal(logRaw.includes(secretKey), false);
  const event = HookEventSchema.parse(JSON.parse(logRaw.trim().split("\n").at(-1)));
  assert.equal(event.candidateStage.decisions?.status, "degraded");
  assert.equal(event.candidateStage.decisions?.reason, "missing-api-key");
});

test("clause extraction and two-stage focus selection render entry hints in injected context", async () => {
  const clauses = extractCardRuleClauses([
    "Intro line:",
    "1. Fix the true root cause first.",
    "2. Delete stale fallback code.",
    "3. Narrow scope when asked for temporary hotfix.",
  ].join("\n"));
  assert.equal(clauses.length, 3);
  assert.equal(clauses[0].label, "第 1 条");
  assert.equal(clauses[2].id, "3");

  const dataDir = tmpDir("clause-focus");
  initializeDataDir({ dataDir });
  saveDecisionsApiKey(dataDir, "test-free-key-clause");

  const richCard = card("root-cause", {
    title: "Fix root cause cleanly",
    triggers: ["root cause"],
    rule: [
      "Follow these rules:",
      "1. Fix the true root cause rather than stacking patches.",
      "2. Remove obsolete fallbacks along the changed path.",
      "3. Narrow to a temporary patch when explicitly asked.",
    ].join("\n"),
  });
  const rejectedCard = card("unrelated", {
    title: "Unrelated deployment rule",
    triggers: ["root cause"],
    rule: "1. Deploy only after canary.\n2. Roll back on alert.",
  });

  let step = 0;
  const result = await recallCardEntriesDetailed([richCard, rejectedCard], "fix the bug cleanly and remove old fallbacks", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: true },
    decisionsFetchImpl: mockDecisionsFetch(async (_url, init) => {
      step += 1;
      const body = JSON.parse(init.body);
      if (step === 1) {
        assert.ok(body.questions.c0 && body.questions.c1);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              answers: {
                c0: { noul: 0.94, confidence: 0.94 },
                c1: { noul: 0.11, confidence: 0.92 },
              },
              usage: { inputTokenCount: 210 },
            };
          },
          async text() { return ""; },
        };
      }
      assert.ok(body.questions.f0 && body.questions.f1 && body.questions.f2);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            answers: {
              f0: { noul: 0.91, confidence: 0.91 },
              f1: { noul: 0.84, confidence: 0.84 },
              f2: { noul: 0.12, confidence: 0.90 },
            },
            usage: { inputTokenCount: 150 },
          };
        },
        async text() { return ""; },
      };
    }),
  });

  assert.equal(step, 2);
  assert.deepEqual(result.diagnostics.selectedCardIds, ["root-cause"]);
  assert.equal(result.diagnostics.decisions?.inputTokenCount, 210);
  assert.equal(result.diagnostics.decisions?.clauseFocus?.status, "ready");
  assert.deepEqual(result.matches[0].focusClauses?.map((c) => c.id), ["1", "2"]);

  const injected = renderAdditionalContext(result.matches);
  assert.match(injected, /1\. \[engineering\]\[中风险\]\[建议\] \[Fix root cause cleanly\]\(<experiences\/active\/root-cause\.md>\) \(94%\)/);
  assert.match(injected, /> OME · \[卡名\]\(<路径>\)（第 X、Y 条：6-10字要点）/);
  assert.match(injected, /- 第 1 条（91%）：.*\n\s+- 第 2 条（84%）：/);
  assert.match(injected, /按需一条命令查全：`ome experience show root-cause:summary,1,2`/);
  assert.equal(injected.includes("第 3 条"), false);
  assert.equal(injected.includes("适用："), false);
  assert.equal(injected.includes("不适用："), false);
  assert.equal(injected.includes("采用后链接："), false);

  // Degrades unreachable on-disk file links cleanly to plain card title.
  const brokenFileMatch = [{
    ...result.matches[0],
    card: {
      ...result.matches[0].card,
      libraryPath: dataDir,
      path: "experiences/active/nonexistent-card.md",
    },
  }];
  const degradedInjected = renderAdditionalContext(brokenFileMatch);
  assert.match(degradedInjected, /1\. \[engineering\]\[中风险\]\[建议\] Fix root cause cleanly \(94%\)/);
  assert.equal(degradedInjected.includes("nonexistent-card.md"), false);

  // Stage 2 failure must fail open without dropping the matched card.
  let stepFail = 0;
  const failOpen = await recallCardEntriesDetailed([richCard], "fix the bug cleanly", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: true, cooldownMs: 0 },
    decisionsFetchImpl: mockDecisionsFetch(async () => {
      stepFail += 1;
      if (stepFail === 1) {
        return {
          ok: true,
          status: 200,
          async json() { return { answers: { c0: { noul: 0.93, confidence: 0.93 } } }; },
          async text() { return ""; },
        };
      }
      return { ok: false, status: 503, async json() { return {}; }, async text() { return "busy"; } };
    }),
  });
  assert.deepEqual(failOpen.diagnostics.selectedCardIds, ["root-cause"]);
  assert.equal(failOpen.matches[0].focusClauses, undefined);
  assert.equal(failOpen.diagnostics.decisions?.clauseFocus?.status, "degraded");

  // Stage 2 timeout must NOT poison Stage 1 with a cooldown.
  let stage2TimeoutStep = 0;
  const stage2TimedOut = await recallCardEntriesDetailed([richCard], "fix the bug cleanly", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: true, cooldownMs: 60000, timeoutMs: 1200 },
    timeoutMs: 1500,
    decisionsFetchImpl: mockDecisionsFetch(async (_url, init) => {
      stage2TimeoutStep += 1;
      if (stage2TimeoutStep === 1) {
        return {
          ok: true,
          status: 200,
          async json() { return { answers: { c0: { noul: 0.93, confidence: 0.93 } } }; },
          async text() { return ""; },
        };
      }
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason || new DOMException("Aborted", "AbortError")));
      });
    }),
  });
  assert.deepEqual(stage2TimedOut.diagnostics.selectedCardIds, ["root-cause"]);
  assert.equal(stage2TimedOut.diagnostics.decisions?.clauseFocus?.status, "degraded");

  // Next turn's Stage 1 must still execute normally without cooldown poisoning.
  let nextStage1Called = false;
  const nextTurn = await recallCardEntriesDetailed([richCard], "fix the bug cleanly", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: false, cooldownMs: 60000 },
    decisionsFetchImpl: mockDecisionsFetch(async () => {
      nextStage1Called = true;
      return {
        ok: true,
        status: 200,
        async json() { return { answers: { c0: { noul: 0.91, confidence: 0.91 } } }; },
        async text() { return ""; },
      };
    }),
  });
  assert.equal(nextStage1Called, true);
  assert.deepEqual(nextTurn.diagnostics.selectedCardIds, ["root-cause"]);
});

test("ome experience show supports multi-card batch queries with summary and specific clauses", () => {
  const dataDir = tmpDir("batch-show");
  initializeDataDir({ dataDir });
  const bin = path.resolve(import.meta.dirname, "..", "bin", "ome.js");

  const now = new Date().toISOString();
  writeCard(dataDir, {
    id: "card-alpha",
    status: "active",
    title: "Alpha Governance",
    category: "engineering",
    summary: "Alpha base summary for verification.",
    rule: [
      "Alpha rules:",
      "1. First alpha rule detail.",
      "2. Second alpha rule detail.",
      "3. Third alpha rule detail.",
    ].join("\n"),
    triggers: ["alpha trigger"],
    negativeTriggers: [],
    recallPolicy: "should",
    risk: "medium",
    confidence: "medium",
    sources: ["test"],
    createdAt: now,
    updatedAt: now,
  });
  writeCard(dataDir, {
    id: "card-beta",
    status: "active",
    title: "Beta Delivery",
    category: "delivery",
    summary: "Beta base summary for delivery.",
    rule: "Single paragraph beta rule without numbered items.",
    triggers: ["beta trigger"],
    negativeTriggers: [],
    recallPolicy: "should",
    risk: "low",
    confidence: "medium",
    sources: ["test"],
    createdAt: now,
    updatedAt: now,
  });

  const textOut = execFileSync(process.execPath, [
    bin, "experience", "show",
    "card-alpha:summary,1,3",
    "card-beta:summary,rule",
    "--data-dir", dataDir,
  ], { encoding: "utf8" });
  assert.match(textOut, /## Alpha Governance \(card-alpha\) \[global\]/);
  assert.match(textOut, /基础说明：Alpha base summary for verification\./);
  assert.match(textOut, /- 第 1 条：First alpha rule detail\./);
  assert.match(textOut, /- 第 3 条：Third alpha rule detail\./);
  assert.equal(textOut.includes("Second alpha rule detail"), false);
  assert.match(textOut, /## Beta Delivery \(card-beta\) \[global\]/);
  assert.match(textOut, /基础说明：Beta base summary for delivery\./);
  assert.match(textOut, /Single paragraph beta rule without numbered items\./);

  const jsonOut = JSON.parse(execFileSync(process.execPath, [
    bin, "experience", "show",
    "card-alpha", "card-beta",
    "--field", "summary",
    "--clause", "2",
    "--data-dir", dataDir,
    "--json",
  ], { encoding: "utf8" }));
  assert.equal(jsonOut.ok, true);
  assert.equal(jsonOut.batch, true);
  assert.equal(jsonOut.items.length, 2);
  assert.equal(jsonOut.items[0].summary, "Alpha base summary for verification.");
  assert.deepEqual(jsonOut.items[0].clauses.map((c) => c.id), ["2"]);
  assert.equal(jsonOut.items[1].missingClauses.length, 1);

  // Legacy single-card show remains unchanged.
  const legacyJson = JSON.parse(execFileSync(process.execPath, [
    bin, "experience", "show", "card-alpha", "--section", "summary", "--data-dir", dataDir, "--json",
  ], { encoding: "utf8" }));
  assert.equal(legacyJson.section, "summary");
  assert.equal(legacyJson.content, "Alpha base summary for verification.");
});

test("decisions skips trivial acks, compact instructions preserve 6 negatives, and short cards skip Round 2", async () => {
  assert.equal(isTrivialDecisionPrompt("继续"), true);
  assert.equal(isTrivialDecisionPrompt("好的！"), true);
  assert.equal(isTrivialDecisionPrompt("ok."), true);
  assert.equal(isTrivialDecisionPrompt("lgtm"), true);
  assert.equal(isTrivialDecisionPrompt("跑测试"), false);
  assert.equal(isTrivialDecisionPrompt("好，帮我清理兼容分支"), false);

  const dataDir = tmpDir("pruning");
  initializeDataDir({ dataDir });
  saveDecisionsApiKey(dataDir, "test-free-key-pruning");

  const twoClauseCard = card("short-clauses", {
    title: "Keep edits minimal",
    summary: `${"S".repeat(120)} tail-boundary-preserved`,
    triggers: ["clean code"],
    negativeTriggers: ["neg1", "neg2", "neg3", "neg4", "neg5", "neg6", "neg7"],
    rule: "1. Only touch related code.\n2. Run tests after editing.",
  });

  let remoteCalls = 0;
  const skippedTrivial = await recallCardEntriesDetailed([twoClauseCard], "好的！", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall" },
    decisionsFetchImpl: mockDecisionsFetch(async () => {
      remoteCalls += 1;
      throw new Error("should not call remote on trivial prompt");
    }),
  });
  assert.equal(remoteCalls, 0);
  assert.equal(skippedTrivial.diagnostics.decisions?.status, "skipped");
  assert.equal(skippedTrivial.diagnostics.decisions?.reason, "trivial-prompt");

  let capturedInstruction = "";
  const matched = await recallCardEntriesDetailed([twoClauseCard], "请清理这段冗余逻辑并跑测试", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: true, maxFocusClauses: 2 },
    decisionsFetchImpl: mockDecisionsFetch(async (_url, init) => {
      remoteCalls += 1;
      const body = JSON.parse(init.body);
      capturedInstruction = body.questions.c0.instructions;
      return {
        ok: true,
        status: 200,
        async json() { return { answers: { c0: { noul: 0.91, confidence: 0.93 } } }; },
        async text() { return ""; },
      };
    }),
  });

  // Only Round 1 is called because card has 2 clauses <= maxFocusClauses (2).
  assert.equal(remoteCalls, 1);
  assert.ok(capturedInstruction.includes("tail-boundary-preserved"));
  assert.ok(capturedInstruction.includes("排:neg1; neg2; neg3; neg4; neg5; neg6"));
  assert.equal(capturedInstruction.includes("neg7"), false);
  assert.equal(matched.diagnostics.decisions?.clauseFocus?.status, "skipped");
  assert.equal(matched.diagnostics.decisions?.clauseFocus?.reason, "within-clause-cap");
  assert.deepEqual(matched.matches[0].focusClauses?.map((c) => c.id), ["1", "2"]);

  const rendered = renderAdditionalContext(matched.matches);
  assert.match(rendered, /- 第 1 条：Only touch related code\./);
  assert.match(rendered, /- 第 2 条：Run tests after editing\./);
});

test("decisions short-TTL cache reuses results and invalidates on card changes", async () => {
  const dataDir = tmpDir("cache");
  initializeDataDir({ dataDir });
  saveDecisionsApiKey(dataDir, "test-free-key-cache");

  const richCard = card("cached-card", {
    title: "Verify cache invalidation",
    triggers: ["cache"],
    rule: "1. Clause one.\n2. Clause two.\n3. Clause three.",
  });

  let fetchCalls = 0;
  const fetcher = mockDecisionsFetch(async (_url, init) => {
    fetchCalls += 1;
    const body = JSON.parse(init.body);
    if (body.questions.c0) {
      return {
        ok: true,
        status: 200,
        async json() { return { answers: { c0: { noul: 0.9, confidence: 0.92 } } }; },
        async text() { return ""; },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          answers: {
            f0: { noul: 0.92, confidence: 0.92 },
            f1: { noul: 0.2, confidence: 0.9 },
            f2: { noul: 0.85, confidence: 0.9 },
          },
        };
      },
      async text() { return ""; },
    };
  });

  const first = await recallCardEntriesDetailed([richCard], "verify cache invalidation flow", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: true },
    decisionsFetchImpl: fetcher,
    decisionsCache: true,
  });
  assert.equal(fetchCalls, 2);
  assert.deepEqual(first.matches[0].focusClauses?.map((c) => c.id), ["1", "3"]);

  const second = await recallCardEntriesDetailed([richCard], "verify   cache invalidation   flow", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: true },
    decisionsFetchImpl: fetcher,
    decisionsCache: true,
  });
  assert.equal(fetchCalls, 2);
  assert.equal(second.diagnostics.decisions?.reason, "cache-hit");
  assert.deepEqual(second.matches[0].focusClauses?.map((c) => c.id), ["1", "3"]);

  // Updating card summary invalidates cache cleanly.
  const modifiedCard = { ...richCard, summary: "Updated summary invalidates cached decisions." };
  await recallCardEntriesDetailed([modifiedCard], "verify cache invalidation flow", {
    dataDir,
    config: SEMANTIC_DEFAULTS,
    decisions: { ...DECISIONS_DEFAULTS, enabled: true, mode: "recall", clauseFocus: true },
    decisionsFetchImpl: fetcher,
    decisionsCache: true,
  });
  assert.equal(fetchCalls, 4);
});

test("session repeat-turn tracking collapses consecutive identical cards and re-expands after 3 turns", () => {
  const dataDir = tmpDir("session-collapse");
  initializeDataDir({ dataDir });
  const now = Date.now();
  const sampleCard = card("repeat-card", {
    title: "Repeatable engineering rule",
  });
  const matches = [{
    card: sampleCard,
    score: 92,
    rawScore: 0,
    rankScore: 32,
    priorityScore: 3,
    postSelectionScore: 92,
    evidenceFamilies: ["decisions"],
    strongAnchor: true,
    reasons: [{ field: "decisions", term: "92%", weight: 92, kind: "decisions-noul" }],
    focusClauses: [
      { id: "1", label: "第 1 条", text: "First clause text.", probability: 0.91, confidence: 0.91 },
    ],
    envelope: {},
    queryVariants: [],
    durationMs: 1,
  }];

  const idKey = semanticCardIdentity(sampleCard);

  // Turn 1: full render and commit.
  const t1 = resolveSessionCollapsedCards(dataDir, "s-1", matches, now);
  assert.equal(t1.collapsedCardKeys.size, 0);
  const ctx1 = renderAdditionalContext(matches, { collapsedCardKeys: t1.collapsedCardKeys });
  assert.match(ctx1, /- 第 1 条（91%）：First clause text\./);
  commitSessionCollapsedCards(dataDir, "s-1", matches, [idKey], t1.collapsedCardKeys, now);

  // Turn 2 (+1 turn): collapsed to single line while retaining batch show command.
  const t2 = resolveSessionCollapsedCards(dataDir, "s-1", matches, now + 10_000);
  assert.equal(t2.collapsedCardKeys.has(idKey), true);
  const ctx2 = renderAdditionalContext(matches, { collapsedCardKeys: t2.collapsedCardKeys });
  assert.match(ctx2, /1\. \[已提醒\]\[中风险\]\[建议\] \[Repeatable engineering rule\]\(<experiences\/active\/repeat-card\.md>\) \(92%\)/);
  assert.equal(ctx2.includes("First clause text."), false);
  assert.match(ctx2, /`ome experience show repeat-card:summary,1`/);
  commitSessionCollapsedCards(dataDir, "s-1", matches, [idKey], t2.collapsedCardKeys, now + 10_000);

  // Turn 3 (intervening turn with no matches still advances turn counter).
  commitSessionCollapsedCards(dataDir, "s-1", [], [], new Set(), now + 20_000);

  // Turn 4 (+3 turns since Turn 1): automatically re-expands full clauses.
  const t4 = resolveSessionCollapsedCards(dataDir, "s-1", matches, now + 30_000);
  assert.equal(t4.collapsedCardKeys.has(idKey), false);
});

test("decisions setup, doctor diagnostics, friendly guidance, and throttled hook notices work end-to-end", async () => {
  const dataDir = tmpDir("setup-and-guidance");
  const configHome = tmpDir("setup-config-home");
  const isolatedEnv = { ...process.env, OH_MY_EXPERIENCE_CONFIG_HOME: configHome };
  const bin = path.resolve(import.meta.dirname, "..", "bin", "ome.js");

  // 1. Guidance mapping covers auth, 429, timeout, and missing key clearly.
  const authGuide = describeDecisionsReason("http-403-auth");
  assert.equal(authGuide.persistent, true);
  assert.match(authGuide.hint, /AI Studio/);
  const timeoutGuide = describeDecisionsReason("timeout:2500ms", { proxyUrl: "http://127.0.0.1:7897" });
  assert.match(timeoutGuide.hint, /127\.0\.0\.1:7897/);
  const rateLimitGuide = describeDecisionsReason("http-429-rate-limit");
  assert.equal(rateLimitGuide.persistent, false);
  assert.equal(describeDecisionsReason("cooldown:http-429-rate-limit").persistent, true);

  // 2. Scripted `ome init --decisions-key` writes chmod 600 key outside config.json and auto-adjusts timeout for proxy.
  const initRes = JSON.parse(execFileSync(process.execPath, [
    bin, "init", "--data-dir", dataDir, "--no-hook",
    "--decisions-key", "init-test-key-999",
    "--decisions-proxy", "http://127.0.0.1:7897",
    "--json",
  ], { encoding: "utf8", env: isolatedEnv }));
  assert.equal(initRes.decisions.enabled, true);
  assert.equal(initRes.decisions.proxyUrl, "http://127.0.0.1:7897");
  assert.equal(initRes.decisions.timeoutMs, 6000);
  assert.equal(initRes.decisions.hookTimeoutMs, 8000);
  const rawConfigText = fs.readFileSync(layout(dataDir).config, "utf8");
  assert.equal(rawConfigText.includes("init-test-key-999"), false);
  assert.equal(fs.statSync(path.join(dataDir, "state", "decisions-api-key")).mode & 0o777, 0o600);

  // 3. `ome decisions setup` supports scripted updates via `--key -` and `--no-probe`.
  const setupRes = JSON.parse(execFileSync(process.execPath, [
    bin, "decisions", "setup", "--data-dir", dataDir,
    "--key", "-", "--proxy", "none", "--mode", "fallback", "--yes", "--no-probe", "--json",
  ], { encoding: "utf8", env: isolatedEnv, input: "setup-stdin-key-123\n" }));
  assert.equal(setupRes.enabled, true);
  assert.equal(setupRes.mode, "fallback");
  assert.equal(setupRes.proxyUrl, null);
  assert.equal(resolveDecisionsApiKey(dataDir).key, "setup-stdin-key-123");

  // 4. `ome doctor` reports active cooldown & missing key warnings when Decisions is enabled.
  writeDecisionsCooldown(dataDir, 30000, "timeout:2500ms");
  clearDecisionsApiKey(dataDir);
  const doc = runDoctor(dataDir);
  assert.equal(doc.checked.decisions.enabled, true);
  assert.equal(doc.checked.decisions.apiKeyConfigured, false);
  assert.equal(doc.checked.decisions.cooldownActive, true);
  assert.ok(doc.warnings.some((w) => w.includes("API key is missing") && w.includes("ome decisions setup")));
  assert.ok(doc.warnings.some((w) => w.includes("in cooldown until")));

  // 5. Hook emits a persistent degraded notice once per cooldown window and throttles repeat turns.
  setConfigValue(dataDir, "retrieval.decisions.mode", "recall", { configHome });
  const firstHook = await runHook({
    dataDir,
    input: { prompt: "help refactor this dirty cache module cleanly", session_id: "notice-s1", turn_id: "t1" },
  });
  const firstCtx = firstHook.hookSpecificOutput?.additionalContext || "";
  assert.match(firstCtx, /\[OME 提示\] Decisions 远端召回已降级为本地召回/);
  assert.match(firstCtx, /ome decisions setup/);

  const secondHook = await runHook({
    dataDir,
    input: { prompt: "help refactor another module cleanly", session_id: "notice-s1", turn_id: "t2" },
  });
  const secondCtx = secondHook.hookSpecificOutput?.additionalContext || "";
  assert.equal(secondCtx.includes("[OME 提示]"), false);

  // 6. `ome match` prints friendly warning in human-readable output too.
  const matchHuman = execFileSync(process.execPath, [
    bin, "match", "refactor legacy module cleanly", "--data-dir", dataDir,
  ], { encoding: "utf8", env: isolatedEnv });
  assert.match(matchHuman, /Warnings:/);
  assert.match(matchHuman, /Decisions recall degraded to local recall/);
});
