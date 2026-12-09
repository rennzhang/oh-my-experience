import crypto from "node:crypto";
import path from "node:path";
import type { CardIndexEntry } from "./cards.js";
import { matchCardEntriesDetailed, selectDecisionEligibleCards, type DetailedMatchResult, type MatchOptions } from "./retrieval.js";
import { runSemanticWorker } from "./semantic-service.js";
import { DEFAULT_RETRIEVAL_LIMIT } from "./retrieval-contract.js";
import {
  SEMANTIC_EMBEDDING_ID,
  SEMANTIC_MODEL_ID,
  semanticModelDirectory,
} from "./semantic-model.js";
import {
  semanticCardIdentity,
  type SemanticEvidence,
  type SemanticOptions,
  type SemanticRecall,
} from "./semantic-types.js";
import {
  closeDecisionsDispatcher,
  createDecisionsDispatcher,
  isTrivialDecisionPrompt,
  prepareDecisionsClauseFocus,
  prepareDecisionsRecall,
  type DecisionsFetchLike,
} from "./decisions-recall.js";
import {
  buildDecisionsCacheKey,
  readDecisionsCacheEntry,
  writeDecisionsCacheEntry,
} from "./decisions-cache.js";
import type { DecisionsClauseFocus, DecisionsClauseFocusStatus, DecisionsOptions, DecisionsRecall } from "./decisions-types.js";

export interface SemanticRuntimeOptions {
  dataDir: string;
  config: SemanticOptions;
  timeoutMs?: number;
}

export interface SemanticRetrievalOptions extends SemanticRuntimeOptions {
  matchOptions?: Omit<MatchOptions, "semantic" | "semanticOptions" | "decisions" | "decisionsOptions">;
  decisions?: DecisionsOptions;
  decisionsDataDir?: string;
  decisionsFetchImpl?: DecisionsFetchLike;
  decisionsCache?: boolean;
  decisionsCacheTtlMs?: number;
}

function attachDecisionsDiagnostic(
  result: DetailedMatchResult,
  decisions: Pick<DecisionsRecall, "status" | "reason" | "mode" | "model" | "latencyMs" | "inputTokenCount" | "clauseFocus">,
): DetailedMatchResult {
  if (decisions.status === "disabled") return result;
  return {
    ...result,
    diagnostics: {
      ...result.diagnostics,
      decisions: {
        status: decisions.status,
        reason: decisions.reason,
        mode: decisions.mode,
        model: decisions.model,
        ...(decisions.latencyMs !== undefined ? { latencyMs: decisions.latencyMs } : {}),
        ...(decisions.inputTokenCount !== undefined ? { inputTokenCount: decisions.inputTokenCount } : {}),
        ...(decisions.clauseFocus ? { clauseFocus: decisions.clauseFocus } : {}),
      },
    },
  };
}

async function finalizeDecisionsMatches(
  cards: CardIndexEntry[],
  prompt: string,
  sparseOptions: MatchOptions,
  decisionsConfig: DecisionsOptions,
  decisionsRecall: DecisionsRecall,
  started: number,
  budget: number,
  decisionsDataDir: string,
  fetchImpl: DecisionsFetchLike | undefined,
  dispatcher: ReturnType<typeof createDecisionsDispatcher>,
  cachedFocus?: {
    focusByCard?: ReadonlyMap<string, DecisionsClauseFocus[]>;
    clauseFocus?: DecisionsClauseFocusStatus;
  },
): Promise<{
  result: DetailedMatchResult;
  focusByCard?: ReadonlyMap<string, DecisionsClauseFocus[]>;
  focusStatus?: DecisionsClauseFocusStatus;
}> {
  const preliminary = matchCardEntriesDetailed(cards, prompt, {
    ...sparseOptions,
    timeoutMs: Math.max(1, budget - (Date.now() - started)),
    decisions: decisionsRecall,
    decisionsOptions: decisionsConfig,
  });
  if (!preliminary.matches.length || !decisionsConfig.clauseFocus) {
    return { result: preliminary };
  }
  const focus = cachedFocus?.clauseFocus
    ? {
        status: {
          ...cachedFocus.clauseFocus,
          ...(cachedFocus.clauseFocus.latencyMs !== undefined ? { latencyMs: 0 } : {}),
        },
        focusByCard: cachedFocus.focusByCard || new Map<string, DecisionsClauseFocus[]>(),
      }
    : await prepareDecisionsClauseFocus(
        preliminary.matches.map((match) => match.card),
        prompt,
        {
          dataDir: decisionsDataDir,
          config: decisionsConfig,
          timeoutMs: Math.max(1, budget - (Date.now() - started)),
          fetchImpl,
          dispatcher,
        },
      );
  const enrichedMatches = preliminary.matches.map((match) => {
    const clauses = focus.focusByCard.get(semanticCardIdentity(match.card));
    return clauses?.length ? { ...match, focusClauses: clauses } : match;
  });
  return {
    focusByCard: focus.focusByCard,
    focusStatus: focus.status,
    result: {
      matches: enrichedMatches,
      diagnostics: {
        ...preliminary.diagnostics,
        decisions: {
          ...(preliminary.diagnostics.decisions || {
            status: decisionsRecall.status,
            reason: decisionsRecall.reason,
            mode: decisionsRecall.mode,
            model: decisionsRecall.model,
          }),
          clauseFocus: focus.status,
        },
      },
    },
  };
}

