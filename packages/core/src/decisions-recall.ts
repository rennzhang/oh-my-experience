import fs from "node:fs";
import path from "node:path";
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";
import { readCardFile, type CardIndexEntry } from "./cards.js";
import { semanticCardIdentity } from "./semantic-types.js";
import {
  describeDecisionsReason,
  type DecisionsReasonGuidance,
} from "./decisions-guidance.js";
import type {
  DecisionsClauseFocus,
  DecisionsClauseFocusStatus,
  DecisionsEvidence,
  DecisionsOptions,
  DecisionsRecall,
} from "./decisions-types.js";

export type DecisionsFetchLike = (url: string, init: Record<string, any>) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<any>;
  text(): Promise<string>;
}>;

export interface DecisionsRuntimeOptions {
  dataDir: string;
  config: DecisionsOptions;
  timeoutMs?: number;
  fetchImpl?: DecisionsFetchLike;
  dispatcher?: Dispatcher;
  skipCooldownOnTimeout?: boolean;
  ignoreCooldown?: boolean;
  minBudgetMs?: number;
}

export interface DecisionsKeyStatus {
  configured: boolean;
  source: "env" | "file" | "missing";
  envVar: string;
  keyFile: string;
}

export interface DecisionsCooldownState {
  active: boolean;
  untilMs: number | null;
  untilIso: string | null;
  reason: string | null;
}

export interface CardRuleClause {
  id: string;
  label: string;
  text: string;
}

const MIN_REMOTE_BUDGET_MS = 250;
const MIN_CLAUSE_FOCUS_BUDGET_MS = 700;

const TRIVIAL_DECISION_PROMPT_RE = /^(?:好|好的|好滴|行|行吧|可以|可以的|收到|明白|明白了|了解|知道了|嗯|嗯嗯|哦|哦哦|继续|继续吧|接着|接着做|来吧|开始|开始吧|改吧|做吧|请继续|谢谢|多谢|感谢|辛苦了|没事|不用了|算了|没问题|没意见|同意|批准|通过|确认|是的|对|对的|不对|不是|没有|ok|okay|k|yes|yep|yeah|no|nope|sure|fine|go|go ahead|continue|proceed|next|done|thanks|thank you|thx|ty|lgtm|approved|confirm|confirmed|ack|got it|looks good|\d+)$/i;

/** Returns true for empty prompts or pure acknowledgments that carry no rule-matching task intent. */
export function isTrivialDecisionPrompt(prompt: string): boolean {
  const cleaned = String(prompt || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return true;
  const stripped = cleaned.replace(/^[。，,.!！?？~～、…:;'"()（）【】[\]\s]+|[。，,.!！?？~～、…:;'"()（）【】[\]\s]+$/g, "");
  if (!stripped) return true;
  if (stripped.length <= 16 && TRIVIAL_DECISION_PROMPT_RE.test(stripped)) return true;
  return false;
}

export function decisionsKeyPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "state", "decisions-api-key");
}

export function decisionsCooldownPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "state", "decisions-cooldown.json");
}

export function resolveDecisionsApiKey(dataDir: string, apiKeyEnv = "GEMINI_API_KEY"): {
  key: string | null;
  status: DecisionsKeyStatus;
} {
  const keyFile = decisionsKeyPath(dataDir);
  const envVar = apiKeyEnv || "GEMINI_API_KEY";
  const fromEnv = process.env[envVar]?.trim() || process.env.GOOGLE_API_KEY?.trim() || "";
  if (fromEnv) {
    return {
      key: fromEnv,
      status: { configured: true, source: "env", envVar, keyFile },
    };
  }
  try {
    if (fs.existsSync(keyFile)) {
      const fromFile = fs.readFileSync(keyFile, "utf8").trim();
      if (fromFile) {
        return {
          key: fromFile,
          status: { configured: true, source: "file", envVar, keyFile },
        };
      }
    }
  } catch {
    // Fail open: unreadable key file degrades cleanly to missing.
  }
  return {
    key: null,
    status: { configured: false, source: "missing", envVar, keyFile },
  };
}

export function saveDecisionsApiKey(dataDir: string, apiKey: string): string {
  const trimmed = String(apiKey || "").trim();
  if (!trimmed) throw new Error("Decisions API key cannot be empty");
  const file = decisionsKeyPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temp, `${trimmed}\n`, { mode: 0o600, encoding: "utf8" });
  fs.renameSync(temp, file);
  clearDecisionsCooldown(dataDir);
  return file;
}

