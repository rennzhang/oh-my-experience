import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  addDecision, buildUserMessageIndex, cardPath, createRetrospectiveRun, getCard, initializeProjectLibrary,
  layout, loadConfig, markSourceSweep, prepareSourceSweep, recordScannedSessions, saveConfig,
  writeCandidates, writeCard, writeSessionRecords,
} from "../dist/packages/core/src/index.js";
import { startUiServer } from "../dist/packages/ui/src/server.js";

const cli = fileURLToPath(new URL("../bin/ome.js", import.meta.url));
const audit = { scope: "manual", sourceCoverage: "user-provided", searchedSources: ["fixture"],
  noiseFilters: ["ignore tools"], evidenceClusters: ["evidence"], activeCardOverlapQa: "no overlap" };
const title = "Check the staged Git changes";
const text = { title, summary: "Inspect staged Git changes.", rule: "Inspect the staged changes before committing.",
  triggers: ["review staged git changes"], negativeTriggers: ["review unstaged changes"], topics: ["git"] };
const inertMarkup = '<img data-ome-probe="literal" alt="literal text">';
const now = "2026-11-18T00:00:00.000Z";
const bodyLimit = 512 * 1024;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ome-ui-test-"));
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd);
  const sessionRoots = Object.fromEntries(["codex", "claude", "grok", "omp"].map((provider) => {
    const dir = path.join(root, provider);
    fs.mkdirSync(dir);
    return [provider, dir];
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, cwd, dataDir: path.join(root, "library"), sessionRoots };
}

function runWith(dataDir, candidates) {
  const { runId } = createRetrospectiveRun(dataDir);
  writeCandidates(dataDir, runId, candidates.map((candidate) => ({ ...text, ...candidate })), { audit });
  return runId;
}

function card(dataDir, id, status = "draft", extra = {}) {
  return writeCard(dataDir, { ...text, id, status, createdAt: now, updatedAt: now, ...extra });
}

function request(base, route, { method = "GET", headers, body, chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(route, base), { method, headers, signal: AbortSignal.timeout(5_000) }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.once("error", reject);
      res.once("end", () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, text,
          json: () => JSON.parse(text) });
      });
    });
    req.once("error", reject);
    if (chunked) req.write(body);
    req.end(chunked ? undefined : body);
  });
}

function sessionToken(html) {
  return html.match(/<meta name="ome-token" content="([0-9a-f]{64})">/)?.[1];
}

