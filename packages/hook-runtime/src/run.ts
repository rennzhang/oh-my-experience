import fs from "node:fs";
import crypto from "node:crypto";
import {
  appendJsonl,
  defaultDataDir,
  hashText,
  layout,
  nowIso,
} from "../../core/src/storage.js";
import { loadConfig } from "../../core/src/config.js";
import {
  readLibraryStackCards,
  resolveLibraryStack,
} from "../../core/src/library-stack.js";
import {
  buildQueryVariants,
  buildTaskEnvelope,
  type TaskEnvelope,
} from "../../core/src/matcher.js";
import { sanitizeProjectContext } from "../../core/src/project-context.js";
import {
  matchCardEntriesDetailed,
  buildContextPlan,
  buildRecallMenuFromCandidates,
  shouldOfferRecallMenu,
  type RetrievalCandidateDiagnostic,
} from "../../core/src/retrieval.js";
import {
  baselineOptionsFromConfig,
  deliverBaseline,
  readBaselineCards,
} from "../../core/src/baseline.js";
import { HOOK_TELEMETRY_SCHEMA_VERSION } from "../../core/src/schema.js";
import {
  RETRIEVAL_ENGINE_VERSION,
  RETRIEVAL_SCORER_VERSION,
} from "../../core/src/retrieval-contract.js";
import {
  buildCardSetFingerprint,
  buildRetrievalConfigFingerprint,
  buildTelemetryFingerprint,
} from "../../core/src/stats.js";

import { recallCardEntriesDetailed } from "../../core/src/semantic-embedding.js";
import {
  commitSessionCollapsedCards,
  resolveHookDegradedNotice,
  resolveSessionCollapsedCards,
} from "../../core/src/decisions-cache.js";
import {
  isStopHookPayload,
  recordPromptRecallForStop,
  runStopReview,
} from "./stop-review.js";
const MAX_LOGGED_CANDIDATES = 8;

type HookPayload = Record<string, any>;

