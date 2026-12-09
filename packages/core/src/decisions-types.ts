export type DecisionsMode = "recall" | "fallback";

export const DECISIONS_DEFAULTS = {
  enabled: false,
  mode: "recall" as DecisionsMode,
  model: "gemini-decision-1",
  endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
  apiKeyEnv: "GEMINI_API_KEY",
  proxyUrl: null as string | null,
  timeoutMs: 2500,
  minProbability: 0.8,
  minConfidence: 0.5,
  clauseFocus: true,
  clauseMinProbability: 0.72,
  maxFocusClauses: 2,
  maxInputChars: 4000,
  maxCardsPerRequest: 64,
  cooldownMs: 60000,
};

export interface DecisionsOptions {
  enabled: boolean;
  mode: DecisionsMode;
  model: string;
  endpoint: string;
  apiKeyEnv: string;
  proxyUrl: string | null;
  timeoutMs: number;
  minProbability: number;
  minConfidence: number;
  clauseFocus: boolean;
  clauseMinProbability: number;
  maxFocusClauses: number;
  maxInputChars: number;
  maxCardsPerRequest: number;
  cooldownMs: number;
}

export interface DecisionsEvidence {
  probability: number;
  confidence: number;
}

export interface DecisionsClauseFocus {
  id: string;
  label: string;
  text: string;
  probability?: number;
  confidence?: number;
}

export interface DecisionsClauseFocusStatus {
  status: "disabled" | "skipped" | "ready" | "degraded";
  reason: string | null;
  latencyMs?: number;
  inputTokenCount?: number;
}

export interface DecisionsRecall {
  status: "disabled" | "skipped" | "ready" | "degraded" | "unavailable";
  reason: string | null;
  mode: DecisionsMode;
  model: string;
  latencyMs?: number;
  inputTokenCount?: number;
  scores: ReadonlyMap<string, DecisionsEvidence>;
  clauseFocus?: DecisionsClauseFocusStatus;
  focusByCard?: ReadonlyMap<string, DecisionsClauseFocus[]>;
}
