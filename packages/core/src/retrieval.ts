import path from "node:path";
import { buildCardIndex, type CardIndexEntry } from "./cards.js";
import type { ExperienceLibrary } from "./library-stack.js";
import { buildQueryPlan, buildTaskEnvelope, normalize, tokenize } from "./matcher.js";
import { projectFamilyKey, projectKeyAliases } from "./project-context.js";
import { buildScoringCorpus, scoreDocument, type MatchReason, type ScoredCard } from "./retrieval-scoring.js";
import {
  DEFAULT_ADDITIONAL_CONTEXT_MAX_CHARS,
  DEFAULT_DIAGNOSTIC_CANDIDATE_LIMIT,
  DEFAULT_RETRIEVAL_LIMIT,
  DEFAULT_RETRIEVAL_THRESHOLD,
  HYBRID_RETRIEVAL_ENGINE_VERSION,
  HYBRID_RETRIEVAL_SCORER_VERSION,
  RETRIEVAL_ENGINE_VERSION,
  RETRIEVAL_SCORER_VERSION,
} from "./retrieval-contract.js";
import { getSignalDefinition, isKnownSignalId } from "./signal-registry.js";
import type { ProjectContext } from "./schema.js";
import { cardSimilarity, type SimilarCardHint } from "./similarity.js";
import { addDistinctSemanticCandidate } from "./semantic-admission.js";
import { SEMANTIC_DEFAULTS, type SemanticOptions, type SemanticRecall } from "./semantic-types.js";

export interface MatchResult {
  card: CardIndexEntry;
  score: number;
  rawScore: number;
  rankScore: number;
  priorityScore: number;
  postSelectionScore: number;
  evidenceFamilies: string[];
  strongAnchor: boolean;
  reasons: MatchReason[];
  similarCards?: SimilarCardHint[];
  envelope: ReturnType<typeof buildTaskEnvelope>;
  queryVariants: string[];
  durationMs: number;
}

export interface RetrievalCandidateDiagnostic {
  id: string;
  title: string;
  summary: string;
  category: string;
  appliesTo: string[];
  libraryScope: "global" | "project";
  score: number;
  rawScore: number;
  rankScore: number;
  postSelectionScore: number;
  priorityScore: number;
  evidenceFamilies: string[];
  strongAnchor: boolean;
  eligible: boolean;
  selected: boolean;
  rejectionReason: string | null;
  reasons: MatchReason[];
}

export interface RetrievalDiagnostics {
  engineVersion: string;
  scorerVersion: string;
  threshold: number;
  limit: number;
  inputCardCount: number;
  applicableCardCount: number;
  baselineExcludedCardIds: string[];
  evaluatedCardCount: number;
  timedOut: boolean;
  complete: boolean;
  candidateListTruncated: boolean;
  abstained: boolean;
  abstainReason: string | null;
  selectedCardIds: string[];
  candidates: RetrievalCandidateDiagnostic[];
  semantic?: Pick<SemanticRecall, "status" | "reason">;
}

export interface DetailedMatchResult {
  matches: MatchResult[];
  diagnostics: RetrievalDiagnostics;
}

export interface MatchOptions {
  limit?: number;
  threshold?: number;
  timeoutMs?: number;
  failOpenOnTimeout?: boolean;
  projectContext?: ProjectContext | null;
  additionalContextMaxChars?: number;
  semantic?: SemanticRecall;
  semanticOptions?: SemanticOptions;
}

export interface ExplainMetadata {
  libraries?: ExperienceLibrary[];
  warnings?: string[];
}

interface ContextOptions {
  maxChars?: number;
}

interface ContextCopy {
  heading: string;
  finalReport: string;
  summary: string;
  scope: string;
  useWhen: string;
  ignoreWhen: string;
  why: string;
  fullCard: string;
  finalLink: string;
  similar: string;
  noSummary: string;
  defaultUse: string;
  defaultIgnore: string;
}

export function matchCards(dataDir: string, prompt: string, options: MatchOptions = {}): MatchResult[] {
  return matchCardsDetailed(dataDir, prompt, options).matches;
}

export function matchCardsDetailed(dataDir: string, prompt: string, options: MatchOptions = {}): DetailedMatchResult {
  const index = buildCardIndex(dataDir);
  return matchCardEntriesDetailed(
    (index.experiences || []).map((card) => ({ ...card, libraryScope: card.libraryScope || "global" })),
    prompt,
    options,
  );
}

export function matchCardEntries(cardsInput: CardIndexEntry[], prompt: string, options: MatchOptions = {}): MatchResult[] {
  return matchCardEntriesDetailed(cardsInput, prompt, options).matches;
}