export function clearDecisionsApiKey(dataDir: string): boolean {
  const file = decisionsKeyPath(dataDir);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

export function readDecisionsCooldown(dataDir: string, now = Date.now()): DecisionsCooldownState {
  const file = decisionsCooldownPath(dataDir);
  try {
    if (!fs.existsSync(file)) return { active: false, untilMs: null, untilIso: null, reason: null };
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const untilMs = typeof raw?.untilMs === "number" ? raw.untilMs : 0;
    const reason = typeof raw?.reason === "string" ? raw.reason : null;
    if (untilMs > now) {
      return { active: true, untilMs, untilIso: new Date(untilMs).toISOString(), reason };
    }
  } catch {
    // Ignore corrupt cooldown state.
  }
  return { active: false, untilMs: null, untilIso: null, reason: null };
}

export function writeDecisionsCooldown(dataDir: string, cooldownMs: number, reason: string, now = Date.now()): void {
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return;
  const file = decisionsCooldownPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const payload = { untilMs: now + cooldownMs, reason };
    fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600, encoding: "utf8" });
  } catch {
    // Non-fatal: cooldown persistence failure must never break recall.
  }
}

export function clearDecisionsCooldown(dataDir: string): void {
  const file = decisionsCooldownPath(dataDir);
  try {
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
  } catch {
    // ignore
  }
}

export function createDecisionsDispatcher(proxyUrl: string | null): Dispatcher | undefined {
  const resolved = (proxyUrl && proxyUrl.trim())
    || process.env.HTTPS_PROXY?.trim()
    || process.env.https_proxy?.trim()
    || process.env.HTTP_PROXY?.trim()
    || process.env.http_proxy?.trim()
    || "";
  return resolved ? new ProxyAgent(resolved) : undefined;
}

export async function closeDecisionsDispatcher(dispatcher: Dispatcher | undefined): Promise<void> {
  if (dispatcher && typeof (dispatcher as any).close === "function") {
    try { await (dispatcher as any).close(); } catch { /* ignore */ }
  }
}

export async function prepareDecisionsRecall(
  cards: readonly CardIndexEntry[],
  prompt: string,
  options: DecisionsRuntimeOptions,
): Promise<DecisionsRecall> {
  const { config, dataDir } = options;
  const base = { mode: config.mode, model: config.model };
  if (!config.enabled) {
    return { status: "disabled", reason: null, ...base, scores: new Map() };
  }
  if (!cards.length) {
    return { status: "skipped", reason: "no-applicable-cards", ...base, scores: new Map() };
  }
  if (isTrivialDecisionPrompt(prompt)) {
    return { status: "skipped", reason: "trivial-prompt", ...base, scores: new Map() };
  }

  const batch = cards.slice(0, Math.max(1, config.maxCardsPerRequest));
  const keyMap = new Map<string, string>();
  const questions: Record<string, { type: "noul"; instructions: string }> = {};
  batch.forEach((card, index) => {
    const qKey = `c${index}`;
    keyMap.set(qKey, semanticCardIdentity(card));
    questions[qKey] = {
      type: "noul",
      instructions: buildCardDecisionInstruction(card),
    };
  });

  const remote = await callDecisionsBatch(questions, prompt, options);
  if (!remote.ok) {
    return {
      status: "degraded",
      reason: remote.reason,
      ...base,
      ...(remote.latencyMs !== undefined ? { latencyMs: remote.latencyMs } : {}),
      scores: new Map(),
    };
  }

  const scores = new Map<string, DecisionsEvidence>();
  for (const [qKey, identity] of keyMap.entries()) {
    const evidence = parseNoulAnswer(remote.answers[qKey]);
    if (evidence) scores.set(identity, evidence);
  }

  return {
    status: "ready",
    reason: null,
    ...base,
    latencyMs: remote.latencyMs,
    ...(remote.inputTokenCount !== undefined ? { inputTokenCount: remote.inputTokenCount } : {}),
    scores,
  };
}

