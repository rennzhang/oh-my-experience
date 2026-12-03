import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  DEFAULT_CATEGORY,
  RetrospectiveAuditSchema,
  RetrospectiveCandidateSchema,
  RetrospectiveDecisionSchema,
  type RetrospectiveAudit,
  type RetrospectiveCandidate,
  type RetrospectiveDecision,
} from "./schema.js";
import { normalizeOperationPhases } from "./operation-phases.js";
import { assertNoActiveWritingBatchForRunLocked, commitSweepCandidatesLocked, conflict } from "./sweep.js";
import { verifyCandidateSourceAnchors, type UserMessageIndex } from "./user-index.js";
import { resolveLatestCandidateDecisions } from "./retrospective-actions.js";
import { inferCategory, normalizeCategory } from "./categories.js";
import {
  appendJsonl,
  hashText,
  layout,
  nowIso,
  operationLog,
  readJson,
  slugify,
  withLock,
  writeJsonAtomic,
  writeTextAtomic,
} from "./storage.js";

type JsonRecord = Record<string, any>;
export type WriteCandidatesOptions = {
  audit?: JsonRecord | RetrospectiveAudit | null;
  allowIncompleteAudit?: boolean;
  incompleteAuditReason?: string;
  sweepBatch?: string;
  strictAnchors?: boolean;
  evidenceIndex?: Pick<UserMessageIndex, "messages">;
};
const EXPERIENCE_REVIEW_FILE = "experience-review.md";

