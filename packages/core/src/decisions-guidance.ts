export interface DecisionsReasonGuidance {
  code: string;
  summary: string;
  hint: string;
  fixCommand: string;
  persistent: boolean;
}

export interface DecisionsGuidanceContext {
  proxyUrl?: string | null;
  timeoutMs?: number;
  hookTimeoutMs?: number;
  keyFile?: string;
  envVar?: string;
}

/**
 * Maps internal Decisions failure/degradation codes to human-readable explanations
 * and concrete remediation commands without leaking secrets.
 */
export function describeDecisionsReason(
  reason: string | null | undefined,
  context: DecisionsGuidanceContext = {},
): DecisionsReasonGuidance {
  const raw = String(reason || "").trim() || "unknown";
  const inCooldown = raw.startsWith("cooldown:");
  const core = inCooldown ? raw.slice("cooldown:".length) : raw;
  const envVar = context.envVar || "GEMINI_API_KEY";

  if (core === "missing-api-key") {
    return {
      code: raw,
      summary: "Decisions API key 未配置",
      hint: `请前往 https://aistudio.google.com/api-keys 申请免费 Key，执行 \`ome decisions setup\` 或设置环境变量 ${envVar}。`,
      fixCommand: "ome decisions setup",
      persistent: true,
    };
  }

  if (core === "http-401-auth" || core === "http-403-auth") {
    return {
      code: raw,
      summary: `Google API Key 鉴权被拒 (${core})`,
      hint: "请检查 AI Studio Key 是否有效、未过期且未限制 Generative Language / Decisions 权限。",
      fixCommand: "ome decisions set-key - && ome decisions probe",
      persistent: true,
    };
  }

  if (core === "http-429-rate-limit") {
    return {
      code: raw,
      summary: "触发 Google Decisions 限流 (HTTP 429)",
      hint: "免费层级上限为 200 RPM / 50,000 TPM / 10,000 RPD；冷却期会自动回退本地召回，稍后恢复。",
      fixCommand: "ome decisions status",
      persistent: inCooldown,
    };
  }

  if (/^http-5\d\d/.test(core)) {
    return {
      code: raw,
      summary: `Google 服务端临时异常 (${core})`,
      hint: "上游接口暂不可用，OME 已回退本地召回并将在冷却后自动重试。",
      fixCommand: "ome decisions probe",
      persistent: inCooldown,
    };
  }

  if (core.startsWith("timeout:")) {
    const proxyHint = context.proxyUrl
      ? `请确认代理 ${context.proxyUrl} 运行正常，或调高超时（如 \`ome config set retrieval.decisions.timeoutMs 6000\`）。`
      : "若当前网络需走代理，请配置 `ome config set retrieval.decisions.proxyUrl <url>`，或调高 `retrieval.decisions.timeoutMs`。";
    return {
      code: raw,
      summary: `请求 Google Decisions 超时 (${core})`,
      hint: proxyHint,
      fixCommand: "ome decisions probe",
      persistent: true,
    };
  }

  if (core === "network-error") {
    const proxyHint = context.proxyUrl
      ? `无法连接 Google 接口，请检查网络及本地代理 ${context.proxyUrl} 是否启动。`
      : "无法连接 Google 接口，请检查网络或配置本地代理（`ome config set retrieval.decisions.proxyUrl <url>`）。";
    return {
      code: raw,
      summary: "无法连接 Google Decisions 接口 (network-error)",
      hint: proxyHint,
      fixCommand: "ome decisions probe",
      persistent: true,
    };
  }

  if (core === "invalid-response-shape") {
    return {
      code: raw,
      summary: "Decisions 接口返回格式异常",
      hint: "请核对 `retrieval.decisions.endpoint` 与 `retrieval.decisions.model` 配置。",
      fixCommand: "ome decisions status",
      persistent: true,
    };
  }

  return {
    code: raw,
    summary: `Decisions 暂不可用 (${core})`,
    hint: "OME 已自动回退本地词法/语义召回。",
    fixCommand: "ome decisions probe",
    persistent: inCooldown,
  };
}

/** Formats a single compact line for Hook system messages on persistent failure. */
export function formatHookDegradedNotice(
  reason: string | null | undefined,
  context: DecisionsGuidanceContext = {},
): string {
  const g = describeDecisionsReason(reason, context);
  return `> [OME 提示] Decisions 远端召回已降级为本地召回（${g.summary}）。${g.hint}（排查：\`${g.fixCommand}\`）`;
}