async function start(t, options) {
  const info = await startUiServer({ ...options, port: 0 });
  t.after(() => new Promise((resolve) => info.server.close(resolve)));
  const html = await request(info.url, "/");
  const token = sessionToken(html.text);
  assert.ok(token);
  const headers = { "X-OME-Token": token };
  const get = (route) => request(info.url, route, { headers });
  const post = (route, body) => request(info.url, route, { method: "POST",
    headers: { ...headers, Origin: info.url, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { ...info, html, token, headers, get, post };
}

function assertSecurity(response) {
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["x-frame-options"], "DENY");
  const csp = response.headers["content-security-policy"];
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
}

test("checks Host before serving every asset, API or error and requires the launch token for APIs", async (t) => {
  const options = fixture(t);
  const ui = await start(t, options);
  assert.equal(ui.server.address().address, "127.0.0.1");
  for (const route of ["/", "/app.css", "/app.js", "/api/state", "/unknown"]) {
    const response = await request(ui.url, route, { headers: { ...ui.headers, Host: "untrusted.example" } });
    assert.equal(response.status, 403, route);
    assertSecurity(response);
  }
  for (const host of ["localhost", "[::1]"]) {
    assert.equal((await request(ui.url, "/", { headers: { Host: `${host}:${ui.port}` } })).status, 200);
  }
  for (const [route, type] of [["/", /html/], ["/app.css", /css/], ["/app.js", /javascript/]]) {
    const response = await request(ui.url, route);
    assert.equal(response.status, 200);
    assert.match(response.headers["content-type"], type);
    assertSecurity(response);
  }
  assert.equal((await request(ui.url, "/api/state")).status, 401);
  assert.equal((await request(ui.url, "/api/state", { headers: { "X-OME-Token": "0".repeat(64) } })).status, 403);
  assert.equal((await request(ui.url, "/api/unknown")).status, 401);
  assert.equal((await ui.get("/api/state")).status, 200);
  assert.notEqual(ui.token, (await start(t, options)).token);
});

test("enforces same-origin writes, JSON content type and the 512 KB limit for both body encodings", async (t) => {
  const options = fixture(t);
  card(options.dataDir, "keep");
  const ui = await start(t, options);
  async function attempt(headers, body = '{"cardId":"keep"}', chunked = false) {
    const response = await request(ui.url, "/api/cards/archive", { method: "POST", headers: { ...ui.headers,
      "Content-Type": "application/json; charset=UTF-8", ...headers }, body, chunked });
    assertSecurity(response);
    return response.status;
  }
  assert.equal(await attempt({ Origin: "http://localhost:" + ui.port }), 403);
  assert.equal(await attempt({ Origin: "null" }), 403);
  assert.equal(await attempt({ "Content-Type": "application/json-unknown" }), 415);
  assert.equal(await attempt({}, "{"), 400);
  const base = '{"cardId":"keep"}';
  const oversized = base.padEnd(bodyLimit + 1);
  assert.equal(await attempt({ "Content-Length": oversized.length, Expect: "100-continue" }, ""), 413);
  assert.equal(await attempt({}, oversized, true), 413);
  assert.equal(getCard(options.dataDir, "keep").status, "draft");
  assert.equal(await attempt({}, base.padEnd(bodyLimit), true), 200);
  assert.equal(getCard(options.dataDir, "keep").status, "archived");
});

test("projects scoped inbox rows, similarity, sweep status and card issues; keeps user content out of HTML", async (t) => {
  const options = fixture(t);
  const { cwd, dataDir, sessionRoots } = options;
  fs.mkdirSync(path.join(cwd, ".git"));
  const { projectLibrary } = initializeProjectLibrary(cwd);
  card(dataDir, "active", "active");
  card(dataDir, "archived", "archived");
  card(projectLibrary, "project-draft");
  const runId = runWith(dataDir, [{ id: "literal", title: inertMarkup }, { id: "skipped" }, { id: "similar" }, { id: "rewrite" }]);
  addDecision(dataDir, runId, { candidateId: "skipped", action: "reject" });
  addDecision(dataDir, runId, { candidateId: "rewrite", action: "rewrite", rewrite: { title: "Reviewed rewrite" } });
  const batch = prepareSourceSweep(dataDir, [{ provider: "omp", root: sessionRoots.omp }], { quietMinutes: 0 });
  markSourceSweep(dataDir, batch.batchId, { error: "fixture sweep failure" });
  fs.writeFileSync(cardPath(dataDir, "active", "broken"), "not a card");
  const ui = await start(t, options);
  assert.ok(!ui.html.text.includes(inertMarkup));
  const response = await ui.get("/api/state?scope=global");
  assert.match(response.headers["content-type"], /^application\/json/);
  const state = response.json();
  assert.deepEqual(state.availableScopes.map((item) => item.scope), ["global", "project"]);
  assert.deepEqual(state.rejected.map((row) => [row.candidateId, row.canUndoSkip]), [["skipped", false]]);
  assert.deepEqual(state.active.map((row) => row.id), ["active"]);
  assert.deepEqual(state.archived.map((row) => row.id), ["archived"]);
  assert.equal(state.issues[0].path, cardPath(dataDir, "active", "broken"));
  assert.equal(state.lastSweep.error, "fixture sweep failure");
  assert.equal(state.pending.find((row) => row.candidateId === "literal").fields.title, inertMarkup);
  assert.equal(state.pending.find((row) => row.candidateId === "rewrite").fields.title, "Reviewed rewrite");
  const similar = state.pending.find((row) => row.candidateId === "similar").similarCards;
  assert.equal(similar[0].id, "active");
  assert.ok(similar[0].score >= 52);
  const project = (await ui.get("/api/state?scope=project")).json();
  assert.deepEqual(project.pending.map((row) => row.key), ["draft:project:project-draft"]);
  assert.deepEqual(project.active, []);
  assert.equal((await ui.get("/api/state?scope=other")).status, 400);
});

const ompRow = (role, text) => ({ type: "message", message: { role, content: [{ type: "text", text }], timestamp: 1_700_000_000_000 } });
const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const quote = "Review this exact Git change.";

test("only replays scoped, indexed evidence matched by provider, session, message, quote and hash", async (t) => {
  const options = fixture(t);
  const { root, cwd, dataDir, sessionRoots } = options;
  fs.mkdirSync(path.join(cwd, ".git"));
  initializeProjectLibrary(cwd);
  const file = path.join(sessionRoots.omp, "original.jsonl");
  const rows = [{ type: "session", id: "session", cwd }, ompRow("user", "Earlier turn"), ompRow("assistant", "Previous response"),
    ompRow("user", `<t3_code_instructions>private wrapper</t3_code_instructions><user_request>${quote}</user_request>`),
    { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "tool-only" }] } },
    ompRow("assistant", `<user_request>${"x".repeat(1600)}</user_request>`), ompRow("user", "Later turn"), ompRow("assistant", "Out of window")];
  fs.writeFileSync(file, jsonl(rows));
  const index = buildUserMessageIndex([{ provider: "omp", root: sessionRoots.omp }]);
  recordScannedSessions(dataDir, index);
  const { provider, sessionId, id: messageId, contentHash } = index.messages.find((msg) => msg.text === quote);
  const original = { provider, sessionId, messageId, contentHash, quote };
  writeSessionRecords(dataDir, [{ id: "uncataloged-session", provider, sourcePath: path.join(sessionRoots.omp, "missing.jsonl"),
    startedAt: now, cwd, summary: "", messages: [], metadataHash: "fixture" }]);
  // Card issues must still appear when evidence metadata is present.
  fs.mkdirSync(layout(dataDir).activeExperiences, { recursive: true });
  fs.writeFileSync(cardPath(dataDir, "active", "broken"), "not a card");
  runWith(dataDir, [
    { id: "good", evidenceAnchors: [original], evidence: [`[direct|omp:session] ${quote}`, "[signal] repeated"] },
    { id: "quote-mismatch", evidenceAnchors: [{ ...original, quote: "Not actually in that message" }] },
    { id: "hash-mismatch", evidenceAnchors: [{ ...original, contentHash: "0".repeat(64) }] },
    { id: "wrong-message", evidenceAnchors: [{ ...original, messageId: "wrong", lineHint: 4 }] },
    { id: "missing", evidenceAnchors: [{ ...original, sessionId: "uncataloged-session" }] },
  ]);
  const ui = await start(t, options);
  const readState = async () => (await ui.get("/api/state")).json();
  const state = await readState();
  assert.equal(state.issues.length, 1);
  const good = state.pending.find((row) => row.candidateId === "good");
  const [anchor, note] = good.anchors;
  assert.equal(good.anchors.length, 2);
  assert.equal(anchor.cwd, cwd);
  assert.equal(note.kind, "note");
  assert.equal((await readState()).pending.find((row) => row.candidateId === "good").anchors[0].anchorKey, anchor.anchorKey);
  const route = (key) => `/api/evidence/context?anchorKey=${encodeURIComponent(key)}`;
  const result = (await ui.get(route(anchor.anchorKey) + "&path=/not/the/session.jsonl")).json();
  assert.equal(result.verified, true);
  assert.equal(result.replayable, true);
  assert.deepEqual(result.turns.map((turn) => turn.text), ["Earlier turn", "Previous response", quote, "x".repeat(1500), "Later turn"]);
  assert.deepEqual(result.turns.map((turn) => turn.isHit), [false, false, true, false, false]);
  assert.equal((await ui.get(route(anchor.anchorKey) + "&scope=project")).status, 404);
  assert.equal((await ui.get(route(file))).status, 404);
  for (const item of state.pending.filter((row) => row.candidateId !== "good")) {
    const response = await ui.get(route(item.anchors[0].anchorKey));
    assert.equal(response.status, 200);
    const { ok, verified, replayable, reason, turns } = response.json();
    assert.deepEqual([ok, verified, replayable, typeof reason, turns], [true, false, false, "string", undefined]);
  }
  fs.renameSync(file, path.join(root, "outside.jsonl"));
  fs.symlinkSync(path.join(root, "outside.jsonl"), file);
  const escaped = (await ui.get(route(anchor.anchorKey))).json();
  assert.equal(escaped.replayable, false);
  assert.equal(escaped.turns, undefined);
});

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map((entry) => {
    const file = path.join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? filesUnder(file) : fs.readFileSync(file).toString("base64")];
  });
}

