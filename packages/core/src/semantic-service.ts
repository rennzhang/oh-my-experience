import crypto from "node:crypto";
import fs from "node:fs";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import type { SemanticWorkerRequest, SemanticWorkerResponse } from "./semantic-embedding.js";
import { SEMANTIC_EMBEDDING_ID, semanticModelDirectory } from "./semantic-model.js";

const BOOTSTRAP = "OME_SEMANTIC_SERVICE_BOOTSTRAP";
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_QUEUE = 32;
const IDLE_MS = 30000;
const START_GRACE_MS = 2000;
const WINDOWS = process.platform === "win32";
type Frame = Record<string, unknown>;
interface Scope { identity: string; dir: string; dataDir: string; modelDir: string }
interface Owner { identity: string; nonce: string; pid: number; createdAt: number; socketPath: string }
interface Bootstrap extends Scope { owner: Owner }
interface Pending {
  socket: Socket; request: SemanticWorkerRequest; deadline: number;
  phase: "queued" | "offered" | "running" | "result" | "done";
  timer: NodeJS.Timeout;
}

function unavailable(reason: string): SemanticWorkerResponse {
  return { type: "semantic-result", status: "unavailable", reason, scores: [], textCount: 0, cacheHits: 0, embeddedTexts: 0 };
}

