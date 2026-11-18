import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  matchCardEntriesDetailed,
  recallCardEntriesDetailed,
  semanticCardIdentity,
  SEMANTIC_DEFAULTS,
} from "../dist/packages/core/src/index.js";

function card(id, overrides = {}) {
  return {
    id, title: "Keep a single authoritative ledger", category: "engineering",
    status: "active", path: `experiences/active/${id}.md`,
    summary: "Repair the underlying mechanism and remove obsolete execution paths.",
    triggers: ["authoritative ledger protocol"], negativeTriggers: [],
    topics: ["ledger"],
    applicability: { level: "global", projectKey: null, modulePath: null, confidence: "medium", rationale: "" },
    intentModes: { include: [], exclude: [] }, appliesTo: [], baseline: false,
    requiredSignals: [], requiredAllSignals: [], blockedSignals: [], aliases: {},
    language: "auto", recallPolicy: "should", risk: "medium", confidence: "medium",
    libraryScope: "global", ...overrides,
  };
}

function options(entries, overrides = {}) {
  return {
    threshold: 40,
    semanticOptions: { ...SEMANTIC_DEFAULTS, enabled: true },
    semantic: {
      status: "ready", reason: null,
      scores: new Map(entries.map(([c, similarity, negativeSimilarity = null]) => [
        semanticCardIdentity(c), { similarity, negativeSimilarity },
      ])),
    },
    ...overrides,
  };
}

const paraphrase = "归拢异常的触发机制，移除已经失效的旧通道。";

test("semantic relevance admits a paraphrase without a lexical anchor", () => {
  const target = card("repair");
  assert.deepEqual(matchCardEntriesDetailed([target], paraphrase).matches, []);
  const result = matchCardEntriesDetailed([target], paraphrase, options([[target, 0.72]]));
  assert.deepEqual(result.diagnostics.selectedCardIds, [target.id]);
  assert.ok(result.matches[0].evidenceFamilies.includes("semantic"));
  assert.ok(result.matches[0].score >= 40);
});

test("semantic relevance cannot bypass lifecycle, project scope, explicit negatives or required routing", () => {
  const fixtures = [
    card("archived", { status: "archived" }),
    card("off", { recallPolicy: "off" }),
    card("standing", { baseline: true }),
    card("scoped", { applicability: { level: "project", projectKey: "another-repository", modulePath: null } }),
    card("excluded", { negativeTriggers: [paraphrase] }),
    card("required", { requiredSignals: ["goal_execute"] }),
    card("unknown", { blockedSignals: ["unknown-custom-signal"] }),
  ];
  for (const fixture of fixtures) {
    const single = matchCardEntriesDetailed([fixture], paraphrase, options([[fixture, 0.99]]));
    assert.deepEqual(single.matches, [], fixture.id);
  }
  const result = matchCardEntriesDetailed(fixtures, paraphrase, options(fixtures.map(c => [c, 0.99])));
  assert.deepEqual(result.matches, []);
  assert.ok(result.diagnostics.candidates.some(c => c.id === "excluded" && c.rejectionReason.startsWith("negativeTriggers:")));
  assert.ok(result.diagnostics.candidates.some(c => c.id === "required" && c.rejectionReason.startsWith("requiredSignals:")));
});

test("closer exclusion criteria withhold semantic augmentation", () => {
  const target = card("repair");
  const result = matchCardEntriesDetailed([target], paraphrase, options([[target, 0.72, 0.70]]));
  assert.deepEqual(result.matches, []);
  assert.ok(result.diagnostics.candidates[0].reasons.some(reason => reason.kind === "semantic-excluded"));
});

test("semantic contrast does not revoke an independently valid lexical match", () => {
  const target = card("repair");
  const result = matchCardEntriesDetailed([target], "Apply the authoritative ledger protocol.", options([[target, 0.72, 0.90]]));
  assert.deepEqual(result.diagnostics.selectedCardIds, [target.id]);
  assert.equal(result.matches[0].evidenceFamilies.includes("semantic"), false);
});

test("global and project cards sharing an id do not share semantic evidence", () => {
  const global = card("same-id");
  const project = card("same-id", { libraryScope: "project" });
  const result = matchCardEntriesDetailed([global, project], paraphrase, options([[global, 0.1], [project, 0.82]]));
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].card.libraryScope, "project");
  const globalDiagnostic = result.diagnostics.candidates.find(c => c.libraryScope === "global");
  assert.equal(globalDiagnostic.selected, false);
});

test("invalid similarities, unavailable inference and disabled configuration cannot create matches", () => {
  const target = card("repair");
  for (const [similarity, negative] of [[NaN, null], [Infinity, null], [1.2, null], [0.8, NaN], [0.8, Infinity]]) {
    assert.deepEqual(matchCardEntriesDetailed([target], paraphrase, options([[target, similarity, negative]])).matches, []);
  }
  const unavailable = options([[target, 0.99]]);
  unavailable.semantic.status = "unavailable";
  unavailable.semantic.reason = "model missing";
  const result = matchCardEntriesDetailed([target], paraphrase, unavailable);
  assert.deepEqual(result.matches, []);
  assert.equal(result.diagnostics.semantic.reason, "model missing");
  const disabled = options([[target, 0.99]], { semanticOptions: SEMANTIC_DEFAULTS });
  assert.deepEqual(matchCardEntriesDetailed([target], paraphrase, disabled).matches, []);
});

