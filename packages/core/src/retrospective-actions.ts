import fs from "node:fs";
import { cardPath, createDraftFromCandidateLocked, inspectCards, listCards, promoteDraftLocked, readCardFile, rebuildCardIndexLocked, validateDraftForEnable, writeCardLocked, patchCard } from "./cards.js";
import { DEFAULT_CATEGORY, DecisionActionSchema, RetrospectiveDecisionSchema, type ExperienceCard, type RetrospectiveCandidate, type RetrospectiveDecision } from "./schema.js";
import {
  appendDecisionLocked, appliedStateExtra, candidateWithDecision, listRetrospectiveRuns, readCandidates, readDecisions,
  readRetrospectiveState, refreshRetrospectiveMarkdown, writeRetrospectiveState,
} from "./retrospectives.js";
import { assertInsideDataDir, hashText, nowIso, operationLog, slugify, withLock, type JsonRecord } from "./storage.js";
import { conflict } from "./sweep.js";
import type { LibraryScope } from "./library-stack.js";

const statuses = ["archived", "active", "draft"] as const;
type Applied = { candidateId: string; action: "draft" | "active" | "merge"; cardId?: string; targetCardId?: string };
export type CandidateAction = "save_draft" | "approve_and_enable" | "skip";

export function resolveLatestCandidateDecisions(decisions: RetrospectiveDecision[]): Map<string, RetrospectiveDecision> {
  return new Map(decisions.map((decision) => [decision.candidateId, decision]));
}

function appliedFor(state: JsonRecord | null, candidateId: string): Applied | undefined {
  const applied = appliedStateExtra(state);
  return applied.applied?.find((item: Applied) => item.candidateId === candidateId) ?? applied.merges?.find((item: Applied) => item.candidateId === candidateId);
}

function checkCardId(id: string): void {
  if (!id || /[\/\\\0]/.test(id)) throw new Error("invalid card ID");
}

function cardsAtId(dataDir: string, id: string) {
  checkCardId(id);
  return statuses.flatMap((status) => {
    const file = cardPath(dataDir, status, id);
    if (!fs.existsSync(file)) return [];
    const card = readCardFile(file);
    if (card.id !== id || card.status !== status) throw conflict("card metadata does not match " + file);
    return [card];
  });
}

export function cardBelongsToCandidate(card: ExperienceCard, runId: string, candidateId: string, expectedCardId: string, state: JsonRecord | null): boolean {
  if (card.origin.runId || card.origin.candidateId) return card.origin.runId === runId && card.origin.candidateId === candidateId;
  return card.id === expectedCardId && card.sources.includes("retrospective:" + runId) && appliedFor(state, candidateId)?.cardId === expectedCardId;
}

export function resolveCandidateCardIdLocked(dataDir: string, runId: string, candidate: RetrospectiveCandidate, state: JsonRecord | null, reserved = new Set<string>(), cards = inspectCards(dataDir).cards): string {
  const applied = appliedFor(state, candidate.id);
  if (applied?.cardId) return applied.cardId;
  const owned = cards.find((card) => card.origin.runId === runId && card.origin.candidateId === candidate.id);
  if (owned) return owned.id;
  const slugInput = candidate.id || candidate.title;
  const baseId = /[a-z0-9\u4e00-\u9fa5]/i.test(slugInput) ? slugify(slugInput) : "item-" + hashText(slugInput).slice(0, 8);
  const available = (id: string) => !reserved.has(id) && statuses.every((status) => !fs.existsSync(cardPath(dataDir, status, id)));
  if (available(baseId)) return baseId;
  const suffix = `${baseId}-${hashText(runId + "\0" + candidate.id).slice(0, 6)}`;
  let id = suffix;
  for (let sequence = 2; !available(id); sequence++) id = `${suffix}-${sequence}`;
  return id;
}

function mergeProvenance(card: ExperienceCard, runId: string, candidateId: string) {
  return card.sourceRefs.some((ref) => ref.type === "retrospective" && ref.ref === runId && ref.label === "candidate:" + candidateId);
}