export function matchCardEntriesDetailed(
  cardsInput: CardIndexEntry[],
  prompt: string,
  options: MatchOptions = {},
): DetailedMatchResult {
  const started = Date.now();
  const threshold = options.threshold ?? DEFAULT_RETRIEVAL_THRESHOLD;
  const usesSemantic = options.semanticOptions?.enabled && options.semantic?.status === "ready";
  const limit = options.limit ?? DEFAULT_RETRIEVAL_LIMIT;
  const envelope = buildTaskEnvelope(prompt);
  const plan = buildQueryPlan(envelope);
  const baselineCards = cardsInput.filter((card) => card.baseline && card.status === "active" && card.recallPolicy !== "off");
  const cards = cardsInput.filter((card) =>
    card.status === "active"
    && card.recallPolicy !== "off"
    && !card.baseline
    && isApplicable(card, options.projectContext || null)
  );
  const corpus = buildScoringCorpus(cards);
  const evaluated: ScoredCard[] = [];
  let timedOut = false;
  for (const doc of corpus) {
    if (options.timeoutMs && Date.now() - started > options.timeoutMs) {
      timedOut = true;
      break;
    }
    evaluated.push(scoreDocument(doc, plan, corpus.length));
  }
  const lexicalAdmitted = evaluated.map((result) => applyAdmissionContract(result, threshold));
  const semanticCandidates = usesSemantic && !timedOut && !lexicalAdmitted.some(candidate => candidate.eligible)
    ? addDistinctSemanticCandidate(evaluated, options.semantic!, options.semanticOptions || SEMANTIC_DEFAULTS, envelope.intentModes)
    : evaluated;
  const admitted = semanticCandidates === evaluated
    ? lexicalAdmitted
    : semanticCandidates.map((result) => applyAdmissionContract(result, threshold));
  const ranked = applyReciprocalRankFusion(admitted.filter((result) => result.eligible));
  const collapsed = collapseSimilar(ranked.sort(compareMatchScore));
  const diversified = diversify(collapsed.results);
  const selection = timedOut && options.failOpenOnTimeout
    ? {
        selected: [],
        rejected: diversified.results.map((result) => withSelectionRejection(result, "post-selection:timeout-fail-open")),
      }
    : dynamicSelection(diversified.results, limit, threshold, diversified.penalizedKeys);
  const selected = selection.selected;
  const matches = selected.map((match) => ({
    ...match,
    envelope,
    queryVariants: plan.queryVariants.map((variant) => variant.text),
    durationMs: Date.now() - started,
  }));
  const selectedKeys = new Set(matches.map((match) => candidateIdentity(match.card)));
  const candidateStates = mergeCandidateStates(
    admitted,
    ranked,
    collapsed.rejected,
    diversified.results,
    selection.rejected,
    selected,
  );
  const candidateRows = [...admitted]
    .map((candidate) => candidateStates.get(candidateIdentity(candidate.card)) || candidate)
    .sort(compareDiagnosticCandidate)
    .slice(0, DEFAULT_DIAGNOSTIC_CANDIDATE_LIMIT)
    .map((candidate) => candidateDiagnostic(candidate, selectedKeys.has(candidateIdentity(candidate.card))));
  const abstainReason = matches.length
    ? null
    : timedOut && options.failOpenOnTimeout
      ? "timeout-fail-open"
      : admitted.some((candidate) => candidate.eligible)
        ? limit <= 0 ? "selection-limit" : "selection-confidence-gap"
        : "no-candidate-passed-evidence-contract";
  return {
    matches,
    diagnostics: {
      engineVersion: usesSemantic ? HYBRID_RETRIEVAL_ENGINE_VERSION : RETRIEVAL_ENGINE_VERSION,
      scorerVersion: usesSemantic ? HYBRID_RETRIEVAL_SCORER_VERSION : RETRIEVAL_SCORER_VERSION,
      threshold,
      limit,
      inputCardCount: cardsInput.length,
      applicableCardCount: cards.length,
      baselineExcludedCardIds: baselineCards.map((card) => card.id),
      evaluatedCardCount: evaluated.length,
      timedOut,
      complete: !timedOut && evaluated.length === cards.length,
      candidateListTruncated: admitted.length > candidateRows.length,
      abstained: matches.length === 0,
      abstainReason,
      selectedCardIds: matches.map((match) => match.card.id),
      candidates: candidateRows,
      ...(options.semantic && options.semantic.status !== "disabled" ? {
        semantic: { status: options.semantic.status, reason: options.semantic.reason },
      } : {}),
    },
  };
}

export function explainMatch(dataDir: string, prompt: string, options: MatchOptions = {}) {
  const index = buildCardIndex(dataDir);
  const cards = (index.experiences || []).map((card) => ({ ...card, libraryScope: card.libraryScope || "global" as const }));
  const detailed = matchCardEntriesDetailed(cards, prompt, options);
  return explainMatchedCards(prompt, detailed, options, {
    libraries: [{
      scope: "global",
      dataDir,
      projectRoot: null,
      exists: true,
      readable: true,
      warnings: [],
    }],
    warnings: [],
  }, cards);
}

export function explainMatchFromCards(cards: CardIndexEntry[], prompt: string, options: MatchOptions = {}, metadata: ExplainMetadata = {}) {
  const detailed = matchCardEntriesDetailed(cards, prompt, options);
  return explainMatchedCards(prompt, detailed, options, metadata, cards);
}