test("preview preserves scope and stage diagnostics and leaves the fixture byte-for-byte intact", async (t) => {
  const options = fixture(t);
  const { dataDir, cwd, root } = options;
  const config = loadConfig(dataDir);
  saveConfig(dataDir, { ...config, retrieval: { ...config.retrieval, minScore: 40, semantic: { ...config.retrieval.semantic, enabled: true } } });
  const ui = await start(t, options);
  const before = filesUnder(root);
  const preview = (card) => ui.post("/api/match-preview", { scope: "global", prompt: text.triggers[0], card: { ...text, id: "preview", ...card } });
  const applicable = (await preview({ scope: { level: "global" } })).json();
  assert.equal(applicable.mode, "lexical");
  assert.equal(applicable.cwd, cwd);
  assert.equal(applicable.threshold, 40);
  assert.equal(applicable.applicable, true);
  assert.ok(applicable.scored?.reasons.length);
  const excluded = (await preview({ scope: { level: "project", projectKey: "another-project" } })).json();
  assert.equal(excluded.rejectionReason, "applicability:scope-mismatch");
  const active = (await preview({ scope: "global", applicability: { level: "project", projectKey: "another-project" } })).json();
  assert.equal(active.rejectionReason, "applicability:scope-mismatch");
  assert.deepEqual(filesUnder(root), before);
});