export async function runHook({ dataDir = defaultDataDir(), input = null, provider }: {
  dataDir?: string;
  input?: HookPayload | null;
  provider?: string;
} = {}) {
  const started = Date.now();
  let payload = input;
  let rawPrompt = "";
  let saveRawPrompt = false;
  try {
    if (!payload) payload = JSON.parse(await readStdin());
    if (isStopHookPayload(payload)) {
      const resolvedProvider = provider || normalizeHookPayload(payload || {}).provider;
      const config = loadConfig(dataDir);
      return runStopReview({
        dataDir,
        provider: resolvedProvider,
        payload: payload || {},
        config,
        started,
      });
    }
    const normalized = normalizeHookPayload(provider === "agy" ? normalizeAgyPayload(payload) : payload || {});
    if (provider) normalized.provider = provider;
    const prompt = normalized.prompt || "";
    rawPrompt = prompt;
    if (!prompt) return successOutput("");
    if (isOmeMaintenancePrompt(prompt)) return successOutput("");
    const config = loadConfig(dataDir);
    saveRawPrompt = config.privacy.saveRawPrompt;
    const stack = resolveLibraryStack(dataDir, normalized.cwd || process.cwd());
    const projectContext = stack.projectContext;
    const envelope = buildTaskEnvelope(prompt);
    const queryVariants = buildQueryVariants(prompt);
    const cards = safeReadLibraryStackCards(stack);
    const baselineCards = readBaselineCards(stack, cards);
    const baseline = deliverBaseline({
      dataDir,
      cards: baselineCards,
      options: baselineOptionsFromConfig(config.retrieval),
      sessionId: normalized.sessionId,
    });
    const retrieval = await recallCardEntriesDetailed(cards, prompt, {
      dataDir,
      config: config.retrieval.semantic,
      decisions: config.retrieval.decisions,
      timeoutMs: Math.max(1, config.retrieval.hookTimeoutMs - (Date.now() - started)),
      matchOptions: {
        limit: config.retrieval.maxCards,
        threshold: config.retrieval.minScore,
        failOpenOnTimeout: true,
        projectContext,
      },
    });
    const matches = retrieval.matches;
    const { collapsedCardKeys } = resolveSessionCollapsedCards(dataDir, normalized.sessionId, matches);
    const { additionalContext: matchedContext, renderedCardIds, renderedCardKeys } = buildContextPlan(matches, {
      maxChars: config.retrieval.additionalContextMaxChars,
      collapsedCardKeys,
    });
    commitSessionCollapsedCards(dataDir, normalized.sessionId, matches, renderedCardKeys, collapsedCardKeys);
    recordPromptRecallForStop(dataDir, {
      provider: normalized.provider,
      sessionId: normalized.sessionId,
      turnId: normalized.turnId,
      cards: matches.map((match) => ({
        id: match.card.id,
        title: match.card.title,
        policy: match.card.recallPolicy || "should",
        risk: match.card.risk || "medium",
        summary: match.card.summary,
        category: match.card.category,
        appliesTo: match.card.appliesTo,
        topics: match.card.topics,
      })),
    });
    const menuConfig = config.retrieval.menu;
    const menuOffered = menuConfig.enabled
      && shouldOfferRecallMenu(matches, config.retrieval.minScore, menuConfig.scoreMargin);
    const menu = menuOffered
      ? buildRecallMenuFromCandidates(retrieval.diagnostics.candidates, prompt, {
          maxCards: menuConfig.maxCards,
          maxChars: menuConfig.maxChars,
          renderedCardIds,
        })
      : { text: "", cardIds: [], chars: 0, available: 0 };
    const menuReason = !menuConfig.enabled
      ? "disabled"
      : !menuOffered
        ? "not-needed"
        : menu.text
          ? "low-confidence"
          : "empty";
    // Three independent budgets: matched cards, the low-confidence index, and
    // the standing baseline. None may evict another channel.
    const degradedNotice = resolveHookDegradedNotice(
      dataDir,
      normalized.sessionId,
      retrieval.diagnostics.decisions?.status,
      retrieval.diagnostics.decisions?.reason,
      {
        proxyUrl: config.retrieval.decisions.proxyUrl,
        timeoutMs: config.retrieval.decisions.timeoutMs,
        hookTimeoutMs: config.retrieval.hookTimeoutMs,
        envVar: config.retrieval.decisions.apiKeyEnv,
      },
    );
    const additionalContext = [matchedContext, menu.text, baseline.text, degradedNotice].filter(Boolean).join("\n\n");
    const selectedCards = matches.map((match) => scoredCardTelemetry(match));
    const cardSetFingerprint = buildCardSetFingerprint(cards);
    const globalCardSetFingerprint = buildCardSetFingerprint(
      cards.filter((card) => (card.libraryScope || "global") === "global"),
    );
    const configFingerprint = buildRetrievalConfigFingerprint(config.retrieval);
    const loggedCandidates = selectLoggedCandidates(retrieval.diagnostics.candidates, MAX_LOGGED_CANDIDATES);
    const event = {
      id: crypto.randomUUID(),
      kind: "hook",
      schemaVersion: HOOK_TELEMETRY_SCHEMA_VERSION,
      engineVersion: retrieval.diagnostics.engineVersion,
      scorerVersion: retrieval.diagnostics.scorerVersion,
      libraryFingerprint: buildTelemetryFingerprint({
        cardSetFingerprint,
        libraries: stack.libraries.map((library) => ({
          scope: library.scope,
          exists: library.exists,
          readable: library.readable,
        })),
      }),
      cardSetFingerprint,
      globalCardSetFingerprint,
      configFingerprint,
      provider: normalized.provider,
      event: normalized.event,
      sessionId: normalized.sessionId,
      turnId: normalized.turnId,
      promptHash: crypto.createHash("sha256").update(prompt).digest("hex"),
      ...(saveRawPrompt ? { rawPrompt: prompt } : {}),
      taskEnvelope: sanitizeEnvelope(envelope),
      projectContext: sanitizeProjectContext(projectContext),
      libraries: stack.libraries.map((library) => ({
        scope: library.scope,
        exists: library.exists,
        readable: library.readable,
        warningCount: library.warnings.length,
        warningHashes: library.warnings.map((warning) => hashText(warning)),
        warningMessages: library.warnings.map((warning) => sanitizeLibraryWarning(warning, library.dataDir)).slice(0, 3),
      })),
      queryVariants: queryVariants.map((variant) => hashText(variant)),
      candidateStage: {
        available: true,
        complete: retrieval.diagnostics.complete,
        count: retrieval.diagnostics.evaluatedCardCount,
        truncated: retrieval.diagnostics.candidateListTruncated || retrieval.diagnostics.candidates.length > loggedCandidates.length,
        unavailableReason: null,
        cards: loggedCandidates.map(candidateTelemetry),
        ...(retrieval.diagnostics.semantic ? { semantic: retrieval.diagnostics.semantic } : {}),
        ...(retrieval.diagnostics.decisions ? { decisions: retrieval.diagnostics.decisions } : {}),
      },
      selectionStage: {
        selectedCardIds: selectedCards.map((card) => card.id),
        cards: selectedCards,
      },
      matchedCards: selectedCards,
      matched: selectedCards.length > 0,
      renderedCardIds,
      rendered: renderedCardIds.length > 0,
      contextTruncated: renderedCardIds.length < selectedCards.length,
      baseline: {
        enabled: baseline.enabled,
        available: baseline.available,
        deliveredCardIds: baseline.cardIds,
        omittedCardIds: baseline.omittedCardIds,
        chars: baseline.chars,
        setFingerprint: baseline.setFingerprint,
        skipReason: baseline.skipReason,
      },
      menu: {
        enabled: menuConfig.enabled,
        offered: menuOffered,
        injected: Boolean(menu.text),
        cardIds: menu.cardIds,
        chars: menu.chars,
        available: menu.available,
        reason: menuReason,
      },
      deliveryStatus: "unknown",
      // Compatibility only: this never means the host or model consumed it.
      injected: renderedCardIds.length > 0,
      durationMs: Date.now() - started,
      budgetUsedChars: additionalContext.length,
      error: null as string | null,
      createdAt: nowIso(),
    };
    try {
      appendJsonl(layout(dataDir).hookLog, event, dataDir);
    } catch {
      // Hook must fail open if logging is unavailable.
    }
    return successOutput(additionalContext, normalized.provider, baseline.cardIds.length);
  } catch (error) {
    try {
      appendJsonl(layout(dataDir).hookLog, {
        id: crypto.randomUUID(),
        kind: "hook",
        schemaVersion: HOOK_TELEMETRY_SCHEMA_VERSION,
        engineVersion: RETRIEVAL_ENGINE_VERSION,
        scorerVersion: RETRIEVAL_SCORER_VERSION,
        libraryFingerprint: null,
        cardSetFingerprint: null,
        globalCardSetFingerprint: null,
        configFingerprint: null,
        provider: "unknown",
        event: "prompt.submit",
        sessionId: null,
        turnId: null,
        promptHash: "",
        ...(saveRawPrompt && rawPrompt ? { rawPrompt } : {}),
        taskEnvelope: {},
        projectContext: { source: "none" },
        libraries: [],
        queryVariants: [],
        candidateStage: {
          available: false,
          complete: false,
          count: null,
          truncated: false,
          unavailableReason: "hook-failed-before-candidate-telemetry",
          cards: [],
        },
        selectionStage: { selectedCardIds: [], cards: [] },
        matchedCards: [],
        matched: false,
        renderedCardIds: [],
        rendered: false,
        contextTruncated: false,
        deliveryStatus: "unknown",
        injected: false,
        durationMs: Date.now() - started,
        budgetUsedChars: 0,
        error: error instanceof Error ? error.message : String(error),
        createdAt: nowIso(),
      }, dataDir);
    } catch {
      // ignore logging errors
    }
    return successOutput("");
  }
}