export function explainMatchedCards(prompt: string, detailed: DetailedMatchResult, options: MatchOptions, metadata: ExplainMetadata, cards: CardIndexEntry[]) {
  const { matches, diagnostics } = detailed;
  return {
    ok: true,
    threshold: diagnostics.threshold,
    limit: diagnostics.limit,
    diagnostics,
    projectContext: options.projectContext || null,
    libraries: (metadata.libraries || []).map((library) => ({
      scope: library.scope,
      exists: library.exists,
      readable: library.readable,
      projectRoot: library.projectRoot,
      dataDir: library.dataDir,
      warnings: library.warnings,
    })),
    warnings: metadata.warnings || [],
    filteredByApplicability: filteredByApplicability(cards, options.projectContext || null),
    envelope: matches[0]?.envelope ?? buildTaskEnvelope(prompt),
    queryVariants: matches[0]?.queryVariants ?? buildQueryPlan(buildTaskEnvelope(prompt)).queryVariants.map((variant) => variant.text),
    matches: matches.map((match, index) => ({
      rank: index + 1,
      id: match.card.id,
      title: match.card.title,
      card: match.card,
      score: match.score,
      rawScore: match.rawScore,
      rankScore: match.rankScore,
      postSelectionScore: match.postSelectionScore,
      evidenceFamilies: match.evidenceFamilies,
      strongAnchor: match.strongAnchor,
      recallPolicy: match.card.recallPolicy,
      risk: match.card.risk,
      confidence: match.card.confidence,
      reasons: match.reasons,
      summary: match.card.summary,
      similarCards: match.similarCards || [],
    })),
    additionalContext: renderAdditionalContext(matches, {
      maxChars: options.additionalContextMaxChars,
    }),
  };
}

export interface RecallMenuOptions {
  maxCards: number;
  maxChars: number;
  threshold?: number;
  projectContext?: ProjectContext | null;
}

export interface RecallMenuResult {
  text: string;
  cardIds: string[];
  chars: number;
  available: number;
}

interface RecallMenuEntry {
  id: string;
  title: string;
  summary: string;
  domain: string;
  ops: string[];
}

// The menu is a model-facing fallback, not another admission gate: it appears
// only when matching is weak, and the model decides whether anything applies.
export function shouldOfferRecallMenu(matches: MatchResult[], threshold: number, scoreMargin: number): boolean {
  if (!matches.length) return true;
  const topScore = Math.max(...matches.map((match) => match.score));
  return topScore < threshold + Math.max(0, scoreMargin);
}

// The fallback menu is relevance-filtered, not a zero-signal dump. A card
// enters only when it is a weak hit, shares the query domain, or matches the
// operation phase; character budget can shorten a description but never
// replaces relevance as the selection rule.
const MENU_SOFT_REJECTION = /^(below-threshold|insufficient-independent-evidence|post-selection:)/;
const INTENT_PHASES: Record<string, string[]> = {
  execute: ["edit"],
  review: ["inspect", "verify"],
  debug: ["inspect", "edit"],
  plan: ["inspect"],
  operate: ["deliver"],
  discuss: ["communicate"],
  explain: ["communicate"],
};

interface RecallMenuContext {
  intentModes: string[];
  queryText: string;
  queryTokens: Set<string>;
}

interface RecallMenuMatch {
  entry: RecallMenuEntry;
  rank: number;
}

function recallMenuContext(prompt: string): RecallMenuContext {
  const envelope = buildTaskEnvelope(prompt);
  const plan = buildQueryPlan(envelope);
  return {
    intentModes: envelope.intentModes || [],
    queryText: normalize(plan.queryVariants.map((variant) => variant.text).join(" ")),
    queryTokens: new Set(plan.tokens.keys()),
  };
}

function menuDomainHit(category: string, context: RecallMenuContext): boolean {
  const normalized = normalize(category);
  if (!normalized || normalized === "未分类") return false;
  if (context.queryText.includes(normalized)) return true;
  return tokenize(normalized)
    .filter((token) => token.length >= 2)
    .some((token) => context.queryTokens.has(token));
}

function menuMatch(
  candidate: RetrievalCandidateDiagnostic,
  context: RecallMenuContext,
  phases: Set<string>,
): RecallMenuMatch | null {
  // A hard recall gate (negative trigger, blocked signal, intent mismatch)
  // must never be re-introduced by the fallback index.
  if (!candidate.eligible && candidate.rejectionReason && !MENU_SOFT_REJECTION.test(candidate.rejectionReason)) {
    return null;
  }
  const phaseHits = (candidate.appliesTo || []).filter((phase) => phases.has(phase));
  const domainHit = menuDomainHit(candidate.category || "", context);
  const lexicalHit = candidate.score > 0;
  if (!candidate.eligible && !phaseHits.length && !domainHit && !lexicalHit) return null;
  const rank = candidate.eligible
    ? 1000 + candidate.score
    : phaseHits.length * 40 + (domainHit ? 25 : 0) + Math.min(candidate.rawScore, 100);
  return {
    entry: {
      id: candidate.id,
      title: candidate.title,
      summary: candidate.summary,
      domain: candidate.category || "未分类",
      ops: candidate.appliesTo || [],
    },
    rank,
  };
}