export function createRetrospectiveRun(dataDir: string, {
  title = "retrospective",
  focus = "",
  guideRef = null,
  guideHash = null,
}: {
  title?: string;
  focus?: string;
  guideRef?: string | null;
  guideHash?: string | null;
} = {}) {
  return withLock(dataDir, "retrospectives", () => {
    const reviewFocus = String(focus || "").trim();
    const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}-${slugify(title).slice(0, 24)}`;
    const runDir = retrospectiveDir(dataDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const input = {
      runId,
      state: "created",
      focus: reviewFocus,
      sources: [],
      guideRef,
      guideHash,
      createdAt: nowIso(),
    };
    writeJsonAtomic(path.join(runDir, "input.json"), input, dataDir);
    writeJsonAtomic(path.join(runDir, "state.json"), { runId, state: "created", candidatesRevision: 0, updatedAt: nowIso() }, dataDir);
    writeJsonAtomic(path.join(runDir, "candidates.json"), { runId, candidatesRevision: 0, candidates: [] }, dataDir);
    writeTextAtomic(path.join(runDir, EXPERIENCE_REVIEW_FILE), retrospectiveSkeleton(runId), dataDir);
    operationLog(dataDir, "retrospective.create", { runId });
    return { runId, runDir, state: "created", focus: reviewFocus, sources: [], guideRef, guideHash };
  });
}

export function listRetrospectiveRuns(dataDir: string) {
  const root = layout(dataDir).retrospectives;
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root)
    .filter((entry) => ["input.json", "candidates.json"].some((file) => fs.existsSync(path.join(root, entry, file))))
    .map((runId) => getRetrospectiveRun(dataDir, runId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getRetrospectiveRun(dataDir: string, runId: string) {
  const runDir = retrospectiveDir(dataDir, runId);
  const input = readJson<JsonRecord>(path.join(runDir, "input.json"), {});
  const candidates = readCandidates(dataDir, runId);
  const decisions = readDecisions(dataDir, runId);
  const audit = readRetrospectiveAudit(dataDir, runId);
  return {
    runId,
    runDir,
    state: deriveRetrospectiveState(runDir, candidates, decisions),
    createdAt: input.createdAt || "",
    focus: String(input.focus || ""),
    sources: Array.isArray(input.sources) ? input.sources : [],
    guideRef: input.guideRef || null,
    guideHash: input.guideHash || null,
    audit,
    auditIncomplete: Boolean(audit?.incomplete),
    candidates,
    decisions,
  };
}

export function writeCandidates(dataDir: string, runId: string, candidates: JsonRecord[], options: WriteCandidatesOptions = {}): RetrospectiveCandidate[] {
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "sweep", () => writeCandidatesLocked(dataDir, runId, candidates, options)));
}

export function addCandidateToRetrospective(dataDir: string, runId: string, candidate: JsonRecord, options: WriteCandidatesOptions = {}): RetrospectiveCandidate[] {
  return withLock(dataDir, "retrospectives", () => withLock(dataDir, "sweep", () => {
    if (options.sweepBatch) throw new Error("sweep commits must supply the full candidate file");
    return writeCandidatesLocked(dataDir, runId, [...readCandidates(dataDir, runId), candidate], options);
  }));
}

function writeCandidatesLocked(dataDir: string, runId: string, candidates: JsonRecord[], options: WriteCandidatesOptions) {
  const file = path.join(retrospectiveDir(dataDir, runId), "candidates.json");
  if (!options.sweepBatch) assertNoActiveWritingBatchForRunLocked(dataDir, runId);
  if (options.sweepBatch && options.allowIncompleteAudit) throw new Error("sweep batches require a complete source audit");
  const parsed = candidates.map((candidate) => RetrospectiveCandidateSchema.parse({ ...candidate, runId }));
  const current = readJson<{ candidatesRevision?: number; candidates: JsonRecord[] }>(file, { candidates: [] });
  const revision = current.candidatesRevision ?? 0;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) throw conflict("invalid candidatesRevision");
  const audit = resolveRetrospectiveAudit(dataDir, runId, options);
  assertUniqueCandidateIds(parsed);
  const write = (candidatesRevision: number, replace: boolean) => {
    if (replace) writeJsonAtomic(file, { runId, candidatesRevision, audit, candidates: parsed }, dataDir);
    const state = readRetrospectiveState(dataDir, runId);
    if (replace || state?.candidatesRevision !== candidatesRevision) {
      writeRetrospectiveState(dataDir, runId, "candidates_generated", { ...appliedStateExtra(state), candidatesRevision });
    }
    refreshRetrospectiveMarkdown(dataDir, runId);
    if (replace) operationLog(dataDir, "retrospective.candidates.write", { runId, candidates: parsed.length, auditIncomplete: audit.incomplete });
  };
  if (options.sweepBatch) {
    commitSweepCandidatesLocked(dataDir, options.sweepBatch, { runId, candidates: parsed, revision, currentDigest: hashText(JSON.stringify(current.candidates)), write });
  } else {
    if (options.strictAnchors) {
      const verification = verifyCandidateSourceAnchors(parsed, options.evidenceIndex ?? { messages: [] });
      if (!verification.ok) throw new Error("strict evidence anchors failed: " + JSON.stringify(verification.errors));
    }
    write(revision + 1, true);
  }
  return parsed;
}

function assertUniqueCandidateIds(candidates: RetrospectiveCandidate[]): void {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) throw new Error(`duplicate retrospective candidate id: ${candidate.id}`);
    seen.add(candidate.id);
  }
}

export function readCandidates(dataDir: string, runId: string): RetrospectiveCandidate[] {
  const raw = readJson<{ runId: string; candidates: JsonRecord[] }>(path.join(retrospectiveDir(dataDir, runId), "candidates.json"), { runId, candidates: [] });
  return raw.candidates.map((candidate) => RetrospectiveCandidateSchema.parse(candidate));
}

export function readRetrospectiveAudit(dataDir: string, runId: string): RetrospectiveAudit | null {
  const raw = readJson<JsonRecord>(path.join(retrospectiveDir(dataDir, runId), "candidates.json"), { runId, candidates: [] });
  if (!raw.audit) return null;
  return RetrospectiveAuditSchema.parse(raw.audit);
}

function resolveRetrospectiveAudit(dataDir: string, runId: string, options: WriteCandidatesOptions): RetrospectiveAudit {
  const explicit = options.audit ? RetrospectiveAuditSchema.parse(options.audit) : null;
  const existing = explicit || readRetrospectiveAudit(dataDir, runId);
  if (existing) {
    validateRetrospectiveAudit(existing, Boolean(options.allowIncompleteAudit));
    return existing;
  }
  if (!options.allowIncompleteAudit) {
    throw new Error("retrospective source audit is required before writing candidates; provide top-level audit or use --allow-incomplete-audit");
  }
  return RetrospectiveAuditSchema.parse({
    scope: "unknown",
    focusLens: "",
    sourceCoverage: "unknown",
    incomplete: true,
    incompleteReason: options.incompleteAuditReason || "candidate write explicitly allowed without a complete source audit",
  });
}

const NATIVE_SCAN_COVERAGES = new Set<RetrospectiveAudit["sourceCoverage"]>(["all-accessible", "bounded"]);

export function validateRetrospectiveAudit(audit: RetrospectiveAudit, allowIncomplete: boolean): void {
  const missing = [
    ["sourceCoverage", audit.sourceCoverage !== "unknown" ? 1 : 0],
    ["searchedSources", audit.searchedSources.length],
    ["noiseFilters", audit.noiseFilters.length],
    ["evidenceClusters", audit.evidenceClusters.length],
    ["activeCardOverlapQa", audit.activeCardOverlapQa.trim().length],
  ].filter(([, length]) => !length).map(([field]) => field);
  if (NATIVE_SCAN_COVERAGES.has(audit.sourceCoverage)) {
    if (!audit.userOnlyIndexBuilt) missing.push("userOnlyIndexBuilt=true");
    if (!audit.nativeSourcesCovered.length) missing.push("nativeSourcesCovered");
    if (!audit.queryFamilies.length) missing.push("queryFamilies");
    if (!audit.contextReplaySamples.length) missing.push("contextReplaySamples");
    if (audit.spoolSupplement === "unknown") missing.push("spoolSupplement");
  }
  if (audit.incomplete) missing.push("incomplete=false");
  if (missing.length && !allowIncomplete) {
    throw new Error(`retrospective source audit is incomplete: ${missing.join(", ")}; complete the audit or use --allow-incomplete-audit`);
  }
}

export function appendDecisionLocked(dataDir: string, runId: string, decision: Omit<RetrospectiveDecision, "id" | "createdAt"> & { createdAt?: string }): RetrospectiveDecision {
  const parsed = RetrospectiveDecisionSchema.parse({ ...decision, id: crypto.randomUUID(), createdAt: decision.createdAt || nowIso() });
  appendJsonl(path.join(retrospectiveDir(dataDir, runId), "decisions.jsonl"), parsed, dataDir);
  writeRetrospectiveState(dataDir, runId, "decisions_recorded", appliedStateExtra(readRetrospectiveState(dataDir, runId)));
  refreshRetrospectiveMarkdown(dataDir, runId);
  operationLog(dataDir, "retrospective.decision", { runId, candidateId: parsed.candidateId, action: parsed.action });
  return parsed;
}

export function readDecisions(dataDir: string, runId: string): RetrospectiveDecision[] {
  const file = path.join(retrospectiveDir(dataDir, runId), "decisions.jsonl");
  const contents = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return contents.split("\n").flatMap((line, lineIndex) => {
    if (!line.trim()) return [];
    const decision = RetrospectiveDecisionSchema.parse(JSON.parse(line));
    return [{ ...decision, id: decision.id ?? `legacy:${lineIndex}:${decision.createdAt}` }];
  });
}

export function retrospectiveDir(dataDir: string, runId: string): string {
  if (!runId || runId === "." || runId === ".." || /[\/\\\0]/.test(runId)) throw new Error("invalid retrospective run ID");
  return path.join(layout(dataDir).retrospectives, runId);
}


export function candidateFromLesson(runId: string, lesson: JsonRecord): RetrospectiveCandidate {
  const title = lesson.title || "Untitled lesson";
  const criteria = asRecord(lesson.criteria);
  const recall = asRecord(lesson.recall);
  const engineHints = asRecord(lesson.engine_hints);
  return RetrospectiveCandidateSchema.parse({
    id: slugify(`${title}-${hashText(JSON.stringify(lesson)).slice(0, 8)}`),
    runId,
    title,
    category: normalizeCategory(lesson.category || lesson.categoryName || inferCategory(lesson)),
    summary: lesson.summary,
    rule: lesson.rule,
    triggers: firstFilledArray(recall.triggers, criteria.use_when, lesson.triggers),
    negativeTriggers: firstFilledArray(criteria.ignore_when, lesson.negativeTriggers),
    topics: firstFilledArray(recall.topics, lesson.topics),
    intentModes: criteria.intent_modes || lesson.intentModes || {},
    appliesTo: normalizeOperationPhases(lesson.applies_to ?? lesson.appliesTo),
    requiredSignals: firstFilledArray(engineHints.positive, lesson.requiredSignals),
    requiredAllSignals: firstFilledArray(engineHints.required_all, engineHints.requiredAll, lesson.requiredAllSignals),
    blockedSignals: firstFilledArray(engineHints.negative, lesson.blockedSignals),
    applicability: normalizeScope(firstFilledRecord(lesson.scope, lesson.applicability)),
    evidence: Array.isArray(lesson.evidence) ? lesson.evidence : [],
    evidenceAnchors: lesson.evidenceAnchors,
    origin: lesson.origin || {},
    sourceRefs: Array.isArray(lesson.sourceRefs) ? lesson.sourceRefs : [],
    conflicts: Array.isArray(lesson.conflicts) ? lesson.conflicts : [],
    risk: recall.risk || lesson.risk || "medium",
    recallPolicy: recall.policy || lesson.recallPolicy || "should",
  });
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

// Candidate input files are hand/agent authored, so the same field shows up either
// nested (recall.triggers, scope) or flat (triggers, applicability). Reading only one
// shape silently drops the other and the loss is invisible until the review page renders.
function firstFilledArray(...values: unknown[]): string[] {
  for (const value of values) {
    const items = toStringArray(value);
    if (items.length) return items;
  }
  return [];
}

function firstFilledRecord(...values: unknown[]): JsonRecord {
  for (const value of values) {
    const record = asRecord(value);
    if (Object.keys(record).length) return record;
  }
  return {};
}

function normalizeScope(value: unknown): JsonRecord {
  const input = asRecord(value);
  return {
    ...input,
    projectKey: input.projectKey ?? input.project_key ?? null,
    projectKeys: firstFilledArray(input.projectKeys, input.project_keys),
    workflowProjects: firstFilledArray(input.workflowProjects, input.workflow_projects),
    modulePath: input.modulePath ?? input.module_path ?? null,
    excludeProjects: firstFilledArray(input.excludeProjects, input.exclude_projects),
  };
}

function deriveRetrospectiveState(runDir: string, candidates: RetrospectiveCandidate[], decisions: RetrospectiveDecision[]): string {
  const state = readJson<JsonRecord | null>(path.join(runDir, "state.json"), null);
  if (state?.state) return state.state;
  if (fs.existsSync(path.join(runDir, "error.json"))) return "failed";
  if (decisions.length > 0) return "decisions_recorded";
  if (candidates.length > 0) return "candidates_generated";
  return "created";
}

export function writeRetrospectiveState(dataDir: string, runId: string, state: string, extra: JsonRecord = {}): void {
  writeJsonAtomic(path.join(retrospectiveDir(dataDir, runId), "state.json"), {
    runId,
    state,
    updatedAt: nowIso(),
    ...extra,
  }, dataDir);
}

export function readRetrospectiveState(dataDir: string, runId: string): JsonRecord | null {
  return readJson<JsonRecord | null>(path.join(retrospectiveDir(dataDir, runId), "state.json"), null);
}

export function appliedStateExtra(state: JsonRecord | null): JsonRecord {
  if (!state) return {};
  return {
    candidatesRevision: state.candidatesRevision ?? 0,
    drafts: Array.isArray(state.drafts) ? state.drafts : [],
    merges: Array.isArray(state.merges) ? state.merges : [],
    applied: Array.isArray(state.applied) ? state.applied : [],
  };
}


function retrospectiveSkeleton(runId: string): string {
  return `# 经验草稿审批

状态：created
复盘编号：${runId}

生成草稿后，每条经验都会按「经验总结 / 触发时机 / 可复用规则 / 审批意见」展示。确认入库前不会生效。
`;
}

export function refreshRetrospectiveMarkdown(dataDir: string, runId: string): void {
  const runDir = retrospectiveDir(dataDir, runId);
  const candidates = readCandidates(dataDir, runId);
  const audit = readRetrospectiveAudit(dataDir, runId);
  const decisions = readDecisions(dataDir, runId);
  const state = deriveRetrospectiveState(runDir, candidates, decisions);
  writeTextAtomic(path.join(runDir, EXPERIENCE_REVIEW_FILE), renderRetrospectiveMarkdown(runId, state, audit, candidates, decisions), dataDir);
}

function renderRetrospectiveMarkdown(runId: string, state: string, audit: RetrospectiveAudit | null, candidates: RetrospectiveCandidate[], decisions: RetrospectiveDecision[]): string {
  const latestDecision = resolveLatestCandidateDecisions(decisions);
  const sections = sortCandidatesForReview(candidates).map((candidate, index) => {
    const triggerText = [
      candidate.triggers.map((trigger) => `- ${trigger}`).join("\n") || "- 待补充",
      candidate.negativeTriggers.length ? ["不触发：", candidate.negativeTriggers.map((trigger) => `- ${trigger}`).join("\n")].join("\n") : "",
    ].filter(Boolean).join("\n\n");
    return [
      `## 经验 ${index + 1}：${candidate.title}`,
      "### 经验总结",
      candidate.summary,
      "### 触发时机",
      triggerText,
      "### 可复用规则",
      "以下内容是激活后会进入 Agent 上下文的规则正文：",
      fencedMarkdownBlock(candidate.rule, "agent-rule"),
      "### 审批意见",
      renderDecisionBlock(latestDecision.get(candidate.id)),
    ].join("\n\n");
  });
  return [
    "# 经验草稿审批",
    `状态：${state}`,
    `复盘编号：${runId}`,
    renderAuditStatus(audit),
    ...sections,
  ].filter(Boolean).join("\n\n").trimEnd() + "\n";
}

