import {
  candidateSimilaritySubject, candidateWithDecision, findSimilarCards, inspectCards, listCandidateInbox,
  readSweepState, type ExperienceCard, type ExperienceLibrary, type LibraryStack, type RetrospectiveCandidate,
} from "../../core/src/index.js";
import { describeEvidence, replayEvidence, sessionCatalog, type EvidenceIndex, type SessionRoots } from "./evidence.js";

function editableFields(card: ExperienceCard | RetrospectiveCandidate) {
  const { title, category, summary, rule, triggers, negativeTriggers, topics, applicability,
    intentModes, appliesTo, recallPolicy, risk, requiredSignals, requiredAllSignals, blockedSignals } = card;
  return { title, category, summary, rule, triggers, negativeTriggers, topics, applicability,
    intentModes, appliesTo, recallPolicy, risk, requiredSignals, requiredAllSignals, blockedSignals };
}

function reviewSnapshot(library: ExperienceLibrary, globalDataDir: string, withSessionMetadata: boolean) {
  const { dataDir, scope } = library;
  const { pending, rejected, active, archived, issues } = listCandidateInbox(dataDir, scope);
  const index: EvidenceIndex = new Map();
  const hasAnchors = [...pending, ...rejected].some((row) => row.card?.evidenceAnchors?.length || ("candidate" in row && row.candidate.evidenceAnchors?.length))
    || [...active, ...archived].some((card) => card.evidenceAnchors?.length);
  const catalog = withSessionMetadata && hasAnchors ? sessionCatalog(globalDataDir) : new Map();
  if (withSessionMetadata && hasAnchors && scope === "project") {
    for (const [key, value] of sessionCatalog(dataDir)) catalog.set(key, value);
  }

  function pendingRow(row: (typeof pending)[number]) {
    const candidate = "candidate" in row ? row.candidate : null;
    const decision = "decision" in row ? row.decision : null;
    const effective = candidate && (decision?.action === "approve" || decision?.action === "rewrite")
      ? candidateWithDecision(candidate, decision) : candidate;
    const source = row.card ?? effective!;
    const anchors = describeEvidence(scope, index, catalog,
      [...(row.card?.evidenceAnchors ?? []), ...(candidate?.evidenceAnchors ?? [])], candidate?.evidence);
    const sourceProvider = anchors.find((anchor) => anchor.kind === "structured")?.provider
      || (source.origin.agent !== "unknown" ? source.origin.agent : source.origin.adapter);
    return {
      key: row.key, scope, status: row.status, cardId: "cardId" in row ? row.cardId : row.card.id,
      runId: candidate?.runId, candidateId: candidate?.id, sourceProvider,
      createdAt: "createdAt" in row ? row.createdAt : row.card.createdAt,
      canSkip: "canSkip" in row && row.canSkip, canUndoSkip: "canUndoSkip" in row && row.canUndoSkip,
      decision: decision && { id: decision.id, action: decision.action, targetCardId: decision.targetCardId },
      anchors, fields: { ...editableFields(source), ...(row.card && { aliases: row.card.aliases, baseline: row.card.baseline }) },
    };
  }

  function libraryCard(card: ExperienceCard) {
    const fields = editableFields(card);
    return { id: card.id, status: card.status, scope, ...fields, fields,
      aliases: card.aliases, baseline: card.baseline, archivedReason: card.archivedReason,
      anchors: describeEvidence(scope, index, catalog, card.evidenceAnchors) };
  }

  return { index, pending: pending.map(pendingRow), rejected: rejected.map(pendingRow),
    active: active.map(libraryCard), archived: archived.map(libraryCard), activeCards: active, issues };
}

export function reviewState(stack: LibraryStack, library: ExperienceLibrary, globalDataDir: string) {
  const { index: _, activeCards, pending, rejected, ...data } = reviewSnapshot(library, globalDataDir, true);
  const available = stack.libraries.filter((item) => item.readable);
  const activeByScope = available.map((item) => {
    const cards = item === library ? activeCards : inspectCards(item.dataDir, "active").cards;
    return { scope: item.scope, cards, byId: new Map(cards.map((card) => [card.id, card])) };
  });
  const attachSimilar = (row: (typeof pending)[number]) => {
    const subject = candidateSimilaritySubject(row.fields);
    const similarCards = activeByScope.flatMap(({ scope, cards, byId }) =>
      findSimilarCards({ ...subject, id: scope === row.scope ? row.cardId : undefined }, cards).map((hint) => {
        const card = byId.get(hint.id)!;
        const { level, projectKey, projectKeys } = card.applicability;
        const scopeLabel = [level, projectKey ?? projectKeys.join(", ")].filter(Boolean).join(": ");
        return { ...hint, libraryScope: scope, scopeLabel, triggers: card.triggers,
          negativeTriggers: card.negativeTriggers, ruleSummary: card.rule.slice(0, 300) };
      }));
    similarCards.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return { ...row, similarCards: similarCards.slice(0, 3) };
  };
  return { ok: true, ...data, pending: pending.map(attachSimilar), rejected: rejected.map(attachSimilar),
    availableScopes: available.map(({ scope }) => ({ scope, label: scope === "global" ? "全局库" : `项目库 (${stack.projectContext.projectKey})` })),
    lastSweep: readSweepState(library.dataDir).lastSweep ?? null };
}

export function reviewEvidence(library: ExperienceLibrary, globalDataDir: string, roots: SessionRoots, anchorKey: string) {
  const { index } = reviewSnapshot(library, globalDataDir, false);
  const anchor = index.get(anchorKey);
  if (anchor === undefined) return null;
  const paths = new Set<string>();
  if (anchor) {
    const key = `${anchor.provider}:${anchor.sessionId}`;
    // Project reviews may reference sessions indexed by the global library.
    for (const dataDir of new Set([library.dataDir, globalDataDir])) {
      const swept = Object.values(readSweepState(dataDir).sessions).find((item) => item.provider === anchor.provider && item.sessionId === anchor.sessionId);
      if (swept) paths.add(swept.sourcePath);
      const cataloged = sessionCatalog(dataDir).get(key);
      if (cataloged?.sourcePath) paths.add(cataloged.sourcePath);
    }
  }
  return replayEvidence(anchor, roots, paths);
}
