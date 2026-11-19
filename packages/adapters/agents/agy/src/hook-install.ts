import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson, withLock, writeJsonAtomic } from "../../../../core/src/storage.js";

type HookOptions = { agyHome?: string; bin?: string; dataDir?: string | null; dryRun?: boolean };
type HookConfig = Record<string, unknown>;
const hookGroup = "oh-my-experience";

export function resolveAgyHome(): string {
  return path.join(os.homedir(), ".gemini");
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

function updateHook(options: HookOptions, install: boolean) {
  const plan = agyHookPlan(options);
  if (options.dryRun) return { ...agyHookStatus(options), dryRun: true };
  const configDir = path.dirname(plan.target);
  return withLock(configDir, "ome-agy-hook", () => {
    const config = readConfig(plan.target);
    const group = config[hookGroup];
    if (group !== undefined && !managedHook(group)) {
      throw new Error(`Antigravity hook group '${hookGroup}' is not OME-managed: ${plan.target}`);
    }
    if (install) {
      config[hookGroup] = { PreInvocation: [plan.hook] };
      fs.mkdirSync(configDir, { recursive: true });
      writeJsonAtomic(plan.target, config);
    } else if (group !== undefined) {
      delete config[hookGroup];
      writeJsonAtomic(plan.target, config);
    }
    return { ...plan, installed: install, uninstalled: !install && group !== undefined };
  });
}

function readConfig(target: string): HookConfig {
  const config = readJson<unknown>(target, {});
  if (!isObject(config)) throw new Error(`Invalid Antigravity hook config: ${target}`);
  return config;
}

function managedHook(group: unknown) {
  if (!isObject(group) || Object.keys(group).length !== 1) return null;
  const hooks = group.PreInvocation;
  if (!Array.isArray(hooks) || hooks.length !== 1) return null;
  const [hook] = hooks;
  if (!isObject(hook) || hook.type !== "command" || typeof hook.command !== "string") return null;
  return /^[\s\S]+ hook run --provider agy --json(?: --data-dir [\s\S]+)?$/.test(hook.command) ? hook : null;
}

function isObject(value: unknown): value is HookConfig {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
