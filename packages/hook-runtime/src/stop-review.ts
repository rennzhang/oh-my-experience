import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Config } from "../../core/src/schema.js";
import { appendJsonl, hashText, layout, nowIso, readJson, writeJsonAtomic } from "../../core/src/storage.js";

const STOP_STATE_FILE = "stop-review-state.json";
const MAX_STOP_STATE_ENTRIES = 100;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;

const FILE_EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "multi_edit",
  "apply_patch",
  "edit",
  "write",
  "multiedit",
  "str_replace_editor",
  "create_file",
]);

const DELEGATION_TOOLS = new Set([
  "delegate_task",
  "invoke_subagent",
  "spawn_agent",
  "agent",
  "run_workflow",
  "t3_thread_launch",
  "create_threads",
]);

export interface RecalledStopCard {
  id: string;
  title: string;
  policy: string;
  risk: string;
  summary: string;
  category?: string;
  appliesTo?: string[];
  topics?: string[];
}

interface StopSessionRecord {
  provider: string;
  sessionId: string;
  turnId: string | null;
  updatedAt: string;
  reviewed: boolean;
  cards: RecalledStopCard[];
  reviewedCardIds?: string[];
}

interface StopStateStore {
  version: 1;
  sessions: Record<string, StopSessionRecord>;
}

export interface TurnActivity {
  evidenceAvailable: boolean;
  hadToolCalls: boolean;
  hadFileEdits: boolean;
  hadDelegation: boolean;
  lastAssistantText: string;
}

type HookPayload = Record<string, any>;

function stopStatePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "state", STOP_STATE_FILE);
}

function readStopState(dataDir: string): StopStateStore {
  const data = readJson<StopStateStore | null>(stopStatePath(dataDir), null);
  if (!data || typeof data !== "object" || typeof data.sessions !== "object" || !data.sessions) {
    return { version: 1, sessions: {} };
  }
  return { version: 1, sessions: data.sessions };
}

