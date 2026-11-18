import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  getSemanticWorkerInfo,
  runSemanticWorker,
  stopSemanticWorker,
} from "../dist/packages/core/src/semantic-service.js";
import { semanticCacheDirectory } from "../dist/packages/core/src/semantic-embedding.js";
import { hashText } from "../dist/packages/core/src/storage.js";

const configuredModelDir = process.env.OME_TEST_MODEL_DIR
  ? path.resolve(process.env.OME_TEST_MODEL_DIR)
  : null;
const assets = ["model_int8.onnx", "tokenizer.json"];
const hasModel = configuredModelDir && assets.every((asset) => {
  try {
    return fs.statSync(path.join(configuredModelDir, asset)).isFile();
  } catch {
    return false;
  }
});
const runtimeOptions = {
  skip: !hasModel && "Set OME_TEST_MODEL_DIR to the local pinned ONNX model and tokenizer directory",
  timeout: 120000,
};
const serviceUrl = new URL("../dist/packages/core/src/semantic-service.js", import.meta.url).href;
const freshClientSource = `
import { runSemanticWorker, getSemanticWorkerInfo } from ${JSON.stringify(serviceUrl)};
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { request, timeoutMs } = JSON.parse(input);
const response = await runSemanticWorker(request, timeoutMs);
const worker = await getSemanticWorkerInfo(request.dataDir, request.modelDir);
process.stdout.write(JSON.stringify({ response, worker, clientPid: process.pid }));
`;

function environment(t, { privateModel = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ome-semantic-runtime-"));
  const dataDir = path.join(root, "data");
  const modelDir = privateModel ? path.join(root, "model") : configuredModelDir;
  fs.mkdirSync(dataDir);
  if (privateModel) {
    fs.mkdirSync(modelDir);
    for (const asset of assets) {
      fs.copyFileSync(path.join(configuredModelDir, asset), path.join(modelDir, asset));
    }
  }
  t.after(async () => {
    try {
      await stopSemanticWorker(dataDir, modelDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, dataDir, modelDir };
}

function requestFor(env, overrides = {}) {
  return {
    mode: "recall",
    dataDir: env.dataDir,
    modelDir: env.modelDir,
    cards: [{
      identity: "synthetic-runtime:orchard",
      positiveText: "Prune the apple orchard after the winter frost has passed.",
      negativeTexts: ["Do not prune frozen branches during winter."],
    }],
    prompt: "Prune the apple orchard after the winter frost has passed.",
    ...overrides,
  };
}

function assertReady(response, request) {
  assert.equal(response.status, "ready", response.reason || "native inference must be available");
  assert.equal(response.reason, null);
  assert.equal(response.type, "semantic-result");
  assert.deepEqual(response.scores.map(([identity]) => identity), request.cards.map(card => card.identity));
  for (const [, score] of response.scores) {
    assert.ok(Number.isFinite(score.similarity));
    assert.ok(score.similarity >= -1 && score.similarity <= 1);
    assert.ok(score.negativeSimilarity === null || Number.isFinite(score.negativeSimilarity));
  }
}

async function workerInfo(env) {
  const info = await getSemanticWorkerInfo(env.dataDir, env.modelDir);
  assert.ok(info && Number.isSafeInteger(info.pid) && info.pid > 0, "a live authenticated native worker is required");
  return info;
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function awaitProcessExit(pid) {
  const deadline = Date.now() + 5000;
  while (processExists(pid) && Date.now() < deadline) await delay(20);
  assert.equal(processExists(pid), false, `worker ${pid} must exit and release native resources`);
}

function freshClient(request, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", freshClientSource], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Independent semantic client did not exit: ${stderr}`));
    }, timeoutMs + 10000);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Independent semantic client exited (${signal || code}): ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`Invalid independent client response: ${stdout}`, { cause: error }));
      }
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify({ request, timeoutMs }));
  });
}

