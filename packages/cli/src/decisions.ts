import fs from "node:fs";
import { createInterface } from "node:readline/promises";
import { loadConfig, saveConfig } from "../../core/src/config.js";
import { describeDecisionsReason } from "../../core/src/decisions-guidance.js";
import {
  clearDecisionsApiKey,
  clearDecisionsCooldown,
  probeDecisionsEndpoint,
  readDecisionsCooldown,
  resolveDecisionsApiKey,
  saveDecisionsApiKey,
} from "../../core/src/decisions-recall.js";
import type { DecisionsMode } from "../../core/src/decisions-types.js";

type DecisionsArgs = { flags: Record<string, any>; positionals: string[] };

export interface DecisionsSetupOptions {
  key?: string;
  proxy?: string | null;
  mode?: DecisionsMode | string;
  timeoutMs?: number;
  enable?: boolean;
  probe?: boolean;
}

export async function decisionsCommand(dataDir: string, subcommand: string | undefined, args: DecisionsArgs): Promise<void> {
  if (!["setup", "status", "set-key", "clear-key", "probe"].includes(subcommand || "")) {
    throw new Error("usage: ome decisions setup|status|set-key <key|->|clear-key|probe [--prompt <text>] [--json]");
  }

  if (subcommand === "setup") {
    return await setupDecisionsCommand(dataDir, args);
  }

  const rootConfig = loadConfig(dataDir);
  const config = rootConfig.retrieval.decisions;

  if (subcommand === "set-key") {
    const rawArg = args.flags.key || args.positionals[2];
    const keyValue = rawArg === "-" ? fs.readFileSync(0, "utf8") : rawArg;
    if (!keyValue || !String(keyValue).trim()) {
      throw new Error("usage: ome decisions set-key <api-key> (or pipe via `ome decisions set-key -`)");
    }
    const keyFile = saveDecisionsApiKey(dataDir, String(keyValue));
    const payload = { ok: true, saved: true, keyFile, enabled: config.enabled, mode: config.mode };
    return printDecisions(payload, args, [
      `Saved Decisions API key to ${keyFile} (chmod 600).`,
      config.enabled
        ? `Decisions recall is enabled (mode: ${config.mode}). Verify with: ome decisions probe`
        : "Enable recall with: ome decisions setup --yes (or ome config set retrieval.decisions.enabled true)",
    ].join("\n"));
  }

  if (subcommand === "clear-key") {
    const removed = clearDecisionsApiKey(dataDir);
    clearDecisionsCooldown(dataDir);
    return printDecisions(
      { ok: true, removed },
      args,
      removed ? "Removed stored Decisions API key." : "No stored Decisions API key found.",
    );
  }

  if (subcommand === "probe") {
    const result = await probeDecisionsEndpoint({
      dataDir,
      config,
      prompt: typeof args.flags.prompt === "string" ? args.flags.prompt : undefined,
    });
    if (!result.ok) process.exitCode = 1;
    const lines = [
      `Decisions probe: ${result.ok ? "ok" : result.status}`,
      `Model: ${result.model}`,
      `Endpoint: ${result.endpoint}`,
      `Latency: ${result.latencyMs}ms`,
      ...(result.inputTokenCount !== undefined ? [`Input tokens: ${result.inputTokenCount}`] : []),
      ...(result.answer ? [`Answer: noul=${result.answer.probability} confidence=${result.answer.confidence}`] : []),
      ...(result.reason ? [`Reason: ${result.reason}`] : []),
      ...(result.guidance ? [`Hint: ${result.guidance.hint}`, `Fix: ${result.guidance.fixCommand}`] : []),
    ];
    return printDecisions(result, args, lines.join("\n"));
  }

  const keyInfo = resolveDecisionsApiKey(dataDir, config.apiKeyEnv);
  const cooldown = readDecisionsCooldown(dataDir);
  const cooldownGuidance = cooldown.active
    ? describeDecisionsReason(cooldown.reason, {
        proxyUrl: config.proxyUrl,
        timeoutMs: config.timeoutMs,
        hookTimeoutMs: rootConfig.retrieval.hookTimeoutMs,
        keyFile: keyInfo.status.keyFile,
        envVar: keyInfo.status.envVar,
      })
    : undefined;
  const statusPayload = {
    ok: true,
    enabled: config.enabled,
    mode: config.mode,
    model: config.model,
    endpoint: config.endpoint,
    proxyUrl: config.proxyUrl,
    timeoutMs: config.timeoutMs,
    hookTimeoutMs: rootConfig.retrieval.hookTimeoutMs,
    minProbability: config.minProbability,
    minConfidence: config.minConfidence,
    clauseFocus: config.clauseFocus,
    clauseMinProbability: config.clauseMinProbability,
    maxFocusClauses: config.maxFocusClauses,
    maxInputChars: config.maxInputChars,
    maxCardsPerRequest: config.maxCardsPerRequest,
    cooldownMs: config.cooldownMs,
    apiKey: keyInfo.status,
    cooldown,
    ...(cooldownGuidance ? { cooldownGuidance } : {}),
  };
  const keyLocation = keyInfo.status.source === "env"
    ? `env ${keyInfo.status.envVar}`
    : `${keyInfo.status.keyFile} (chmod 600)`;
  const lines = [
    `Decisions recall: ${config.enabled ? `enabled (${config.mode})` : "disabled"}`,
    `Model: ${config.model}`,
    `Endpoint: ${config.endpoint}`,
    `Proxy: ${config.proxyUrl || (process.env.HTTPS_PROXY || process.env.https_proxy ? "env" : "direct")}`,
    `Timeouts: decisions=${config.timeoutMs}ms, hook=${rootConfig.retrieval.hookTimeoutMs}ms`,
    `API Key: ${keyInfo.status.configured ? `configured (${maskKeyLocation(keyInfo.status.source, keyLocation)})` : `missing (get free key: https://aistudio.google.com/api-keys)`}`,
    `Cooldown: ${cooldown.active ? `active until ${cooldown.untilIso} (${cooldown.reason})` : "inactive"}`,
    ...(cooldownGuidance ? [`Hint: ${cooldownGuidance.hint}`, `Verify: ${cooldownGuidance.fixCommand}`] : []),
    ...(!config.enabled ? ["Setup: ome decisions setup"] : []),
  ];
  return printDecisions(statusPayload, args, lines.join("\n"));
}

/**
 * Applies Decisions key, proxy, mode, and timeout settings safely.
 * Shared by `ome decisions setup` and `ome init --decisions-*` flags.
 */
export async function applyDecisionsSetup(dataDir: string, options: DecisionsSetupOptions = {}) {
  const rootConfig = loadConfig(dataDir);
  const current = rootConfig.retrieval.decisions;

  let keySavedFile: string | null = null;
  if (options.key !== undefined) {
    const rawKey = options.key === "-" ? fs.readFileSync(0, "utf8") : options.key;
    if (!rawKey || !String(rawKey).trim()) {
      throw new Error("Decisions API key cannot be empty. Get a free key at https://aistudio.google.com/api-keys");
    }
    keySavedFile = saveDecisionsApiKey(dataDir, String(rawKey));
  }

  const keyInfo = resolveDecisionsApiKey(dataDir, current.apiKeyEnv);
  const enable = options.enable ?? true;
  if (enable && !keyInfo.status.configured) {
    throw new Error(
      `Decisions API key is missing. Get a free key at https://aistudio.google.com/api-keys, then run \`ome decisions setup\` or pass \`--key <key>\` (stored at ${keyInfo.status.keyFile} with chmod 600, or via ${keyInfo.status.envVar}).`,
    );
  }

  const mode = options.mode ?? current.mode;
  if (!["recall", "fallback"].includes(mode)) {
    throw new Error("invalid Decisions mode: use recall or fallback");
  }

  let proxyUrl = current.proxyUrl;
  if (options.proxy !== undefined) {
    const trimmed = String(options.proxy || "").trim();
    proxyUrl = !trimmed || ["none", "direct", "off"].includes(trimmed.toLowerCase()) ? null : trimmed;
  }

  const hasProxy = Boolean(proxyUrl || process.env.HTTPS_PROXY?.trim() || process.env.https_proxy?.trim());
  let timeoutMs = options.timeoutMs ?? current.timeoutMs;
  if (options.timeoutMs === undefined && hasProxy && timeoutMs < 6000) {
    timeoutMs = 6000;
  }
  const hookTimeoutMs = Math.max(rootConfig.retrieval.hookTimeoutMs, timeoutMs + 2000);

  const savedConfig = saveConfig(dataDir, {
    ...rootConfig,
    retrieval: {
      ...rootConfig.retrieval,
      hookTimeoutMs,
      decisions: {
        ...current,
        enabled: enable,
        mode,
        proxyUrl,
        timeoutMs,
      },
    },
  });

  if (enable) clearDecisionsCooldown(dataDir);

  const probe = enable && options.probe !== false
    ? await probeDecisionsEndpoint({ dataDir, config: savedConfig.retrieval.decisions })
    : null;

  return {
    ok: probe ? probe.ok : true,
    enabled: savedConfig.retrieval.decisions.enabled,
    mode: savedConfig.retrieval.decisions.mode,
    model: savedConfig.retrieval.decisions.model,
    endpoint: savedConfig.retrieval.decisions.endpoint,
    proxyUrl: savedConfig.retrieval.decisions.proxyUrl,
    timeoutMs: savedConfig.retrieval.decisions.timeoutMs,
    hookTimeoutMs: savedConfig.retrieval.hookTimeoutMs,
    keyFile: keySavedFile || keyInfo.status.keyFile,
    keySource: keyInfo.status.source,
    probe,
  };
}

async function setupDecisionsCommand(dataDir: string, args: DecisionsArgs): Promise<void> {
  const interactive = !args.flags.yes && !args.flags.y && !args.flags.json && !args.flags["no-interactive"]
    && (Boolean(args.flags.interactive) || Boolean(process.stdin.isTTY && process.stdout.isTTY));

  const current = loadConfig(dataDir);
  const dec = current.retrieval.decisions;
  const existingKey = resolveDecisionsApiKey(dataDir, dec.apiKeyEnv);

  let keyArg: string | undefined = typeof args.flags.key === "string" ? args.flags.key : undefined;
  let proxyArg: string | null | undefined = args.flags.proxy !== undefined
    ? String(args.flags.proxy)
    : undefined;
  let modeArg: DecisionsMode | undefined = typeof args.flags.mode === "string"
    ? args.flags.mode as DecisionsMode
    : undefined;
  const timeoutMsArg = args.flags["timeout-ms"] !== undefined ? Number(args.flags["timeout-ms"]) : undefined;

  if (interactive) {
    const answers = await promptDecisionsSetup(dec, existingKey);
    if (answers.cancelled) {
      if (!args.flags.json) console.log("Cancelled. Nothing was written.");
      return;
    }
    keyArg = answers.key ?? keyArg;
    proxyArg = answers.proxy;
    modeArg = answers.mode;
  }

  const result = await applyDecisionsSetup(dataDir, {
    key: keyArg,
    proxy: proxyArg,
    mode: modeArg,
    timeoutMs: Number.isFinite(timeoutMsArg) && (timeoutMsArg ?? 0) > 0 ? timeoutMsArg : undefined,
    enable: true,
    probe: !args.flags["no-probe"],
  });

  if (result.probe && !result.probe.ok) {
    process.exitCode = 1;
  }

  const lines = [
    `Decisions setup complete (${result.enabled ? `enabled: ${result.mode}` : "disabled"}).`,
    `API Key location: ${result.keyFile} (chmod 600, source=${result.keySource})`,
    `Proxy: ${result.proxyUrl || "direct"}`,
    `Timeouts: decisions=${result.timeoutMs}ms, hook=${result.hookTimeoutMs}ms`,
    ...(result.probe
      ? [
          `Live probe: ${result.probe.ok ? `ok (${result.probe.latencyMs}ms)` : `${result.probe.status} (${result.probe.reason})`}`,
          ...(result.probe.guidance ? [`Hint: ${result.probe.guidance.hint}`, `Fix: ${result.probe.guidance.fixCommand}`] : []),
        ]
      : ["Live probe skipped (--no-probe)."]),
  ];
  return printDecisions(result, args, lines.join("\n"));
}

async function promptDecisionsSetup(
  current: ReturnType<typeof loadConfig>["retrieval"]["decisions"],
  existingKey: ReturnType<typeof resolveDecisionsApiKey>,
): Promise<{ cancelled: boolean; key?: string; proxy?: string; mode?: DecisionsMode }> {
  const lines = !process.stdin.isTTY ? fs.readFileSync(0, "utf8").split(/\r?\n/) : null;
  let lineIndex = 0;
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (q: string) => {
    if (rl) return await rl.question(q);
    process.stdout.write(q);
    return lines?.[lineIndex++] ?? "";
  };

  try {
    console.log("");
    console.log("Oh My Experience · Google Gemini Decisions Setup");
    console.log("1. Free API key: https://aistudio.google.com/api-keys");
    console.log(`2. Stored locally at: ${existingKey.status.keyFile} (chmod 600, never inside config.json)`);
    console.log("");

    let chosenKey: string | undefined;
    if (existingKey.key) {
      const masked = maskSecret(existingKey.key);
      const ans = (await ask(`API Key [${masked}, Enter to keep]: `)).trim();
      if (ans) chosenKey = ans;
    } else {
      const ans = (await ask("Paste Gemini API Key (or Ctrl+C to cancel): ")).trim();
      if (!ans) return { cancelled: true };
      chosenKey = ans;
    }

    const envProxy = process.env.HTTPS_PROXY?.trim() || process.env.https_proxy?.trim() || "";
    const defaultProxy = current.proxyUrl || envProxy || "none";
    const proxyAns = (await ask(`Proxy URL (e.g. http://127.0.0.1:7897 or 'none') [${defaultProxy}]: `)).trim();
    const proxy = proxyAns || defaultProxy;

    const modeAns = (await ask(`Recall mode ('recall' recommended, or 'fallback') [${current.mode}]: `)).trim().toLowerCase();
    const mode: DecisionsMode = modeAns === "fallback" ? "fallback" : "recall";

    return { cancelled: false, key: chosenKey, proxy, mode };
  } finally {
    rl?.close();
  }
}

function maskSecret(secret: string): string {
  const s = secret.trim();
  if (s.length <= 8) return "****";
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function maskKeyLocation(source: string, location: string): string {
  return `${source}: ${location}`;
}

function printDecisions<T>(payload: T, args: DecisionsArgs, human: string): void {
  if (args.flags.json || args.flags.format === "json") console.log(JSON.stringify(payload, null, 2));
  else console.log(human);
}
