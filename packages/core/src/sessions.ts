import fs from "node:fs";
import { listCards } from "./cards.js";
import { loadConfig, saveConfig } from "./config.js";
import { SessionIndexRecordSchema, type SessionIndexRecord, type SessionRecord } from "./schema.js";
import { listRetrospectiveRuns } from "./retrospectives.js";
import { detectProjectContext } from "./project-context.js";
import { projectLibraryPath } from "./library-stack.js";
import { hashText, layout, nowIso, operationLog, readJson, withLock, writeJsonAtomic } from "./storage.js";
import type { UserMessageIndex } from "./user-index.js";

export type SourceCatalog = {
  version: 1;
  updatedAt: string;
  storage: "sources";
  sessions: SessionSourceRecord[];
};

export type SessionIndex = SourceCatalog;

export type SessionSourceRecord = SessionIndexRecord & {
  sourceExists: boolean;
  recoverable: boolean;
  protected: boolean;
  pruneReason: string;
};

export function writeSessionRecords(dataDir: string, records: SessionRecord[]) {
  return withLock(dataDir, "cards", () => withLock(dataDir, "sources", () => {
    const protectedIds = protectedSessionIds(dataDir);
    const current = readSessionCatalog(dataDir, protectedIds).sessions;
    const nextRecords = records.map((record) => sourceRecordFromSession(record, protectedIds));
    const catalog = buildCatalog(mergeSourceRecords(current, nextRecords), protectedIds);
    writeJsonAtomic(layout(dataDir).sourceIndex, catalog, dataDir);
    operationLog(dataDir, "sources.scan", { indexed: records.length, sessions: catalog.sessions.length });
    return {
      ok: true,
      sessions: catalog.sessions.length,
      indexed: records.map((record) => record.id),
      catalogPath: layout(dataDir).sourceIndex,
    };
  }));
}

export function recordScannedSessions(dataDir: string, index: UserMessageIndex) {
  const bySession = new Map<string, SessionRecord>();
  for (const message of index.messages) {
    const key = `${message.provider}:${message.sessionId}`;
    const existing = bySession.get(key);
    if (existing) {
      existing.messages.push({ role: "user", text: "", createdAt: message.createdAt });
      if (message.createdAt && (!existing.startedAt || message.createdAt < existing.startedAt)) existing.startedAt = message.createdAt;
      continue;
    }
    bySession.set(key, {
      id: message.sessionId,
      provider: message.provider,
      sourcePath: message.sourcePath,
      startedAt: message.createdAt,
      cwd: message.cwd,
      summary: "",
      messages: [{ role: "user", text: "", createdAt: message.createdAt }],
      metadataHash: hashText(`${message.provider}:${message.sessionId}:${message.sourcePath}`),
    });
  }
  const result = writeSessionRecords(dataDir, Array.from(bySession.values()));
  return { ...result, recordedSessions: bySession.size };
}

export function rebuildSessionIndex(dataDir: string, { dryRun = false, dropSummaries = false }: { dryRun?: boolean; dropSummaries?: boolean } = {}) {
  return withLock(dataDir, "cards", () => withLock(dataDir, "sources", () => {
    const protectedIds = protectedSessionIds(dataDir);
    const current = readSessionCatalog(dataDir, protectedIds);
    const beforeBytes = sourceIndexBytes(dataDir);
    const sessions = dropSummaries
      ? current.sessions.map((session) => ({ ...session, summary: "" }))
      : current.sessions;
    const catalog = buildCatalog(sessions, protectedIds);
    const afterBytes = Buffer.byteLength(JSON.stringify(catalog, null, 2), "utf8");
    const result = {
      ok: true,
      dryRun,
      dropSummaries,
      sessions: catalog.sessions.length,
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      indexPath: layout(dataDir).sourceIndex,
    };
    if (!dryRun) {
      writeJsonAtomic(layout(dataDir).sourceIndex, catalog, dataDir);
      operationLog(dataDir, "sources.index.rebuild", {
        sessions: catalog.sessions.length,
        beforeBytes,
        afterBytes,
        savedBytes: result.savedBytes,
        dropSummaries,
      });
    }
    return result;
  }));
}