function production(dataDir: string, runId: string, candidate: RetrospectiveCandidate, state: JsonRecord | null, history: RetrospectiveDecision[], cards: ExperienceCard[]) {
  const id = resolveCandidateCardIdLocked(dataDir, runId, candidate, state, undefined, cards);
  const applied = appliedFor(state, candidate.id);
  for (const status of statuses) {
    const card = cards.find((item) => item.status === status && (cardBelongsToCandidate(item, runId, candidate.id, id, state) ||
      mergeProvenance(item, runId, candidate.id) || applied?.targetCardId === item.id));
    if (card) return { state: "produced" as const, card, merged: mergeProvenance(card, runId, candidate.id) || applied?.targetCardId === card.id };
  }
  if (applied) return { state: "produced" as const, card: null, merged: Boolean(applied.targetCardId) };
  const decisions = history.filter((decision) => decision.candidateId === candidate.id);
  const legacy = (card: ExperienceCard) => card.sourceRefs.some((ref) => ref.type === "retrospective" && ref.ref === runId && !ref.label);
  const mergeTargets = new Set(decisions.filter((decision) => decision.action === "merge").map((decision) => decision.targetCardId));
  const mayHaveDraft = decisions.some((decision) => decision.action === "approve" || decision.action === "rewrite");
  const baselineId = slugify(candidate.id || candidate.title);
  const ambiguous = cards.some((card) => legacy(card) && (mergeTargets.has(card.id) || (mayHaveDraft && !card.origin.candidateId
    && (card.id === baselineId || !(state?.applied ?? []).some((item: Applied) => item.cardId === card.id && item.candidateId !== candidate.id)))));
  return { state: ambiguous ? "ambiguous_legacy_provenance" as const : "none" as const, card: null, merged: false };
}

function requireCandidate(dataDir: string, runId: string, candidateId: string) {
  const candidate = readCandidates(dataDir, runId).find((item) => item.id === candidateId);
  if (!candidate) throw new Error("retrospective candidate not found: " + candidateId);
  return candidate;
}

export function candidateProductionStateLocked(dataDir: string, runId: string, candidateId: string) {
  const candidate = requireCandidate(dataDir, runId, candidateId);
  return production(dataDir, runId, candidate, readRetrospectiveState(dataDir, runId), readDecisions(dataDir, runId), listCards(dataDir)).state;
}

function assertSkippable(dataDir: string, runId: string, candidateId: string): void {
  const state = candidateProductionStateLocked(dataDir, runId, candidateId);
  if (state !== "none") throw conflict("cannot skip or reopen candidate " + candidateId + ": " + state);
}

export function addDecision(dataDir: string, runId: string, input: JsonRecord): RetrospectiveDecision {
  const action = DecisionActionSchema.parse(input.action);
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "cards", () => {
    const decision = RetrospectiveDecisionSchema.parse({ ...input, action, createdAt: input.createdAt || nowIso() });
    requireCandidate(dataDir, runId, decision.candidateId);
    if (decision.targetCardId !== undefined) checkCardId(decision.targetCardId);
    if (action === "reject") assertSkippable(dataDir, runId, decision.candidateId);
    return appendDecisionLocked(dataDir, runId, decision);
  }));
}

export function undoCandidateSkip(dataDir: string, runId: string, candidateId: string, expectedDecisionId: string) {
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "cards", () => {
    const latest = resolveLatestCandidateDecisions(readDecisions(dataDir, runId)).get(candidateId);
    if (latest?.action !== "reject" || latest.id !== expectedDecisionId) throw conflict("skip decision changed or was already reopened");
    assertSkippable(dataDir, runId, candidateId);
    return appendDecisionLocked(dataDir, runId, { candidateId, action: "reopen", revertsDecisionId: expectedDecisionId, reason: "" });
  }));
}

function persistApplied(dataDir: string, runId: string, entry: Applied): void {
  const state = appliedStateExtra(readRetrospectiveState(dataDir, runId));
  const applied = [...(state.applied ?? []).filter((item: Applied) => item.candidateId !== entry.candidateId), entry];
  const drafts = new Set<string>(state.drafts ?? []);
  if (entry.cardId) {
    if (entry.action === "draft") drafts.add(entry.cardId);
    else drafts.delete(entry.cardId);
  }
  const merges = [...(state.merges ?? []).filter((item: Applied) => item.candidateId !== entry.candidateId)];
  if (entry.targetCardId) merges.push({ candidateId: entry.candidateId, targetCardId: entry.targetCardId });
  const latest = resolveLatestCandidateDecisions(readDecisions(dataDir, runId));
  const complete = readCandidates(dataDir, runId).every((candidate) => latest.get(candidate.id)?.action === "reject" || appliedFor({ applied, merges }, candidate.id));
  writeRetrospectiveState(dataDir, runId, complete ? "applied_to_drafts" : "decisions_recorded", { ...state, applied, drafts: [...drafts], merges });
  refreshRetrospectiveMarkdown(dataDir, runId);
}