function selectLoggedCandidates(
  candidates: RetrievalCandidateDiagnostic[],
  maxCount: number,
): RetrievalCandidateDiagnostic[] {
  if (candidates.length <= maxCount) return candidates;
  const selectedOrEligible = candidates.filter((c) => c.selected || c.eligible);
  const picked = [...selectedOrEligible.slice(0, maxCount)];
  if (picked.length < maxCount) {
    const seen = new Set(picked);
    for (const c of candidates) {
      if (seen.has(c)) continue;
      picked.push(c);
      seen.add(c);
      if (picked.length >= maxCount) break;
    }
  }
  return picked;
}

function candidateTelemetry(candidate: RetrievalCandidateDiagnostic) {
  return {
    id: candidate.id,
    libraryScope: candidate.libraryScope,
    score: candidate.score,
    rawScore: candidate.rawScore,
    rankScore: candidate.rankScore,
    postSelectionScore: candidate.postSelectionScore,
    priorityScore: candidate.priorityScore,
    evidenceFamilies: candidate.evidenceFamilies,
    strongAnchor: candidate.strongAnchor,
    eligible: candidate.eligible,
    selected: candidate.selected,
    rejectionReason: candidate.rejectionReason,
    // Keep detailed token reasons only for admitted/selected cards to avoid ~15 KB/turn candidate bloat.
    reasons: candidate.selected || candidate.eligible ? candidate.reasons : [],
  };
}

function scoredCardTelemetry(match: ReturnType<typeof matchCardEntriesDetailed>["matches"][number]) {
  return {
    id: match.card.id,
    libraryScope: match.card.libraryScope || "global",
    score: match.score,
    rawScore: match.rawScore,
    rankScore: match.rankScore,
    postSelectionScore: match.postSelectionScore,
    priorityScore: match.priorityScore,
    evidenceFamilies: match.evidenceFamilies,
    strongAnchor: match.strongAnchor,
    eligible: true,
    selected: true,
    rejectionReason: null,
    reasons: match.reasons,
  };
}