export function readSessionIndex(dataDir: string, { includeProtection = true } = {}): SessionIndex {
  return readSessionCatalog(dataDir, includeProtection ? undefined : new Set());
}

export function compactSessionIndex(dataDir: string, options: { dryRun?: boolean; dropSummaries?: boolean } = {}) {
  return rebuildSessionIndex(dataDir, options);
}

export function rebuildSessionCatalog(dataDir: string, { dryRun = false }: { dryRun?: boolean } = {}) {
  return withLock(dataDir, "cards", () => withLock(dataDir, "sources", () => {
    const catalog = { ...readSessionCatalog(dataDir), updatedAt: nowIso() };
    const result = {
      ok: true,
      dryRun,
      catalog,
      sessions: catalog.sessions.length,
      recoverable: catalog.sessions.filter((session) => session.recoverable).length,
      protected: catalog.sessions.filter((session) => session.protected).length,
      missingSources: catalog.sessions.filter((session) => !session.sourceExists).length,
      catalogPath: layout(dataDir).sourceIndex,
    };
    if (!dryRun) {
      writeJsonAtomic(layout(dataDir).sourceIndex, catalog, dataDir);
      operationLog(dataDir, "sources.catalog.rebuild", {
        sessions: result.sessions,
        recoverable: result.recoverable,
        protected: result.protected,
        missingSources: result.missingSources,
      });
    }
    return result;
  }));
}

export function pruneMaterializedSessions(dataDir: string, { dryRun = false, yes = false }: { dryRun?: boolean; yes?: boolean } = {}) {
  if (!dryRun && !yes) throw new Error("pruning source cache requires --yes");
  return withLock(dataDir, "cards", () => withLock(dataDir, "sources", () => pruneMaterializedSessionsLocked(dataDir, dryRun)));
}

function pruneMaterializedSessionsLocked(dataDir: string, dryRun: boolean) {
  const catalog = readSessionCatalog(dataDir);
  const prunable = catalog.sessions.filter((session) => session.materialized || session.sessionFile);
  const actions = prunable.map((session) => ({
    action: "rewrite" as const,
    path: layout(dataDir).sourceIndex,
    bytes: 0,
    reason: `remove materialized marker for ${session.provider}:${session.id}`,
    applied: !dryRun,
  }));
  if (!dryRun && prunable.length) {
    const next = { ...catalog, updatedAt: nowIso(), sessions: catalog.sessions.map((session) => ({ ...session, sessionFile: "", materialized: false })) };
    writeJsonAtomic(layout(dataDir).sourceIndex, next, dataDir);
    operationLog(dataDir, "sources.materialized.prune", { pruned: prunable.length });
  }
  return {
    ok: true,
    dryRun,
    actions,
    pruned: actions.length,
    savedBytes: 0,
    kept: catalog.sessions.length - actions.length,
    keptMissingSources: catalog.sessions.filter((session) => !session.sourceExists).length,
    keptProtected: catalog.sessions.filter((session) => session.protected).length,
    catalogPath: layout(dataDir).sourceIndex,
  };
}

