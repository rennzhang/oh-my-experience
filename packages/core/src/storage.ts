import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export type JsonRecord = Record<string, any>;

export const DEFAULT_DIR_NAME = ".oh-my-experience";
export const DEFAULT_LOCK_STALE_MS = 5 * 60 * 1000;
export const DEFAULT_EVENT_LOG_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_EVENT_LOG_RETAIN_BYTES = 10 * 1024 * 1024;
export const DEFAULT_EVENT_LOG_MAX_ARCHIVES = 3;

export function nowIso(): string {
  return new Date().toISOString();
}

export function todayStamp(): string {
  return nowIso().replace(/[:.]/g, "-");
}

export function hashText(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function slugify(input: unknown): string {
  return String(input)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || `item-${Date.now()}`;
}

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OH_MY_EXPERIENCE_DATA_DIR || env.OME_HOME;
  if (explicit) return path.resolve(explicit);
  const pointer = path.join(defaultConfigHome(env), "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(pointer, "utf8"));
    if (config && typeof config.dataDir === "string" && config.dataDir.trim()) {
      return path.resolve(config.dataDir);
    }
  } catch {
    // No pointer yet; first run falls back to the config home.
  }
  return defaultConfigHome(env);
}

export function defaultConfigHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.OH_MY_EXPERIENCE_CONFIG_HOME || env.OME_CONFIG_HOME || path.join(os.homedir(), DEFAULT_DIR_NAME));
}

export function layout(dataDir: string) {
  const key = hashText(resolveInsideRealpath(dataDir)).slice(0, 16);
  const lockRoot = path.join(os.tmpdir(), "oh-my-experience-locks", key);
  const backupRoot = path.join(os.tmpdir(), "oh-my-experience-backups", key);
  return {
    root: dataDir,
    config: path.join(dataDir, "config.json"),
    experiences: path.join(dataDir, "experiences"),
    draftExperiences: path.join(dataDir, "experiences", "draft"),
    activeExperiences: path.join(dataDir, "experiences", "active"),
    archivedExperiences: path.join(dataDir, "experiences", "archived"),
    retrospectives: path.join(dataDir, "retrospectives"),
    indexes: path.join(dataDir, "indexes"),
    state: path.join(dataDir, "state"),
    sweepState: path.join(dataDir, "state", "sweep-state.json"),
    sweepBatches: path.join(dataDir, "state", "sweep-batches"),
    baselineState: path.join(dataDir, "state", "baseline.json"),
    experienceIndex: path.join(dataDir, "indexes", "experiences.json"),
    categoryIndex: path.join(dataDir, "indexes", "categories.json"),
    sourceIndex: path.join(dataDir, "indexes", "sources.json"),
    events: path.join(dataDir, "events.jsonl"),
    hookLog: path.join(dataDir, "events.jsonl"),
    operationsLog: path.join(dataDir, "events.jsonl"),
    backups: backupRoot,
    locks: lockRoot,
  };
}

