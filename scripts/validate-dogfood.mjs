#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { get } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(new URL("../", import.meta.url).pathname);
const runRoot = path.join(root, "tmp", `dogfood-validation-${stamp()}`);
const configHome = path.join(runRoot, "config-home");
const codexHome = path.join(runRoot, "codex-home");
const claudeHome = path.join(runRoot, "claude-home");
const cursorHome = path.join(runRoot, "cursor-home");
const ompHome = path.join(runRoot, "omp-home");
const env = { ...process.env, OH_MY_EXPERIENCE_CONFIG_HOME: configHome, CODEX_HOME: codexHome, CURSOR_HOME: cursorHome };
const steps = [];

fs.mkdirSync(runRoot, { recursive: true });

step("check", "npm", ["run", "check"]);
step("build", "npm", ["run", "build"]);
step("test", "npm", ["test"]);
const recallGate = jsonStep("recall-gate", "node", ["bin/ome.js", "eval", "recall", "--suite", "tests/fixtures/eval/core.json", "--limit", "4", "--threshold", "40", "--min-pass-rate", "1", "--min-recall", "1", "--min-precision", "1", "--max-over-recall", "0", "--json"]);
const hookDataDir = recallGate.fixtureDataDir;
const hookPrompt = "Fix a frontend UI bug and validate the result in a real browser.";
jsonStep("codex-hook-run", "node", ["bin/ome.js", "hook", "run", "--data-dir", hookDataDir, "--json"], {
  input: JSON.stringify({ prompt: hookPrompt, session_id: "dogfood-codex", turn_id: "1", cwd: root }),
  validate: assertHookInjected("browser-validation", hookDataDir),
});
jsonStep("claude-hook-run", "node", ["bin/ome.js", "hook", "run", "--data-dir", hookDataDir, "--json"], {
  input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: hookPrompt, transcript_path: path.join(runRoot, "claude-transcript.jsonl"), cwd: root }),
  validate: assertHookInjected("browser-validation", hookDataDir),
});
jsonStep("cursor-hook-run", "node", ["bin/ome.js", "hook", "run", "--data-dir", hookDataDir, "--json"], {
  input: JSON.stringify({
    hook_event_name: "beforeSubmitPrompt",
    prompt: hookPrompt,
    cursor_version: "3.16.29",
    conversation_id: "dogfood-cursor",
    generation_id: "1",
    session_id: "dogfood-cursor",
    workspace_roots: [root],
  }),
  validate: assertHookInjected("browser-validation", hookDataDir),
});
step("pack-dry-run", "npm", ["pack", "--dry-run", "--silent"]);

const packDir = path.join(runRoot, "pack");
fs.mkdirSync(packDir, { recursive: true });
const packed = step("pack-tarball", "npm", ["pack", "--pack-destination", packDir, "--silent"]);
const tgz = path.join(packDir, packed.stdout.trim().split("\n").at(-1));
const installDir = path.join(runRoot, "install-smoke");
fs.mkdirSync(installDir, { recursive: true });
fs.writeFileSync(path.join(installDir, "package.json"), `${JSON.stringify({ private: true, name: "ome-install-smoke", version: "0.0.0" }, null, 2)}\n`, "utf8");
step("tarball-install", "npm", ["install", tgz, "--silent"], { cwd: installDir });
step("installed-init", "npx", ["ome", "init", "--data-dir", path.join(runRoot, "installed-data"), "--no-hook", "--json"], { cwd: installDir });
step("installed-doctor", "npx", ["ome", "doctor", "--data-dir", path.join(runRoot, "installed-data"), "--json"], { cwd: installDir });
await uiSmoke("installed-ui", path.join(installDir, "node_modules", ".bin", "ome"), path.join(runRoot, "installed-data"));
const installedOmp = jsonStep("installed-init-omp", "npx", ["ome", "init", "--provider", "omp", "--omp-home", ompHome,
  "--bin", path.join(installDir, "node_modules", ".bin", "ome"), "--data-dir", hookDataDir, "--yes", "--json"], { cwd: installDir });
jsonStep("installed-omp-status", "npx", ["ome", "hook", "status", "--provider", "omp", "--omp-home", ompHome,
  "--bin", path.join(installDir, "node_modules", ".bin", "ome"), "--data-dir", hookDataDir, "--json"], {
  cwd: installDir, validate: output => { if (!output.matchesExpectedCommand) fail("installed-omp-status", "installed OMP extension differs from expected package"); },
});
jsonStep("installed-omp-doctor", "npx", ["ome", "doctor", "--provider", "omp", "--omp-home", ompHome, "--data-dir", hookDataDir, "--json"], { cwd: installDir });
const ompSmoke = path.join(runRoot, "omp-extension-smoke.mjs");
fs.writeFileSync(ompSmoke, `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const { default: extension } = await import(pathToFileURL(${JSON.stringify(installedOmp.hooks[0].target)}).href);
let handler;
extension({ on(name, callback) { assert.equal(name, "before_agent_start"); handler = callback; } });
const result = await handler({ prompt: ${JSON.stringify(hookPrompt)} }, { cwd: ${JSON.stringify(installDir)}, sessionManager: { getSessionId: () => "dogfood-omp" } });
assert.ok(result.message.content.includes("browser-validation"));
assert.equal(result.message.display, false);
assert.equal(result.systemPrompt, undefined);
console.log(JSON.stringify({ recalled: true, display: false, systemPromptReplaced: false }));
`, "utf8");
step("installed-omp-extension-recall", "bun", [ompSmoke]);
jsonStep("installed-omp-uninstall", "npx", ["ome", "uninstall", "--provider", "omp", "--omp-home", ompHome, "--data-dir", hookDataDir, "--json"], { cwd: installDir });