const REVIEW_LEVEL_ORDER: Record<string, number> = { global: 0, "project-family": 1, project: 2 };
const REVIEW_POLICY_ORDER: Record<string, number> = { must: 0, should: 1, summary: 2, off: 3 };
const REVIEW_CONFIDENCE_ORDER: Record<string, number> = { high: 0, medium: 1, low: 2 };

export function sortCandidatesForReview(candidates: RetrospectiveCandidate[]): RetrospectiveCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => compareReviewCandidates(left, right))
    .map((item) => item.candidate);
}

function compareReviewCandidates(
  left: { candidate: RetrospectiveCandidate; index: number },
  right: { candidate: RetrospectiveCandidate; index: number },
): number {
  return reviewLevelRank(left.candidate) - reviewLevelRank(right.candidate)
    || reviewBreadth(right.candidate) - reviewBreadth(left.candidate)
    || reviewPolicyRank(left.candidate) - reviewPolicyRank(right.candidate)
    || reviewConfidenceRank(left.candidate) - reviewConfidenceRank(right.candidate)
    || left.index - right.index;
}

function reviewLevelRank(candidate: RetrospectiveCandidate): number {
  return REVIEW_LEVEL_ORDER[candidate.applicability.level] ?? REVIEW_LEVEL_ORDER.project;
}

