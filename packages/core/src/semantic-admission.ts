import type { ScoredCard } from "./retrieval-scoring.js";
import { semanticCardIdentity, type SemanticEvidence, type SemanticOptions, type SemanticRecall } from "./semantic-types.js";

/** Semantic evidence may satisfy relevance, never override an applicability gate. */
export function addSemanticEvidence(
  lexical: ScoredCard,
  evidence: SemanticEvidence | undefined,
  options: SemanticOptions,
): ScoredCard {
  if (!options.enabled || !lexical.eligible || !evidence) return lexical;
  const { similarity, negativeSimilarity } = evidence;
  if (!Number.isFinite(similarity) || similarity < -1 || similarity > 1) return lexical;
  if (negativeSimilarity !== null && (!Number.isFinite(negativeSimilarity) || negativeSimilarity < -1 || negativeSimilarity > 1)) {
    return lexical;
  }
  if (similarity < options.minSimilarity) return lexical;
  if (negativeSimilarity !== null && similarity - negativeSimilarity < options.negativeMargin) {
    return {
      ...lexical,
      reasons: [...lexical.reasons, {
        field: "semantic",
        term: "exclusion-contrast",
        weight: 0,
        kind: "semantic-excluded",
      }],
    };
  }
  const negativePenalty = lexical.reasons
    .filter((reason) => reason.kind === "negative-fuzzy")
    .reduce((sum, reason) => sum + reason.weight, 0);
  const semanticScore = Math.max(0, Math.min(100, similarity * 100 + negativePenalty));
  const score = Math.round(Math.max(lexical.score, semanticScore) * 100) / 100;
  return {
    ...lexical,
    score,
    postSelectionScore: score,
    evidenceFamilies: [...new Set([...lexical.evidenceFamilies, "semantic"])],
    reasons: [...lexical.reasons, {
      field: "semantic",
      term: "title-summary",
      weight: Math.round(similarity * 10000) / 100,
      kind: "semantic-similarity",
    }],
  };
}

// Closely competing topics are insufficient evidence for automatic injection.
const CANDIDATE_MARGIN = 0.05;

export function addDistinctSemanticCandidate(
  candidates: ScoredCard[],
  recall: SemanticRecall,
  options: SemanticOptions,
  intentModes: readonly string[],
): ScoredCard[] {
  let best: ScoredCard | undefined;
  let bestSimilarity = -Infinity;
  for (const candidate of candidates) {
    const similarity = recall.scores.get(semanticCardIdentity(candidate.card))?.similarity;
    if (similarity === undefined || !Number.isFinite(similarity) || similarity < -1 || similarity > 1) continue;
    if (similarity > bestSimilarity || (similarity === bestSimilarity && candidate.card.libraryScope === "project")) {
      best = candidate;
      bestSimilarity = similarity;
    }
  }
  if (!best || bestSimilarity < options.minSimilarity) return candidates;
  let runnerUp = -Infinity;
  for (const candidate of candidates) {
    if (candidate.card.id === best.card.id) continue;
    const similarity = recall.scores.get(semanticCardIdentity(candidate.card))?.similarity;
    if (similarity !== undefined && Number.isFinite(similarity) && similarity >= -1 && similarity <= 1) {
      runnerUp = Math.max(runnerUp, similarity);
    }
  }
  const chosen = best;
  const ambiguous = bestSimilarity - runnerUp < CANDIDATE_MARGIN;
  const informational = intentModes.length > 0 && intentModes.every(mode => mode === "discuss" || mode === "explain");
  const explicitlyInformational = chosen.card.intentModes?.include.some(mode => intentModes.includes(mode));
  return candidates.map(candidate => {
    if (candidate !== chosen) return candidate;
    if (ambiguous) return {
      ...candidate,
      reasons: [...candidate.reasons, { field: "semantic", term: "competing-topics", weight: 0, kind: "semantic-ambiguous" }],
    };
    if (informational && !explicitlyInformational) return {
      ...candidate,
      reasons: [...candidate.reasons, { field: "semantic", term: "informational-intent", weight: 0, kind: "semantic-intent-excluded" }],
    };
    // A gated nearest neighbor does not authorize a less relevant substitute.
    return addSemanticEvidence(candidate, recall.scores.get(semanticCardIdentity(candidate.card)), options);
  });
}