test("candidate actions persist skipped decisions, reject conflicting undos, and keep validation failures as drafts", async (t) => {
  const options = fixture(t);
  const { dataDir } = options;
  const runId = runWith(dataDir, [{ id: "candidate" }]);
  const ui = await start(t, options);
  const target = { scope: "global", runId, candidateId: "candidate", cardId: "candidate" };
  const action = (action, patch) => ui.post("/api/candidates/action", { ...target, action, patch });
  const undo = (expectedDecisionId) => ui.post("/api/candidates/undo-skip", { ...target, expectedDecisionId });
  const skipped = (await action("skip")).json().decision;
  assert.equal(skipped.action, "reject");
  assert.equal((await undo("stale-decision")).status, 409);
  assert.equal((await undo(skipped.id)).json().decision.revertsDecisionId, skipped.id);
  assert.equal((await undo(skipped.id)).status, 409);
  const rejected = await action("approve_and_enable", { requiredSignals: ["not_a_real_signal"], summary: "Edited text" });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json().stage, "enable_validation");
  assert.equal(rejected.json().draftId, "candidate");
  assert.match(rejected.json().errors.join(), /not_a_real_signal/);
  assert.equal(getCard(dataDir, "candidate").summary, "Edited text");
  assert.equal(getCard(dataDir, "candidate").status, "draft");
  assert.equal((await action("skip")).status, 409);
  assert.equal((await action("approve_and_enable", { requiredSignals: [] })).json().stage, "active");
  const state = (await ui.get("/api/state")).json();
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.rejected, []);
  assert.deepEqual(state.active.map((item) => item.id), ["candidate"]);
});