function selectMenuEntries(
  candidates: RetrievalCandidateDiagnostic[],
  prompt: string,
): RecallMenuMatch[] {
  const context = recallMenuContext(prompt);
  const phases = new Set(context.intentModes.flatMap((mode) => INTENT_PHASES[mode] || []));
  return candidates
    .map((candidate) => menuMatch(candidate, context, phases))
    .filter((match): match is RecallMenuMatch => Boolean(match))
    .sort((left, right) => right.rank - left.rank || left.entry.id.localeCompare(right.entry.id));
}

// Rendering from already-scored candidates keeps the hook from tokenizing and
// scoring the whole library a second time on a low-confidence turn.
export function buildRecallMenuFromCandidates(
  candidates: RetrievalCandidateDiagnostic[],
  prompt: string,
  options: { maxCards: number; maxChars: number },
): RecallMenuResult {
  const matches = selectMenuEntries(candidates, prompt);
  return renderRecallMenu(
    matches.map((match) => match.entry),
    options,
    matches.length,
  );
}

export function buildRecallMenu(
  cardsInput: CardIndexEntry[],
  prompt: string,
  options: RecallMenuOptions,
): RecallMenuResult {
  const candidates = cardsInput.filter((card) =>
    card.status === "active"
    && card.recallPolicy !== "off"
    && !card.baseline
    && isApplicable(card, options.projectContext || null)
  );
  if (!candidates.length || options.maxChars <= 0 || options.maxCards <= 0) {
    return { text: "", cardIds: [], chars: 0, available: candidates.length };
  }
  const plan = buildQueryPlan(buildTaskEnvelope(prompt));
  const corpus = buildScoringCorpus(candidates);
  const threshold = options.threshold ?? DEFAULT_RETRIEVAL_THRESHOLD;
  const evaluated = corpus.map((doc) =>
    applyAdmissionContract(scoreDocument(doc, plan, corpus.length), threshold)
  );
  const matches = selectMenuEntries(evaluated.map((item) => candidateDiagnostic(item, false)), prompt);
  return renderRecallMenu(
    matches.map((match) => match.entry),
    options,
    matches.length,
  );
}

function renderRecallMenu(entries: RecallMenuEntry[], options: { maxCards: number; maxChars: number }, available: number): RecallMenuResult {
  if (!entries.length || options.maxChars <= 0 || options.maxCards <= 0) {
    return { text: "", cardIds: [], chars: 0, available };
  }
  const header = [
    "# OME 低置信召回目录",
    "",
    "没有强命中。这是按相关性筛选的 active 卡索引，不是匹配提醒。每条格式为 `[领域 · 操作阶段] 标题 (id)`，第二行是描述；`未标注` 表示该卡尚未标注操作阶段。只有确实相关才使用，并用 `ome experience show <id> --section rule` 取完整规则。",
  ].join("\n");
  const lines: string[] = [];
  const cardIds: string[] = [];
  let chars = 0;
  for (const entry of entries.slice(0, options.maxCards)) {
    const ops = entry.ops.length ? entry.ops.join("/") : "未标注";
    const headerLine = `- [${entry.domain} · ${ops}] ${oneLine(entry.title, 80)} (${entry.id})`;
    const separator = lines.length ? 1 : 0;
    const remaining = options.maxChars - chars - separator;
    if (remaining < headerLine.length) continue;
    const summary = oneLine(entry.summary, 120);
    const prefix = "\n  描述：";
    const descriptionBudget = remaining - headerLine.length - prefix.length;
    let block = headerLine;
    if (summary && descriptionBudget >= 8) {
      block += prefix + (summary.length <= descriptionBudget
        ? summary
        : `${summary.slice(0, descriptionBudget - 1)}…`);
    }
    lines.push(block);
    cardIds.push(entry.id);
    chars += block.length + separator;
  }
  if (!lines.length) return { text: "", cardIds: [], chars: 0, available };
  return {
    text: `${header}\n\n${lines.join("\n")}`,
    cardIds,
    chars,
    available,
  };
}

export function renderAdditionalContext(matches: MatchResult[], options: ContextOptions = {}): string {
  const maxChars = options.maxChars ?? DEFAULT_ADDITIONAL_CONTEXT_MAX_CHARS;
  if (!matches.length || maxChars <= 0) return "";
  const copy = contextCopy();
  const blocks = matches.map((result, index) => ({
    result,
    block: contextBlock(result, index + 1, copy),
  }));
  for (let count = blocks.length; count > 0; count -= 1) {
    const lines = [
      copy.heading,
      copy.finalReport,
      ...blocks.slice(0, count).map((item) => item.block),
    ];
    const context = lines.join("\n");
    if (context.length <= maxChars) return context;
  }
  return "";
}

export function buildContextPlan(matches: MatchResult[], options: ContextOptions = {}) {
  const additionalContext = renderAdditionalContext(matches, options);
  return {
    cards: matches.map((match) => match.card.id),
    additionalContext,
    truncated: matches.length > 0 && !matches.every((match) => additionalContext.includes(match.card.id)),
    budgetUsedChars: additionalContext.length,
  };
}

type SelectionCard = ScoredCard & { similarCards?: SimilarCardHint[] };

