import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  addCandidateToRetrospective, addDecision, applyRetrospective, archiveCard, buildUserMessageIndex,
  cardPath, commitCandidateAction, createRetrospectiveRun, getCard, initializeDataDir, initializeProjectLibrary,
  layout, listCandidateInbox, markSourceSweep, prepareSourceSweep, previewApplyRetrospective, previewCardRecall,
  promoteDraft, readDecisions, readSweepBatch, readSweepState, repairLocks, saveConfig, loadConfig, scanJsonlRecords,
  showUserIndexContext, undoCandidateSkip, updateCard, verifyCandidateSourceAnchors, withLock, writeCandidates,
  writeCard, writeSessionRecords, pruneMissingSources,
  hashText,
} from "../dist/packages/core/src/index.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ome-slice1-"));
  const dataDir = path.join(root, "library");
  const sessions = path.join(root, "sessions");
  fs.mkdirSync(sessions);
  t.after(() => {
    fs.rmSync(layout(dataDir).locks, { recursive: true, force: true });
    fs.rmSync(layout(dataDir).backups, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, dataDir, sessions, sources: [{ provider: "omp", root: sessions }] };
}

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const audit = {
  scope: "manual", sourceCoverage: "user-provided", searchedSources: ["fixture"],
  noiseFilters: ["ignore tools"], evidenceClusters: ["evidence"], activeCardOverlapQa: "no overlap",
};
const lesson = (id = "lesson", extra = {}) => ({ id, title: id, summary: "Check the staged Git changes.",
  triggers: ["review staged git changes"], rule: "Inspect the staged changes before committing.", ...extra });
const newRun = (dataDir, candidates = [lesson()]) => {
  const run = createRetrospectiveRun(dataDir);
  writeCandidates(dataDir, run.runId, candidates, { audit });
  return run;
};
const entry = (role, text, extra = {}) => ({ type: "message", message: { role, content: [{ type: "text", text }], timestamp: 1_700_000_000_000, ...extra } });
const header = (id, extra = {}) => ({ type: "session", id, cwd: "/example", ...extra });
const jsonl = (...rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const errorCode = (code) => Object.assign(new Error(code), { code });
const owner = (pid, nonce = "old") => ({ owner: "oh-my-experience", pid, nonce, createdAt: "2000-01-01T00:00:00.000Z" });
const quiet = { quietMinutes: 0 };

test("main lock excludes another process and publishes/releases with an occupied gate", (t) => {
  const { dataDir } = fixture(t);
  const { locks } = layout(dataDir);
  fs.mkdirSync(locks, { recursive: true });
  fs.writeFileSync(path.join(locks, "cards.gate.lock"), JSON.stringify(owner(process.pid)));
  const storage = new URL("../dist/packages/core/src/storage.js", import.meta.url).href;
  withLock(dataDir, "cards", () => {
    const published = read(path.join(locks, "cards.lock"));
    assert.equal(published.pid, process.pid);
    assert.match(published.nonce, /^[a-f0-9]{32}$/);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import {withLock} from ${JSON.stringify(storage)}; withLock(process.argv[1], 'cards', () => console.log('entered'), {staleMs:0});`, dataDir], { encoding: "utf8" });
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /resource is locked/);
    assert.equal(child.stdout, "");
  });
  assert.deepEqual(fs.readdirSync(locks), ["cards.gate.lock"]);
  let entered = false;
  assert.throws(() => withLock(dataDir, "cards", async () => { entered = true; }), /synchronous/);
  assert.equal(entered, false);
  assert.throws(() => withLock(dataDir, "cards", () => ({ then() {} })), /synchronous/);
  assert.equal(withLock(dataDir, "cards", () => 42), 42);
});

test("dead-lock cleanup requires ESRCH and rejects a replacement after the probe", (t) => {
  const { dataDir } = fixture(t);
  const { locks } = layout(dataDir);
  fs.mkdirSync(locks, { recursive: true });
  const lock = path.join(locks, "cards.lock");
  const deadPid = 999999;
  fs.writeFileSync(lock, JSON.stringify(owner(deadPid)));
  const denied = t.mock.method(process, "kill", () => { throw errorCode("EPERM"); });
  assert.throws(() => withLock(dataDir, "cards", () => {}, { staleMs: 0 }), /resource is locked/);
  assert.equal(read(lock).pid, deadPid);
  denied.mock.restore();
  let probes = 0;
  const raced = t.mock.method(process, "kill", () => {
    if (++probes === 2) {
      const replacement = path.join(locks, "replacement");
      fs.writeFileSync(replacement, JSON.stringify(owner(process.pid, "new")));
      fs.renameSync(replacement, lock);
    }
    throw errorCode("ESRCH");
  });
  assert.throws(() => withLock(dataDir, "cards", () => {}, { staleMs: 0 }), /resource is locked/);
  assert.equal(read(lock).nonce, "new");
  assert.equal(fs.existsSync(path.join(locks, "cards.gate.lock")), false);
  raced.mock.restore();
  fs.writeFileSync(lock, JSON.stringify(owner(deadPid)));
  t.mock.method(process, "kill", () => { throw errorCode("ESRCH"); });
  assert.equal(withLock(dataDir, "cards", () => read(lock).pid, { staleMs: 0 }), process.pid);
  assert.equal(fs.existsSync(lock), false);
});

test("offline cleanup leaves all locks alone when any lock has a live owner", (t) => {
  const { dataDir } = fixture(t);
  const { locks } = layout(dataDir);
  const empty = path.join(locks, "cards.lock");
  const gate = path.join(locks, "sources.gate.lock");
  fs.mkdirSync(empty, { recursive: true });
  fs.writeFileSync(gate, JSON.stringify(owner(process.pid)));
  assert.throws(() => withLock(dataDir, "cards", () => {}, { staleMs: 0 }), /--repair-locks/);
  assert.throws(() => repairLocks(dataDir, { yes: true }), /resource is locked/);
  assert.ok(fs.existsSync(empty));
  fs.unlinkSync(gate);
  assert.deepEqual(repairLocks(dataDir).residual, ["cards.lock"]);
  assert.ok(fs.existsSync(empty));
  assert.deepEqual(repairLocks(dataDir, { yes: true }).removed, ["cards.lock"]);
  assert.equal(fs.existsSync(empty), false);
});

test("offline repair finds old directory locks reached through a library alias", (t) => {
  const { root, dataDir } = fixture(t);
  fs.mkdirSync(dataDir);
  const alias = path.join(root, "alias");
  fs.symlinkSync(dataDir, alias);
  const lockRoot = path.dirname(layout(dataDir).locks);
  const legacy = path.join(lockRoot, hashText(path.resolve(alias)).slice(0, 16));
  const lock = path.join(legacy, "cards.lock");
  fs.mkdirSync(lock, { recursive: true });
  t.after(() => fs.rmSync(legacy, { recursive: true, force: true }));
  fs.writeFileSync(path.join(lock, "lock.json"), JSON.stringify({ pid: process.pid }));
  assert.throws(() => repairLocks(alias, { yes: true }), /resource is locked/);
  fs.unlinkSync(path.join(lock, "lock.json"));
  assert.deepEqual(repairLocks(alias, { yes: true }).removed, ["cards.lock"]);
  assert.equal(fs.existsSync(lock), false);
});

test("OMP keeps real text and fenced samples while dropping T3 context, tool text and child sessions", (t) => {
  const { root, sessions, sources } = fixture(t);
  const parent = path.join(sessions, "parent.jsonl");
  const childDir = path.join(sessions, "parent");
  fs.mkdirSync(childDir);
  const sample = "~~~xml\n<system-notice>literal example</system-notice>\n~~~";
  const wrapped = `<t3_code_instructions>drop me</t3_code_instructions><user_request>Keep this.\n${sample}\n[Attached image screenshot.png]</user_request><runtime_info>drop again</runtime_info>`;
  const fallback = "<t3_context>ignore</t3_context>\nKeep plain request\n[Attached image x]";
  fs.writeFileSync(parent, jsonl(header("omp-id"), entry("user", wrapped), entry("assistant", "Visible answer"),
    { type: "custom_message", message: entry("user", "custom noise").message },
    entry("user", "agent noise", { attribution: "agent" }), entry("toolResult", "tool noise"), entry("user", fallback)));
  fs.writeFileSync(path.join(childDir, "worker.jsonl"), jsonl(header("child-structural"), entry("user", "child body")));
  fs.writeFileSync(path.join(sessions, "orphan.jsonl"), jsonl(header("child-header", { parentSession: "omp-id" }), entry("user", "child body")));
  const outside = path.join(root, "outside.jsonl");
  fs.writeFileSync(outside, jsonl(header("outside"), entry("user", "outside body")));
  fs.symlinkSync(outside, path.join(sessions, "escape.jsonl"));
  const index = buildUserMessageIndex(sources);
  assert.deepEqual(index.messages.map((item) => item.text.trimEnd()), [`Keep this.\n${sample}`, "Keep plain request"]);
  assert.deepEqual(index.messages.map((item) => item.sessionId), ["omp-id", "omp-id"]);
  assert.equal(index.messages[0].createdAt, "2023-11-14T22:13:20.000Z");
  assert.equal(index.sources[0].skippedSessions.length, 2);
  assert.equal(showUserIndexContext(index, index.messages[0].id).context[1].text, "Visible answer");
  fs.unlinkSync(parent);
  fs.symlinkSync(outside, parent);
  assert.throws(() => showUserIndexContext(index, index.messages[0].id), /outside its recorded root/);
});

function anchor(message, quote) {
  const { provider, sessionId, id: messageId, contentHash } = message;
  return { provider, sessionId, messageId, contentHash, quote, lineHint: message.line };
}

test("strict quote checks bind all direct quotes to a single delivered message in the declared session", (t) => {
  const { sources, sessions, dataDir } = fixture(t);
  fs.writeFileSync(path.join(sessions, "a.jsonl"), jsonl(header("a"), entry("user", "First quote with context")));
  fs.writeFileSync(path.join(sessions, "b.jsonl"), jsonl(header("b"), entry("user", "Second quote with context")));
  const index = buildUserMessageIndex(sources);
  const [a, b] = index.messages;
  const good = lesson("lesson", { evidence: ["[direct|omp:a] First quote", "[direct|omp:b] Second quote", "[signal] statistics"],
    evidenceAnchors: [anchor(a, "First quote"), anchor(b, "Second quote")] });
  assert.equal(verifyCandidateSourceAnchors([good], index).ok, true);
  const wrong = { ...good, evidenceAnchors: [{ ...good.evidenceAnchors[0], sessionId: "b" }] };
  assert.equal(verifyCandidateSourceAnchors([wrong], index).errors.length, 3);
  const stitched = { ...good, evidence: ["[direct|omp] First quote…Second quote"], evidenceAnchors: [anchor(a, "First quote…Second quote")] };
  assert.equal(verifyCandidateSourceAnchors([stitched], index).ok, false);
  const { runId } = newRun(dataDir);
  assert.throws(() => writeCandidates(dataDir, runId, [wrong], { audit, strictAnchors: true, evidenceIndex: index }), /strict evidence/);
  writeCandidates(dataDir, runId, [good], { audit, strictAnchors: true, evidenceIndex: index });
  const draft = commitCandidateAction(dataDir, runId, "lesson", { action: "save_draft" });
  assert.deepEqual(getCard(dataDir, draft.card.id).evidenceAnchors, good.evidenceAnchors);
});

test("physical sweep cursors exclude a partial UTF-8 record and detect same-inode rewrites", (t) => {
  const { sessions, sources, dataDir } = fixture(t);
  const file = path.join(sessions, "stream.jsonl");
  const original = jsonl(header("stream"), entry("user", "汉字一"), entry("assistant", "answer"));
  const tail = Buffer.from(jsonl(entry("user", "下一轮")));
  const partial = tail.indexOf(Buffer.from("下")) + 1;
  fs.writeFileSync(file, Buffer.concat([Buffer.from(original), tail.subarray(0, partial)]));
  const scan = scanJsonlRecords(file);
  assert.equal(scan.nextCursorByteOffset, Buffer.byteLength(original));
  const first = prepareSourceSweep(dataDir, sources, quiet);
  assert.deepEqual(first.messages.map((item) => item.text), ["汉字一", "answer"]);
  markSourceSweep(dataDir, first.batchId, { audit });
  assert.equal(prepareSourceSweep(dataDir, sources, quiet).slices.length, 0);
  fs.appendFileSync(file, tail.subarray(partial));
  const second = prepareSourceSweep(dataDir, sources, quiet);
  assert.deepEqual(second.messages.map((item) => item.text), ["下一轮"]);
  assert.equal(second.slices[0].scanStartByteOffset, Buffer.byteLength(original));
  const rewritten = original.replace("汉字一", "汉字二");
  fs.writeFileSync(file, rewritten);
  const third = prepareSourceSweep(dataDir, sources, quiet);
  assert.equal(third.slices[0].rewritten, true);
  assert.equal(third.slices[0].scanStartByteOffset, 0);
  assert.equal(third.slices[0].expectedStateCursorByteOffset, Buffer.byteLength(original));
  assert.deepEqual(markSourceSweep(dataDir, second.batchId, { audit }).skippedMismatch, ["omp:stream"]);
  fs.writeFileSync(layout(dataDir).sweepState, "{}");
  assert.throws(() => prepareSourceSweep(dataDir, sources, quiet), /invalid sweep-state.json/);
});

function failNextRename(t, match) {
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, destination) => {
    if (match(String(destination), String(from))) throw new Error("fixture interruption");
    return rename(from, destination);
  });
  return () => mock.mock.restore();
}

test("candidate sweep resumes before and after candidate write and after watermark publication", (t) => {
  const { sessions, sources, dataDir } = fixture(t);
  fs.writeFileSync(path.join(sessions, "a.jsonl"), jsonl(header("a"), entry("user", "Anchored instruction"), entry("assistant", "analysis")));
  const { runId, runDir } = createRetrospectiveRun(dataDir);
  const batch = prepareSourceSweep(dataDir, sources, quiet);
  const other = prepareSourceSweep(dataDir, sources, quiet);
  const user = batch.messages.find((item) => item.role === "user");
  const candidate = lesson("lesson", { evidence: ["[direct|omp:a] Anchored instruction"], evidenceAnchors: [anchor(user, "Anchored instruction")] });
  const write = () => writeCandidates(dataDir, runId, [candidate], { audit, sweepBatch: batch.batchId });
  const candidatesPath = path.join(runDir, "candidates.json");
  let restore = failNextRename(t, (destination) => destination === candidatesPath);
  assert.throws(write, /fixture interruption/);
  restore();
  assert.equal(readSweepBatch(dataDir, batch.batchId).status, "writing");
  assert.equal(read(candidatesPath).candidatesRevision, 0);
  assert.throws(() => addCandidateToRetrospective(dataDir, runId, lesson("racer"), { audit }), /409.*resume/);
  assert.throws(() => writeCandidates(dataDir, runId, [candidate], { audit, sweepBatch: other.batchId }), /409.*resume/);
  assert.throws(() => writeCandidates(dataDir, runId, [lesson("changed")], { audit, sweepBatch: batch.batchId }), /409/);
  const batchPath = path.join(layout(dataDir).sweepBatches, batch.batchId + ".json");
  restore = failNextRename(t, (destination) => destination === batchPath);
  assert.throws(write, /fixture interruption/);
  restore();
  assert.equal(read(candidatesPath).candidatesRevision, 1);
  assert.equal(readSweepState(dataDir).sessions["omp:a"].lastBatchId, batch.batchId);
  assert.equal(readSweepBatch(dataDir, batch.batchId).status, "writing");
  const stored = read(candidatesPath);
  fs.writeFileSync(candidatesPath, JSON.stringify({ ...stored, candidates: [lesson("conflicting content")] }));
  assert.throws(write, /409.*revision or content/);
  assert.equal(read(candidatesPath).candidates[0].id, "conflicting content");
  fs.writeFileSync(candidatesPath, JSON.stringify(stored));
  write();
  write();
  assert.equal(readSweepBatch(dataDir, batch.batchId).advanced, 1);
  assert.equal(read(candidatesPath).candidatesRevision, 1);
});

test("zero-candidate recovery recognizes an already committed watermark and validates the audit digest", (t) => {
  const { sessions, sources, dataDir } = fixture(t);
  const file = path.join(sessions, "a.jsonl");
  fs.writeFileSync(file, jsonl(header("a"), entry("user", "question"), entry("assistant", "answer")));
  const batch = prepareSourceSweep(dataDir, sources, quiet);
  const batchPath = path.join(layout(dataDir).sweepBatches, batch.batchId + ".json");
  const restore = failNextRename(t, (destination, from) => destination === batchPath && read(from).status === "committed");
  assert.throws(() => markSourceSweep(dataDir, batch.batchId, { audit }), /fixture interruption/);
  restore();
  assert.equal(readSweepState(dataDir).sessions["omp:a"].lastBatchKind, "zero");
  assert.throws(() => markSourceSweep(dataDir, batch.batchId, { audit: { ...audit, focusLens: "different" } }), /409/);
  fs.unlinkSync(file);
  const result = markSourceSweep(dataDir, batch.batchId, { audit });
  assert.equal(result.advanced, 1);
  assert.deepEqual(result.skippedMismatch, []);
});

test("candidate activation recovers A–F and protects a foreign draft", async (t) => {
  for (const point of ["A", "B", "B-foreign", "C", "D", "E", "F"]) await t.test(point, (t) => {
    const { dataDir } = fixture(t);
    const { runId, runDir } = newRun(dataDir, [lesson("lesson", point === "D" ? { requiredSignals: ["absent_signal"] } : {})]);
    const save = () => commitCandidateAction(dataDir, runId, "lesson", { action: "save_draft" });
    const enable = (patch) => commitCandidateAction(dataDir, runId, "lesson", { action: "approve_and_enable", patch });
    if (point === "E") {
      addDecision(dataDir, runId, { candidateId: "lesson", action: "rewrite", rewrite: { rule: "Rule from decision" } });
      assert.equal(save().card.rule, "Rule from decision");
      return;
    }
    if (point === "D") {
      const failure = enable();
      assert.equal(failure.stage, "enable_validation");
      assert.match(failure.errors[0], /absent_signal/);
      assert.equal(getCard(dataDir, failure.draftId).status, "draft");
      assert.equal(read(path.join(runDir, "state.json")).applied[0].action, "draft");
      assert.equal(enable({ requiredSignals: [] }).stage, "active");
      return;
    }
    const { card: draft } = save();
    const draftPath = cardPath(dataDir, "draft", draft.id);
    if (point === "B" || point === "B-foreign") writeCard(dataDir, { ...draft, status: "active" });
    if (point === "B-foreign") {
      writeCard(dataDir, { ...draft, rule: "Foreign draft", origin: { ...draft.origin, runId: "other-run" } });
      assert.throws(enable, /409.*ownership/);
      assert.match(fs.readFileSync(draftPath, "utf8"), /Foreign draft/);
      return;
    }
    if (point === "C") promoteDraft(dataDir, draft.id);
    if (point === "F") {
      updateCard(dataDir, draft.id, { rule: "User edited draft" });
      const state = path.join(runDir, "state.json");
      fs.writeFileSync(state, JSON.stringify({ ...read(state), applied: [], drafts: [] }));
      assert.equal(save().card.rule, "User edited draft");
      assert.deepEqual(read(state).drafts, [draft.id]);
    }
    assert.equal(enable().stage, "active");
    assert.equal(fs.existsSync(draftPath), false);
    assert.equal(read(path.join(runDir, "state.json")).applied[0].action, "active");
    assert.throws(() => addDecision(dataDir, runId, { candidateId: "lesson", action: "reject" }), /409.*produced/);
  });
});

test("dry-run and apply allocate identical distinct IDs and record draft/archive ownership", (t) => {
  const { dataDir } = fixture(t);
  const { runId } = newRun(dataDir, [lesson("same name"), lesson("same-name")]);
  writeCard(dataDir, { ...lesson("same-name"), status: "draft", createdAt: "", updatedAt: "" });
  for (const candidateId of ["same name", "same-name"]) addDecision(dataDir, runId, { candidateId, action: "approve" });
  const planned = previewApplyRetrospective(dataDir, runId).drafts.map((card) => card.cardId);
  assert.equal(new Set(["same-name", ...planned]).size, 3);
  const applied = applyRetrospective(dataDir, runId);
  assert.deepEqual(applied.drafts.map((card) => card.id), planned);
  archiveCard(dataDir, planned[0]);
  const byId = new Map(listCandidateInbox(dataDir).rows.filter((row) => row.candidateId).map((row) => [row.candidateId, row]));
  assert.equal(byId.get("same name").status, "archived_after_apply");
  assert.equal(byId.get("same-name").status, "draft_ready");
});

test("legacy merge ambiguity is checked per candidate and reopen is a one-use internal decision", (t) => {
  const { dataDir } = fixture(t);
  const { runId, runDir } = newRun(dataDir, [lesson("a"), lesson("b"), lesson("c")]);
  writeCard(dataDir, { ...lesson("target"), status: "active", createdAt: "", updatedAt: "" });
  addDecision(dataDir, runId, { candidateId: "a", action: "merge", targetCardId: "target" });
  assert.equal(applyRetrospective(dataDir, runId).merges.length, 1);
  assert.ok(getCard(dataDir, "target").sourceRefs.some((ref) => ref.label === "candidate:a"));
  addDecision(dataDir, runId, { candidateId: "b", action: "merge", targetCardId: "target" });
  assert.throws(() => addDecision(dataDir, runId, { candidateId: "b", action: "reject" }), /409.*ambiguous_legacy_provenance/);
  assert.equal(listCandidateInbox(dataDir).rows.find((row) => row.candidateId === "b").status, "needs_reconciliation");
  assert.throws(() => commitCandidateAction(dataDir, runId, "b", { action: "approve_and_enable" }), /409/);
  const skip = addDecision(dataDir, runId, { candidateId: "c", action: "reject" });
  assert.throws(() => undoCandidateSkip(dataDir, runId, "c", "other"), /409/);
  assert.throws(() => addDecision(dataDir, runId, { candidateId: "c", action: "reopen" }));
  assert.equal(undoCandidateSkip(dataDir, runId, "c", skip.id).revertsDecisionId, skip.id);
  assert.throws(() => undoCandidateSkip(dataDir, runId, "c", skip.id), /409/);
  assert.equal(readDecisions(dataDir, runId).at(-1).action, "reopen");
  assert.match(fs.readFileSync(path.join(runDir, "experience-review.md"), "utf8"), /已撤销跳过/);
});

test("missing-pointer pruning uses exact provider/session IDs and takes all checked project locks", (t) => {
  const { root, dataDir } = fixture(t);
  initializeDataDir({ dataDir, resetConfig: true });
  const project = path.join(root, "project");
  const { projectLibrary: projectDir } = initializeProjectLibrary(project);
  t.after(() => fs.rmSync(layout(projectDir).locks, { recursive: true, force: true }));
  newRun(projectDir, [lesson("project-lesson", { sourceRefs: [{ type: "session", ref: "omp:same#3" }] })]);
  writeSessionRecords(dataDir, [["omp", "same"], ["codex", "same"], ["omp", "same-suffix"]].map(([provider, id]) => ({
    provider, id, sourcePath: path.join(root, "missing"), metadataHash: "fixture", messages: [],
  })));
  const options = { cwd: root, knownProjectRoots: [project], yes: true };
  const preview = pruneMissingSources(dataDir, options);
  assert.equal(preview.protectedMissing, 1);
  assert.equal(preview.candidates, 2);
  assert.equal(preview.removed, 0);
  withLock(projectDir, "cards", () => assert.throws(() => pruneMissingSources(dataDir, { ...options, confirmUncheckedProjects: true }), /resource is locked/));
  const applied = pruneMissingSources(dataDir, { ...options, confirmUncheckedProjects: true });
  assert.equal(applied.removed, 2);
  assert.equal(applied.checkedLibraries.length, 2);
  assert.deepEqual(read(layout(dataDir).sourceIndex).sessions.map((row) => row.provider + ":" + row.id), ["omp:same"]);
});

function diskSnapshot(root) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => [path.relative(root, path.join(entry.parentPath, entry.name)), fs.readFileSync(path.join(entry.parentPath, entry.name), "base64")]).sort();
}

test("recall preview reports applicability, selection, and actual rendering without touching disk", (t) => {
  const { root, dataDir } = fixture(t);
  initializeDataDir({ dataDir, resetConfig: true });
  const config = loadConfig(dataDir);
  saveConfig(dataDir, { ...config, retrieval: { ...config.retrieval, additionalContextMaxChars: 1,
    semantic: { ...config.retrieval.semantic, enabled: true, modelDir: path.join(root, "missing-model") } } });
  const before = diskSnapshot(root);
  const prompt = "review staged git changes";
  const preview = (card) => previewCardRecall(dataDir, { prompt, card, cwd: root });
  const result = preview(lesson());
  assert.equal(result.mode, "lexical");
  assert.equal(result.passedThreshold, true);
  assert.equal(result.selected, true);
  assert.equal(result.rendered, false);
  assert.equal(result.rejectionReason, "context-budget");
  assert.deepEqual(result.renderedCardKeys, []);
  assert.equal(preview(lesson("lesson", { baseline: true })).rejectionReason, "baseline-channel");
  assert.equal(preview(lesson("lesson", { applicability: { level: "project", projectKey: "not-this-project" } })).rejectionReason, "applicability:scope-mismatch");
  assert.deepEqual(diskSnapshot(root), before);
  saveConfig(dataDir, { ...config, retrieval: { ...config.retrieval, additionalContextMaxChars: 2400 } });
  const rendered = preview(lesson());
  assert.deepEqual(rendered.renderedCardKeys, [rendered.cardKey]);
  assert.match(rendered.additionalContext, /lesson/);
});

test("recall preview reports a target outside the normal diagnostic limit", (t) => {
  const { root, dataDir } = fixture(t);
  initializeDataDir({ dataDir, resetConfig: true });
  for (let number = 0; number < 33; number++) {
    writeCard(dataDir, { ...lesson(`competitor-${number}`), status: "active", createdAt: "", updatedAt: "" });
  }
  const target = lesson("target", { summary: "Beta launch", triggers: ["beta launch smoke test"] });
  const result = previewCardRecall(dataDir, { prompt: "review staged git changes", card: target, cwd: root });
  assert.equal(result.diagnostics.candidateListTruncated, true);
  assert.equal(result.diagnostics.candidates.some(({ id }) => id === target.id), false);
  assert.equal(result.scored.id, target.id);
  assert.equal(result.selected, false);
  assert.ok(result.rejectionReason);
  assert.ok(result.competingCardKeys.length);
});


test("TypeScript rejects callbacks returning a promise or a promise union", (t) => {
  const { root } = fixture(t);
  const contract = path.join(root, "lock-contract.mts");
  const storage = new URL("../dist/packages/core/src/storage.js", import.meta.url).pathname;
  fs.writeFileSync(contract, `import { withLock } from ${JSON.stringify(storage)};
const result: number = withLock("dir", "cards", () => 1);
// @ts-expect-error async callback
withLock("dir", "cards", async () => 1);
// @ts-expect-error conditional thenable
withLock("dir", "cards", () => Math.random() ? 1 : Promise.resolve(1));
`);
  const tsc = new URL("../node_modules/typescript/bin/tsc", import.meta.url).pathname;
  const result = spawnSync(process.execPath, [tsc, "--ignoreConfig", "--strict", "--skipLibCheck", "--module", "NodeNext", "--target", "ES2022", "--noEmit", contract], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});


test("CLI drives OMP sweep, strict candidates, zero/error confirmation and offline lock repair", (t) => {
  const { root, dataDir, sessions } = fixture(t);
  const bin = new URL("../bin/ome.js", import.meta.url).pathname;
  function run(args, expected = 0) {
    const result = spawnSync(process.execPath, [bin, ...args, "--data-dir", dataDir, "--json"], {
      cwd: root, encoding: "utf8", env: { ...process.env, OH_MY_EXPERIENCE_CONFIG_HOME: path.join(root, "config") },
    });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  const file = path.join(sessions, "cli.jsonl");
  fs.writeFileSync(file, jsonl(header("cli"), entry("user", "Use the real CLI entry"), entry("assistant", "Acknowledged")));
  const indexFile = path.join(root, "index.json");
  const providerFlags = ["--provider", "omp", "--omp-sessions", sessions];
  run(["source", "user-index", "build", ...providerFlags, "--no-record-sources", "--out", indexFile]);
  const sweep = () => run(["source", "sweep", ...providerFlags, "--quiet-minutes", "0"]);
  const batch = sweep();
  const message = batch.messages.find((item) => item.role === "user");
  assert.equal(message.id, read(indexFile).messages[0].id);
  const { runId } = run(["reflect", "start"]);
  const candidateFile = path.join(root, "candidates.json");
  const evidence = ["[direct|omp:cli] Use the real CLI entry"];
  fs.writeFileSync(candidateFile, JSON.stringify({ audit, candidates: [lesson("cli-lesson", { evidence })] }));
  const candidates = ["reflect", "candidates", runId, "--from-file", candidateFile];
  assert.match(run([...candidates, "--strict-anchors", "--index", indexFile], 1).error.message, /strict evidence anchors failed/);
  assert.match(run([...candidates, "--sweep-batch", batch.batchId], 1).error.message, /strict evidence anchors failed/);
  assert.equal(readSweepBatch(dataDir, batch.batchId).status, "prepared");
  fs.writeFileSync(candidateFile, JSON.stringify({ audit, candidates: [lesson("cli-lesson", { evidence, evidenceAnchors: [anchor(message, message.text)] })] }));
  const written = run([...candidates, "--sweep-batch", batch.batchId]);
  const candidateId = written.candidates[0].id;
  run(["reflect", "decide", runId, candidateId, "--action", "approve"]);
  const preview = run(["reflect", "apply", runId, "--dry-run"]);
  assert.equal(run(["reflect", "apply", runId]).drafts[0].id, preview.drafts[0].cardId);
  assert.equal(sweep().slices.length, 0);
  fs.appendFileSync(file, jsonl(entry("user", "More evidence")));
  const failed = sweep();
  assert.equal(run(["source", "sweep-mark", "--batch", failed.batchId, "--error", "fixture scan failed"]).status, "failed");
  const zero = sweep();
  assert.equal(zero.slices.length, 1);
  const auditFile = path.join(root, "audit.json");
  fs.writeFileSync(auditFile, JSON.stringify(audit));
  assert.equal(run(["source", "sweep-mark", "--batch", zero.batchId, "--zero-candidates", "--audit-file", auditFile]).advanced, 1);
  const lock = path.join(layout(dataDir).locks, "cards.lock");
  fs.mkdirSync(lock);
  assert.deepEqual(run(["doctor", "--repair-locks"]).residual, ["cards.lock"]);
  assert.ok(fs.existsSync(lock));
  assert.deepEqual(run(["doctor", "--repair-locks", "--yes"]).removed, ["cards.lock"]);
  assert.equal(fs.existsSync(lock), false);
  writeSessionRecords(dataDir, [{ provider: "omp", id: "missing", sourcePath: path.join(root, "gone"), metadataHash: "fixture", messages: [] }]);
  assert.equal(run(["source", "clean", "--prune-missing", "--yes"]).removed, 0);
  assert.match(run(["source", "clean", "--prune-missing=false", "--yes", "--confirm-unchecked-projects"], 1).error.message, /flag without a value/);
  assert.equal(run(["source", "clean", "--prune-missing", "--yes", "--confirm-unchecked-projects"]).removed, 1);
});