async function runDecisionsRecallPhase(params: {
  cards: CardIndexEntry[];
  eligibleCards: CardIndexEntry[];
  prompt: string;
  sparseOptions: MatchOptions;
  decisionsConfig: DecisionsOptions;
  started: number;
  budget: number;
  decisionsDataDir: string;
  fetchImpl: DecisionsFetchLike | undefined;
  dispatcher: ReturnType<typeof createDecisionsDispatcher>;
  useCache: boolean;
  cacheTtlMs?: number;
}): Promise<{ result?: DetailedMatchResult; degraded?: DecisionsRecall }> {
  const {
    cards, eligibleCards, prompt, sparseOptions, decisionsConfig,
    started, budget, decisionsDataDir, fetchImpl, dispatcher, useCache, cacheTtlMs,
  } = params;

  if (isTrivialDecisionPrompt(prompt)) {
    return {
      degraded: {
        status: "skipped",
        reason: "trivial-prompt",
        mode: decisionsConfig.mode,
        model: decisionsConfig.model,
        scores: new Map(),
      },
    };
  }

  const cacheKey = useCache ? buildDecisionsCacheKey(eligibleCards, prompt, decisionsConfig) : null;
  if (cacheKey) {
    const cached = readDecisionsCacheEntry(decisionsDataDir, cacheKey, { ttlMs: cacheTtlMs });
    if (cached) {
      const cachedRecall: DecisionsRecall = {
        status: "ready",
        reason: "cache-hit",
        mode: decisionsConfig.mode,
        model: decisionsConfig.model,
        latencyMs: 0,
        ...(cached.inputTokenCount !== undefined ? { inputTokenCount: cached.inputTokenCount } : {}),
        scores: cached.scores,
        ...(cached.clauseFocus ? { clauseFocus: cached.clauseFocus } : {}),
      };
      const finalized = await finalizeDecisionsMatches(
        cards, prompt, sparseOptions, decisionsConfig, cachedRecall,
        started, budget, decisionsDataDir, fetchImpl, dispatcher,
        { focusByCard: cached.focusByCard, clauseFocus: cached.clauseFocus },
      );
      return { result: finalized.result };
    }
  }

  const decisionsRecall = await prepareDecisionsRecall(eligibleCards, prompt, {
    dataDir: decisionsDataDir,
    config: decisionsConfig,
    timeoutMs: Math.max(1, budget - (Date.now() - started)),
    fetchImpl,
    dispatcher,
  });
  if (decisionsRecall.status !== "ready") {
    return { degraded: decisionsRecall };
  }

  const finalized = await finalizeDecisionsMatches(
    cards, prompt, sparseOptions, decisionsConfig, decisionsRecall,
    started, budget, decisionsDataDir, fetchImpl, dispatcher,
  );
  if (cacheKey && finalized.focusStatus?.status !== "degraded") {
    writeDecisionsCacheEntry(decisionsDataDir, cacheKey, {
      scores: decisionsRecall.scores,
      inputTokenCount: decisionsRecall.inputTokenCount,
      focusByCard: finalized.focusByCard,
      clauseFocus: finalized.focusStatus,
    }, { ttlMs: cacheTtlMs });
  }
  return { result: finalized.result };
}

/**
 * Unified prompt-time recall coordinator.
 * Supports local lexical + optional local ONNX semantic + optional Gemini Decisions
 * with switchable mode, fine-grained rule clause focus, and automatic fail-open degradation.
 */