function canonical(value: string): string {
  const absolute = path.resolve(value);
  try { return fs.realpathSync.native(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(canonical(parent), path.basename(absolute));
  }
}

function scopeFor(dataDir: string, modelDir?: string | null): Scope {
  dataDir = canonical(dataDir);
  const resolvedModel = canonical(semanticModelDirectory(dataDir, modelDir));
  const hash = crypto.createHash("sha256").update(JSON.stringify([
    dataDir, resolvedModel, SEMANTIC_EMBEDDING_ID, canonical(process.execPath), process.versions.node,
  ]));
  for (const name of ["semantic-worker.js", "semantic-service.js", "semantic-model.js", "semantic-embedding.js", "storage.js"]) {
    const file = canonical(fileURLToPath(new URL(name, import.meta.url)));
    const stat = fs.statSync(file, { bigint: true });
    hash.update(JSON.stringify([file, String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]));
    hash.update(fs.readFileSync(file));
  }
  const identity = hash.digest("hex");
  const user = process.getuid ? String(process.getuid()) : crypto.createHash("sha256").update(os.userInfo().username).digest("hex").slice(0, 12);
  let root = path.join(os.tmpdir(), `ome-semantic-${user}`);
  if (!WINDOWS && Buffer.byteLength(path.join(root, identity.slice(0, 32), "w-0000000000000000.sock")) > 100) {
    root = path.join("/tmp", `ome-semantic-${user}`);
  }
  return { identity, dir: path.join(root, identity.slice(0, 32)), dataDir, modelDir: resolvedModel };
}

function assertPrivate(file: string, directory: boolean): fs.Stats {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error("Unsafe semantic service metadata type");
  if (!WINDOWS && (stat.uid !== process.getuid!() || (stat.mode & 0o777) !== (directory ? 0o700 : 0o600))) {
    throw new Error("Semantic service metadata must be private and owned by the current user");
  }
  return stat;
}

function privateDirectory(dir: string): void {
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  assertPrivate(dir, true);
}

function readJson(file: string): Frame | null {
  let fd: number | undefined;
  try {
    assertPrivate(file, false);
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 8192 || (!WINDOWS && (stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600))) {
      throw new Error("Unsafe semantic service metadata");
    }
    const value: unknown = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid semantic service metadata");
    return value as Frame;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function publish(scope: Scope, name: string, owner: Owner): void {
  const pending = path.join(scope.dir, `pending-${name}-${process.pid}-${owner.nonce}`);
  fs.writeFileSync(pending, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  try { fs.linkSync(pending, path.join(scope.dir, name)); }
  finally { fs.unlinkSync(pending); }
}

function removePending(scope: Scope, nonce?: string, own = false): void {
  for (const name of fs.readdirSync(scope.dir)) {
    const match = /^pending-(?:owner|child|worker)\.json-(\d+)-([a-f0-9]{64})$/.exec(name);
    if (!match || (nonce && nonce !== match[2])) continue;
    const pid = Number(match[1]);
    if (alive(pid) && !(own && pid === process.pid)) continue;
    const file = path.join(scope.dir, name);
    assertPrivate(file, false);
    fs.unlinkSync(file);
  }
}

function endpoint(scope: Scope, nonce: string): string {
  return WINDOWS ? `\\\\.\\pipe\\ome-semantic-${scope.identity}-${nonce}` : path.join(scope.dir, `w-${nonce.slice(0, 16)}.sock`);
}

function ownerAt(scope: Scope, name: string): Owner | null {
  assertPrivate(scope.dir, true);
  const record = readJson(path.join(scope.dir, name));
  if (!record) return null;
  if (record.identity !== scope.identity || typeof record.nonce !== "string" || !/^[a-f0-9]{64}$/.test(record.nonce)
    || !Number.isSafeInteger(record.pid) || (record.pid as number) <= 0 || typeof record.createdAt !== "number"
    || !Number.isFinite(record.createdAt) || record.socketPath !== endpoint(scope, record.nonce)) {
    throw new Error("Invalid semantic service endpoint identity");
  }
  return record as unknown as Owner;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function records(scope: Scope, nonce: string): Owner[] {
  return ["owner.json", "child.json", "worker.json"].flatMap((name) => {
    const record = ownerAt(scope, name);
    if (record && record.nonce !== nonce) throw new Error("Semantic service generation changed");
    return record ? [record] : [];
  });
}

function removeGeneration(scope: Scope, nonce: string, own = false): boolean {
  const all = records(scope, nonce);
  const latest = all.at(-1);
  if (!latest || (alive(latest.pid) && !(own && latest.pid === process.pid))) return false;
  const socketPath = endpoint(scope, nonce);
  if (!WINDOWS && fs.existsSync(socketPath)) {
    const stat = fs.lstatSync(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600) throw new Error("Unsafe semantic service socket");
    fs.unlinkSync(socketPath);
  }
  removePending(scope, nonce, own);
  for (const name of ["worker.json", "child.json", "owner.json"]) {
    const record = ownerAt(scope, name);
    if (record?.nonce === nonce) fs.unlinkSync(path.join(scope.dir, name));
  }
  return true;
}

function clearDeadReaper(scope: Scope): void {
  const dir = path.join(scope.dir, "reaping");
  try {
    const stat = assertPrivate(dir, true);
    const entries = fs.readdirSync(dir);
    if (!entries.length && Date.now() - stat.mtimeMs < START_GRACE_MS) return;
    for (const entry of entries) {
      const match = /^r-(\d+)-[a-f0-9]{16}$/.exec(entry);
      if (!match || alive(Number(match[1]))) return;
      assertPrivate(path.join(dir, entry), false);
      fs.unlinkSync(path.join(dir, entry));
    }
    fs.rmdirSync(dir);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
  }
}

function reclaim(scope: Scope): boolean {
  try {
    const stat = assertPrivate(scope.dir, true);
    const owner = ownerAt(scope, "owner.json") || ownerAt(scope, "worker.json") || ownerAt(scope, "child.json");
    if (!owner) {
      if (Date.now() - stat.mtimeMs < START_GRACE_MS) return false;
      clearDeadReaper(scope);
      removePending(scope);
      fs.rmdirSync(scope.dir);
      return true;
    }
    const all = records(scope, owner.nonce);
    const latest = all.at(-1)!;
    if (alive(latest.pid) || (all.length === 1 && Date.now() - owner.createdAt < START_GRACE_MS)) return false;
    const dir = path.join(scope.dir, "reaping");
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      clearDeadReaper(scope);
      return false;
    }
    const marker = path.join(dir, `r-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
    try {
      fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
      if (!removeGeneration(scope, owner.nonce)) return false;
    } finally {
      try { fs.unlinkSync(marker); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      try { fs.rmdirSync(dir); } catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code || "")) throw error; }
    }
    fs.rmdirSync(scope.dir);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    if (["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code || "")) return false;
    throw error;
  }
}

function launch(scope: Scope, failed: (error: Error) => void): void {
  fs.mkdirSync(scope.dir, { mode: 0o700 });
  const owner: Owner = {
    identity: scope.identity, nonce: crypto.randomBytes(32).toString("hex"), pid: process.pid,
    createdAt: Date.now(), socketPath: "",
  };
  owner.socketPath = endpoint(scope, owner.nonce);
  publish(scope, "owner.json", owner);
  let child: ChildProcess;
  try {
    child = fork(new URL("./semantic-worker.js", import.meta.url), [], {
      detached: true, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, [BOOTSTRAP]: JSON.stringify({ ...scope, owner }), OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1" },
    });
  } catch (error) {
    if (removeGeneration(scope, owner.nonce, true)) fs.rmdirSync(scope.dir);
    throw error;
  }
  child.once("error", (error) => {
    failed(error);
    try { if (removeGeneration(scope, owner.nonce, true)) fs.rmdirSync(scope.dir); } catch { /* Preserve any live endpoint. */ }
  });
  child.once("exit", (code, signal) => failed(new Error(`Semantic inference process exited during startup (${signal || code})`)));
  if (child.pid) publish(scope, "child.json", { ...owner, pid: child.pid });
  if (child.connected) child.disconnect();
  child.unref();
}

async function discover(scope: Scope, deadline: number, signal: AbortSignal): Promise<Owner> {
  privateDirectory(path.dirname(scope.dir));
  let startupError: Error | undefined;
  while (!signal.aborted && Date.now() < deadline) {
    if (startupError) throw startupError;
    try {
      assertPrivate(scope.dir, true);
      const owner = ownerAt(scope, "owner.json");
      const worker = ownerAt(scope, "worker.json");
      if (worker && owner?.nonce === worker.nonce && alive(worker.pid)) return worker;
      reclaim(scope);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (signal.aborted || Date.now() >= deadline) break;
    try { launch(scope, (error) => { startupError = error; }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await pause(Math.max(1, Math.min(10, deadline - Date.now())), undefined, { signal });
  }
  throw new Error("Semantic inference deadline exhausted during service startup");
}

function encode(frame: Frame): string {
  const text = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(text) > MAX_FRAME) throw new Error("Semantic service message exceeds size limit");
  return text;
}

function readFrames(socket: Socket, receive: (frame: Frame) => void, invalid: () => void): void {
  let pending = "", scanned = 0, bytes = 0, count = 0, failed = false;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    if (failed) return;
    pending += chunk;
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_FRAME) { failed = true; invalid(); return; }
    let newline: number;
    while ((newline = pending.indexOf("\n", scanned)) !== -1) {
      const text = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      bytes = Buffer.byteLength(pending);
      scanned = 0;
      let value: unknown;
      try { value = JSON.parse(text); } catch { failed = true; invalid(); return; }
      if (++count > 8 || !value || typeof value !== "object" || Array.isArray(value)) { failed = true; invalid(); return; }
      try { receive(value as Frame); } catch { failed = true; invalid(); return; }
      if (socket.destroyed) return;
    }
    scanned = pending.length;
  });
}

function validResponse(value: unknown): value is SemanticWorkerResponse {
  if (!value || typeof value !== "object") return false;
  const result = value as SemanticWorkerResponse;
  return result.type === "semantic-result" && ["ready", "unavailable"].includes(result.status)
    && (result.reason === null || typeof result.reason === "string")
    && [result.textCount, result.cacheHits, result.embeddedTexts].every((count) => Number.isSafeInteger(count) && count >= 0)
    && Array.isArray(result.scores) && (result.status !== "unavailable" || result.scores.length === 0)
    && result.scores.every((score) => Array.isArray(score) && score.length === 2 && typeof score[0] === "string"
      && score[1] && Number.isFinite(score[1].similarity) && Math.abs(score[1].similarity) <= 1
      && (score[1].negativeSimilarity === null || (Number.isFinite(score[1].negativeSimilarity) && Math.abs(score[1].negativeSimilarity) <= 1)));
}

function authenticated(frame: Frame, owner: Owner): boolean {
  return frame.type === "hello" && frame.identity === owner.identity && frame.nonce === owner.nonce && frame.pid === owner.pid;
}

function killAuthenticated(scope: Scope, owner: Owner): void {
  const current = ownerAt(scope, "worker.json");
  if (current?.nonce === owner.nonce && current.pid === owner.pid) {
    try { process.kill(owner.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

/** Each caller remains the external watchdog for its own active native inference. */
export async function runSemanticWorker(request: SemanticWorkerRequest, timeoutMs: number): Promise<SemanticWorkerResponse> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return unavailable("Semantic inference deadline exhausted before starting");
  const deadline = Date.now() + Math.min(2147483647, timeoutMs);
  const controller = new AbortController();
  return new Promise((resolve) => {
    let socket: Socket | undefined, scope: Scope | undefined, owner: Owner | undefined;
    let finished = false, active = false, hello = false;
    const finish = (result: SemanticWorkerResponse, graceful = false): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      controller.abort();
      if (!graceful) socket?.destroy();
      resolve(result);
    };
    const expire = (): void => {
      let reason = `Semantic inference deadline exceeded (${timeoutMs} ms)`;
      if (active && scope && owner) {
        try { killAuthenticated(scope, owner); reason += "; native process terminated"; }
        catch (error) { reason += `; termination failed: ${error instanceof Error ? error.message : String(error)}`; }
      }
      finish(unavailable(reason));
    };
    const timer = setTimeout(expire, Math.max(1, deadline - Date.now()));
    void (async () => {
      scope = scopeFor(request.dataDir, request.modelDir);
      owner = await discover(scope, deadline, controller.signal);
      if (finished) return;
      socket = net.createConnection(owner.socketPath);
      const connection = socket;
      const expected = owner;
      connection.once("connect", () => connection.write(encode({ type: "hello", identity: expected.identity, nonce: expected.nonce })));
      connection.on("error", (error) => finish(unavailable(`Semantic inference unavailable: ${error.message}`)));
      connection.once("close", () => finish(unavailable("Semantic inference process exited or closed its connection before returning scores")));
      readFrames(connection, (frame) => {
        if (finished) return;
        if (Date.now() >= deadline) { expire(); return; }
        if (!hello) {
          if (!authenticated(frame, expected)) throw new Error("Invalid service authentication");
          hello = true;
          connection.write(encode({ type: "request", request, deadline }));
        } else if (frame.type === "start" && !active) {
          active = true;
          connection.write(encode({ type: "run" }));
        } else if (frame.type === "result" && validResponse(frame.result)) {
          active = false;
          connection.end(encode({ type: "done" }));
          finish(frame.result, true);
        } else throw new Error("Invalid service response");
      }, () => finish(unavailable("Semantic inference service returned malformed or oversized traffic")));
    })().catch((error: unknown) => {
      if (!finished) finish(unavailable(`Semantic inference unavailable: ${error instanceof Error ? error.message : String(error)}`));
    });
  });
}

async function inspect(scope: Scope): Promise<{ owner: Owner; socket: Socket } | null> {
  try {
    const owner = ownerAt(scope, "worker.json");
    if (!owner || !alive(owner.pid)) return null;
    return await new Promise<{ owner: Owner; socket: Socket } | null>((resolve) => {
      const socket = net.createConnection(owner.socketPath);
      let settled = false;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!accepted) socket.destroy();
        resolve(accepted ? { owner, socket } : null);
      };
      const timer = setTimeout(() => finish(false), 1000);
      socket.once("connect", () => socket.write(encode({ type: "hello", identity: owner.identity, nonce: owner.nonce })));
      socket.on("error", () => finish(false));
      socket.once("close", () => finish(false));
      readFrames(socket, (frame) => finish(authenticated(frame, owner)), () => finish(false));
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Authenticated lifecycle evidence; credentials and query text are never exposed. */
export async function getSemanticWorkerInfo(dataDir: string, modelDir?: string | null): Promise<{ pid: number; socketPath: string; metadataPath: string } | null> {
  const scope = scopeFor(dataDir, modelDir);
  const result = await inspect(scope);
  if (!result) return null;
  result.socket.destroy();
  return { pid: result.owner.pid, socketPath: result.owner.socketPath, metadataPath: path.join(scope.dir, "worker.json") };
}

export async function stopSemanticWorker(dataDir: string, modelDir?: string | null): Promise<void> {
  const scope = scopeFor(dataDir, modelDir);
  const result = await inspect(scope);
  if (result) {
    try { killAuthenticated(scope, result.owner); } finally { result.socket.destroy(); }
  }
  const deadline = Date.now() + 2000;
  do {
    if (reclaim(scope)) return;
    await pause(10);
  } while (Date.now() < deadline);
  throw new Error("Semantic service could not be authenticated or stopped; live endpoint was preserved");
}

function validRequest(value: unknown, scope: Scope): value is SemanticWorkerRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as SemanticWorkerRequest;
  return ["recall", "index"].includes(request.mode) && typeof request.dataDir === "string"
    && (request.modelDir === null || typeof request.modelDir === "string")
    && (request.prompt === undefined || typeof request.prompt === "string")
    && Array.isArray(request.cards) && request.cards.length <= 10000
    && request.cards.every((card) => card && typeof card.identity === "string" && typeof card.positiveText === "string"
      && Array.isArray(card.negativeTexts) && card.negativeTexts.every((text) => typeof text === "string"))
    && canonical(request.dataDir) === scope.dataDir && canonical(semanticModelDirectory(scope.dataDir, request.modelDir)) === scope.modelDir;
}

/** Called once by semantic-worker.js; only authenticated local sockets reach the handler. */
export function serveSemanticRequests(handler: (request: SemanticWorkerRequest) => Promise<SemanticWorkerResponse>): void {
  let bootstrap: Bootstrap;
  try {
    bootstrap = JSON.parse(process.env[BOOTSTRAP] || "") as Bootstrap;
    delete process.env[BOOTSTRAP];
    const actual = scopeFor(bootstrap.dataDir, bootstrap.modelDir);
    if (actual.identity !== bootstrap.identity || actual.dir !== bootstrap.dir) throw new Error("Invalid service bootstrap");
    const owner = ownerAt(bootstrap, "owner.json");
    if (!owner || owner.nonce !== bootstrap.owner.nonce || fs.existsSync(path.join(bootstrap.dir, "reaping"))) throw new Error("Service startup ownership changed");
    bootstrap.owner = { ...owner, pid: process.pid };
  } catch { process.exit(1); }
  const scope = bootstrap;
  const sockets = new Set<Socket>();
  const queue: Pending[] = [];
  let active: Pending | undefined, idle: NodeJS.Timeout | undefined, closing = false, cleaned = false;
  const killSelf = (): void => { process.kill(process.pid, "SIGKILL"); };
  const clean = (): void => {
    if (cleaned) return;
    cleaned = true;
    try { if (removeGeneration(scope, scope.owner.nonce, true)) fs.rmdirSync(scope.dir); } catch { /* A later caller reclaims only this owned generation. */ }
  };
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    clearTimeout(idle);
    for (const socket of sockets) socket.destroy();
    server.close(() => { clean(); process.exit(0); });
  };
  const idleLater = (): void => {
    clearTimeout(idle);
    if (!active && !queue.length && !closing) idle = setTimeout(shutdown, IDLE_MS);
  };
  const pump = (): void => {
    if (active || closing) return;
    const next = queue.shift();
    if (!next) { idleLater(); return; }
    if (next.socket.destroyed || Date.now() >= next.deadline) { next.socket.destroy(); pump(); return; }
    active = next;
    next.phase = "offered";
    next.socket.write(encode({ type: "start" }));
  };
  const release = (item: Pending): void => {
    clearTimeout(item.timer);
    const index = queue.indexOf(item);
    if (index !== -1) queue.splice(index, 1);
    if (active === item) active = undefined;
    pump();
  };
  const accept = (socket: Socket): void => {
    if (closing) { socket.destroy(); return; }
    clearTimeout(idle);
    sockets.add(socket);
    let hello = false, item: Pending | undefined;
    const handshake = setTimeout(() => socket.destroy(), 1000);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(handshake);
      sockets.delete(socket);
      if (item && active === item && item.phase !== "done") { killSelf(); return; }
      if (item) release(item);
      else idleLater();
    });
    readFrames(socket, (frame) => {
      if (!hello) {
        if (frame.type !== "hello" || frame.identity !== scope.identity || frame.nonce !== scope.owner.nonce) throw new Error("Unauthenticated client");
        hello = true;
        socket.write(encode({ type: "hello", identity: scope.identity, nonce: scope.owner.nonce, pid: process.pid }));
      } else if (frame.type === "request" && !item) {
        if (!validRequest(frame.request, scope) || typeof frame.deadline !== "number" || !Number.isFinite(frame.deadline)) throw new Error("Invalid request");
        clearTimeout(handshake);
        if (frame.deadline <= Date.now() || queue.length >= MAX_QUEUE) {
          socket.end(encode({ type: "result", result: unavailable(frame.deadline <= Date.now() ? "Semantic inference deadline exhausted in queue" : "Semantic inference request queue is full") }));
          return;
        }
        item = {
          socket, request: { ...frame.request, dataDir: scope.dataDir, modelDir: scope.modelDir }, deadline: frame.deadline, phase: "queued",
          timer: setTimeout(() => {
            if (active === item) killSelf();
            else socket.end(encode({ type: "result", result: unavailable("Semantic inference deadline exhausted in queue") }));
          }, Math.max(1, Math.min(2147483647, frame.deadline - Date.now()))),
        };
        queue.push(item);
        pump();
      } else if (frame.type === "run" && item && active === item && item.phase === "offered") {
        if (Date.now() >= item.deadline) { killSelf(); return; }
        item.phase = "running";
        const running = item;
        void Promise.resolve().then(() => handler(running.request)).catch((error: unknown) =>
          unavailable(`Semantic inference unavailable: ${error instanceof Error ? error.message : String(error)}`)
        ).then((result) => {
          if (Date.now() >= running.deadline) { killSelf(); return; }
          running.phase = "result";
          try { socket.write(encode({ type: "result", result: validResponse(result) ? result : unavailable("Semantic inference process returned an invalid response") })); }
          catch { socket.destroy(); }
        });
      } else if (frame.type === "done" && item?.phase === "result" && active === item) {
        item.phase = "done";
        release(item);
        socket.end();
      } else throw new Error("Unexpected service message");
    }, () => socket.destroy());
  };
  const server = net.createServer(accept);
  server.maxConnections = MAX_QUEUE + 8;
  server.on("error", () => { clean(); process.exit(1); });
  process.once("exit", clean);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server.listen(scope.owner.socketPath, () => {
    try {
      if (!WINDOWS) fs.chmodSync(scope.owner.socketPath, 0o600);
      const owner = ownerAt(scope, "owner.json");
      if (owner?.nonce !== scope.owner.nonce || fs.existsSync(path.join(scope.dir, "reaping"))) throw new Error("Service startup ownership changed");
      publish(scope, "worker.json", scope.owner);
      if (fs.existsSync(path.join(scope.dir, "reaping"))) throw new Error("Service endpoint is being reclaimed");
      idleLater();
    } catch { clean(); process.exit(1); }
  });
}