function draftOrActiveLocked(dataDir: string, runId: string, candidate: RetrospectiveCandidate, decision: RetrospectiveDecision, enable: boolean, patch?: JsonRecord) {
  const state = readRetrospectiveState(dataDir, runId);
  const id = resolveCandidateCardIdLocked(dataDir, runId, candidate, state);
  const existing = cardsAtId(dataDir, id);
  if (existing.some((card) => !cardBelongsToCandidate(card, runId, candidate.id, id, state))) throw conflict("card ownership mismatch: " + id);
  const archived = existing.find((card) => card.status === "archived");
  if (archived) throw conflict("candidate card is archived: " + id);
  const active = existing.find((card) => card.status === "active");
  let draft = existing.find((card) => card.status === "draft");
  if (active) {
    if (draft) {
      const file = cardPath(dataDir, "draft", id);
      assertInsideDataDir(dataDir, file);
      fs.unlinkSync(file);
    }
    rebuildCardIndexLocked(dataDir);
    persistApplied(dataDir, runId, { candidateId: candidate.id, action: "active", cardId: id });
    return { ok: true as const, stage: "active" as const, card: active };
  }
  if (!draft) {
    if (decision.action === "rewrite" && !decision.rewrite) throw new Error("rewrite decision requires rewrite payload: " + candidate.id);
    draft = createDraftFromCandidateLocked(dataDir, candidateWithDecision(candidate, decision), runId, id);
  }
  if (patch && Object.keys(patch).length) draft = writeCardLocked(dataDir, patchCard(draft, patch));
  if (!enable) {
    persistApplied(dataDir, runId, { candidateId: candidate.id, action: "draft", cardId: id });
    return { ok: true as const, stage: "draft" as const, card: draft };
  }
  try {
    validateDraftForEnable(draft);
  } catch (error) {
    persistApplied(dataDir, runId, { candidateId: candidate.id, action: "draft", cardId: id });
    return { ok: false as const, stage: "enable_validation" as const, draftId: id, errors: [error instanceof Error ? error.message : String(error)] };
  }
  const card = promoteDraftLocked(dataDir, id);
  persistApplied(dataDir, runId, { candidateId: candidate.id, action: "active", cardId: id });
  return { ok: true as const, stage: "active" as const, card };
}

export function commitCandidateAction(dataDir: string, runId: string, candidateId: string, input: { action: CandidateAction; patch?: JsonRecord; reason?: string }) {
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "cards", () => {
    const candidate = requireCandidate(dataDir, runId, candidateId);
    const decisions = readDecisions(dataDir, runId);
    const latest = resolveLatestCandidateDecisions(decisions).get(candidateId);
    const status = production(dataDir, runId, candidate, readRetrospectiveState(dataDir, runId), decisions, listCards(dataDir));
    if (input.action === "skip") {
      if (status.state !== "none") throw conflict("cannot skip candidate: " + status.state);
      const decision = latest?.action === "reject" ? latest : appendDecisionLocked(dataDir, runId, { candidateId, action: "reject", reason: input.reason ?? "" });
      return { ok: true as const, stage: "rejected" as const, decision };
    }
    if (input.action !== "save_draft" && input.action !== "approve_and_enable") throw new Error("unsupported candidate action");
    if (status.state === "ambiguous_legacy_provenance") throw conflict(status.state);
    if (status.merged || latest?.action === "merge") throw conflict("apply merge decisions through ome reflect apply");
    if (status.card?.status === "archived" || latest?.action === "reject") throw conflict("candidate is archived or skipped");
    if (status.state === "produced" && !status.card) throw conflict("recorded candidate card is missing");
    const decision = latest?.action === "approve" || latest?.action === "rewrite" ? latest
      : appendDecisionLocked(dataDir, runId, { candidateId, action: "approve", reason: input.reason ?? "" });
    return draftOrActiveLocked(dataDir, runId, candidate, decision, input.action === "approve_and_enable", input.patch);
  }));
}