export function pruneMissingSources(dataDir: string, options: { cwd?: string; knownProjectRoots?: string[]; dryRun?: boolean; yes?: boolean; confirmUncheckedProjects?: boolean } = {}) {
  const globalDir = fs.realpathSync(dataDir);
  const projectRoots = [...(options.knownProjectRoots ?? [])];
  const cwdRoot = detectProjectContext(options.cwd ?? process.cwd()).root;
  if (cwdRoot) projectRoots.push(cwdRoot);
  const projects = [...new Set(projectRoots.map((root) => projectLibraryPath(root))
    .filter((dir) => fs.existsSync(dir)).map((dir) => fs.realpathSync(dir)))].filter((dir) => dir !== globalDir).sort();
  const checkedLibraries = [globalDir, ...projects];
  const uncheckedProjectsAcknowledged = options.confirmUncheckedProjects === true;
  const dryRun = Boolean(options.dryRun || !options.yes || !uncheckedProjectsAcknowledged);
  const inspect = () => {
    const protectedIds = new Set(checkedLibraries.flatMap((dir) => [...protectedSessionIds(dir, true)]));
    const catalog = readSessionCatalog(globalDir, protectedIds);
    const missing = catalog.sessions.filter((session) => !session.sourceExists);
    const protectedMissing = missing.filter((session) => session.protected).length;
    const candidates = missing.length - protectedMissing;
    const removed = dryRun ? 0 : candidates;
    if (removed) {
      writeJsonAtomic(layout(globalDir).sourceIndex, { ...catalog, updatedAt: nowIso(), sessions: catalog.sessions.filter((session) => session.sourceExists || session.protected) }, globalDir);
      operationLog(globalDir, "sources.missing.prune", { checkedLibraries, uncheckedProjectsAcknowledged, removed });
    }
    return { ok: true, dryRun, checkedLibraries, uncheckedProjectsAcknowledged, protectedMissing, candidates, removed,
      warning: "Unchecked project libraries may reference missing sources. Only the listed libraries were checked." };
  };
  const lockProject = (index: number): ReturnType<typeof inspect> => {
    const dir = projects[index];
    if (!dir) return inspect();
    return withLock(dir, "retrospectives", () => withLock(dir, "cards", () => lockProject(index + 1)));
  };
  return withLock(globalDir, "retrospectives", () => withLock(globalDir, "cards", () => withLock(globalDir, "sources", () => lockProject(0))));
}

export function setSessionStoreMode(dataDir: string, input: { store: string; retainDays?: number }) {
  const store = normalizeStore(input.store);
  const current = loadConfig(dataDir);
  const next = saveConfig(dataDir, {
    ...current,
    sessions: {
      ...current.sessions,
      store,
      ...(input.retainDays ? { retainDays: input.retainDays } : {}),
    },
  });
  operationLog(dataDir, "sessions.store.set", { store, retainDays: next.sessions.retainDays });
  return { ok: true, sessions: next.sessions };
}

function readSessionCatalog(dataDir: string, protectedIds = protectedSessionIds(dataDir)): SourceCatalog {
  const raw = readJson<Record<string, unknown>>(layout(dataDir).sourceIndex, {
    version: 1,
    updatedAt: nowIso(),
    storage: "sources",
    sessions: [],
  });
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.map((session) => sourceRecordFromUnknown(session, protectedIds)).filter((session): session is SessionSourceRecord => Boolean(session))
    : [];
  return buildCatalog(sessions, protectedIds, String(raw.updatedAt || nowIso()));
}

function buildCatalog(sessions: SessionSourceRecord[], protectedIds: Set<string>, updatedAt = nowIso()): SourceCatalog {
  return {
    version: 1,
    updatedAt,
    storage: "sources",
    sessions: normalizeSourceRecords(sessions, protectedIds).sort(compareSourceRecords),
  };
}

function normalizeSourceRecords(sessions: SessionSourceRecord[], protectedIds: Set<string>) {
  return sessions.map((session) => {
    const sourceExists = Boolean(session.sourcePath && fs.existsSync(session.sourcePath));
    const protectedSession = isProtectedSession(session, protectedIds);
    return {
      ...session,
      sessionFile: "",
      materialized: false,
      sourceExists,
      recoverable: sourceExists && !protectedSession,
      protected: protectedSession,
      pruneReason: sessionPruneReason(sourceExists, protectedSession),
    };
  });
}

