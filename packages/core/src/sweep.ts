import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RetrospectiveAuditSchema, type RetrospectiveCandidate } from "./schema.js";
import { hashText, layout, nowIso, readJson, withLock, writeJsonAtomic } from "./storage.js";
import { validateRetrospectiveAudit } from "./retrospectives.js";
import {
  classifySessionExclusion, collectSessionJsonl, parseSessionMessages, resolveSessionPath, toUserIndexMessage,
  verifyCandidateSourceAnchors, type UserIndexSourceInput, type VisibleMessage,
} from "./user-index.js";

const Offset = z.number().int().nonnegative().safe();
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Session = z.object({
  provider: z.string().min(1), sessionId: z.string().min(1), sourcePath: z.string().min(1),
  fileIdentity: z.string().min(1), fileSize: Offset, mtimeMs: z.number(), lastMessageAt: z.string().nullable(),
});
const Watermark = Session.extend({
  cursorByteOffset: Offset, prefixSha256: Digest, lastBatchId: z.string().min(1),
  lastBatchKind: z.enum(["candidates", "zero"]), lastBatchDigest: Digest, updatedAt: z.string(),
});
const SweepState = z.object({
  version: z.literal(1), sessions: z.record(Watermark),
  lastSweep: z.object({ batchId: z.string(), updatedAt: z.string(), advanced: Offset, error: z.string().optional() }).optional(),
});
const Slice = Session.extend({
  root: z.string().min(1), scanStartByteOffset: Offset,
  expectedStateCursorByteOffset: Offset, expectedStatePrefixSha256: Digest,
  nextCursorByteOffset: Offset, nextPrefixSha256: Digest, rewritten: z.boolean(),
});
const Commitment = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("candidates"), runId: z.string().min(1), candidatesDigest: Digest, baseRevision: Offset, targetRevision: Offset }),
  z.object({ kind: z.literal("zero"), auditDigest: Digest, audit: RetrospectiveAuditSchema }),
]);
const BatchMeta = z.object({ batchId: z.string().uuid(), createdAt: z.string(), slices: z.array(Slice) });
const SweepBatch = z.discriminatedUnion("status", [
  BatchMeta.extend({ status: z.literal("prepared") }),
  BatchMeta.extend({ status: z.literal("failed"), error: z.string().min(1) }),
  BatchMeta.extend({ status: z.literal("writing"), committed: Commitment }),
  BatchMeta.extend({ status: z.literal("committed"), committed: Commitment, advanced: Offset, skippedMismatch: z.array(z.string()) }),
]);
type SweepBatch = z.infer<typeof SweepBatch>;
type WritingBatch = Extract<SweepBatch, { status: "writing" }>;
type SweepState = z.infer<typeof SweepState>;
type Slice = z.infer<typeof Slice>;
const EMPTY_HASH = hashText("");

function hashBytes(bytes: Buffer) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function scanJsonlRecords(filePath: string, startByteOffset = 0) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw new Error("session is not a regular file");
    const bytes = fs.readFileSync(fd);
    const stat = fs.fstatSync(fd);
    if (stat.size !== bytes.length || before.size !== stat.size || before.mtimeMs !== stat.mtimeMs || before.ctimeMs !== stat.ctimeMs) {
      throw new Error("session changed during scan");
    }
    const first = bytes.indexOf(0x0a) + 1;
    const nextCursorByteOffset = bytes.lastIndexOf(0x0a) + 1;
    const fileIdentity = `${stat.dev}:${stat.ino}:${hashBytes(bytes.subarray(0, first))}`;
    const prefixSha256 = hashBytes(bytes.subarray(0, nextCursorByteOffset));
    const prefixHash = (offset: number) => offset === nextCursorByteOffset ? prefixSha256
      : offset >= 0 && offset < nextCursorByteOffset && (offset === 0 || bytes[offset - 1] === 0x0a)
        ? hashBytes(bytes.subarray(0, offset)) : null;
    const countPrefixLines = (end: number) => {
      let count = 0;
      for (let newline = bytes.indexOf(0x0a); newline !== -1 && newline < end; newline = bytes.indexOf(0x0a, newline + 1)) count++;
      return count;
    };
    function* records(start = startByteOffset, end = nextCursorByteOffset) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > nextCursorByteOffset
        || (start > 0 && bytes[start - 1] !== 0x0a) || (end > 0 && bytes[end - 1] !== 0x0a)) {
        throw new Error("invalid JSONL byte boundary");
      }
      let offset = start;
      while (offset < end) {
        const next = bytes.indexOf(0x0a, offset) + 1;
        yield { startByteOffset: offset, nextByteOffset: next, text: bytes.toString("utf8", offset, next - 1) };
        offset = next;
      }
    }
    return { fileIdentity, fileSize: stat.size, mtimeMs: stat.mtimeMs, nextCursorByteOffset, prefixSha256, prefixHash, records, countPrefixLines };
  } finally {
    fs.closeSync(fd);
  }
}