function writeStopState(dataDir: string, store: StopStateStore): void {
  const entries = Object.entries(store.sessions)
    .sort((a, b) => String(b[1]?.updatedAt || "").localeCompare(String(a[1]?.updatedAt || "")))
    .slice(0, MAX_STOP_STATE_ENTRIES);
  const pruned: StopStateStore = { version: 1, sessions: Object.fromEntries(entries) };
  const target = stopStatePath(dataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeJsonAtomic(target, pruned, dataDir);
}

function sessionKey(provider: string, sessionId: string): string {
  return `${provider}:${sessionId}`;
}

export function recordPromptRecallForStop(
  dataDir: string,
  params: {
    provider: string;
    sessionId: string | null;
    turnId: string | null;
    cards: RecalledStopCard[];
  },
): void {
  if (!params.sessionId) return;
  try {
    const store = readStopState(dataDir);
    const key = sessionKey(params.provider, params.sessionId);
    const existingReviewed = Array.isArray(store.sessions[key]?.reviewedCardIds)
      ? store.sessions[key]!.reviewedCardIds!
      : [];
    if (!params.cards.length) {
      if (key in store.sessions) {
        if (existingReviewed.length > 0) {
          store.sessions[key] = {
            ...store.sessions[key]!,
            turnId: params.turnId,
            updatedAt: nowIso(),
            reviewed: false,
            cards: [],
            reviewedCardIds: existingReviewed,
          };
        } else {
          delete store.sessions[key];
        }
        writeStopState(dataDir, store);
      }
      return;
    }
    store.sessions[key] = {
      provider: params.provider,
      sessionId: params.sessionId,
      turnId: params.turnId,
      updatedAt: nowIso(),
      reviewed: false,
      cards: params.cards.slice(0, 5),
      reviewedCardIds: existingReviewed,
    };
    writeStopState(dataDir, store);
  } catch {
    // Stop state tracking must never block prompt recall.
  }
}

export function isStopHookPayload(payload: HookPayload | null | undefined): boolean {
  if (!payload || typeof payload !== "object") return false;
  const eventName = String(payload.hook_event_name || payload.hookEventName || payload.event || "");
  return eventName === "Stop" || eventName === "session_stop" || eventName === "agent.stop";
}

function resolveStopSessionId(provider: string, payload: HookPayload): string | null {
  if (provider === "agy") {
    if (typeof payload.conversationId === "string" && payload.conversationId) return payload.conversationId;
    if (typeof payload.transcriptPath === "string" && payload.transcriptPath) return hashText(payload.transcriptPath);
  }
  const raw = payload.session_id || payload.sessionId || payload.conversation_id || payload.session?.id;
  return typeof raw === "string" && raw ? raw : null;
}

function resolveStopTurnId(payload: HookPayload): string | null {
  const raw = payload.turn_id || payload.turnId || payload.generation_id || payload.turn?.id;
  return typeof raw === "string" && raw ? raw : null;
}

function isStopReentry(provider: string, payload: HookPayload): boolean {
  if (provider === "agy") {
    return Boolean(payload.continuationActive || Number(payload.executionNum || 0) > 0);
  }
  return payload.stop_hook_active === true;
}

function classifyToolName(rawName: unknown): { isEdit: boolean; isDelegation: boolean } {
  const name = String(rawName || "").toLowerCase();
  const base = name.includes(":") ? name.split(":").pop() || name : name;
  const stripped = base.replace(/^mcp_[^_]+_/, "");
  return {
    isEdit: FILE_EDIT_TOOLS.has(stripped) || FILE_EDIT_TOOLS.has(base),
    isDelegation: DELEGATION_TOOLS.has(stripped) || DELEGATION_TOOLS.has(base),
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function inspectTurnActivity(provider: string, payload: HookPayload): TurnActivity {
  if (provider === "omp") {
    const hasExplicitFlags = typeof payload.hadToolCalls === "boolean"
      || typeof payload.hadFileEdits === "boolean"
      || typeof payload.hadDelegation === "boolean"
      || typeof payload.lastAssistantText === "string";
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    let hadToolCalls = Boolean(payload.hadToolCalls);
    let hadFileEdits = Boolean(payload.hadFileEdits);
    let hadDelegation = Boolean(payload.hadDelegation);
    let lastAssistantText = typeof payload.lastAssistantText === "string" ? payload.lastAssistantText : "";

    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || typeof msg !== "object") continue;
      if (msg.role === "user") break;
      if (!lastAssistantText && msg.role === "assistant") {
        const text = extractTextFromContent(msg.content);
        if (text.trim()) lastAssistantText = text;
      }
      if (msg.role === "toolResult" || msg.role === "tool") {
        hadToolCalls = true;
        const kind = classifyToolName(msg.toolName || msg.name);
        if (kind.isEdit) hadFileEdits = true;
        if (kind.isDelegation) hadDelegation = true;
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part?.type === "tool_use" || part?.type === "toolCall") {
            hadToolCalls = true;
            const kind = classifyToolName(part.name);
            if (kind.isEdit) hadFileEdits = true;
            if (kind.isDelegation) hadDelegation = true;
          }
        }
      }
    }
    return {
      evidenceAvailable: hasExplicitFlags || messages.length > 0,
      hadToolCalls,
      hadFileEdits,
      hadDelegation,
      lastAssistantText,
    };
  }

  const transcript = typeof payload.transcript_path === "string"
    ? payload.transcript_path
    : typeof payload.transcriptPath === "string"
      ? payload.transcriptPath
      : null;
  if (!transcript || !fs.existsSync(transcript)) {
    return { evidenceAvailable: false, hadToolCalls: false, hadFileEdits: false, hadDelegation: false, lastAssistantText: "" };
  }

  let hadToolCalls = false;
  let hadFileEdits = false;
  let hadDelegation = false;
  let lastAssistantText = "";

  try {
    const stat = fs.statSync(transcript);
    const readSize = Math.min(stat.size, MAX_TRANSCRIPT_TAIL_BYTES);
    const fd = fs.openSync(transcript, "r");
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, Math.max(0, stat.size - readSize));
    fs.closeSync(fd);
    const lines = buffer.toString("utf8").split(/\r?\n/).filter(Boolean);
    const startIdx = stat.size > readSize ? 1 : 0;

    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      let row: any;
      try {
        row = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (provider === "agy") {
        if (row?.type === "USER_INPUT") break;
        if (!lastAssistantText && row?.type === "PLANNER_RESPONSE") {
          const text = typeof row?.content === "string" ? row.content : typeof row?.response === "string" ? row.response : "";
          if (text.trim()) lastAssistantText = text;
        }
        if (Array.isArray(row?.tool_calls) && row.tool_calls.length > 0) {
          hadToolCalls = true;
          for (const call of row.tool_calls) {
            const kind = classifyToolName(call?.name);
            if (kind.isEdit) hadFileEdits = true;
            if (kind.isDelegation) hadDelegation = true;
          }
        }
      } else if (provider === "codex") {
        if (row?.type === "event_msg" && row?.payload?.type === "user_message") break;
        if (!lastAssistantText && row?.type === "event_msg" && row?.payload?.type === "agent_message" && typeof row?.payload?.message === "string") {
          lastAssistantText = row.payload.message;
        }
        if (!lastAssistantText && row?.type === "response_item" && row?.payload?.type === "message" && row?.payload?.role === "assistant") {
          const text = extractTextFromContent(row?.payload?.content);
          if (text.trim()) lastAssistantText = text;
        }
        if (row?.type === "response_item" && (row?.payload?.type === "function_call" || row?.payload?.type === "custom_tool_call")) {
          hadToolCalls = true;
          const kind = classifyToolName(row?.payload?.name);
          if (kind.isEdit) hadFileEdits = true;
          if (kind.isDelegation) hadDelegation = true;
        }
        if (row?.type === "event_msg" && row?.payload?.type === "item_completed" && row?.payload?.item?.type === "FileChange") {
          hadToolCalls = true;
          hadFileEdits = true;
        }
      } else if (provider === "claude") {
        if (row?.type === "user" && !row?.isMeta && !row?.isCompactSummary) {
          const content = row?.message?.content;
          if (typeof content === "string" || (Array.isArray(content) && !content.some((p: any) => p?.type === "tool_result"))) {
            break;
          }
        }
        if (row?.type === "assistant" && Array.isArray(row?.message?.content)) {
          if (!lastAssistantText) {
            const text = extractTextFromContent(row.message.content);
            if (text.trim()) lastAssistantText = text;
          }
          for (const part of row.message.content) {
            if (part?.type === "tool_use") {
              hadToolCalls = true;
              const kind = classifyToolName(part.name);
              if (kind.isEdit) hadFileEdits = true;
              if (kind.isDelegation) hadDelegation = true;
            }
          }
        }
      }
    }
    return { evidenceAvailable: true, hadToolCalls, hadFileEdits, hadDelegation, lastAssistantText };
  } catch {
    return { evidenceAvailable: false, hadToolCalls: false, hadFileEdits: false, hadDelegation: false, lastAssistantText: "" };
  }
}