function sanitizeLibraryWarning(warning: string, dataDir: string): string {
  return warning.replaceAll(dataDir, "$OME_LIBRARY").slice(0, 300);
}

function safeReadLibraryStackCards(stack: ReturnType<typeof resolveLibraryStack>) {
  try {
    return readLibraryStackCards(stack);
  } catch {
    return readLibraryStackCards({
      ...stack,
      libraries: stack.libraries.filter((library) => library.scope === "global"),
      warnings: stack.warnings,
    });
  }
}

function isOmeMaintenancePrompt(prompt: string): boolean {
  const command = /^(?:(?:please|请|帮我)\s*)?(?:(?:run|execute|运行|执行)\s*)?[`$>\s]*(?:(?:npx\s+)?(?:ome|oh-my-experience)\s+(?:init|uninstall|source|doctor|config|experience|hook|project|reflect)|retrospective\s+run)\b/i;
  return prompt.split(/\r?\n/).some((line) => command.test(line.trim()));
}

export function normalizeHookPayload(payload: HookPayload = {}) {
  const eventName = payload.hook_event_name || payload.hookEventName || payload.event || "UserPromptSubmit";
  const provider = payload.provider || inferProvider(payload);
  return {
    provider,
    event: eventName === "Stop" ? "agent.stop" : "prompt.submit",
    prompt: payload.prompt || payload.userPrompt || payload.input || payload.user_prompt || "",
    sessionId: payload.session_id || payload.sessionId || payload.conversation_id || payload.session?.id || null,
    turnId: payload.turn_id || payload.turnId || payload.generation_id || payload.turn?.id || null,
    cwd: payload.cwd || payload.working_directory || firstWorkspaceRoot(payload) || null,
  };
}

function normalizeAgyPayload(payload: HookPayload | null) {
  const message = payload?.lastUserInput;
  const transcript = payload?.transcriptPath;
  if (payload?.hookEventName !== "PreInvocation" || (payload.invocationNum ?? 0) !== 0 || typeof message !== "string") return {};
  const segments = typeof transcript === "string" ? transcript.split(/[\\/]/) : [];
  if (!segments.includes("antigravity-cli") && !segments.includes("antigravity-acp")) return {};
  return {
    provider: "agy",
    prompt: message,
    session_id: typeof payload.conversationId === "string" ? payload.conversationId : hashText(transcript),
    cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
  };
}

function sanitizeEnvelope(envelope: TaskEnvelope) {
  return {
    summaryHash: hashText(envelope.summary || ""),
    taskTypes: envelope.taskTypes || [],
    files: (envelope.files || []).map((file) => hashText(file)),
    commands: (envelope.commands || []).map((command) => hashText(command)),
    risks: (envelope.risks || []).map((risk) => hashText(risk)),
    surfaces: (envelope.surfaces || []).map((surface) => hashText(surface)),
    keywords: (envelope.keywords || []).map((keyword) => hashText(keyword)),
    length: envelope.length || 0,
  };
}

function successOutput(additionalContext: string, provider?: string, baselineCardCount = 0) {
  if (!additionalContext) return {};
  if (provider === "agy") return { injectSteps: [{ systemMessage: { systemMessage: additionalContext } }] };
  return {
    ...(baselineCardCount > 0 && provider === "omp" ? { omeBaselineCardCount: baselineCardCount } : {}),
    ...(baselineCardCount > 0 && provider === "codex" ? { systemMessage: `OME · 已注入 ${baselineCardCount} 张基线卡` } : {}),
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext,
    },
  };
}

function inferProvider(payload: HookPayload): string {
  if (payload.cursor_version || Array.isArray(payload.workspace_roots) || payload.hook_event_name === "beforeSubmitPrompt" || payload.hookEventName === "beforeSubmitPrompt") {
    return "cursor";
  }
  if (payload.transcript_path || payload.hook_event_name === "UserPromptSubmit" || payload.hookEventName === "UserPromptSubmit") {
    return "claude";
  }
  if (payload.session_id || payload.turn_id) return "codex";
  return "unknown";
}

function firstWorkspaceRoot(payload: HookPayload): string | null {
  const roots = payload.workspace_roots || payload.workspaceRoots;
  if (!Array.isArray(roots)) return null;
  const match = roots.find((root) => typeof root === "string" && root.trim());
  return typeof match === "string" ? match : null;
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data || "{}"));
    process.stdin.on("error", reject);
  });
}
