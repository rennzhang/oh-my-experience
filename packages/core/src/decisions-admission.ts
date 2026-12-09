import type { ScoredCard } from "./retrieval-scoring.js";
import { semanticCardIdentity } from "./semantic-types.js";
import type { DecisionsEvidence, DecisionsOptions, DecisionsRecall } from "./decisions-types.js";

/**
 * Applies Gemini Decisions judgments to already-gated candidates.
 * Decisions evidence can never override lifecycle, project scope, negativeTriggers,
 * requiredSignals, or blockedSignals that already rejected a card locally.
 */
export function applyDecisionsEvidence(
  candidates: ScoredCard[],
  recall: DecisionsRecall,
  options: DecisionsOptions,
): ScoredCard[] {
  if (!options.enabled || recall.status !== "ready") return candidates;
  return candidates.map((candidate) => {
    if (!candidate.eligible) return candidate;
    const evidence = recall.scores.get(semanticCardIdentity(candidate.card));
    if (!evidence) return candidate;
    return applySingleCardDecision(candidate, evidence, options);
  });
}

function applySingleCardDecision(
  candidate: ScoredCard,
  evidence: DecisionsEvidence,
  options: DecisionsOptions,
): ScoredCard {
  const { probability, confidence } = evidence;
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) return candidate;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return candidate;

  const admitted = probability >= options.minProbability && confidence >= options.minConfidence;
  const probPct = Math.round(probability * 10000) / 100;
  const confPct = Math.round(confidence * 100);
  const label = `${Math.round(probability * 100)}% (conf ${confPct}%)`;

  if (!admitted) {
    if (options.mode === "fallback") return candidate;
    return {
      ...candidate,
      score: Math.min(candidate.score, Math.round(probability * 100 * 100) / 100),
      postSelectionScore: Math.min(candidate.postSelectionScore, Math.round(probability * 100 * 100) / 100),
      eligible: false,
      rejectionReason: `decisions:below-threshold(${Math.round(probability * 100)}%<${Math.round(options.minProbability * 100)}%)`,
      reasons: [
        ...candidate.reasons,
        { field: "decisions", term: label, weight: probPct, kind: "decisions-rejected" },
      ],
    };
  }

  const negativePenalty = candidate.reasons
    .filter((reason) => reason.kind === "negative-fuzzy")
    .reduce((sum, reason) => sum + reason.weight, 0);
  const decisionScore = Math.round(Math.max(0, Math.min(100, probability * 100 + negativePenalty)) * 100) / 100;
  const score = options.mode === "recall"
    ? decisionScore
    : Math.round(Math.max(candidate.score, decisionScore) * 100) / 100;

  return {
    ...candidate,
    score,
    postSelectionScore: score,
    strongAnchor: candidate.strongAnchor || probability >= 0.8,
    evidenceFamilies: [...new Set([...candidate.evidenceFamilies, "decisions"])],
    reasons: [
      ...candidate.reasons,
      { field: "decisions", term: label, weight: probPct, kind: "decisions-noul" },
    ],
  };
}