function batchPath(dataDir: string, batchId: string) {
  return path.join(layout(dataDir).sweepBatches, z.string().uuid().parse(batchId) + ".json");
}

function readStateLocked(dataDir: string): SweepState {
  try {
    return SweepState.parse(readJson(layout(dataDir).sweepState, { version: 1, sessions: {} }));
  } catch (cause) {
    throw new Error("invalid sweep-state.json", { cause });
  }
}

function readBatchLocked(dataDir: string, batchId: string) {
  const batch = SweepBatch.parse(readJson(batchPath(dataDir, batchId)));
  if (batch.batchId !== batchId) throw conflict("sweep batch ID does not match its file");
  return batch;
}

function writeBatchLocked(dataDir: string, batch: SweepBatch): void {
  writeJsonAtomic(batchPath(dataDir, batch.batchId), batch, dataDir);
}

export function conflict(message: string) {
  return Object.assign(new Error("409 Conflict: " + message), { status: 409 });
}

export function readSweepState(dataDir: string) {
  return withLock(dataDir, "sweep", () => readStateLocked(dataDir));
}

export function readSweepBatch(dataDir: string, batchId: string) {
  return withLock(dataDir, "sweep", () => readBatchLocked(dataDir, batchId));
}

export function assertNoActiveWritingBatchForRunLocked(dataDir: string, runId: string, allowedBatchId?: string): void {
  const dir = layout(dataDir).sweepBatches;
  if (!fs.existsSync(dir)) return;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const batch = readBatchLocked(dataDir, file.slice(0, -5));
    if (batch.status === "writing" && batch.committed.kind === "candidates" && batch.committed.runId === runId && batch.batchId !== allowedBatchId) {
      throw conflict("resume uncommitted sweep batch " + batch.batchId + " before updating this run");
    }
  }
}

function* linesFor(scan: ReturnType<typeof scanJsonlRecords>, end?: number) {
  for (const record of scan.records(0, end)) yield record.text;
}

function prepareSlice(provider: string, root: string, sourcePath: string, state: SweepState, quietMs: number, now: number, previousPath?: z.infer<typeof Watermark>) {
  const scan = scanJsonlRecords(sourcePath);
  const mtimeMs = Math.floor(scan.mtimeMs);
  if (!scan.nextCursorByteOffset || now - mtimeMs < quietMs) return null;
  if (previousPath?.fileIdentity === scan.fileIdentity && previousPath.cursorByteOffset === scan.nextCursorByteOffset && previousPath.prefixSha256 === scan.prefixSha256) return null;
  if (classifySessionExclusion(sourcePath, provider, root, linesFor(scan))) return null;
  const { messages } = parseSessionMessages(provider, sourcePath, { root, lines: linesFor(scan) });
  const valid = messages.filter((message) => !message.noise && (message.role === "user" || message.role === "assistant"));
  if (!valid.some((message) => message.role === "user") || !valid.some((message) => message.role === "assistant")) return null;
  const lastTime = valid.reduce((latest, message) => Math.max(latest, Date.parse(message.createdAt ?? "") || 0), 0);
  if (now - Math.max(mtimeMs, lastTime) < quietMs) return null;
  const sessionId = valid[0].sessionId;
  const prior = state.sessions[provider + ":" + sessionId];
  const expectedStateCursorByteOffset = prior?.cursorByteOffset ?? 0;
  const expectedStatePrefixSha256 = prior?.prefixSha256 ?? EMPTY_HASH;
  const rewritten = Boolean(prior && (scan.fileIdentity !== prior.fileIdentity || scan.prefixHash(expectedStateCursorByteOffset) !== expectedStatePrefixSha256));
  const scanStartByteOffset = rewritten ? 0 : expectedStateCursorByteOffset;
  if (scan.nextCursorByteOffset <= scanStartByteOffset) return null;
  const before = scan.countPrefixLines(scanStartByteOffset);
  const slice: Slice = {
    provider, root, sessionId, sourcePath, fileIdentity: scan.fileIdentity, fileSize: scan.fileSize, mtimeMs: scan.mtimeMs,
    lastMessageAt: lastTime ? new Date(lastTime).toISOString() : null, rewritten, scanStartByteOffset,
    expectedStateCursorByteOffset, expectedStatePrefixSha256, nextCursorByteOffset: scan.nextCursorByteOffset, nextPrefixSha256: scan.prefixSha256,
  };
  return { slice, messages: valid.filter((message) => message.line > before) };
}

