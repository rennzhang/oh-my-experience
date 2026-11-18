import type { CardIndexEntry } from "./cards.js";

export const SEMANTIC_DEFAULTS = {
  enabled: false,
  modelDir: null as string | null,
  minSimilarity: 0.45,
  negativeMargin: 0.05,
};

export interface SemanticOptions {
  enabled: boolean;
  modelDir: string | null;
  minSimilarity: number;
  negativeMargin: number;
}

export interface SemanticEvidence {
  similarity: number;
  negativeSimilarity: number | null;
}

export interface SemanticRecall {
  status: "disabled" | "skipped" | "ready" | "unavailable";
  reason: string | null;
  scores: ReadonlyMap<string, SemanticEvidence>;
}

export function semanticCardIdentity(card: Pick<CardIndexEntry, "id" | "libraryScope">): string {
  return `${card.libraryScope || "global"}\u0000${card.id}`;
}
