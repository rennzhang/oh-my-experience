import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson, withLock, writeJsonAtomic } from "../../../../core/src/storage.js";

type HookOptions = { agyHome?: string; t3Home?: string | null; bin?: string; dataDir?: string | null; dryRun?: boolean; includeStop?: boolean };
type HookConfig = Record<string, unknown>;
const hookGroup = "oh-my-experience";

export function resolveAgyHome(): string {
  return path.join(os.homedir(), ".gemini");
}

export function resolveT3Home(): string {
  return path.join(os.homedir(), ".t3");
}

export function discoverT3AgyProfiles(t3Home: string | null = resolveT3Home()): string[] {
  if (!t3Home) return [];
  const root = path.join(t3Home, "userdata", "providers", "antigravity");
  if (!fs.existsSync(root)) return [];
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => path.join(root, entry.name))
      .filter((dir) => fs.existsSync(path.join(dir, "config")) || fs.existsSync(path.join(dir, "antigravity-acp")))
      .sort();
  } catch {
    return [];
  }
}

function targetProfiles(options: HookOptions): string[] {
  if (options.t3Home !== undefined) return discoverT3AgyProfiles(options.t3Home);
  if (options.agyHome !== undefined && path.resolve(options.agyHome) !== path.resolve(resolveAgyHome())) return [];
  return discoverT3AgyProfiles(resolveT3Home());
}

export function agyHookPlan({ agyHome = resolveAgyHome(), bin = "ome", dataDir }: HookOptions = {}) {
  const args = [bin, "hook", "run", "--provider", "agy", "--json"];
  if (dataDir) args.push("--data-dir", dataDir);
  return {
    ok: true,
    provider: "agy",
    installTarget: "global",
    root: agyHome,
    target: path.join(agyHome, "config", "hooks.json"),
    hook: { type: "command", command: args.map(shellArg).join(" "), timeout: 5 },
  };
}

export function agyHookStatus(options: HookOptions = {}) {
  const plan = agyHookPlan(options);
  const group = readConfig(plan.target)[hookGroup];
  const hook = managedHook(group);
  return {
    ...plan,
    installed: Boolean(hook),
    conflict: group !== undefined && !hook,
    installedCommand: hook?.command,
    matchesExpectedCommand: hook?.command === plan.hook.command && hook.timeout === plan.hook.timeout,
  };
}

export function installAgyHook(options: HookOptions = {}) {
  return updateHook(options, true);
}

export function uninstallAgyHook(options: HookOptions = {}) {
  return updateHook(options, false);
}

function updateSingleTarget(target: string, hook: { type: string; command: string; timeout: number }, install: boolean, includeStop: boolean) {
  const configDir = path.dirname(target);
  return withLock(configDir, "ome-agy-hook", () => {
    const config = readConfig(target);
    const group = config[hookGroup];
    if (group !== undefined && !managedHook(group)) {
      throw new Error(`Antigravity hook group '${hookGroup}' is not OME-managed: ${target}`);
    }
    if (install) {
      config[hookGroup] = includeStop ? { PreInvocation: [hook], Stop: [hook] } : { PreInvocation: [hook] };
      fs.mkdirSync(configDir, { recursive: true });
      writeJsonAtomic(target, config);
    } else if (group !== undefined) {
      delete config[hookGroup];
      writeJsonAtomic(target, config);
    }
    return { target, installed: install, uninstalled: !install && group !== undefined, stopInstalled: install && includeStop };
  });
}

function updateHook(options: HookOptions, install: boolean) {
  const plan = agyHookPlan(options);
  if (options.dryRun) return { ...agyHookStatus(options), dryRun: true };
  const includeStop = Boolean(options.includeStop);
  const primary = updateSingleTarget(plan.target, plan.hook, install, includeStop);
  const t3Profiles = targetProfiles(options).map((profileRoot) =>
    updateSingleTarget(path.join(profileRoot, "config", "hooks.json"), plan.hook, install, includeStop),
  );
  return {
    ...plan,
    installed: primary.installed,
    uninstalled: primary.uninstalled,
    stopInstalled: primary.stopInstalled,
    ...(t3Profiles.length ? { t3Profiles } : {}),
  };
}

function readConfig(target: string): HookConfig {
  const config = readJson<unknown>(target, {});
  if (!isObject(config)) throw new Error(`Invalid Antigravity hook config: ${target}`);
  return config;
}

function isManagedAgyHookEntry(entry: unknown): entry is { type: string; command: string; timeout?: number } {
  if (!isObject(entry) || entry.type !== "command" || typeof entry.command !== "string") return false;
  return /^[\s\S]+ hook run --provider agy --json(?: --data-dir [\s\S]+)?$/.test(entry.command);
}

function managedHook(group: unknown) {
  if (!isObject(group)) return null;
  const keys = Object.keys(group);
  if (keys.length === 0 || keys.some((key) => key !== "PreInvocation" && key !== "Stop")) return null;
  const hooks = group.PreInvocation;
  if (!Array.isArray(hooks) || hooks.length !== 1 || !isManagedAgyHookEntry(hooks[0])) return null;
  if (group.Stop !== undefined) {
    if (!Array.isArray(group.Stop) || group.Stop.length !== 1 || !isManagedAgyHookEntry(group.Stop[0])) return null;
  }
  return hooks[0];
}

function isObject(value: unknown): value is HookConfig {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
