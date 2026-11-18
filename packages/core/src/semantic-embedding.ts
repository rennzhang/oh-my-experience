import crypto from "node:crypto";
import path from "node:path";
import type { CardIndexEntry } from "./cards.js";
import { matchCardEntriesDetailed, type DetailedMatchResult, type MatchOptions } from "./retrieval.js";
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

export interface SemanticRuntimeOptions {
  dataDir: string;
  config: SemanticOptions;
  timeoutMs?: number;
}

export interface SemanticRetrievalOptions extends SemanticRuntimeOptions {
  matchOptions?: Omit<MatchOptions, "semantic" | "semanticOptions">;
}

/** Check lexical admission before paying for local inference. */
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
  };
  const lexical = matchCardEntriesDetailed(cards, prompt, sparseOptions);
  if (!options.config.enabled) return lexical;
  const skipReason = lexical.matches.length ? "lexical-match"
    : lexical.diagnostics.applicableCardCount === 0 ? "no-applicable-cards"
      : (sparseOptions.limit ?? DEFAULT_RETRIEVAL_LIMIT) <= 0 ? "selection-disabled"
        : lexical.diagnostics.timedOut ? "lexical-deadline" : null;
  if (skipReason) return {
    ...lexical,
    diagnostics: { ...lexical.diagnostics, semantic: { status: "skipped", reason: skipReason } },
  };
  const semantic = await prepareSemanticRecall(cards, prompt, {
    ...options, timeoutMs: budget - (Date.now() - started),
  });
  if (semantic.status !== "ready") return {
    ...lexical,
    diagnostics: { ...lexical.diagnostics, semantic: { status: semantic.status, reason: semantic.reason } },
  };
  if (Date.now() - started >= budget) return {
    ...lexical,
    diagnostics: { ...lexical.diagnostics, semantic: { status: "unavailable", reason: "Semantic recall deadline exhausted after inference" } },
  };
  return matchCardEntriesDetailed(cards, prompt, {
    ...sparseOptions, timeoutMs: Math.max(1, budget - (Date.now() - started)),
    semantic, semanticOptions: options.config,
  });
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
