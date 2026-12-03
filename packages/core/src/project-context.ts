import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ProjectContextSchema, type Applicability, type ProjectContext } from "./schema.js";
import { hashText } from "./storage.js";

const PROJECT_MARKERS = [".git", ".oh-my-experience", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "AGENTS.md", "CLAUDE.md"];

export function detectProjectContext(cwd: string | null | undefined = process.cwd()): ProjectContext {
  if (!cwd) return ProjectContextSchema.parse({ source: "none" });
  const resolvedCwd = path.resolve(cwd);
  const root = findProjectRoot(resolvedCwd);
  if (!root) {
    return ProjectContextSchema.parse({ cwd: resolvedCwd, root: null, source: "none" });
  }
  const packageName = readPackageName(root);
  const remote = readGitRemote(root);
  const worktreeRoots = remote ? [] : readGitWorktreeRoots(root);
  const mainRoot = worktreeRoots[0] || null;
  const projectKey = normalizeProjectKey(remote) || packageName || path.basename(mainRoot || root);
  const projectAliases = uniqueAliases([
    ...projectKeyAliases(projectKey),
    packageName,
    path.basename(root),
    mainRoot ? path.basename(mainRoot) : null,
  ]);
  const modulePath = path.relative(root, resolvedCwd) || ".";
  return ProjectContextSchema.parse({
    cwd: resolvedCwd,
    root,
    projectKey,
    projectAliases,
    modulePath,
    packageName,
    source: (remote || worktreeRoots.length) ? "git" : packageName ? "package" : "path",
  });
}

export function sanitizeProjectContext(context: ProjectContext): Record<string, unknown> {
  return {
    hasProject: Boolean(context.projectKey),
    projectKeyHash: context.projectKey ? hashText(context.projectKey) : null,
    modulePathHash: context.modulePath ? hashText(context.modulePath) : null,
    source: context.source,
  };
}

export function projectKeyAliases(projectKey: string | null | undefined): string[] {
  const normalized = normalizeProjectKey(projectKey);
  if (!normalized) return [];
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 3) {
    return uniqueAliases([normalized, parts.slice(1).join("/"), parts.at(-1)]);
  }
  return [normalized];
}

export function projectFamilyKey(projectKey: string | null | undefined): string | null {
  if (!projectKey) return null;
  const parts = String(projectKey).split("/").filter(Boolean);
  if (parts.length >= 2 && parts[0].includes(".")) return parts.slice(0, 2).join("/");
  if (parts.length >= 2) return parts.slice(0, -1).join("/");
  return projectKey;
}

function findProjectRoot(start: string): string | null {
  let current = fs.existsSync(start) && fs.statSync(start).isDirectory() ? start : path.dirname(start);
  while (true) {
    if (PROJECT_MARKERS.some((marker) => fs.existsSync(path.join(current, marker)))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function readPackageName(root: string): string | null {
  const packageJson = path.join(root, "package.json");
  if (!fs.existsSync(packageJson)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJson, "utf8"));
    return typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : null;
  } catch {
    return null;
  }
}

function readGitRemote(root: string): string | null {
  if (!fs.existsSync(path.join(root, ".git"))) return null;
  try {
    const value = execFileSync("git", ["-C", root, "config", "--get", "remote.origin.url"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    }).trim();
    return value || null;
  } catch {
    return null;
  }
}

function uniqueAliases(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const value of values) {
    const alias = String(value || "").trim();
    const key = alias.toLowerCase();
    if (!alias || seen.has(key)) continue;
    seen.add(key);
    aliases.push(alias);
  }
  return aliases;
}

function readGitWorktreeRoots(root: string): string[] {
  if (!fs.existsSync(path.join(root, ".git"))) return [];
  try {
    return execFileSync("git", ["-C", root, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    })
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function normalizeProjectKey(remote: string | null | undefined): string | null {
  if (!remote) return null;
  const trimmed = remote.trim().replace(/\.git$/, "");
  const ssh = /^git@([^:]+):(.+)$/.exec(trimmed);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  try {
    const url = new URL(trimmed);
    return `${url.host}${url.pathname}`.replace(/\/+$/, "").replace(/^(.+?)\/+/, "$1/");
  } catch {
    return trimmed || null;
  }
}

export function effectiveProjectKeys(applicability: Applicability | undefined): string[] {
  const keys = uniqueNonEmpty(applicability?.projectKeys);
  if (keys.length) return keys;
  const single = String(applicability?.projectKey || "").trim();
  return single ? [single] : [];
}

export function isApplicable(card: { applicability?: Applicability }, context: ProjectContext | null): boolean {
  const applicability = card.applicability;
  if (!applicability) return true;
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

export function excludedProjectMatches(excludeProjects: string[] | undefined, context: ProjectContext | null): boolean {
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

export function uniqueNonEmpty(values: Array<string | null | undefined> | undefined): string[] {
  return Array.from(new Set((values || []).map((value) => String(value || "").trim()).filter(Boolean)));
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