export function prepareSourceSweep(dataDir: string, sources: UserIndexSourceInput[], { quietMinutes = 15, now = Date.now() } = {}) {
  if (!Number.isFinite(quietMinutes) || quietMinutes < 0) throw new Error("quietMinutes must be nonnegative");
  return withLock(dataDir, "sweep", () => {
    const state = readStateLocked(dataDir);
    const bySource = new Map(Object.values(state.sessions).map((session) => [session.provider + ":" + session.sourcePath, session]));
    const slices: Slice[] = [];
    const messages: VisibleMessage[] = [];
    const seen = new Set<string>();
    const errors: { sourcePath: string; error: string }[] = [];
    for (const { provider, root: input } of sources) {
      const root = fs.realpathSync(input);
      for (const file of collectSessionJsonl(root).sort()) {
        const sourcePath = resolveSessionPath(root, file);
        if (!sourcePath) continue;
        try {
          const prepared = prepareSlice(provider, root, sourcePath, state, quietMinutes * 60_000, now, bySource.get(provider + ":" + sourcePath));
          if (!prepared) continue;
          const key = provider + ":" + prepared.slice.sessionId;
          if (seen.has(key)) throw new Error("multiple session files share " + key);
          seen.add(key);
          slices.push(prepared.slice);
          messages.push(...prepared.messages);
        } catch (error) {
          errors.push({ sourcePath, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    const batch = { batchId: crypto.randomUUID(), createdAt: nowIso(), status: "prepared" as const, slices };
    writeBatchLocked(dataDir, batch);
    return { ok: true, ...batch, messages: messages.map((message) => toUserIndexMessage(message) ?? message), errors };
  });
}

function openSlice(slice: Slice) {
  const file = resolveSessionPath(slice.root, slice.sourcePath);
  if (!file) return null;
  try {
    const scan = scanJsonlRecords(file);
    return scan.fileIdentity === slice.fileIdentity && scan.prefixHash(slice.nextCursorByteOffset) === slice.nextPrefixSha256 ? scan : null;
  } catch {
    return null;
  }
}

function verifyBatchAnchors(batch: SweepBatch, candidates: RetrospectiveCandidate[]) {
  const messages = batch.slices.flatMap((slice) => {
    const scan = openSlice(slice);
    if (!scan) return [];
    const before = scan.countPrefixLines(slice.scanStartByteOffset);
    return parseSessionMessages(slice.provider, slice.sourcePath, { root: slice.root, lines: linesFor(scan, slice.nextCursorByteOffset) })
      .messages.filter((message) => message.line > before && message.sessionId === slice.sessionId)
      .map(toUserIndexMessage).filter((message) => message !== null);
  });
  const verified = verifyCandidateSourceAnchors(candidates, { messages });
  if (!verified.ok) throw new Error("strict evidence anchors failed: " + JSON.stringify(verified.errors));
}

function advanceLocked(dataDir: string, batch: WritingBatch) {
  const state = readStateLocked(dataDir);
  const kind = batch.committed.kind;
  const digest = batch.committed.kind === "zero" ? batch.committed.auditDigest : batch.committed.candidatesDigest;
  const updatedAt = nowIso();
  const skippedMismatch: string[] = [];
  for (const slice of batch.slices) {
    const key = slice.provider + ":" + slice.sessionId;
    const previous = state.sessions[key];
    if (previous?.lastBatchId === batch.batchId && previous.lastBatchKind === kind && previous.lastBatchDigest === digest
      && previous.cursorByteOffset === slice.nextCursorByteOffset && previous.prefixSha256 === slice.nextPrefixSha256) continue;
    if ((previous?.cursorByteOffset ?? 0) !== slice.expectedStateCursorByteOffset
      || (previous?.prefixSha256 ?? EMPTY_HASH) !== slice.expectedStatePrefixSha256 || !openSlice(slice)) {
      skippedMismatch.push(key);
      continue;
    }
    const { provider, sessionId, sourcePath, fileIdentity, fileSize, mtimeMs, lastMessageAt } = slice;
    state.sessions[key] = { provider, sessionId, sourcePath, fileIdentity, fileSize, mtimeMs, lastMessageAt,
      cursorByteOffset: slice.nextCursorByteOffset, prefixSha256: slice.nextPrefixSha256,
      lastBatchId: batch.batchId, lastBatchKind: kind, lastBatchDigest: digest, updatedAt };
  }
  const advanced = batch.slices.length - skippedMismatch.length;
  state.lastSweep = { batchId: batch.batchId, updatedAt, advanced };
  writeJsonAtomic(layout(dataDir).sweepState, state, dataDir);
  const result = { ...batch, status: "committed" as const, advanced, skippedMismatch };
  writeBatchLocked(dataDir, result);
  return result;
}

export function commitSweepCandidatesLocked(dataDir: string, batchId: string, input: {
  runId: string; candidates: RetrospectiveCandidate[]; revision: number; currentDigest: string; write: (revision: number, writeCandidates: boolean) => void;
}) {
  const { runId, candidates, revision, currentDigest, write } = input;
  const candidatesDigest = hashText(JSON.stringify(candidates));
  const batch = readBatchLocked(dataDir, batchId);
  if (batch.status === "failed") throw conflict("sweep batch has failed");
  let writing: WritingBatch;
  if (batch.status === "prepared") {
    assertNoActiveWritingBatchForRunLocked(dataDir, runId, batchId);
    readStateLocked(dataDir);
    verifyBatchAnchors(batch, candidates);
    writing = { ...batch, status: "writing", committed: { kind: "candidates", runId, candidatesDigest, baseRevision: revision, targetRevision: revision + 1 } };
    writeBatchLocked(dataDir, writing);
  } else {
    const binding = batch.committed;
    if (binding.kind !== "candidates" || binding.runId !== runId || binding.candidatesDigest !== candidatesDigest) throw conflict("sweep batch is bound to another candidate write");
    if (batch.status === "committed") return batch;
    writing = batch;
    assertNoActiveWritingBatchForRunLocked(dataDir, runId, batchId);
  }
  const binding = writing.committed;
  if (binding.kind !== "candidates") throw conflict("sweep batch is not a candidate write");
  if (revision === binding.baseRevision) write(binding.targetRevision, true);
  else if (revision === binding.targetRevision && currentDigest === candidatesDigest) write(binding.targetRevision, false);
  else throw conflict("candidate revision or content does not match the writing batch");
  return advanceLocked(dataDir, writing);
}

export function markSourceSweep(dataDir: string, batchId: string, options: { error: string } | { audit: unknown }) {
  return withLock(dataDir, "sweep", () => {
    const batch = readBatchLocked(dataDir, batchId);
    if ("error" in options) {
      if (batch.status !== "prepared") throw conflict("only prepared sweep batches can fail");
      const state = readStateLocked(dataDir);
      const error = z.string().trim().min(1).parse(options.error);
      const result = { ...batch, status: "failed" as const, error };
      state.lastSweep = { batchId, updatedAt: nowIso(), advanced: 0, error };
      writeJsonAtomic(layout(dataDir).sweepState, state, dataDir);
      writeBatchLocked(dataDir, result);
      return result;
    }
    const audit = RetrospectiveAuditSchema.parse(options.audit);
    validateRetrospectiveAudit(audit, false);
    const auditDigest = hashText(JSON.stringify(audit));
    if (batch.status === "failed") throw conflict("sweep batch has failed");
    if (batch.status === "prepared") {
      readStateLocked(dataDir);
      const writing = { ...batch, status: "writing" as const, committed: { kind: "zero" as const, auditDigest, audit } };
      writeBatchLocked(dataDir, writing);
      return advanceLocked(dataDir, writing);
    }
    if (batch.committed.kind !== "zero" || batch.committed.auditDigest !== auditDigest) throw conflict("sweep batch is bound to another commit");
    return batch.status === "committed" ? batch : advanceLocked(dataDir, batch);
  });
}