function isCardAlreadyCited(card: RecalledStopCard, lastAssistantText: string): boolean {
  if (!lastAssistantText || !/(?:^|\n)\s*>\s*OME\s*·/m.test(lastAssistantText)) return false;
  if (lastAssistantText.includes(card.id)) return true;
  if (card.title && lastAssistantText.includes(card.title)) return true;
  const shortTitle = card.title.split(/[：:]/)[0]?.trim();
  if (shortTitle && shortTitle.length >= 4 && lastAssistantText.includes(shortTitle)) return true;
  return false;
}

function isEditOnlyCard(card: RecalledStopCard): boolean {
  const phases = Array.isArray(card.appliesTo) ? card.appliesTo : [];
  if (phases.length > 0) {
    const hasReadPhase = phases.includes("inspect") || phases.includes("communicate");
    const hasWritePhase = phases.includes("edit") || phases.includes("verify") || phases.includes("deliver");
    if (hasWritePhase && !hasReadPhase) return true;
  }
  return false;
}

function isDelegationCard(card: RecalledStopCard): boolean {
  const topics = Array.isArray(card.topics) ? card.topics.map((t) => String(t).toLowerCase()) : [];
  if (topics.some((t) => ["dispatch", "multi-model", "cross-validation", "模型派发", "跨会话交接", "子代理"].includes(t))) {
    return true;
  }
  return /派发|多模型/.test(card.title);
}