function mergeSourceRecords(previous: SessionSourceRecord[], next: SessionSourceRecord[]) {
  const byKey = new Map<string, SessionSourceRecord>();
  for (const session of previous) byKey.set(sourceKey(session), session);
  for (const session of next) byKey.set(sourceKey(session), session);
  return Array.from(byKey.values());
}

function sourceRecordFromSession(session: SessionRecord, protectedIds: Set<string>): SessionSourceRecord {
  const indexed = SessionIndexRecordSchema.parse({
    id: session.id,
    provider: session.provider,
    sourcePath: session.sourcePath,
    startedAt: session.startedAt,
    cwd: session.cwd,
    summary: session.summary,
    metadataHash: session.metadataHash,
    messageCount: session.messages.length,
    sessionFile: "",
    materialized: false,
  });
  const sourceExists = Boolean(indexed.sourcePath && fs.existsSync(indexed.sourcePath));
  const protectedSession = isProtectedSession(indexed, protectedIds);
  return {
    ...indexed,
    sourceExists,
    recoverable: sourceExists && !protectedSession,
    protected: protectedSession,
    pruneReason: sessionPruneReason(sourceExists, protectedSession),
  };
}

function sourceRecordFromUnknown(value: unknown, protectedIds: Set<string>): SessionSourceRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const parsed = SessionIndexRecordSchema.parse({
    ...record,
    sessionFile: "",
    materialized: false,
    messageCount: Number(record.messageCount ?? (Array.isArray(record.messages) ? record.messages.length : 0)),
  });
  const sourceExists = Boolean(parsed.sourcePath && fs.existsSync(parsed.sourcePath));
  const protectedSession = isProtectedSession(parsed, protectedIds);
  return {
    ...parsed,
    sourceExists,
    recoverable: sourceExists && !protectedSession,
    protected: protectedSession,
    pruneReason: sessionPruneReason(sourceExists, protectedSession),
  };
}

function compareSourceRecords(left: SessionIndexRecord, right: SessionIndexRecord) {
  const leftStarted = left.startedAt || "";
  const rightStarted = right.startedAt || "";
  if (leftStarted !== rightStarted) return leftStarted.localeCompare(rightStarted);
  return sourceKey(left).localeCompare(sourceKey(right));
}

function sourceKey(session: Pick<SessionIndexRecord, "provider" | "id">) {
  return `${session.provider}:${session.id}`;
}

function isProtectedSession(session: Pick<SessionIndexRecord, "provider" | "id">, protectedIds: Set<string>) {
  return protectedIds.has(sourceKey(session)) || protectedIds.has(session.id);
}

function sessionPruneReason(sourceExists: boolean, protectedSession: boolean) {
  if (protectedSession) return "session referenced by experience evidence";
  return sourceExists
    ? "source can be recovered from sourcePath"
    : "sourcePath missing; keep metadata pointer";
}

function normalizeStore(store: string) {
  if (store === "pointer" || store === "recent" || store === "full") return store;
  throw new Error("session store must be pointer, recent, or full");
}

function protectedSessionIds(dataDir: string, allStatuses = false) {
  const ids = new Set<string>();
  const cards = listCards(dataDir, allStatuses ? null : "active");
  const candidates = allStatuses ? listRetrospectiveRuns(dataDir).flatMap((run) => run.candidates) : [];
  for (const item of [...cards, ...candidates]) {
    for (const anchor of item.evidenceAnchors ?? []) ids.add(`${anchor.provider}:${anchor.sessionId}`);
    if (item.origin.sessionId) {
      const provider = item.origin.agent;
      ids.add(provider === "unknown" ? item.origin.sessionId : `${provider}:${item.origin.sessionId}`);
    }
    for (const ref of item.sourceRefs) {
      if (ref.type !== "session" && ref.type !== "turn") continue;
      const value = ref.ref.split("#")[0].trim();
      if (value) ids.add(value);
    }
  }
  return ids;
}

function sourceIndexBytes(dataDir: string) {
  const filePath = layout(dataDir).sourceIndex;
  return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
}
