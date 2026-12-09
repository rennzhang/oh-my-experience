import {
  extractCardRuleClauses,
  getCard,
  resolveLibraryStack,
  type ExperienceCard,
  type LibraryScope,
} from "../../core/src/index.js";

export interface ParsedShowTarget {
  raw: string;
  scope: LibraryScope | "auto";
  id: string;
  selectors: string[];
}

export interface ResolvedShowItem {
  id: string;
  title: string;
  scope: LibraryScope;
  category: string;
  risk: string;
  recallPolicy: string;
  summary?: string;
  rule?: string;
  clauses?: Array<{ id: string; label: string; text: string }>;
  missingClauses?: string[];
  triggers?: string[];
  negativeTriggers?: string[];
  appliesTo?: string[];
  body?: string;
}

export function shouldUseLegacyShow(positionals: string[], flags: Record<string, any>): boolean {
  const targets = positionals.slice(2);
  if (targets.length !== 1) return false;
  if (targets[0].includes(":")) return false;
  return !flags.field && !flags.fields && !flags.clause && !flags.clauses;
}

export function parseShowTargets(positionals: string[], flags: Record<string, any>): ParsedShowTarget[] {
  const rawTargets = positionals.slice(2);
  if (!rawTargets.length) {
    throw new Error("usage: ome experience show <id[:summary,1,3]> [<id2[:...]> ...] [--field ...] [--clause ...]");
  }
  const flagSelectors = [
    ...splitCsv(flags.field),
    ...splitCsv(flags.fields),
    ...splitCsv(flags.section),
    ...splitCsv(flags.clause),
    ...splitCsv(flags.clauses),
  ];

  return rawTargets.map((raw) => {
    const parts = raw.split(":");
    let scope: LibraryScope | "auto" = "auto";
    let cursor = 0;
    if ((parts[0] === "project" || parts[0] === "global") && parts.length >= 2) {
      scope = parts[0];
      cursor = 1;
    }
    const id = (parts[cursor] || "").trim();
    if (!id) throw new Error(`invalid experience target: ${raw}`);
    const inlineSelectors = parts.slice(cursor + 1).flatMap(splitCsv);
    const selectors = inlineSelectors.length
      ? inlineSelectors
      : flagSelectors.length
        ? flagSelectors
        : ["summary", "rule"];
    return { raw, scope, id, selectors };
  });
}

export function resolveBatchShowItems(
  dataDir: string,
  cwd: string,
  explicitScope: string | undefined,
  targets: ParsedShowTarget[],
): ResolvedShowItem[] {
  const stack = resolveLibraryStack(dataDir, cwd);
  const normalizedExplicitScope = explicitScope ? explicitScope.trim().toLowerCase() : "";
  if (normalizedExplicitScope && !["global", "project"].includes(normalizedExplicitScope)) {
    throw new Error("unknown scope: use global or project");
  }

  return targets.map((target) => {
    const effectiveScope = target.scope !== "auto"
      ? target.scope
      : (normalizedExplicitScope as LibraryScope | "") || "auto";
    const { card, scope } = loadCardForTarget(stack, dataDir, target.id, effectiveScope);
    return projectCardBySelectors(card, scope, target.selectors);
  });
}

export function formatBatchShowText(items: ResolvedShowItem[]): string {
  return items.map((item) => {
    const lines = [`## ${item.title} (${item.id}) [${item.scope}]`];
    if (item.summary !== undefined) {
      lines.push(`基础说明：${item.summary}`);
    }
    if (item.clauses?.length) {
      lines.push("适用细则：");
      for (const clause of item.clauses) {
        lines.push(`- ${clause.label}：${clause.text}`);
      }
    }
    if (item.missingClauses?.length) {
      lines.push(`未找到条目：${item.missingClauses.join(", ")}`);
    }
    if (item.rule !== undefined) {
      lines.push("完整规则：");
      lines.push(item.rule);
    }
    if (item.triggers !== undefined) {
      lines.push(`适用场景：${item.triggers.join("; ") || "(无)"}`);
    }
    if (item.negativeTriggers !== undefined) {
      lines.push(`不适用场景：${item.negativeTriggers.join("; ") || "(无)"}`);
    }
    if (item.appliesTo !== undefined) {
      lines.push(`适用阶段：${item.appliesTo.join(", ") || "(未标注)"}`);
    }
    if (item.body !== undefined) {
      lines.push(item.body);
    }
    return lines.join("\n");
  }).join("\n\n");
}