function isHighRiskCard(card: RecalledStopCard): boolean {
  return card.policy === "must" || card.risk === "high";
}

function filterCardsForStop(
  cards: RecalledStopCard[],
  activity: TurnActivity,
  mode: string,
  previouslyReviewedIds: ReadonlySet<string>,
): { remaining: RecalledStopCard[]; skipReason: string | null } {
  // 1. Drop cards already explicitly cited/acknowledged via `> OME · ...` in the assistant reply.
  const uncited = cards.filter((card) => !isCardAlreadyCited(card, activity.lastAssistantText));
  if (!uncited.length) {
    return { remaining: [], skipReason: "already-cited" };
  }

  // 2. Non-must/high cards only self-review once per session to prevent repetitive interruptions.
  const fresh = uncited.filter((card) => isHighRiskCard(card) || !previouslyReviewedIds.has(card.id));
  if (!fresh.length) {
    return { remaining: [], skipReason: "already-reviewed-in-session" };
  }

  // 3. When real turn activity evidence is available, align cards against what actually happened.
  let relevant = fresh;
  if (activity.evidenceAvailable) {
    relevant = fresh.filter((card) => {
      if (card.policy === "must") return true;
      if (!activity.hadFileEdits && isEditOnlyCard(card)) return false;
      if (!activity.hadDelegation && isDelegationCard(card)) return false;
      return true;
    });
    if (!relevant.length) {
      return { remaining: [], skipReason: "irrelevant-to-turn" };
    }

    // 4. Pure casual turn (zero tool calls, no must card) should not interrupt normal conversation.
    if (!activity.hadToolCalls && !relevant.some((card) => card.policy === "must")) {
      return { remaining: [], skipReason: "casual-turn" };
    }
  }

  // 5. Optional stricter mode: only must/high cards or turns with real file edits / delegation.
  if (mode === "high-or-active") {
    const hasHighRisk = relevant.some((card) => isHighRiskCard(card));
    const hasSubstantiveAction = activity.hadFileEdits || activity.hadDelegation;
    if (!hasHighRisk && !hasSubstantiveAction) {
      return { remaining: [], skipReason: "mode-filtered" };
    }
  }

  return { remaining: relevant, skipReason: null };
}

function policyLabel(policy: string): string {
  return policy === "must" ? "必须" : "建议";
}

function riskLabel(risk: string): string {
  if (risk === "high") return "高风险";
  if (risk === "low") return "低风险";
  return "中风险";
}

function buildStopReviewReason(cards: RecalledStopCard[]): string {
  const lines = [
    "[OME 交卷前自检（仅此 1 次）]",
    "本轮命中了以下经验卡，请在结束前快速核对是否真正落实：",
  ];
  cards.forEach((card, index) => {
    const brief = card.summary.replace(/\s+/g, " ").trim().slice(0, 100);
    lines.push(`${index + 1}. [${policyLabel(card.policy)}/${riskLabel(card.risk)}] ${card.title}`);
    if (brief) lines.push(`   要点：${brief}`);
  });
  lines.push("");
  lines.push("处理方式（二选一）：");
  lines.push("- 确有遗漏或未按要求做到：直接补改、补验证后，再给出修正后的结果。");
  lines.push("- 已全部满足（或某张卡实际不适用本轮）：严禁为了交差硬改代码或强行加话；无需重复输出上一段完整正文，只用一句话确认即可结束。");
  return lines.join("\n");
}