export async function prepareDecisionsClauseFocus(
  matchedCards: readonly CardIndexEntry[],
  prompt: string,
  options: DecisionsRuntimeOptions,
): Promise<{
  status: DecisionsClauseFocusStatus;
  focusByCard: ReadonlyMap<string, DecisionsClauseFocus[]>;
}> {
  const { config, dataDir } = options;
  if (!config.enabled || !config.clauseFocus) {
    return { status: { status: "disabled", reason: null }, focusByCard: new Map() };
  }
  if (!matchedCards.length) {
    return { status: { status: "skipped", reason: "no-matched-cards" }, focusByCard: new Map() };
  }

  const questions: Record<string, { type: "noul"; instructions: string }> = {};
  const questionMeta = new Map<string, { identity: string; clause: CardRuleClause; order: number }>();
  const directFocusByCard = new Map<string, DecisionsClauseFocus[]>();
  const cap = Math.max(1, config.maxFocusClauses);

  for (const card of matchedCards) {
    const ruleText = readCardRuleText(card, dataDir);
    const clauses = extractCardRuleClauses(ruleText);
    if (clauses.length < 2) continue;
    const identity = semanticCardIdentity(card);
    if (clauses.length <= cap) {
      directFocusByCard.set(
        identity,
        clauses.map((clause) => ({ id: clause.id, label: clause.label, text: clause.text })),
      );
      continue;
    }
    clauses.forEach((clause, order) => {
      const qKey = `f${questionMeta.size}`;
      questionMeta.set(qKey, { identity, clause, order });
      questions[qKey] = {
        type: "noul",
        instructions: `「${oneLine(card.title, 48)}」条目是否直接适用当前请求：${oneLine(clause.text, 190)}`,
      };
    });
  }

  if (!questionMeta.size) {
    return {
      status: {
        status: "skipped",
        reason: directFocusByCard.size ? "within-clause-cap" : "no-multi-clause-cards",
      },
      focusByCard: directFocusByCard,
    };
  }

  const remote = await callDecisionsBatch(questions, prompt, {
    ...options,
    minBudgetMs: options.minBudgetMs ?? MIN_CLAUSE_FOCUS_BUDGET_MS,
    skipCooldownOnTimeout: true,
  });
  if (!remote.ok) {
    return {
      status: {
        status: "degraded",
        reason: remote.reason,
        ...(remote.latencyMs !== undefined ? { latencyMs: remote.latencyMs } : {}),
      },
      focusByCard: directFocusByCard,
    };
  }

  const perCard = new Map<string, Array<DecisionsClauseFocus & { order: number }>>();
  for (const [qKey, meta] of questionMeta.entries()) {
    const evidence = parseNoulAnswer(remote.answers[qKey]);
    if (!evidence) continue;
    if (evidence.probability < config.clauseMinProbability || evidence.confidence < config.minConfidence) continue;
    const list = perCard.get(meta.identity) || [];
    list.push({
      id: meta.clause.id,
      label: meta.clause.label,
      text: meta.clause.text,
      probability: evidence.probability,
      confidence: evidence.confidence,
      order: meta.order,
    });
    perCard.set(meta.identity, list);
  }

  const focusByCard = new Map<string, DecisionsClauseFocus[]>(directFocusByCard);
  for (const [identity, items] of perCard.entries()) {
    const selected = [...items]
      .sort((a, b) => (b.probability ?? 0) - (a.probability ?? 0) || a.order - b.order)
      .slice(0, cap)
      .sort((a, b) => a.order - b.order)
      .map(({ order: _order, ...rest }) => rest);
    if (selected.length) focusByCard.set(identity, selected);
  }

  return {
    status: {
      status: "ready",
      reason: null,
      latencyMs: remote.latencyMs,
      ...(remote.inputTokenCount !== undefined ? { inputTokenCount: remote.inputTokenCount } : {}),
    },
    focusByCard,
  };
}

export function extractCardRuleClauses(rule: string): CardRuleClause[] {
  const rawLines = String(rule || "").split(/\r?\n/);
  const numbered = extractPrefixedClauses(rawLines, /^\s*(\d+)\.\s+(.+)$/, (id) => `第 ${id} 条`);
  if (numbered.length >= 2) return numbered;

  const headings = extractPrefixedClauses(rawLines, /^\s*#{2,4}\s+(.+)$/, (_m, idx) => `小节 ${idx + 1}`, true);
  if (headings.length >= 2) return headings;

  const bullets = extractPrefixedClauses(rawLines, /^\s*[-*]\s+(.+)$/, (_m, idx) => `要点 ${idx + 1}`);
  if (bullets.length >= 2) return bullets;

  const paragraphs = String(rule || "")
    .split(/\r?\n\s*\r?\n+/)
    .map((block) => oneLine(block, 220))
    .filter((block) => block.length >= 24 && !/[：:]$/.test(block));
  if (paragraphs.length >= 2) {
    return paragraphs.map((text, idx) => ({
      id: `p${idx + 1}`,
      label: `段落 ${idx + 1}`,
      text,
    }));
  }
  return [];
}

function extractPrefixedClauses(
  lines: string[],
  pattern: RegExp,
  labelFn: (matchId: string, index: number) => string,
  useMatchAsId = false,
): CardRuleClause[] {
  const clauses: Array<{ id: string; label: string; parts: string[] }> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = line.match(pattern);
    if (m) {
      const id = useMatchAsId ? String(clauses.length + 1) : m[1];
      const firstBody = m[2] ?? m[1];
      clauses.push({
        id,
        label: labelFn(id, clauses.length),
        parts: [firstBody.trim()],
      });
      continue;
    }
    if (clauses.length && !/^#{1,4}\s+/.test(trimmed)) {
      clauses[clauses.length - 1].parts.push(trimmed);
    }
  }
  return clauses.map((item) => ({
    id: item.id,
    label: item.label,
    text: oneLine(item.parts.join(" "), 220),
  }));
}