function mergeCandidateIntoCard(dataDir: string, candidate: RetrospectiveCandidate, card: ExperienceCard, runId: string) {
  const unique = <T>(left: T[], right: T[]) => [...new Set([...left, ...right])];
  const next = candidate.rule.trim();
  return writeCardLocked(dataDir, {
    ...card,
    category: card.category !== DEFAULT_CATEGORY ? card.category : candidate.category,
    triggers: unique(card.triggers, candidate.triggers),
    negativeTriggers: unique(card.negativeTriggers, candidate.negativeTriggers),
    topics: unique(card.topics, candidate.topics),
    intentModes: { include: unique(card.intentModes.include, candidate.intentModes.include), exclude: unique(card.intentModes.exclude, candidate.intentModes.exclude) },
    appliesTo: unique(card.appliesTo, candidate.appliesTo),
    requiredSignals: unique(card.requiredSignals, candidate.requiredSignals),
    requiredAllSignals: unique(card.requiredAllSignals, candidate.requiredAllSignals),
    blockedSignals: unique(card.blockedSignals, candidate.blockedSignals),
    applicability: { ...(card.applicability.level === "global" ? candidate.applicability : card.applicability), excludeProjects: unique(card.applicability.excludeProjects, candidate.applicability.excludeProjects) },
    sources: unique(card.sources, ["retrospective:" + runId]),
    origin: card.origin.createdBy === "manual" ? { ...card.origin, adapter: card.origin.adapter === "unknown" ? "manual" : card.origin.adapter, createdBy: "retrospective" } : card.origin,
    sourceRefs: [...new Map([
      { type: "retrospective", ref: runId },
      ...candidate.sourceRefs,
      ...card.sourceRefs,
      { type: "retrospective", ref: runId, label: "candidate:" + candidate.id },
    ].map((ref) => [`${ref.type}:${ref.ref}:${"label" in ref ? ref.label || "" : ""}`, ref])).values()],
    evidenceAnchors: [...new Map([...(card.evidenceAnchors ?? []), ...(candidate.evidenceAnchors ?? [])].map((anchor) => [JSON.stringify(anchor), anchor])).values()],
    rule: !next || card.rule.includes(next) ? card.rule : `${card.rule.trim()}\n\n${next}`,
    updatedAt: nowIso(),
  });
}

function applyPlanLocked(dataDir: string, runId: string) {
  const candidates = readCandidates(dataDir, runId);
  const history = readDecisions(dataDir, runId);
  const latest = resolveLatestCandidateDecisions(history);
  const state = readRetrospectiveState(dataDir, runId);
  const cards = listCards(dataDir);
  const reserved = new Set<string>();
  const drafts: { candidateId: string; cardId: string; title: string; action: string }[] = [];
  const merges: { candidateId: string; targetCardId: string }[] = [];
  const skipped: { candidateId: string; reason: string }[] = [];
  const errors: { candidateId: string; error: string }[] = [];
  for (const candidate of candidates) {
    const candidateId = candidate.id;
    const decision = latest.get(candidateId);
    const recorded = appliedFor(state, candidateId);
    const status = production(dataDir, runId, candidate, state, history, cards);
    if (recorded && !(recorded.action === "draft" && status.card?.status === "active")) {
      skipped.push({ candidateId, reason: "already applied" });
      continue;
    }
    if (!decision || decision.action === "reject" || decision.action === "reopen") {
      skipped.push({ candidateId, reason: decision?.action === "reject" ? "rejected" : "no decision" });
      continue;
    }
    if (status.state === "ambiguous_legacy_provenance") {
      errors.push({ candidateId, error: status.state });
      continue;
    }
    if (decision.action === "merge" || status.merged) {
      const targetCardId = status.merged ? status.card?.id : decision.targetCardId;
      if (!targetCardId || (!status.merged && !cardsAtId(dataDir, targetCardId).some((card) => card.status !== "archived"))) {
        errors.push({ candidateId, error: targetCardId ? "merge target card not found: " + targetCardId : "merge decision requires targetCardId" });
      } else merges.push({ candidateId, targetCardId });
      continue;
    }
    if (decision.action === "rewrite" && !decision.rewrite && !status.card) {
      errors.push({ candidateId, error: "rewrite decision requires rewrite payload" });
      continue;
    }
    const next = candidateWithDecision(candidate, decision);
    const cardId = resolveCandidateCardIdLocked(dataDir, runId, candidate, state, reserved, cards);
    const existing = cardsAtId(dataDir, cardId);
    if (existing.some((card) => card.status === "archived" || !cardBelongsToCandidate(card, runId, candidateId, cardId, state))) {
      errors.push({ candidateId, error: "card is archived or has an ownership mismatch: " + cardId });
      continue;
    }
    reserved.add(cardId);
    drafts.push({ candidateId, cardId, title: status.card?.title ?? next.title, action: decision.action });
  }
  return { ok: errors.length === 0, runId, dryRun: true, drafts, merges, skipped, errors, candidates, latest };
}