function loadCardForTarget(
  stack: ReturnType<typeof resolveLibraryStack>,
  dataDir: string,
  id: string,
  scope: LibraryScope | "auto",
): { card: ExperienceCard; scope: LibraryScope } {
  const candidates = scope === "auto"
    ? [...stack.libraries].sort((a, b) => (a.scope === "project" ? -1 : 1) - (b.scope === "project" ? -1 : 1))
    : stack.libraries.filter((lib) => lib.scope === scope);

  for (const lib of candidates) {
    if (!lib.readable) continue;
    try {
      return { card: getCard(lib.dataDir, id), scope: lib.scope };
    } catch {
      // Try next library in stack.
    }
  }
  if (scope === "global" || scope === "auto") {
    return { card: getCard(dataDir, id), scope: "global" };
  }
  throw new Error(`card not found in ${scope} library: ${id}`);
}

function projectCardBySelectors(
  card: ExperienceCard,
  scope: LibraryScope,
  selectors: string[],
): ResolvedShowItem {
  const item: ResolvedShowItem = {
    id: card.id,
    title: card.title,
    scope,
    category: card.category,
    risk: card.risk,
    recallPolicy: card.recallPolicy,
  };
  const parsedClauses = extractCardRuleClauses(card.rule);
  const selectedClauses: Array<{ id: string; label: string; text: string }> = [];
  const seenClauseIds = new Set<string>();
  const missingClauses: string[] = [];

  for (const rawSel of selectors) {
    const sel = rawSel.trim().toLowerCase();
    if (!sel) continue;
    if (["summary", "经验总结"].includes(sel)) {
      item.summary = card.summary;
    } else if (["rule", "可复用规则"].includes(sel)) {
      item.rule = card.rule;
    } else if (["triggers", "trigger", "触发时机"].includes(sel)) {
      item.triggers = card.triggers;
    } else if (["negative-triggers", "negative", "不触发"].includes(sel)) {
      item.negativeTriggers = card.negativeTriggers;
    } else if (["applies-to", "applies_to", "phase", "适用阶段"].includes(sel)) {
      item.appliesTo = card.appliesTo;
    } else if (sel === "body") {
      item.body = card.body;
    } else if (sel === "meta") {
      item.summary = item.summary ?? card.summary;
      item.appliesTo = item.appliesTo ?? card.appliesTo;
    } else {
      const clauseKey = sel.replace(/^(?:rule\.|c)/, "");
      const found = parsedClauses.find((c) => c.id.toLowerCase() === clauseKey || c.id.toLowerCase() === sel)
        || (/^\d+$/.test(clauseKey) ? parsedClauses[Number(clauseKey) - 1] : undefined);
      if (found) {
        if (!seenClauseIds.has(found.id)) {
          seenClauseIds.add(found.id);
          selectedClauses.push(found);
        }
      } else if (!parsedClauses.length && ["1", "p1"].includes(clauseKey)) {
        item.rule = item.rule ?? card.rule;
      } else {
        missingClauses.push(rawSel);
      }
    }
  }

  if (selectedClauses.length) item.clauses = selectedClauses;
  if (missingClauses.length) item.missingClauses = missingClauses;
  return item;
}

function splitCsv(value: unknown): string[] {
  if (value === undefined || value === null || value === false) return [];
  return String(value)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}