function applyAdmissionContract(result: ScoredCard, threshold: number): ScoredCard {
  if (!result.eligible) return result;
  if (result.score < threshold) {
    return { ...result, eligible: false, rejectionReason: `below-threshold:${result.score}<${threshold}` };
  }
  if (!result.strongAnchor && !result.evidenceFamilies.includes("semantic") && result.evidenceFamilies.length < 2) {
    return { ...result, eligible: false, rejectionReason: "insufficient-independent-evidence" };
  }
  return result;
}

function applyReciprocalRankFusion(results: ScoredCard[]): ScoredCard[] {
  if (!results.length) return [];
  const rawRanks = rankPositions(results, (item) => item.rawScore);
  const evidenceRanks = rankPositions(results, (item) => item.score);
  return results.map((result) => ({
    ...result,
    rankScore: round(1000 * (
      1 / (60 + (rawRanks.get(candidateIdentity(result.card)) || results.length))
      + 1 / (60 + (evidenceRanks.get(candidateIdentity(result.card)) || results.length))
    )),
  }));
}

function rankPositions(results: ScoredCard[], value: (item: ScoredCard) => number): Map<string, number> {
  return new Map([...results]
    .sort((a, b) => value(b) - value(a) || compareCandidateIdentity(a.card, b.card))
    .map((item, index) => [candidateIdentity(item.card), index + 1]));
}

function diversify(results: SelectionCard[]): { results: SelectionCard[]; penalizedKeys: Set<string> } {
  const seenTopics = new Map<string, number>();
  const penalizedKeys = new Set<string>();
  const diversified = results.map((result) => {
    const topic = primaryTopic(result.card);
    const count = seenTopics.get(topic) || 0;
    seenTopics.set(topic, count + 1);
    if (!count) return result;
    penalizedKeys.add(candidateIdentity(result.card));
    return { ...result, rankScore: round(result.rankScore * Math.max(0.72, 1 - count * 0.12)) };
  }).sort(compareMatchScore);
  return { results: diversified, penalizedKeys };
}

function collapseSimilar(results: ScoredCard[]): { results: SelectionCard[]; rejected: ScoredCard[] } {
  const selected: SelectionCard[] = [];
  const rejected: ScoredCard[] = [];
  for (const result of results) {
    const existingIndex = selected.findIndex((candidate) =>
      sameLogicalCardId(candidate.card, result.card)
      || (
        sameApplicabilityScope(candidate.card, result.card)
        && (
          cardSimilarity(candidate.card, result.card).score >= 64
          || sameStarterReplacementCluster(candidate.card, result.card)
        )
      )
    );
    if (existingIndex === -1) {
      selected.push({ ...result, similarCards: [] });
      continue;
    }
    const existing = selected[existingIndex];
    const similarity = cardSimilarity(existing.card, result.card);
    if (shouldPreferProjectRepresentative(existing, result)) {
      rejected.push(withSelectionRejection(
        existing,
        `post-selection:duplicate:${candidateDisplayIdentity(result.card)}`,
      ));
      selected[existingIndex] = {
        ...result,
        similarCards: [
          ...(existing.similarCards || []),
          { id: existing.card.id, title: existing.card.title, score: similarity.score, reason: similarity.reason },
        ].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 4),
      };
    } else {
      rejected.push(withSelectionRejection(
        result,
        `post-selection:duplicate:${candidateDisplayIdentity(existing.card)}`,
      ));
      existing.similarCards = [
        ...(existing.similarCards || []),
        { id: result.card.id, title: result.card.title, score: similarity.score, reason: similarity.reason },
      ].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 4);
    }
  }
  return { results: selected.sort(compareMatchScore), rejected };
}

function shouldPreferProjectRepresentative(existing: SelectionCard, candidate: ScoredCard): boolean {
  if (sameLogicalCardId(existing.card, candidate.card)
    && libraryPriority(existing.card) !== libraryPriority(candidate.card)) {
    return libraryPriority(candidate.card) > libraryPriority(existing.card);
  }
  return libraryPriority(candidate.card) > libraryPriority(existing.card)
    && candidate.score >= existing.score - 8;
}

function dynamicSelection(
  results: SelectionCard[],
  limit: number,
  threshold: number,
  diversityPenalizedKeys: Set<string>,
): { selected: SelectionCard[]; rejected: ScoredCard[] } {
  const selected: SelectionCard[] = [];
  const rejected: ScoredCard[] = [];
  const topScore = results[0]?.score || 0;
  for (const result of results) {
    const diversityPenalized = diversityPenalizedKeys.has(candidateIdentity(result.card));
    if (selected.length >= limit || limit <= 0) {
      rejected.push(withSelectionRejection(
        result,
        diversityPenalized ? "post-selection:limit-after-diversity" : "post-selection:limit",
      ));
      continue;
    }
    if (result.score < threshold) {
      rejected.push(withSelectionRejection(result, "post-selection:below-threshold"));
      continue;
    }
    if (!selected.length || result.strongAnchor || result.score >= Math.max(threshold, topScore - 18)) {
      selected.push({ ...result, postSelectionScore: result.score, rejectionReason: null });
      continue;
    }
    rejected.push(withSelectionRejection(
      result,
      diversityPenalized ? "post-selection:confidence-gap-after-diversity" : "post-selection:confidence-gap",
    ));
  }
  return { selected, rejected };
}

