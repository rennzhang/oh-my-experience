import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CardIndexEntry } from "./cards.js";
import type {
  DecisionsClauseFocus,
  DecisionsClauseFocusStatus,
  DecisionsEvidence,
  DecisionsOptions,
} from "./decisions-types.js";
import type { MatchResult } from "./retrieval.js";
import { semanticCardIdentity } from "./semantic-types.js";
import {
  describeDecisionsReason,
  formatHookDegradedNotice,
  type DecisionsGuidanceContext,
} from "./decisions-guidance.js";

export const DECISIONS_CACHE_TTL_MS = 5 * 60 * 1000;
const DECISIONS_CACHE_MAX_ENTRIES = 24;
const DECISIONS_SESSION_REPEAT_TURNS = 2;
const DECISIONS_SESSION_REPEAT_MS = 15 * 60 * 1000;
const DECISIONS_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const DECISIONS_SESSION_MAX_COUNT = 64;

export interface CachedDecisionsEntry {
  cachedAtMs: number;
  scores: Array<[string, DecisionsEvidence]>;
  inputTokenCount?: number;
  focusByCard?: Array<[string, DecisionsClauseFocus[]]>;
  clauseFocus?: DecisionsClauseFocusStatus;
}

interface DecisionsCacheFile {
  version: 1;
  entries: Record<string, CachedDecisionsEntry>;
}

interface SessionCardRecord {
  lastFullTurn: number;
  focusKey: string;
  updatedAtMs: number;
}

interface SessionEntryRecord {
  turn: number;
  updatedAtMs: number;
  cards: Record<string, SessionCardRecord>;
  degradedNotice?: { code: string; atMs: number };
}

interface DecisionsSessionFile {
  version: 1;
  sessions: Record<string, SessionEntryRecord>;
}

export function decisionsCachePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "state", "decisions-cache.json");
}

export function decisionsSessionPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "state", "decisions-session.json");
}

/** Builds a cache key sensitive to prompt text, eligible card content, and Decisions thresholds. */
export function buildDecisionsCacheKey(
  cards: readonly CardIndexEntry[],
  prompt: string,
  config: DecisionsOptions,
): string {
  const normalizedPrompt = String(prompt || "").replace(/\s+/g, " ").trim();
  const hash = crypto.createHash("sha256");
  hash.update(JSON.stringify({
    prompt: normalizedPrompt,
    model: config.model,
    mode: config.mode,
    minProbability: config.minProbability,
    minConfidence: config.minConfidence,
    clauseFocus: config.clauseFocus,
    clauseMinProbability: config.clauseMinProbability,
    maxFocusClauses: config.maxFocusClauses,
    maxCardsPerRequest: config.maxCardsPerRequest,
    cards: cards.slice(0, Math.max(1, config.maxCardsPerRequest)).map((card) => ({
      id: semanticCardIdentity(card),
      title: card.title,
      summary: card.summary,
      triggers: card.triggers,
      negativeTriggers: card.negativeTriggers,
    })),
  }));
  return hash.digest("hex");
}

export function readDecisionsCacheEntry(
  dataDir: string,
  key: string,
  { now = Date.now(), ttlMs = DECISIONS_CACHE_TTL_MS }: { now?: number; ttlMs?: number } = {},
): {
  scores: Map<string, DecisionsEvidence>;
  inputTokenCount?: number;
  focusByCard?: Map<string, DecisionsClauseFocus[]>;
  clauseFocus?: DecisionsClauseFocusStatus;
} | null {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  const file = readJsonSafe<DecisionsCacheFile>(decisionsCachePath(dataDir));
  const hit = file?.entries?.[key];
  if (!hit || typeof hit.cachedAtMs !== "number" || hit.cachedAtMs + ttlMs <= now) {
    return null;
  }
  const scores = new Map<string, DecisionsEvidence>(Array.isArray(hit.scores) ? hit.scores : []);
  const focusByCard = Array.isArray(hit.focusByCard)
    ? new Map<string, DecisionsClauseFocus[]>(hit.focusByCard)
    : undefined;
  return {
    scores,
    ...(hit.inputTokenCount !== undefined ? { inputTokenCount: hit.inputTokenCount } : {}),
    ...(focusByCard ? { focusByCard } : {}),
    ...(hit.clauseFocus ? { clauseFocus: hit.clauseFocus } : {}),
  };
}