export function previewApplyRetrospective(dataDir: string, runId: string) {
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "cards", () => {
    const { candidates: _, latest: __, ...preview } = applyPlanLocked(dataDir, runId);
    return preview;
  }));
}

export function applyRetrospective(dataDir: string, runId: string) {
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "cards", () => {
    const plan = applyPlanLocked(dataDir, runId);
    if (!plan.ok) throw new Error(plan.errors.map(({ candidateId, error }) => `${candidateId}: ${error}`).join("; "));
    const candidates = new Map(plan.candidates.map((candidate) => [candidate.id, candidate]));
    const drafts: ExperienceCard[] = [];
    for (const { candidateId } of plan.drafts) {
      const result = draftOrActiveLocked(dataDir, runId, candidates.get(candidateId)!, plan.latest.get(candidateId)!, false);
      if (result.ok && result.stage === "draft") drafts.push(result.card);
    }
    for (const { candidateId, targetCardId } of plan.merges) {
      const card = cardsAtId(dataDir, targetCardId).find((item) => mergeProvenance(item, runId, candidateId) || item.status !== "archived");
      if (!card) throw conflict("merge target no longer exists: " + targetCardId);
      if (!mergeProvenance(card, runId, candidateId)) mergeCandidateIntoCard(dataDir, candidateWithDecision(candidates.get(candidateId)!, plan.latest.get(candidateId)!), card, runId);
      else if (card.status === "active") rebuildCardIndexLocked(dataDir);
      persistApplied(dataDir, runId, { candidateId, action: "merge", targetCardId });
    }
    if (!plan.drafts.length && !plan.merges.length && plan.candidates.length && plan.skipped.every(({ reason }) => reason !== "no decision")) {
      writeRetrospectiveState(dataDir, runId, "applied_to_drafts", appliedStateExtra(readRetrospectiveState(dataDir, runId)));
      refreshRetrospectiveMarkdown(dataDir, runId);
    }
    operationLog(dataDir, "retrospective.apply", { runId, drafts: drafts.map((card) => card.id), merges: plan.merges });
    return { ok: true, runId, drafts, merges: plan.merges };
  }));
}

export type InboxStatus = "archived_after_apply" | "applied" | "draft_ready" | "needs_reconciliation" | "rejected" | "decision_pending_apply" | "pending";

export function listCandidateInbox(dataDir: string, scope: LibraryScope = "global") {
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "cards", () => {
    const inspection = inspectCards(dataDir);
    const { cards } = inspection;
    const linked = new Set<string>();
    const rows = listRetrospectiveRuns(dataDir).flatMap((run) => {
      const state = readRetrospectiveState(dataDir, run.runId);
      const latest = resolveLatestCandidateDecisions(run.decisions);
      return run.candidates.map((candidate) => {
        const { state: produced, card, merged } = production(dataDir, run.runId, candidate, state, run.decisions, cards);
        if (card) linked.add(card.id);
        const decision = latest.get(candidate.id) ?? null;
        const status: InboxStatus = card?.status === "archived" ? "archived_after_apply"
          : card?.status === "active" || merged ? "applied"
          : card?.status === "draft" ? "draft_ready"
          : produced !== "none" ? "needs_reconciliation"
          : decision?.action === "reject" ? "rejected"
          : decision && decision.action !== "reopen" ? "decision_pending_apply" : "pending";
        return { key: `cand:${scope}:${run.runId}:${candidate.id}`, scope, runId: run.runId, candidateId: candidate.id, createdAt: String(run.createdAt), candidate, card, status, decision,
          cardId: card?.id ?? resolveCandidateCardIdLocked(dataDir, run.runId, candidate, state, undefined, cards),
          canSkip: produced === "none" && !inspection.issues.length && status !== "rejected",
          canUndoSkip: produced === "none" && !inspection.issues.length && status === "rejected" };
      });
    });
    const standaloneDrafts = cards.filter((card) => card.status === "draft" && !linked.has(card.id)).map((card) => ({ key: `draft:${scope}:${card.id}`, scope, card, status: "draft_ready" as const }));
    const pending = [...rows.filter((row) => ["pending", "decision_pending_apply", "draft_ready", "needs_reconciliation"].includes(row.status)), ...standaloneDrafts];
    return { rows: [...rows, ...standaloneDrafts], pending, rejected: rows.filter((row) => row.status === "rejected"),
      active: cards.filter((card) => card.status === "active"), archived: cards.filter((card) => card.status === "archived"), issues: inspection.issues };
  }));
}