function mergeCandidateStates(base: ScoredCard[], ...stages: ScoredCard[][]): Map<string, ScoredCard> {
  const merged = new Map(base.map((candidate) => [candidateIdentity(candidate.card), candidate]));
  for (const stage of stages) {
    for (const candidate of stage) merged.set(candidateIdentity(candidate.card), candidate);
  }
  return merged;
}

function withSelectionRejection(result: ScoredCard, rejectionReason: string): ScoredCard {
  return { ...result, rejectionReason };
}

function candidateDiagnostic(candidate: ScoredCard, selected: boolean): RetrievalCandidateDiagnostic {
  return {
    summary: candidate.card.summary,
    category: candidate.card.category || "未分类",
    appliesTo: candidate.card.appliesTo || [],
    id: candidate.card.id,
    title: candidate.card.title,
    libraryScope: candidate.card.libraryScope || "global",
    score: candidate.score,
    rawScore: candidate.rawScore,
    rankScore: candidate.rankScore,
    postSelectionScore: candidate.postSelectionScore,
    priorityScore: candidate.priorityScore,
    evidenceFamilies: candidate.evidenceFamilies,
    strongAnchor: candidate.strongAnchor,
    eligible: candidate.eligible,
    selected,
    rejectionReason: candidate.rejectionReason,
    reasons: candidate.reasons,
  };
}

function compareDiagnosticCandidate(a: ScoredCard, b: ScoredCard): number {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
  return compareMatchScore(a, b);
}

function sameStarterReplacementCluster(left: CardIndexEntry, right: CardIndexEntry): boolean {
  if (!isStarterReplacementPair(left, right)) return false;
  const a = explicitRuleSignals(left);
  const b = explicitRuleSignals(right);
  if (!a.size || !b.size) return false;
  return Array.from(a).some((signal) => b.has(signal));
}

function explicitRuleSignals(card: CardIndexEntry): Set<string> {
  return new Set([
    ...(card.requiredSignals || []),
    ...(card.requiredAllSignals || []),
  ].filter(isKnownSignalId));
}

function isStarterReplacementPair(left: CardIndexEntry, right: CardIndexEntry): boolean {
  return isStarterCard(left) !== isStarterCard(right);
}

function isStarterCard(card: CardIndexEntry): boolean {
  return String(card.id || "").startsWith("starter-");
}

function compareMatchScore(a: ScoredCard, b: ScoredCard): number {
  const rankDelta = b.rankScore - a.rankScore;
  if (Math.abs(rankDelta) > 0.001) return rankDelta;
  const scoreDelta = b.score - a.score;
  if (Math.abs(scoreDelta) > 0.01) return scoreDelta;
  const rawDelta = b.rawScore - a.rawScore;
  if (Math.abs(rawDelta) > 0.001) return rawDelta;
  return b.priorityScore - a.priorityScore
    || libraryPriority(b.card) - libraryPriority(a.card)
    || compareCandidateIdentity(a.card, b.card);
}

function candidateIdentity(card: CardIndexEntry): string {
  return `${card.libraryScope || "global"}\u0000${card.id}`;
}

function candidateDisplayIdentity(card: CardIndexEntry): string {
  return `${card.libraryScope || "global"}:${card.id}`;
}

function compareCandidateIdentity(left: CardIndexEntry, right: CardIndexEntry): number {
  return candidateIdentity(left).localeCompare(candidateIdentity(right));
}

function sameLogicalCardId(left: CardIndexEntry, right: CardIndexEntry): boolean {
  return left.id === right.id;
}

function libraryPriority(card: CardIndexEntry): number {
  return card.libraryScope === "project" ? 2 : 1;
}

function sameApplicabilityScope(left: CardIndexEntry, right: CardIndexEntry): boolean {
  const a = left.applicability || { level: "global" };
  const b = right.applicability || { level: "global" };
  // Compare the effective repo targets, so `project_key: x` and
  // `project_keys: [x]` are the same scope for near-duplicate collapse.
  return a.level === b.level
    && effectiveProjectKeys(a).sort().join("\0") === effectiveProjectKeys(b).sort().join("\0")
    && uniqueNonEmpty(a.workflowProjects).sort().join("\0") === uniqueNonEmpty(b.workflowProjects).sort().join("\0")
    && (a.modulePath || "") === (b.modulePath || "")
    && uniqueNonEmpty(a.excludeProjects).sort().join("\0") === uniqueNonEmpty(b.excludeProjects).sort().join("\0");
}

function primaryTopic(card: CardIndexEntry): string {
  return (card.topics || [])[0] || (card.triggers || [])[0] || card.id;
}

function effectiveProjectKeys(applicability: CardIndexEntry["applicability"] | undefined): string[] {
  const keys = uniqueNonEmpty(applicability?.projectKeys);
  if (keys.length) return keys;
  const single = String(applicability?.projectKey || "").trim();
  return single ? [single] : [];
}