export async function recallCardEntriesDetailed(
  cards: CardIndexEntry[],
  prompt: string,
  options: SemanticRetrievalOptions,
): Promise<DetailedMatchResult> {
  const started = Date.now();
  const budget = options.timeoutMs ?? options.matchOptions?.timeoutMs ?? 5000;
  const sparseOptions: MatchOptions = {
    ...options.matchOptions, timeoutMs: budget,
    semantic: undefined, semanticOptions: undefined,
    decisions: undefined, decisionsOptions: undefined,
  };
  const lexical = matchCardEntriesDetailed(cards, prompt, sparseOptions);
  const decisionsConfig = options.decisions;
  const decisionsEnabled = Boolean(decisionsConfig?.enabled);
  const decisionsDataDir = options.decisionsDataDir || options.dataDir;
  const useDecisionsCache = options.decisionsCache ?? !options.decisionsFetchImpl;
  const limitDisabled = (sparseOptions.limit ?? DEFAULT_RETRIEVAL_LIMIT) <= 0;
  const dispatcher = decisionsEnabled && !options.decisionsFetchImpl
    ? createDecisionsDispatcher(decisionsConfig!.proxyUrl)
    : undefined;

  try {
    let degradedDecisions: DecisionsRecall | null = null;
    if (decisionsEnabled && decisionsConfig!.mode === "recall") {
      if (lexical.diagnostics.applicableCardCount === 0 || limitDisabled || lexical.diagnostics.timedOut) {
        degradedDecisions = {
          status: "skipped",
          reason: lexical.diagnostics.applicableCardCount === 0
            ? "no-applicable-cards"
            : limitDisabled ? "selection-disabled" : "lexical-deadline",
          mode: decisionsConfig!.mode,
          model: decisionsConfig!.model,
          scores: new Map(),
        };
      } else {
        const eligibleCards = selectDecisionEligibleCards(cards, prompt, sparseOptions);
        if (!eligibleCards.length) {
          degradedDecisions = {
            status: "skipped",
            reason: "no-gate-eligible-cards",
            mode: decisionsConfig!.mode,
            model: decisionsConfig!.model,
            scores: new Map(),
          };
        } else {
          const outcome = await runDecisionsRecallPhase({
            cards,
            eligibleCards,
            prompt,
            sparseOptions,
            decisionsConfig: decisionsConfig!,
            started,
            budget,
            decisionsDataDir,
            fetchImpl: options.decisionsFetchImpl,
            dispatcher,
            useCache: useDecisionsCache,
            cacheTtlMs: options.decisionsCacheTtlMs,
          });
          if (outcome.result) return outcome.result;
          degradedDecisions = outcome.degraded || null;
        }
      }
    }

    let localResult = lexical;
    if (options.config.enabled) {
      const skipReason = lexical.matches.length ? "lexical-match"
        : lexical.diagnostics.applicableCardCount === 0 ? "no-applicable-cards"
          : limitDisabled ? "selection-disabled"
            : lexical.diagnostics.timedOut ? "lexical-deadline" : null;
      if (skipReason) {
        localResult = {
          ...lexical,
          diagnostics: { ...lexical.diagnostics, semantic: { status: "skipped", reason: skipReason } },
        };
      } else {
        const semantic = await prepareSemanticRecall(cards, prompt, {
          ...options, timeoutMs: budget - (Date.now() - started),
        });
        if (semantic.status !== "ready") {
          localResult = {
            ...lexical,
            diagnostics: { ...lexical.diagnostics, semantic: { status: semantic.status, reason: semantic.reason } },
          };
        } else if (Date.now() - started >= budget) {
          localResult = {
            ...lexical,
            diagnostics: { ...lexical.diagnostics, semantic: { status: "unavailable", reason: "Semantic recall deadline exhausted after inference" } },
          };
        } else {
          localResult = matchCardEntriesDetailed(cards, prompt, {
            ...sparseOptions, timeoutMs: Math.max(1, budget - (Date.now() - started)),
            semantic, semanticOptions: options.config,
          });
        }
      }
    }

    if (decisionsEnabled && decisionsConfig!.mode === "fallback") {
      if (localResult.matches.length) {
        return attachDecisionsDiagnostic(localResult, {
          status: "skipped",
          reason: "local-match",
          mode: decisionsConfig!.mode,
          model: decisionsConfig!.model,
        });
      }
      const eligibleCards = selectDecisionEligibleCards(cards, prompt, sparseOptions);
      if (!eligibleCards.length || limitDisabled) {
        return attachDecisionsDiagnostic(localResult, {
          status: "skipped",
          reason: limitDisabled ? "selection-disabled" : "no-gate-eligible-cards",
          mode: decisionsConfig!.mode,
          model: decisionsConfig!.model,
        });
      }
      const outcome = await runDecisionsRecallPhase({
        cards,
        eligibleCards,
        prompt,
        sparseOptions,
        decisionsConfig: decisionsConfig!,
        started,
        budget,
        decisionsDataDir,
        fetchImpl: options.decisionsFetchImpl,
        dispatcher,
        useCache: useDecisionsCache,
        cacheTtlMs: options.decisionsCacheTtlMs,
      });
      if (outcome.result) return outcome.result;
      return attachDecisionsDiagnostic(localResult, outcome.degraded!);
    }

    return degradedDecisions ? attachDecisionsDiagnostic(localResult, degradedDecisions) : localResult;
  } finally {
    await closeDecisionsDispatcher(dispatcher);
  }
}