test("real semantic worker survives independent requests and fresh client processes", runtimeOptions, async t => {
  const env = environment(t);
  const request = requestFor(env);
  const cold = await runSemanticWorker(request, 30000);
  assertReady(cold, request);
  assert.equal(cold.embeddedTexts, 2);
  assert.ok(Math.abs(cold.scores[0][1].similarity - 1) < 0.00001, "identical query and card text must have unit cosine");
  const firstWorker = await workerInfo(env);

  const warm = await runSemanticWorker(request, 30000);
  assertReady(warm, request);
  assert.deepEqual(warm.scores, cold.scores);
  assert.equal(warm.embeddedTexts, 0);
  assert.equal(warm.cacheHits, 2);
  assert.equal((await workerInfo(env)).pid, firstWorker.pid);

  for (let index = 0; index < 2; index++) {
    const client = await freshClient(request);
    assertReady(client.response, request);
    assert.notEqual(client.clientPid, process.pid);
    assert.notEqual(client.clientPid, firstWorker.pid);
    assert.equal(client.worker.pid, firstWorker.pid, "exiting a CLI process must preserve the shared worker");
    assert.deepEqual(client.response.scores, cold.scores);
    assert.equal(client.response.embeddedTexts, 0);
  }
});

test("simultaneous real clients share one cold-start worker and keep responses associated", runtimeOptions, async t => {
  const env = environment(t);
  const texts = [
    "Plant carrot seeds in loose soil during early spring.",
    "Saturn has a prominent system of icy rings.",
    "The violin quartet rehearses in the concert hall.",
    "Bake sourdough bread until the crust turns golden.",
  ];
  const requests = texts.map((text, index) => requestFor(env, {
    cards: [{ identity: `synthetic-concurrent:${index}`, positiveText: text, negativeTexts: [] }],
    prompt: text,
  }));
  const clients = await Promise.all(requests.map(request => freshClient(request)));
  const pids = new Set(clients.map(client => client.worker?.pid));
  assert.equal(pids.size, 1, "concurrent startup must elect one actual native worker");
  assert.equal(clients.every(client => Number.isSafeInteger(client.worker?.pid)), true);
  for (let index = 0; index < clients.length; index++) {
    assertReady(clients[index].response, requests[index]);
    assert.ok(Math.abs(clients[index].response.scores[0][1].similarity - 1) < 0.00001);
  }
  assert.equal((await workerInfo(env)).pid, clients[0].worker.pid);
});

test("warm native embeddings invalidate when card text changes under the same identity", runtimeOptions, async t => {
  const env = environment(t);
  const initial = requestFor(env);
  const first = await runSemanticWorker(initial, 30000);
  assertReady(first, initial);
  const worker = await workerInfo(env);
  const changed = requestFor(env, {
    cards: [{ ...initial.cards[0], positiveText: "Ocean tides follow the gravitational pull of the moon." }],
  });
  const updated = await runSemanticWorker(changed, 30000);
  assertReady(updated, changed);
  assert.equal(updated.embeddedTexts, 1);
  assert.equal(updated.cacheHits, 1);
  assert.ok(updated.scores[0][1].similarity < first.scores[0][1].similarity - 0.01,
    "a changed card must not inherit its previous unit-cosine score");
  assert.equal((await workerInfo(env)).pid, worker.pid);
  const restored = await runSemanticWorker(initial, 30000);
  assertReady(restored, initial);
  assert.deepEqual(restored.scores, first.scores);
  assert.equal(restored.embeddedTexts, 0);
});

test("warm native worker rejects same-size model corruption and recovers after restoration", runtimeOptions, async t => {
  const env = environment(t, { privateModel: true });
  const request = requestFor(env);
  const first = await runSemanticWorker(request, 30000);
  assertReady(first, request);
  const worker = await workerInfo(env);
  const modelPath = path.join(env.modelDir, "model_int8.onnx");
  const before = fs.statSync(modelPath);
  const fd = fs.openSync(modelPath, "r+");
  const original = Buffer.alloc(1);
  try {
    assert.equal(fs.readSync(fd, original, 0, 1, 4096), 1);
    fs.writeSync(fd, Buffer.from([original[0] ^ 0xff]), 0, 1, 4096);
  } finally {
    fs.closeSync(fd);
  }
  fs.utimesSync(modelPath, before.atime, before.mtime);
  assert.equal(fs.statSync(modelPath).size, before.size);
  const corrupt = await runSemanticWorker(request, 30000);
  assert.equal(corrupt.status, "unavailable", "a loaded native session must not conceal asset corruption");
  assert.match(corrupt.reason, /SHA-256|hash|checksum/i);
  assert.deepEqual(corrupt.scores, []);
  assert.equal((await workerInfo(env)).pid, worker.pid, "validation should happen inside the warm worker");

  const restoreFd = fs.openSync(modelPath, "r+");
  try {
    fs.writeSync(restoreFd, original, 0, 1, 4096);
  } finally {
    fs.closeSync(restoreFd);
  }
  fs.utimesSync(modelPath, before.atime, before.mtime);
  const restored = await runSemanticWorker(request, 30000);
  assertReady(restored, request);
  assert.deepEqual(restored.scores, first.scores);
});