export function writeDecisionsCacheEntry(
  dataDir: string,
  key: string,
  entry: {
    scores: ReadonlyMap<string, DecisionsEvidence>;
    inputTokenCount?: number;
    focusByCard?: ReadonlyMap<string, DecisionsClauseFocus[]>;
    clauseFocus?: DecisionsClauseFocusStatus;
  },
  { now = Date.now(), ttlMs = DECISIONS_CACHE_TTL_MS }: { now?: number; ttlMs?: number } = {},
): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
  const file = decisionsCachePath(dataDir);
  const current = readJsonSafe<DecisionsCacheFile>(file);
  const nextEntries: Record<string, CachedDecisionsEntry> = {};

  if (current?.entries && typeof current.entries === "object") {
    for (const [existingKey, item] of Object.entries(current.entries)) {
      if (existingKey === key) continue;
      if (item && typeof item.cachedAtMs === "number" && item.cachedAtMs + ttlMs > now) {
        nextEntries[existingKey] = item;
      }
    }
  }

  nextEntries[key] = {
    cachedAtMs: now,
    scores: Array.from(entry.scores.entries()),
    ...(entry.inputTokenCount !== undefined ? { inputTokenCount: entry.inputTokenCount } : {}),
    ...(entry.focusByCard ? { focusByCard: Array.from(entry.focusByCard.entries()) } : {}),
    ...(entry.clauseFocus ? { clauseFocus: entry.clauseFocus } : {}),
  };

  const trimmed = Object.entries(nextEntries)
    .sort((a, b) => b[1].cachedAtMs - a[1].cachedAtMs)
    .slice(0, DECISIONS_CACHE_MAX_ENTRIES);

  writePrivateJsonAtomic(file, { version: 1, entries: Object.fromEntries(trimmed) });
}

/** Identifies Decisions matches already shown in full within recent consecutive turns of this session. */
export function resolveSessionCollapsedCards(
  dataDir: string,
  sessionId: string | null | undefined,
  matches: readonly MatchResult[],
  now = Date.now(),
): { collapsedCardKeys: Set<string>; nextTurn: number } {
  const collapsedCardKeys = new Set<string>();
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!sid) return { collapsedCardKeys, nextTurn: 1 };

  const store = readJsonSafe<DecisionsSessionFile>(decisionsSessionPath(dataDir));
  const prevSession = store?.sessions?.[sid];
  const nextTurn = (prevSession?.turn ?? 0) + 1;

  for (const match of matches) {
    if (!match.evidenceFamilies.includes("decisions")) continue;
    const identity = semanticCardIdentity(match.card);
    const prev = prevSession?.cards?.[identity];
    if (!prev) continue;
    const withinTurnWindow = nextTurn - prev.lastFullTurn <= DECISIONS_SESSION_REPEAT_TURNS;
    const withinTimeWindow = now - prev.updatedAtMs <= DECISIONS_SESSION_REPEAT_MS;
    if (withinTurnWindow && withinTimeWindow && prev.focusKey === focusSignature(match)) {
      collapsedCardKeys.add(identity);
    }
  }

  return { collapsedCardKeys, nextTurn };
}