export function ensureBaseDirs(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const l = layout(dataDir);
  for (const dir of [
    l.root,
    l.draftExperiences,
    l.activeExperiences,
    l.archivedExperiences,
    l.retrospectives,
    l.indexes,
    l.state,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function assertInsideDataDir(dataDir: string, targetPath: string): string {
  const resolvedRoot = resolveInsideRealpath(dataDir);
  const resolved = resolveInsideRealpath(targetPath);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error(`refusing to write outside dataDir: ${resolved}`);
  }
  return resolved;
}

export function readJson<T = any>(filePath: string, fallback: T): T;
export function readJson<T = any>(filePath: string): T | null;
export function readJson<T = any>(filePath: string, fallback: T | null = null): T | null {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function writeJsonAtomic(filePath: string, value: unknown, dataDir = path.dirname(filePath)): void {
  assertInsideDataDir(dataDir, filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export function writeTextAtomic(filePath: string, value: string, dataDir = path.dirname(filePath)): void {
  writeBufferAtomic(filePath, Buffer.from(value, "utf8"), dataDir);
}

function writeBufferAtomic(filePath: string, value: Buffer, dataDir = path.dirname(filePath)): void {
  assertInsideDataDir(dataDir, filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, value);
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export interface EventLogRotateOptions {
  maxBytes?: number;
  retainBytes?: number;
  maxArchives?: number;
}

export interface EventLogRotateResult {
  rotated: boolean;
  beforeBytes: number;
  afterBytes: number;
  archivedLines: number;
  retainedLines: number;
  archivePath: string | null;
}

/**
 * Rotate an oversized events.jsonl in-place while preserving the newest tail window
 * so `stats` retains an active sample instead of dropping to zero.
 */
export function rotateEventLogIfNeeded(
  filePath: string,
  dataDir = path.dirname(filePath),
  options: EventLogRotateOptions = {},
): EventLogRotateResult {
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_EVENT_LOG_MAX_BYTES);
  const retainBytes = Math.max(1, Math.min(maxBytes, options.retainBytes ?? DEFAULT_EVENT_LOG_RETAIN_BYTES));
  const maxArchives = Math.max(0, options.maxArchives ?? DEFAULT_EVENT_LOG_MAX_ARCHIVES);
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || stat.size < maxBytes) {
    return {
      rotated: false,
      beforeBytes: stat?.size ?? 0,
      afterBytes: stat?.size ?? 0,
      archivedLines: 0,
      retainedLines: 0,
      archivePath: null,
    };
  }
  assertInsideDataDir(dataDir, filePath);
  return withLock(dataDir, "events-rotate", () => {
    const currentStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!currentStat || currentStat.size < maxBytes) {
      return {
        rotated: false,
        beforeBytes: currentStat?.size ?? 0,
        afterBytes: currentStat?.size ?? 0,
        archivedLines: 0,
        retainedLines: 0,
        archivePath: null,
      };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split("\n").filter(Boolean);
    if (lines.length <= 1) {
      return {
        rotated: false,
        beforeBytes: currentStat.size,
        afterBytes: currentStat.size,
        archivedLines: 0,
        retainedLines: lines.length,
        archivePath: null,
      };
    }
    let keptBytes = 0;
    let splitIdx = lines.length;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const lineBytes = Buffer.byteLength(lines[i], "utf8") + 1;
      if (splitIdx < lines.length && keptBytes + lineBytes > retainBytes) break;
      keptBytes += lineBytes;
      splitIdx = i;
    }
    const archivedLines = lines.slice(0, splitIdx);
    const retainedLines = lines.slice(splitIdx);
    if (!archivedLines.length) {
      return {
        rotated: false,
        beforeBytes: currentStat.size,
        afterBytes: currentStat.size,
        archivedLines: 0,
        retainedLines: retainedLines.length,
        archivePath: null,
      };
    }

    let archivePath: string | null = null;
    if (maxArchives > 0) {
      const dir = path.dirname(filePath);
      const base = path.basename(filePath, path.extname(filePath));
      const archiveName = (slot: number) => path.join(dir, `${base}.archive-${slot}.jsonl.gz`);
      const oldest = archiveName(maxArchives);
      if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true });
      for (let slot = maxArchives - 1; slot >= 1; slot -= 1) {
        const src = archiveName(slot);
        if (fs.existsSync(src)) fs.renameSync(src, archiveName(slot + 1));
      }
      archivePath = archiveName(1);
      const gz = zlib.gzipSync(Buffer.from(`${archivedLines.join("\n")}\n`, "utf8"));
      writeBufferAtomic(archivePath, gz, dataDir);
    }

    const retainedPayload = `${retainedLines.join("\n")}\n`;
    writeTextAtomic(filePath, retainedPayload, dataDir);
    return {
      rotated: true,
      beforeBytes: currentStat.size,
      afterBytes: Buffer.byteLength(retainedPayload, "utf8"),
      archivedLines: archivedLines.length,
      retainedLines: retainedLines.length,
      archivePath,
    };
  }, { staleMs: 30_000 });
}

export function compactEventLog(
  dataDir: string,
  options: EventLogRotateOptions = {},
): EventLogRotateResult {
  return rotateEventLogIfNeeded(layout(dataDir).events, dataDir, options);
}

export function appendJsonl(filePath: string, value: unknown, dataDir = path.dirname(filePath)): void {
  assertInsideDataDir(dataDir, filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8");
  if (path.resolve(filePath) === path.resolve(layout(dataDir).events)) {
    try {
      rotateEventLogIfNeeded(filePath, dataDir);
    } catch {
      // Never block hook telemetry writes if a sibling writer already holds the rotation lock.
    }
  }
}

export function readJsonl<T = any>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

type LockOwner = { owner: "oh-my-experience"; pid: number; nonce: string; createdAt: string };
type LockSnapshot = { stat: fs.Stats; owner: { pid: number; nonce?: string } | null; ageMs: number };

export function withLock<T>(dataDir: string, name: string, fn: () => T & (Extract<T, PromiseLike<unknown>> extends never ? unknown : never), { staleMs = DEFAULT_LOCK_STALE_MS }: { staleMs?: number } = {}): T {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error("invalid lock name");
  const kind = Object.prototype.toString.call(fn);
  if (kind === "[object AsyncFunction]" || kind === "[object AsyncGeneratorFunction]") throw new Error("withLock requires a synchronous callback");
  const dir = layout(dataDir).locks;
  const lockPath = path.join(dir, `${name}.lock`);
  const repairPath = path.join(dir, "repair-locks.lock");
  if (fs.existsSync(repairPath)) throw locked(repairPath);
  return withPublishedLock(dir, name, (tmp) => {
    if (tryLink(tmp, lockPath)) return;
    const first = readLock(lockPath);
    if (!first) {
      if (!tryLink(tmp, lockPath)) throw locked(lockPath);
      return;
    }
    if (!canRecover(first, staleMs)) throw locked(lockPath);
    withPublishedLock(dir, `${name}.gate`, (gateTmp, gatePath) => {
      if (!tryLink(gateTmp, gatePath)) throw locked(gatePath);
    }, () => {
      if (fs.existsSync(repairPath)) throw locked(repairPath);
      const before = readLock(lockPath);
      if (before) {
        if (!canRecover(before, staleMs)) throw locked(lockPath);
        // The owner may have released just before ESRCH. Compare after probing.
        const after = readLock(lockPath);
        if (after) {
          if (!sameLock(before, after)) throw locked(lockPath);
          removeLock(lockPath, after);
        }
      }
      if (!tryLink(tmp, lockPath)) throw locked(lockPath);
    });
  }, () => {
    if (fs.existsSync(repairPath)) throw locked(repairPath);
    const result = fn();
    if (result && (typeof result === "object" || typeof result === "function") && "then" in result && typeof result.then === "function") {
      if (result instanceof Promise) void result.catch(() => {});
      throw new Error("withLock requires a synchronous callback");
    }
    return result;
  });
}

function withPublishedLock<T>(dir: string, name: string, acquire: (tmp: string, target: string) => void, fn: () => T): T {
  fs.mkdirSync(dir, { recursive: true });
  const lock: LockOwner = { owner: "oh-my-experience", pid: process.pid, nonce: crypto.randomBytes(16).toString("hex"), createdAt: nowIso() };
  const tmp = path.join(dir, `.pending-${name}-${lock.pid}-${lock.nonce}`);
  const target = path.join(dir, `${name}.lock`);
  fs.writeFileSync(tmp, JSON.stringify(lock), { flag: "wx", mode: 0o600 });
  let acquired = false;
  try {
    try {
      acquire(tmp, target);
      acquired = true;
    } finally {
      fs.unlinkSync(tmp);
    }
    return fn();
  } finally {
    if (acquired) releaseLock(target, lock.pid, lock.nonce);
  }
}

function tryLink(tmp: string, target: string): boolean {
  try {
    fs.linkSync(tmp, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function locked(lockPath: string): Error {
  return new Error(`resource is locked: ${lockPath}; for offline repair, run ome doctor --repair-locks --yes`);
}

function readLock(lockPath: string): LockSnapshot | null {
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return null;
  const snapshot: LockSnapshot = { stat, owner: null, ageMs: Math.max(0, Date.now() - Math.floor(stat.mtimeMs)) };
  if (!stat.isDirectory() && !stat.isFile()) return snapshot;
  try {
    const marker = JSON.parse(fs.readFileSync(stat.isDirectory() ? path.join(lockPath, "lock.json") : lockPath, "utf8"));
    if (marker && (marker.owner === "oh-my-experience" || (stat.isDirectory() && marker.owner == null)) && Number.isSafeInteger(marker.pid) && marker.pid > 0) {
      snapshot.owner = { pid: marker.pid, nonce: typeof marker.nonce === "string" ? marker.nonce : undefined };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && !["ENOENT", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  return snapshot;
}

function sameLock(a: LockSnapshot, b: LockSnapshot): boolean {
  return a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino && a.owner?.pid === b.owner?.pid && a.owner?.nonce === b.owner?.nonce;
}

function canRecover(lock: LockSnapshot, staleMs: number): boolean {
  return Boolean(lock.owner && (lock.stat.isDirectory() || lock.owner.nonce) && lock.ageMs >= staleMs && !isProcessAlive(lock.owner.pid));
}

function removeLock(target: string, lock: LockSnapshot): void {
  if (lock.stat.isDirectory()) fs.rmSync(target, { recursive: true });
  else fs.unlinkSync(target);
}

function releaseLock(lockPath: string, pid: number, nonce: string): void {
  const lock = readLock(lockPath);
  if (lock?.owner?.pid === pid && lock.owner.nonce === nonce) fs.unlinkSync(lockPath);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function repairLocks(dataDir: string, { yes = false }: { yes?: boolean } = {}) {
  const dir = layout(dataDir).locks;
  return withPublishedLock(dir, "repair-locks", (tmp, target) => {
    if (!tryLink(tmp, target)) throw locked(target);
  }, () => {
    const legacyDir = path.join(path.dirname(dir), hashText(path.resolve(dataDir)).slice(0, 16));
    const directories = legacyDir !== dir && fs.existsSync(legacyDir) ? [dir, legacyDir] : [dir];
    const stale: { name: string; target: string; lock: LockSnapshot }[] = [];
    for (const directory of directories) {
      for (const name of fs.readdirSync(directory)) {
        if (!name.endsWith(".lock") || name === "repair-locks.lock") continue;
        const target = path.join(directory, name);
        const lock = readLock(target);
        if (!lock) continue;
        if (lock.owner && isProcessAlive(lock.owner.pid)) throw locked(target);
        if (!lock.owner && !lock.stat.isDirectory()) throw new Error("cannot verify owner of malformed lock: " + target);
        const current = readLock(target);
        if (!current) continue;
        if (!sameLock(lock, current)) throw locked(target);
        stale.push({ name, target, lock: current });
      }
    }
    if (yes) for (const { target, lock } of stale) removeLock(target, lock);
    const residual = stale.map(({ name }) => name);
    return { ok: true, dryRun: !yes, residual, removed: yes ? residual : [] };
  });
}

export function backupFile(dataDir: string, filePath: string, type: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  assertInsideDataDir(dataDir, filePath);
  const backupDir = path.join(layout(dataDir).backups, `${todayStamp()}-${type}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const target = path.join(backupDir, path.basename(filePath));
  fs.copyFileSync(filePath, target);
  return target;
}

export function operationLog(dataDir: string, operation: string, detail: JsonRecord = {}): void {
  appendJsonl(layout(dataDir).operationsLog, {
    id: crypto.randomUUID(),
    kind: "operation",
    operation,
    detail,
    createdAt: nowIso(),
  }, dataDir);
}

function resolveInsideRealpath(targetPath: string): string {
  const resolvedTarget = path.resolve(targetPath);
  let cursor = resolvedTarget;
  const missing: string[] = [];
  while (!fs.existsSync(cursor)) {
    missing.unshift(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const realExisting = fs.existsSync(cursor) ? fs.realpathSync(cursor) : path.resolve(cursor);
  return path.resolve(realExisting, ...missing);
}