test("an active deadline terminates a stalled native worker and the next request recovers", {
  ...runtimeOptions,
  skip: runtimeOptions.skip || (process.platform === "win32" && "requires POSIX process signals"),
}, async t => {
  const env = environment(t);
  const warmRequest = requestFor(env);
  assertReady(await runSemanticWorker(warmRequest, 30000), warmRequest);
  const worker = await workerInfo(env);
  const cacheDir = semanticCacheDirectory(env.dataDir);
  const firstText = "Orchard inspection batch 0: check trunk condition, root moisture, soil nutrients, fruit development, irrigation flow, leaf color and the pruning schedule.";
  const firstVector = path.join(cacheDir, `${hashText(firstText)}.json`);
  let stopped = false;
  let watcher;
  const observedWrite = new Promise((resolve, reject) => {
    watcher = fs.watch(cacheDir, () => {
      if (stopped || !fs.existsSync(firstVector)) return;
      try {
        // Ignore delayed filesystem events from the preceding warm-up request.
        // Freeze that process so expiry is deterministic, independent of CPU speed.
        process.kill(worker.pid, "SIGSTOP");
        stopped = true;
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    watcher.once("error", reject);
  });
  t.after(() => { watcher.close(); });
  const cards = Array.from({ length: 512 }, (_, index) => ({
    identity: `synthetic-deadline:${index}`,
    positiveText: firstText.replace("batch 0:", `batch ${index}:`),
    negativeTexts: [],
  }));
  const active = runSemanticWorker(requestFor(env, { mode: "index", cards }), 5000);
  try {
    await Promise.race([
      observedWrite,
      active.then(response => { throw new Error(`Request completed before the first vector write was observed: ${response.reason}`); }),
    ]);
    const expired = await active;
    assert.equal(expired.status, "unavailable");
    assert.match(expired.reason, /native process terminated/);
    assert.deepEqual(expired.scores, []);
    await awaitProcessExit(worker.pid);
  } finally {
    watcher.close();
    // A failed assertion must never leave a stopped native process behind.
    if (stopped && processExists(worker.pid)) process.kill(worker.pid, "SIGKILL");
  }
  const recovered = await runSemanticWorker(warmRequest, 30000);
  assertReady(recovered, warmRequest);
  assert.notEqual((await workerInfo(env)).pid, worker.pid);
});

test("native crash recovery and explicit stop remove the process and service files", runtimeOptions, async t => {
  const env = environment(t);
  const request = requestFor(env);
  assertReady(await runSemanticWorker(request, 30000), request);
  const crashed = await workerInfo(env);
  process.kill(crashed.pid, "SIGKILL");
  await awaitProcessExit(crashed.pid);

  const recovered = await runSemanticWorker(request, 30000);
  assertReady(recovered, request);
  const restarted = await workerInfo(env);
  assert.notEqual(restarted.pid, crashed.pid);
  assert.equal(recovered.embeddedTexts, 0, "verified card vectors survive a process crash");
  await stopSemanticWorker(env.dataDir, env.modelDir);
  await awaitProcessExit(restarted.pid);
  assert.equal(fs.existsSync(restarted.socketPath), false);
  assert.equal(fs.existsSync(restarted.metadataPath), false);
  assert.equal(await getSemanticWorkerInfo(env.dataDir, env.modelDir), null);
  await stopSemanticWorker(env.dataDir, env.modelDir);

  const afterStop = await runSemanticWorker(request, 30000);
  assertReady(afterStop, request);
  assert.notEqual((await workerInfo(env)).pid, restarted.pid);
});