function stopBlockOutput(provider: string, reason: string): Record<string, unknown> {
  if (provider === "agy") return { decision: "continue", reason };
  if (provider === "omp") return { continue: true, additionalContext: reason };
  return { decision: "block", reason };
}

function logStopEvent(
  dataDir: string,
  params: {
    provider: string;
    sessionId: string | null;
    turnId: string | null;
    mode: string;
    decision: "block" | "skip";
    skipReason: string | null;
    recalledCardIds: string[];
    durationMs: number;
  },
): void {
  try {
    appendJsonl(layout(dataDir).events, {
      id: crypto.randomUUID(),
      kind: "hook-stop",
      provider: params.provider,
      sessionId: params.sessionId,
      turnId: params.turnId,
      mode: params.mode,
      decision: params.decision,
      skipReason: params.skipReason,
      recalledCardIds: params.recalledCardIds,
      durationMs: params.durationMs,
      createdAt: nowIso(),
    }, dataDir);
  } catch {
    // Logging failure must not block the host.
  }
}

export function runStopReview({
  dataDir,
  provider,
  payload,
  config,
  started,
}: {
  dataDir: string;
  provider: string;
  payload: HookPayload;
  config: Config;
  started: number;
}): Record<string, unknown> {
  const mode = config.hooks.stopReview.mode;
  const sessionId = resolveStopSessionId(provider, payload);
  const turnId = resolveStopTurnId(payload);

  const finishSkip = (skipReason: string, recalledCardIds: string[] = []) => {
    logStopEvent(dataDir, {
      provider,
      sessionId,
      turnId,
      mode,
      decision: "skip",
      skipReason,
      recalledCardIds,
      durationMs: Math.max(0, Date.now() - started),
    });
    return {};
  };

  if (provider === "agy" && (!payload.fullyIdle || payload.terminationReason !== "NO_TOOL_CALL")) {
    return finishSkip("not-idle");
  }
  if (!config.hooks.stopReview.enabled) {
    return finishSkip("disabled");
  }
  if (isStopReentry(provider, payload)) {
    return finishSkip("reentry");
  }
  if (!sessionId) {
    return finishSkip("no-session");
  }

  const store = readStopState(dataDir);
  const key = sessionKey(provider, sessionId);
  const record = store.sessions[key];
  if (!record || !record.cards.length) {
    return finishSkip("no-recalled-cards");
  }
  const allCardIds = record.cards.map((card) => card.id);
  if (record.reviewed) {
    return finishSkip("already-reviewed", allCardIds);
  }

  const activity = inspectTurnActivity(provider, payload);
  const previouslyReviewed = new Set(Array.isArray(record.reviewedCardIds) ? record.reviewedCardIds : []);
  const { remaining, skipReason } = filterCardsForStop(record.cards, activity, mode, previouslyReviewed);
  if (skipReason || !remaining.length) {
    return finishSkip(skipReason || "irrelevant-to-turn", allCardIds);
  }

  const remainingIds = remaining.map((card) => card.id);
  record.reviewed = true;
  record.reviewedCardIds = Array.from(new Set([...previouslyReviewed, ...remainingIds])).slice(-40);
  record.updatedAt = nowIso();
  try {
    writeStopState(dataDir, store);
  } catch {
    // Best-effort persistence; native reentry flag still guards against loops.
  }

  const reason = buildStopReviewReason(remaining);
  logStopEvent(dataDir, {
    provider,
    sessionId,
    turnId,
    mode,
    decision: "block",
    skipReason: null,
    recalledCardIds: remainingIds,
    durationMs: Math.max(0, Date.now() - started),
  });
  return stopBlockOutput(provider, reason);
}