/** Persists session turn progress and refreshes timestamps for cards rendered in full. */
export function commitSessionCollapsedCards(
  dataDir: string,
  sessionId: string | null | undefined,
  matches: readonly MatchResult[],
  renderedCardKeys: readonly string[],
  collapsedCardKeys: ReadonlySet<string>,
  now = Date.now(),
): void {
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!sid) return;

  const file = decisionsSessionPath(dataDir);
  const store = readJsonSafe<DecisionsSessionFile>(file);
  const sessions: Record<string, SessionEntryRecord> = {};

  if (store?.sessions && typeof store.sessions === "object") {
    for (const [id, entry] of Object.entries(store.sessions)) {
      if (entry && typeof entry.updatedAtMs === "number" && now - entry.updatedAtMs <= DECISIONS_SESSION_RETENTION_MS) {
        sessions[id] = entry;
      }
    }
  }

  const prev = sessions[sid] || { turn: 0, updatedAtMs: now, cards: {} };
  const nextTurn = prev.turn + 1;
  const nextCards: Record<string, SessionCardRecord> = {};
  for (const [cardKey, cardRecord] of Object.entries(prev.cards || {})) {
    if (cardRecord && now - cardRecord.updatedAtMs <= DECISIONS_SESSION_RETENTION_MS) {
      nextCards[cardKey] = cardRecord;
    }
  }

  const renderedSet = new Set(renderedCardKeys);
  for (const match of matches) {
    if (!match.evidenceFamilies.includes("decisions")) continue;
    const identity = semanticCardIdentity(match.card);
    if (!renderedSet.has(identity) || collapsedCardKeys.has(identity)) continue;
    nextCards[identity] = {
      lastFullTurn: nextTurn,
      focusKey: focusSignature(match),
      updatedAtMs: now,
    };
  }

  sessions[sid] = {
    ...prev,
    turn: nextTurn,
    updatedAtMs: now,
    cards: nextCards,
  };

  const trimmed = Object.entries(sessions)
    .sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
    .slice(0, DECISIONS_SESSION_MAX_COUNT);

  writePrivateJsonAtomic(file, { version: 1, sessions: Object.fromEntries(trimmed) });
}

const DEGRADED_NOTICE_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * Emits a throttled, non-intrusive one-line notice for persistent Decisions outages
 * and resets throttle once Decisions recovers to ready.
 */
export function resolveHookDegradedNotice(
  dataDir: string,
  sessionId: string | null | undefined,
  status: string | undefined,
  reason: string | null | undefined,
  context: DecisionsGuidanceContext = {},
  now = Date.now(),
): string {
  const sid = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : "__global__";
  const file = decisionsSessionPath(dataDir);
  const store = readJsonSafe<DecisionsSessionFile>(file);
  const sessions: Record<string, SessionEntryRecord> = { ...(store?.sessions || {}) };
  const prev = sessions[sid] || { turn: 0, updatedAtMs: now, cards: {} };

  if (status === "ready") {
    if (prev.degradedNotice) {
      const { degradedNotice: _cleared, ...rest } = prev;
      sessions[sid] = rest;
      writePrivateJsonAtomic(file, { version: 1, sessions });
    }
    return "";
  }

  if (status !== "degraded" && status !== "unavailable") return "";
  const guidance = describeDecisionsReason(reason, context);
  if (!guidance.persistent) return "";

  if (
    prev.degradedNotice
    && prev.degradedNotice.code === guidance.code
    && now - prev.degradedNotice.atMs < DEGRADED_NOTICE_COOLDOWN_MS
  ) {
    return "";
  }

  sessions[sid] = {
    ...prev,
    updatedAtMs: now,
    degradedNotice: { code: guidance.code, atMs: now },
  };
  writePrivateJsonAtomic(file, { version: 1, sessions });
  return formatHookDegradedNotice(reason, context);
}

function focusSignature(match: MatchResult): string {
  const ids = (match.focusClauses || []).map((clause) => clause.id).filter(Boolean);
  return ids.length ? ids.join(",") : "summary";
}

function readJsonSafe<T>(file: string): T | null {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writePrivateJsonAtomic(file: string, payload: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(temp, `${JSON.stringify(payload)}\n`, { mode: 0o600, encoding: "utf8" });
    fs.renameSync(temp, file);
  } catch {
    // Non-fatal: cache and session persistence must never break recall.
  }
}