function isApplicable(card: CardIndexEntry, context: ProjectContext | null): boolean {
  const applicability = card.applicability || { level: "global" };
  // Exclusion always wins over any positive scope, including multi-repo targets.
  if (excludedProjectMatches(applicability.excludeProjects, context)) return false;
  const declaredKeys = uniqueNonEmpty(applicability.projectKeys);
  const workflowProjects = uniqueNonEmpty(applicability.workflowProjects);
  const hasModulePath = normalizeModulePath(applicability.modulePath) !== ".";
  // A declared `project_keys` list and a module path are mutually exclusive: one
  // relative path cannot be validated across a target list, even with one item.
  // The legacy single `project_key` plus module path stays supported.
  if (declaredKeys.length && hasModulePath) return false;
  // Project identity on a global card is a contradiction; fail closed instead of
  // silently widening it to every repository.
  if (applicability.level === "global" && (declaredKeys.length || applicability.projectKey || workflowProjects.length)) return false;
  if (applicability.level === "global") return true;
  // A workflow card spans projects; its project list is metadata, not a cwd
  // gate. Narrow triggers decide recall, so arbitrary control repos work.
  if (applicability.level === "workflow") {
    return !declaredKeys.length && !applicability.projectKey && !hasModulePath;
  }
  if (!context?.projectKey) return false;
  const projectKeys = effectiveProjectKeys(applicability);
  return projectKeys.length > 0
    && (applicability.level === "project"
      ? projectKeysMatch(projectKeys, context, false)
      : applicability.level === "project-family"
        ? projectKeysMatch(projectKeys, context, true)
        : false)
    && modulePathMatches(applicability.modulePath, context.modulePath);
}

function excludedProjectMatches(excludeProjects: string[] | undefined, context: ProjectContext | null): boolean {
  const exclusions = uniqueNonEmpty(excludeProjects);
  if (!exclusions.length || !context) return false;
  const aliases = contextProjectAliases(context);
  const identity = uniqueNonEmpty([
    ...aliases,
    ...aliases.map((value) => projectFamilyKey(value)),
  ]);
  return exclusions.some((pattern) => identity.some((value) => projectIdentityMatches(value, pattern)));
}

function contextProjectAliases(context: ProjectContext): string[] {
  const raw = uniqueNonEmpty([
    context.projectKey,
    context.packageName,
    context.root ? path.basename(context.root) : "",
    ...(context.projectAliases || []),
  ]);
  return uniqueNonEmpty([
    ...raw,
    ...raw.flatMap((value) => projectKeyAliases(value)),
  ]).map((value) => value.toLowerCase());
}

function projectKeysMatch(keys: string[], context: ProjectContext, byFamily: boolean): boolean {
  const aliases = contextProjectAliases(context);
  return keys.some((key) => {
    const candidates = uniqueNonEmpty([key, ...projectKeyAliases(key)]).map((value) => value.toLowerCase());
    return candidates.some((candidate) => {
      if (!byFamily) return aliases.includes(candidate);
      const family = projectFamilyKey(candidate)?.toLowerCase();
      return Boolean(family) && aliases.some((alias) => projectFamilyKey(alias)?.toLowerCase() === family);
    });
  });
}

function projectIdentityMatches(value: string, pattern: string): boolean {
  const haystack = value.toLowerCase();
  const needle = pattern.trim().toLowerCase();
  if (!needle) return false;
  return haystack === needle || haystack.endsWith(`/${needle}`);
}

function uniqueNonEmpty(values: Array<string | null | undefined> | undefined): string[] {
  return Array.from(new Set((values || []).map((value) => String(value || "").trim()).filter(Boolean)));
}

function filteredByApplicability(cards: CardIndexEntry[], context: ProjectContext | null) {
  return cards
    .filter((card) => card.status === "active" && card.recallPolicy !== "off" && !isApplicable(card, context))
    .map((card) => ({
      id: card.id,
      title: card.title,
      libraryScope: card.libraryScope || "global",
      applicability: card.applicability,
    }));
}

function modulePathMatches(expected: string | null | undefined, actual: string | null | undefined): boolean {
  const target = normalizeModulePath(expected)?.toLowerCase();
  if (!target || target === ".") return true;
  const current = normalizeModulePath(actual)?.toLowerCase();
  if (!current) return false;
  if (current === target || current.startsWith(`${target}/`)) return true;
  // Older cards may carry an absolute path from a named worktree. The project
  // identity already matched, so a suffix check is safe and handles the
  // worktree root that no longer exists at the current cwd.
  return target.startsWith("/") && current.includes("/") && target.endsWith(`/${current}`);
}

function normalizeModulePath(value: string | null | undefined): string | null {
  const normalized = String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/g, "")
    .trim();
  return normalized || ".";
}

const REASON_FIELD_COPY: Record<string, string> = {
  triggers: "触发词",
  title: "标题",
  aliases: "别名",
  topics: "主题",
  category: "领域",
  summary: "摘要",
  intentModes: "意图",
  requiredSignals: "必要信号",
  blockedSignals: "负向信号",
  ruleSignals: "匹配信号",
};

function formatReason(reasonItem: MatchReason | string | undefined): string {
  if (!reasonItem) return "";
  if (typeof reasonItem === "string") return reasonItem;
  if (reasonItem.field === "ruleSignals") return signalReasonLabel(reasonItem.term);
  return `${REASON_FIELD_COPY[reasonItem.field] || reasonItem.field}：${reasonItem.term}`;
}