function reviewPolicyRank(candidate: RetrospectiveCandidate): number {
  return REVIEW_POLICY_ORDER[candidate.recallPolicy] ?? REVIEW_POLICY_ORDER.should;
}

function reviewConfidenceRank(candidate: RetrospectiveCandidate): number {
  return REVIEW_CONFIDENCE_ORDER[candidate.applicability.confidence] ?? REVIEW_CONFIDENCE_ORDER.medium;
}

function reviewBreadth(candidate: RetrospectiveCandidate): number {
  return Math.max(candidate.sourceRefs.length, candidate.evidence.length);
}

function fencedMarkdownBlock(content: string, info = ""): string {
  const text = content.trimEnd();
  const backtickRuns = text.match(/`{3,}/g) || [];
  const longestRun = backtickRuns.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const suffix = info ? info : "";
  return `${fence}${suffix}\n${text}\n${fence}`;
}

function renderAuditStatus(audit: RetrospectiveAudit | null): string {
  if (!audit) return "";
  if (audit.incomplete) {
    const reason = audit.incompleteReason ? `：${audit.incompleteReason}` : "";
    return `审计：不完整${reason}`;
  }
  const focusLens = audit.focusLens.trim() || legacyFocusLens(audit.scope);
  const sourceCoverage = audit.sourceCoverage !== "unknown" ? audit.sourceCoverage : legacySourceCoverage(audit.scope);
  const userIndex = audit.userOnlyIndexBuilt ? "user-index=yes" : "user-index=no";
  const nativeSources = audit.nativeSourcesCovered.length ? `native=${audit.nativeSourcesCovered.join(",")}` : "native=none";
  return `审计：coverage=${sourceCoverage} / focus=${focusLens} / ${userIndex} / ${nativeSources} / sources=${audit.searchedSources.length} / gaps=${audit.remainingEvidenceGaps.length}`;
}

function legacyFocusLens(scope: RetrospectiveAudit["scope"]): string {
  if (scope === "focused") return "focused (legacy)";
  return "none";
}

function legacySourceCoverage(scope: RetrospectiveAudit["scope"]): RetrospectiveAudit["sourceCoverage"] | "legacy-broad" | "legacy-focused" {
  if (scope === "all-history") return "all-accessible";
  if (scope === "manual") return "manual";
  if (scope === "broad") return "legacy-broad";
  if (scope === "focused") return "legacy-focused";
  return "unknown";
}

function renderDecisionBlock(decision: RetrospectiveDecision | undefined): string {
  if (decision?.action === "reopen") return "> 审批：待审批（已撤销跳过）";
  if (!decision) {
    return [
      "> 审批：待定",
      ">",
      "> 可写：通过 / 不通过 / 修改为…… / 合并到……",
    ].join("\n");
  }
  return [
    `> 审批：${decision.action}`,
    decision.reason ? `> 意见：${decision.reason}` : "",
    decision.targetCardId ? `> 合并目标：${decision.targetCardId}` : "",
    decision.rewrite ? `> 改写：${JSON.stringify(decision.rewrite)}` : "",
  ].filter(Boolean).join("\n");
}

export function candidateWithDecision(candidate: RetrospectiveCandidate, decision: RetrospectiveDecision): RetrospectiveCandidate {
  const rewrite = decision.rewrite || {};
  return RetrospectiveCandidateSchema.parse({
    ...candidate,
    ...rewrite,
    runId: candidate.runId,
    id: candidate.id,
    origin: candidate.origin,
    sourceRefs: candidate.sourceRefs,
    evidence: candidate.evidence,
    evidenceAnchors: candidate.evidenceAnchors,
    category: normalizeCategory(rewrite.category || candidate.category),
    applicability: rewrite.scope || rewrite.applicability ? normalizeScope(rewrite.scope ?? rewrite.applicability) : candidate.applicability,
  });
}