export interface SemanticIndexResult {
  status: "ready" | "unavailable";
  reason: string | null;
  modelId: string;
  modelDir: string;
  cardCount: number;
  textCount: number;
  cacheHits: number;
  embeddedTexts: number;
  cacheDir: string;
}

export interface SemanticWorkerCard {
  identity: string;
  positiveText: string;
  negativeTexts: string[];
}

export interface SemanticWorkerRequest {
  mode: "recall" | "index";
  dataDir: string;
  modelDir: string | null;
  cards: SemanticWorkerCard[];
  prompt?: string;
}

export interface SemanticWorkerResponse {
  type: "semantic-result";
  status: "ready" | "unavailable";
  reason: string | null;
  scores: Array<[string, SemanticEvidence]>;
  textCount: number;
  cacheHits: number;
  embeddedTexts: number;
}

export function semanticCacheDirectory(dataDir: string): string {
  const identityHash = crypto.createHash("sha256").update(SEMANTIC_EMBEDDING_ID).digest("hex");
  return path.join(path.resolve(dataDir), "cache", "semantic", identityHash);
}

/** Embeds only title, summary and exclusions; prompts remain in memory. */
export async function prepareSemanticRecall(
  cards: readonly CardIndexEntry[],
  prompt: string,
  options: SemanticRuntimeOptions,
): Promise<SemanticRecall> {
  if (!options.config.enabled) return { status: "disabled", reason: null, scores: new Map() };
  const response = await runSemanticWorker({
    mode: "recall",
    dataDir: path.resolve(options.dataDir),
    modelDir: options.config.modelDir,
    cards: semanticCards(cards),
    prompt,
  }, options.timeoutMs ?? 5000);
  return { status: response.status, reason: response.reason, scores: new Map(response.scores) };
}

/** An explicit prewarm is allowed while automatic semantic recall is disabled. */
export async function indexSemanticCards(
  cards: readonly CardIndexEntry[],
  options: SemanticRuntimeOptions,
): Promise<SemanticIndexResult> {
  const candidates = semanticCards(cards);
  const response = await runSemanticWorker({
    mode: "index",
    dataDir: path.resolve(options.dataDir),
    modelDir: options.config.modelDir,
    cards: candidates,
  }, options.timeoutMs ?? 120000);
  return {
    status: response.status,
    reason: response.reason,
    modelId: SEMANTIC_MODEL_ID,
    modelDir: semanticModelDirectory(options.dataDir, options.config.modelDir),
    cardCount: candidates.length,
    textCount: response.textCount,
    cacheHits: response.cacheHits,
    embeddedTexts: response.embeddedTexts,
    cacheDir: semanticCacheDirectory(options.dataDir),
  };
}

function semanticCards(cards: readonly CardIndexEntry[]): SemanticWorkerCard[] {
  return cards
    .filter((card) => card.status === "active" && card.recallPolicy !== "off" && !card.baseline)
    .map((card) => ({
      identity: semanticCardIdentity(card),
      positiveText: `${card.title}\n${card.summary}`,
      negativeTexts: (card.negativeTriggers || []).filter((text) => text.trim().length > 0),
    }));
}