function signalReasonLabel(signal: string): string {
  return getSignalDefinition(signal)?.reason || "内部召回信号命中";
}

function primaryContextReason(reasons: MatchReason[]): MatchReason | undefined {
  return reasons.find((item) => item.field === "ruleSignals") || reasons[0];
}

function contextBlock(result: MatchResult, index: number, copy: ContextCopy): string {
  const card = result.card;
  const domain = card.category || "未分类";
  const ops = card.appliesTo?.length ? card.appliesTo.join(", ") : "未标注";
  const risk = { low: "低", medium: "中", high: "高" }[card.risk || "medium"] || "中";
  const policy = { must: "必须", should: "建议", summary: "摘要", off: "关闭" }[card.recallPolicy || "should"] || "建议";
  const marker = `[${domain}][${ops}][${risk}风险][${policy}]`;
  const summary = card.summary || copy.noSummary;
  const useWhen = compactList(card.triggers, 3) || compactList(card.topics, 3) || copy.defaultUse;
  const notWhen = compactList(card.negativeTriggers, 2) || copy.defaultIgnore;
  const why = formatReason(primaryContextReason(result.reasons)) || `score ${Math.round(result.score)}`;
  const command = card.libraryScope === "project"
    ? `ome experience show ${card.id} --scope project --section rule`
    : `ome experience show ${card.id} --section rule`;
  const similar = result.similarCards?.length
    ? `\n   ${copy.similar}：${result.similarCards.map((item) => `${item.title} (${item.id})`).join(", ")}`
    : "";
  const hasScopeDetails = card.applicability?.level !== "global"
    || card.libraryScope === "project"
    || (card.applicability?.excludeProjects || []).length > 0;
  const scopeLine = hasScopeDetails
    ? [`   ${copy.scope}：${formatCardScope(card)}`]
    : [];
  return [
    `${index}. ${marker} ${card.title} (${card.id})`,
    `   ${copy.summary}：${oneLine(summary, 220)}`,
    ...scopeLine,
    `   ${copy.useWhen}：${useWhen}`,
    `   ${copy.ignoreWhen}：${notWhen}`,
    `   ${copy.why}：${why}`,
    `   ${copy.fullCard}：${command}`,
    `   ${copy.finalLink}：${cardMarkdownLink(card)}${similar}`,
  ].join("\n");
}

function contextCopy(): ContextCopy {
  return {
    heading: "# OME 命中的经验卡\n\n命中卡只是可选提醒，不要求照做。",
    finalReport: "- 选择：可以整张采用、只取有用部分，或忽略不贴合本次任务的卡。\n- 行动前：如果有帮助，用一句话说明 OME 提醒你考虑了什么，然后继续。\n- 收尾：如果用了卡，说明用了几张，并只附上实际采用的 `采用后链接`；没用就省略这一行。",
    summary: "摘要",
    scope: "范围",
    useWhen: "适用",
    ignoreWhen: "不适用",
    why: "命中原因",
    fullCard: "完整规则",
    finalLink: "采用后链接",
    similar: "相似卡已省略",
    noSummary: "无摘要。",
    defaultUse: "直接匹配本次任务",
    defaultIgnore: "与任务无关",
  };
}

function formatCardScope(card: CardIndexEntry): string {
  const applicability = card.applicability || { level: "global" };
  const level = applicability.level || card.libraryScope || "global";
  const exclusions = uniqueNonEmpty(applicability.excludeProjects);
  const exclusionSuffix = exclusions.length ? `；排除 ${exclusions.join(", ")}` : "";
  if (level === "global") {
    const base = card.libraryScope === "project" ? "项目库中的全局卡" : "全局";
    return `${base}${exclusionSuffix}`;
  }
  const parts: string[] = [level === "project-family" ? "项目族" : "项目"];
  const projectTargets = uniqueNonEmpty([
    applicability.projectKey,
    ...(applicability.projectKeys || []),
  ]);
  if (projectTargets.length) parts.push(projectTargets.join(", "));
  if (applicability.modulePath) parts.push(applicability.modulePath);
  return `${parts.join(" / ")}${exclusionSuffix}`;
}

function cardMarkdownLink(card: CardIndexEntry): string {
  return `[${escapeMarkdownLinkText(card.title || card.id)}](<${escapeMarkdownLinkTarget(cardLinkPath(card))}>)`;
}

function cardLinkPath(card: CardIndexEntry): string {
  const relativePath = card.path || `experiences/active/${card.id}.md`;
  if (path.isAbsolute(relativePath)) return relativePath;
  if (card.libraryPath) return path.join(card.libraryPath, relativePath);
  return relativePath;
}

function escapeMarkdownLinkText(value: string): string {
  return oneLine(value).replace(/([\\[\]])/g, "\\$1");
}

function escapeMarkdownLinkTarget(value: string): string {
  return String(value || "").replace(/>/g, "%3E");
}

function compactList(values: string[] | undefined, limit: number): string {
  return (values || []).slice(0, limit).map((value) => oneLine(value)).join("; ");
}

function oneLine(value: unknown, maxLength = 120): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}...` : text;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