test("standalone draft actions and archive stay in the selected library and enforce lifecycle", async (t) => {
  const options = fixture(t);
  const { cwd, dataDir } = options;
  fs.mkdirSync(path.join(cwd, ".git"));
  const { projectLibrary } = initializeProjectLibrary(cwd);
  card(dataDir, "standalone");
  card(projectLibrary, "standalone");
  card(projectLibrary, "draft-to-archive");
  const ui = await start(t, options);
  const target = { scope: "project", cardId: "standalone" };
  const action = (action, patch) => ui.post("/api/candidates/action", { ...target, action, patch });
  assert.equal((await action("skip")).status, 400);
  assert.equal((await action("save_draft", { summary: "Project-only edit" })).json().stage, "draft");
  const failed = (await action("approve_and_enable", { blockedSignals: ["not_a_real_signal"] })).json();
  assert.deepEqual([failed.ok, failed.stage, failed.draftId], [false, "enable_validation", "standalone"]);
  assert.equal(getCard(projectLibrary, "standalone").summary, "Project-only edit");
  assert.equal(getCard(projectLibrary, "standalone").status, "draft");
  assert.equal(getCard(dataDir, "standalone").summary, text.summary);
  assert.equal((await action("approve_and_enable", { blockedSignals: [] })).json().stage, "active");
  assert.equal((await action("save_draft", { title: "No active edits" })).status, 409);
  assert.equal((await ui.post("/api/cards/archive", target)).json().card.status, "archived");
  assert.equal((await ui.post("/api/cards/archive", { ...target, cardId: "draft-to-archive" })).json().card.status, "archived");
  const state = (await ui.get("/api/state?scope=project")).json();
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.active, []);
  assert.deepEqual(state.archived.map((item) => item.id).sort(), ["draft-to-archive", "standalone"]);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`ome ui from an empty cwd reports its random port and shuts down on ${signal}`, async (t) => {
    const { cwd, dataDir, root } = fixture(t);
    const child = spawn(process.execPath, [cli, "ui", "--port", "0", "--no-open", "--json", "--data-dir", dataDir], {
      cwd, env: { ...process.env, OH_MY_EXPERIENCE_CONFIG_HOME: path.join(root, "config") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    try {
      const [line] = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(5_000) }),
        closed.then(([code]) => { throw new Error(`CLI exited before startup (${code})`); })]);
      const info = JSON.parse(line);
      assert.deepEqual(info, { ok: true, url: `http://127.0.0.1:${info.port}`, host: "127.0.0.1", port: info.port, cwd: fs.realpathSync(cwd) });
      assert.ok(Number.isInteger(info.port) && info.port > 0);
      const html = await request(info.url, "/");
      const response = await request(info.url, "/api/state", { headers: { "X-OME-Token": sessionToken(html.text) } });
      assert.deepEqual(response.json().availableScopes.map((item) => item.scope), ["global"]);
      child.kill(signal);
      assert.deepEqual(await Promise.race([closed, delay(5_000, null, { ref: false })]), [0, null]);
      await assert.rejects(request(info.url, "/"), { code: "ECONNREFUSED" });
      assert.deepEqual(fs.readdirSync(cwd), []);
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed.catch(() => {});
    }
  });
}

test("ome ui refuses a non-loopback host before announcing a listener", () => {
  const child = spawnSync(process.execPath, [cli, "ui", "--host", "0.0.0.0", "--port", "0", "--json"], { encoding: "utf8", timeout: 5_000 });
  assert.equal(child.status, 1);
  const info = JSON.parse(child.stdout);
  assert.equal(info.ok, false);
  assert.match(info.error.message, /loopback/);
});