step("bun-binary", "npm", ["run", "build:binary:bun"]);
step("binary-init", path.join(root, "build", "ome"), ["init", "--data-dir", path.join(runRoot, "binary-data"), "--no-hook", "--json"]);
step("binary-doctor", path.join(root, "build", "ome"), ["doctor", "--data-dir", path.join(runRoot, "binary-data"), "--json"]);
await uiSmoke("binary-ui", path.join(root, "build", "ome"), path.join(runRoot, "binary-data"));

const report = { ok: true, runRoot, configHome, codexHome, claudeHome, cursorHome, steps };
fs.writeFileSync(path.join(runRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));

async function uiSmoke(name, command, dataDir) {
  const cwd = fs.mkdtempSync(path.join(runRoot, "ui-cwd-"));
  const args = ["ui", "--port", "0", "--no-open", "--json", "--data-dir", dataDir];
  const startedAt = new Date().toISOString();
  const child = spawn(command, args, { cwd, env: { ...env, CLAUDE_HOME: claudeHome }, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  let failure;
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10_000) }),
      closed.then(([code, signal]) => { throw new Error(`ome ui exited before startup (${code ?? signal})`); }),
    ]);
    const info = JSON.parse(line);
    assert.equal(info.ok, true);
    assert.equal(info.host, "127.0.0.1");
    assert.equal(info.cwd, fs.realpathSync(cwd));
    assert.ok(Number.isInteger(info.port) && info.port > 0);
    assert.equal(info.url, `http://127.0.0.1:${info.port}`);
    const html = await uiGet(info.url, "/");
    assert.equal(html.status, 200);
    assert.match(html.type, /^text\/html/);
    const token = html.body.match(/<meta name="ome-token" content="([a-f0-9]{64})">/)?.[1];
    assert.ok(token, "missing UI session token");
    for (const [route, type, marker] of [["/app.css", /^text\/css/, ":root"], ["/app.js", /^text\/javascript/, "/api/state"]]) {
      const asset = await uiGet(info.url, route);
      assert.equal(asset.status, 200);
      assert.match(asset.type, type);
      assert.ok(asset.body.includes(marker));
    }
    assert.ok([401, 403].includes((await uiGet(info.url, "/api/state")).status));
    assert.equal((await uiGet(info.url, "/", { Host: "invalid.example" })).status, 403);
    const state = await uiGet(info.url, "/api/state", { "X-OME-Token": token });
    assert.equal(state.status, 200);
    assert.equal(JSON.parse(state.body).ok, true);
    assert.deepEqual(fs.readdirSync(cwd), []);
    child.kill("SIGTERM");
    const exit = await Promise.race([closed, delay(5_000, null, { ref: false })]);
    assert.deepEqual(exit, [0, null], "ome ui did not shut down gracefully");
  } catch (error) {
    failure = error;
  } finally {
    lines.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  if (failure) fail(name, `${failure.message}${stderr ? `\n${stderr}` : ""}`);
  steps.push({ name, command: [command, ...args].join(" "), status: 0, signal: null, startedAt,
    finishedAt: new Date().toISOString(), stdout: "Embedded assets, Host and token gates, state and graceful exit verified.", stderr });
}

async function uiGet(base, route, headers) {
  const request = get(new URL(route, base), { headers, signal: AbortSignal.timeout(5_000) });
  const [response] = await once(request, "response");
  response.setEncoding("utf8");
  let body = "";
  for await (const chunk of response) body += chunk;
  return { status: response.statusCode, type: response.headers["content-type"], body };
}

function step(name, command, args, options = {}) {
  const startedAt = new Date().toISOString();
  const result = spawnSync(command, args, {
    cwd: options.cwd || root,
    env: { ...env, CLAUDE_HOME: claudeHome, ...(options.env || {}) },
    encoding: "utf8",
    input: options.input,
    maxBuffer: 20 * 1024 * 1024,
  });
  const entry = {
    name,
    command: [command, ...args].join(" "),
    status: result.status,
    signal: result.signal,
    startedAt,
    finishedAt: new Date().toISOString(),
    stdout: result.stdout.slice(-8000),
    stderr: result.stderr.slice(-8000),
  };
  steps.push(entry);
  if (result.status !== 0) {
    const report = { ok: false, runRoot, failedStep: entry, steps };
    fs.writeFileSync(path.join(runRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.error(JSON.stringify(report, null, 2));
    process.exit(result.status || 1);
  }
  return result;
}

function jsonStep(name, command, args, options = {}) {
  const result = step(name, command, args, options);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    fail(name, `invalid JSON output: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (options.validate) options.validate(parsed);
  return parsed;
}

function assertHookInjected(cardId, dataDir) {
  return (output) => {
    const context = output?.hookSpecificOutput?.additionalContext || "";
    const expectedLink = `](<${path.join(dataDir, "experiences", "active", `${cardId}.md`)}>)`;
    if (!context.includes(expectedLink)) {
      fail("hook-run-validation", `expected hook additionalContext to link recalled card path ${expectedLink}`);
    }
  };
}

function fail(name, message) {
  const entry = {
    name,
    command: "internal validation",
    status: 1,
    signal: null,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    stdout: "",
    stderr: message,
  };
  steps.push(entry);
  const report = { ok: false, runRoot, failedStep: entry, steps };
  fs.writeFileSync(path.join(runRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.error(JSON.stringify(report, null, 2));
  process.exit(1);
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