test("semantic candidates still obey the configured admission threshold", () => {
  const target = card("repair");
  assert.deepEqual(matchCardEntriesDetailed([target], paraphrase, options([[target, 0.72]], { threshold: 80 })).matches, []);
  assert.deepEqual(matchCardEntriesDetailed([target], paraphrase, options([[target, 0.90]], { threshold: 80 })).diagnostics.selectedCardIds, [target.id]);
});

test("adding unrelated semantic candidates does not force extra context", () => {
  const target = card("repair");
  const decoys = Array.from({ length: 80 }, (_, index) => card(`noise-${index}`, {
    title: `Warehouse inventory ${index}`, summary: "Catalog unrelated warehouse inventory.",
    triggers: [`inventory-marker-${index}`], topics: ["inventory"],
  }));
  const result = matchCardEntriesDetailed([target, ...decoys], paraphrase,
    options([[target, 0.80], ...decoys.map(c => [c, 0.15])]),
  );
  assert.deepEqual(result.diagnostics.selectedCardIds, [target.id]);
});

test("ambiguous semantic topics abstain rather than injecting adjacent rules", () => {
  const a = card("repair-a");
  const b = card("repair-b", { title: "Review a change proposal", triggers: ["proposal review protocol"], topics: ["proposal"] });
  const result = matchCardEntriesDetailed([a, b], paraphrase, options([[a, 0.80], [b, 0.78]]));
  assert.deepEqual(result.matches, []);
  assert.ok(result.diagnostics.candidates.some(c => c.reasons.some(r => r.kind === "semantic-ambiguous")));
});

test("a rejected semantic nearest neighbor does not promote an unrelated substitute", () => {
  const rejected = card("nearest", { negativeTriggers: [paraphrase] });
  const substitute = card("other", { title: "Review a change proposal", triggers: ["proposal review protocol"], topics: ["proposal"] });
  const result = matchCardEntriesDetailed([rejected, substitute], paraphrase, options([[rejected, 0.90], [substitute, 0.70]]));
  assert.deepEqual(result.matches, []);
});

test("a reliable lexical match prevents semantic context additions", () => {
  const lexical = card("repair");
  const neighbor = card("neighbor", { title: "Review a proposal", triggers: ["proposal review protocol"], topics: ["proposal"] });
  const result = matchCardEntriesDetailed([lexical, neighbor], "Apply the authoritative ledger protocol.", options([[lexical, 0.70], [neighbor, 0.95]]));
  assert.deepEqual(result.diagnostics.selectedCardIds, [lexical.id]);
  assert.equal(result.matches[0].evidenceFamilies.includes("semantic"), false);
});

test("informational requests require an explicit informational semantic route", () => {
  const prompt = "Discuss the quarterly business targets; do not execute anything.";
  const execution = card("execution");
  assert.deepEqual(matchCardEntriesDetailed([execution], prompt, options([[execution, 0.95]])).matches, []);
  const discussion = card("discussion", { intentModes: { include: ["discuss"], exclude: [] } });
  const result = matchCardEntriesDetailed([discussion], prompt, options([[discussion, 0.95]]));
  assert.deepEqual(result.diagnostics.selectedCardIds, [discussion.id]);
});

test("enabled semantics keep a reliable lexical match without needing model assets", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ome-lexical-fast-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const target = card("repair");
  const result = await recallCardEntriesDetailed([target], "Apply the authoritative ledger protocol.", {
    dataDir,
    config: { ...SEMANTIC_DEFAULTS, enabled: true, modelDir: path.join(dataDir, "absent-model") },
  });
  assert.deepEqual(result.diagnostics.selectedCardIds, [target.id]);
  assert.deepEqual(result.diagnostics.semantic, { status: "skipped", reason: "lexical-match" });
});

test("no applicable cards and a disabled selection budget skip semantic inference", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ome-semantic-skip-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = { ...SEMANTIC_DEFAULTS, enabled: true, modelDir: path.join(dataDir, "absent-model") };
  const unavailableScope = card("scoped", { applicability: { level: "project", projectKey: "other-repository", modulePath: null } });
  const outOfScope = await recallCardEntriesDetailed([unavailableScope], paraphrase, { dataDir, config });
  assert.deepEqual(outOfScope.matches, []);
  assert.deepEqual(outOfScope.diagnostics.semantic, { status: "skipped", reason: "no-applicable-cards" });
  const noSelection = await recallCardEntriesDetailed([card("repair")], paraphrase, { dataDir, config, matchOptions: { limit: 0 } });
  assert.deepEqual(noSelection.matches, []);
  assert.deepEqual(noSelection.diagnostics.semantic, { status: "skipped", reason: "selection-disabled" });
});