function readCardRuleText(card: CardIndexEntry, dataDir: string): string {
  if (typeof (card as any).rule === "string" && (card as any).rule.trim()) {
    return (card as any).rule;
  }
  if (!card.path) return "";
  const rootDir = card.libraryPath || dataDir;
  const fullPath = path.isAbsolute(card.path) ? card.path : path.join(rootDir, card.path);
  try {
    if (fs.existsSync(fullPath)) {
      return readCardFile(fullPath).rule || "";
    }
  } catch {
    // Fail open: unreadable card markdown simply skips clause-level extraction.
  }
  return "";
}

async function callDecisionsBatch(
  questions: Record<string, { type: "noul"; instructions: string }>,
  prompt: string,
  options: DecisionsRuntimeOptions,
): Promise<
  | { ok: true; answers: Record<string, any>; latencyMs: number; inputTokenCount?: number }
  | { ok: false; reason: string; latencyMs?: number }
> {
  const { config, dataDir } = options;
  const { key } = resolveDecisionsApiKey(dataDir, config.apiKeyEnv);
  if (!key) return { ok: false, reason: "missing-api-key" };

  const cooldown = readDecisionsCooldown(dataDir);
  if (!options.ignoreCooldown && cooldown.active) {
    return { ok: false, reason: `cooldown:${cooldown.reason || "recent-failure"}` };
  }

  const budgetMs = Math.min(config.timeoutMs, options.timeoutMs ?? config.timeoutMs);
  const requiredBudgetMs = options.minBudgetMs ?? MIN_REMOTE_BUDGET_MS;
  if (budgetMs < requiredBudgetMs) {
    return { ok: false, reason: "insufficient-hook-budget" };
  }

  const started = Date.now();
  const input = compactDecisionInput(prompt, config.maxInputChars);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Decisions API timeout after ${budgetMs}ms`)), budgetMs);
  const ownDispatcher = !options.fetchImpl && !options.dispatcher;
  const dispatcher = options.fetchImpl ? undefined : (options.dispatcher ?? createDecisionsDispatcher(config.proxyUrl));
  const fetcher: DecisionsFetchLike = options.fetchImpl ?? ((url, init) => undiciFetch(url, init) as any);

  try {
    const response = await fetcher(config.endpoint, {
      method: "POST",
      headers: {
        "x-goog-api-key": key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        input,
        questions,
      }),
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    });

    if (!response.ok) {
      const reason = classifyHttpFailure(response.status);
      writeDecisionsCooldown(dataDir, config.cooldownMs, reason);
      return { ok: false, reason, latencyMs: Date.now() - started };
    }

    const payload = await response.json();
    const answers = payload?.answers;
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
      writeDecisionsCooldown(dataDir, config.cooldownMs, "invalid-response-shape");
      return { ok: false, reason: "invalid-response-shape", latencyMs: Date.now() - started };
    }

    clearDecisionsCooldown(dataDir);
    const inputTokenCount = extractInputTokenCount(payload);
    return {
      ok: true,
      answers,
      latencyMs: Date.now() - started,
      ...(inputTokenCount !== undefined ? { inputTokenCount } : {}),
    };
  } catch (error) {
    const isAbort = error instanceof Error && (error.name === "AbortError" || /timeout|aborted/i.test(error.message));
    const reason = isAbort ? `timeout:${budgetMs}ms` : "network-error";
    if (!(isAbort && options.skipCooldownOnTimeout)) {
      writeDecisionsCooldown(dataDir, config.cooldownMs, reason);
    }
    return { ok: false, reason, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
    if (ownDispatcher) await closeDecisionsDispatcher(dispatcher);
  }
}

function parseNoulAnswer(answer: any): DecisionsEvidence | null {
  if (!answer || typeof answer !== "object") return null;
  const probability = Number(answer.noul);
  const confidence = Number(answer.confidence ?? 1);
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) return null;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
  return { probability, confidence };
}

function extractInputTokenCount(payload: any): number | undefined {
  const candidates = [
    payload?.usage?.inputTokenCount,
    payload?.usage?.inputTokens,
    payload?.usage?.promptTokenCount,
    payload?.usage?.input_tokens,
    payload?.usageMetadata?.inputTokenCount,
    payload?.usageMetadata?.promptTokenCount,
  ];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return undefined;
}

export async function probeDecisionsEndpoint(options: DecisionsRuntimeOptions & { prompt?: string }): Promise<{
  ok: boolean;
  status: string;
  reason: string | null;
  model: string;
  endpoint: string;
  latencyMs: number;
  inputTokenCount?: number;
  answer?: DecisionsEvidence | null;
  guidance?: DecisionsReasonGuidance;
}> {
  const probeCard: CardIndexEntry = {
    id: "probe-card",
    title: "Run unit tests after editing code",
    category: "engineering",
    status: "active",
    path: "probe.md",
    summary: "Run tests before finishing code edits.",
    triggers: ["edit code", "fix bug", "修改代码", "修 bug"],
    negativeTriggers: ["pure discussion", "只做概念讨论"],
    topics: ["testing"],
    applicability: { level: "global", projectKey: null, projectKeys: [], workflowProjects: [], modulePath: null, excludeProjects: [], confidence: "medium", rationale: "" },
    intentModes: { include: [], exclude: [] },
    appliesTo: ["verify"],
    baseline: false,
    requiredSignals: [],
    requiredAllSignals: [],
    blockedSignals: [],
    aliases: {},
    language: "auto",
    recallPolicy: "should",
    risk: "low",
    confidence: "medium",
    libraryScope: "global",
  };
  const prompt = options.prompt || "帮我修复 login.ts 的空指针 bug 并跑单测";
  const result = await prepareDecisionsRecall([probeCard], prompt, {
    ...options,
    ignoreCooldown: options.ignoreCooldown ?? true,
    config: { ...options.config, enabled: true },
  });
  const answer = result.scores.get(semanticCardIdentity(probeCard)) ?? null;
  const keyStatus = resolveDecisionsApiKey(options.dataDir, options.config.apiKeyEnv).status;
  const guidance = result.status !== "ready"
    ? describeDecisionsReason(result.reason, {
        proxyUrl: options.config.proxyUrl,
        timeoutMs: options.config.timeoutMs,
        keyFile: keyStatus.keyFile,
        envVar: keyStatus.envVar,
      })
    : undefined;
  return {
    ok: result.status === "ready",
    status: result.status,
    reason: result.reason,
    model: result.model,
    endpoint: options.config.endpoint,
    latencyMs: result.latencyMs ?? 0,
    ...(result.inputTokenCount !== undefined ? { inputTokenCount: result.inputTokenCount } : {}),
    answer,
    ...(guidance ? { guidance } : {}),
  };
}

function buildCardDecisionInstruction(card: CardIndexEntry): string {
  const title = oneLine(card.title, 60);
  const summary = oneLine(card.summary, 180);
  const triggers = (card.triggers || []).slice(0, 4).map((t) => oneLine(t, 36)).join("; ");
  const negatives = (card.negativeTriggers || []).slice(0, 6).map((t) => oneLine(t, 40)).join("; ");
  const parts = [`「${title}」${summary}`];
  if (triggers) parts.push(`用:${triggers}`);
  if (negatives) parts.push(`排:${negatives}`);
  return parts.join(" | ");
}

function compactDecisionInput(prompt: string, maxChars: number): string {
  const cleaned = String(prompt || "").replace(/\n{3,}/g, "\n\n").trim();
  if (!Number.isFinite(maxChars) || maxChars <= 0 || cleaned.length <= maxChars) return cleaned;
  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = Math.max(0, maxChars - headChars - 7);
  return `${cleaned.slice(0, headChars)}\n...\n${tailChars > 0 ? cleaned.slice(-tailChars) : ""}`;
}

function classifyHttpFailure(status: number): string {
  if (status === 429) return "http-429-rate-limit";
  if (status === 401 || status === 403) return `http-${status}-auth`;
  if (status >= 500) return `http-${status}-upstream`;
  return `http-${status}`;
}

function oneLine(value: unknown, maxLength: number): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}
