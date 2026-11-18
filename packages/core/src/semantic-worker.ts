import fs from "node:fs";
import path from "node:path";
import type { InferenceSession, Tensor } from "onnxruntime-node";
import * as ort from "onnxruntime-node";
import { Tokenizer } from "@huggingface/tokenizers";
import { semanticCacheDirectory } from "./semantic-embedding.js";
import type { SemanticWorkerRequest, SemanticWorkerResponse } from "./semantic-embedding.js";
import { serveSemanticRequests } from "./semantic-service.js";
import {
  SEMANTIC_DIMENSIONS,
  SEMANTIC_MODEL_ASSETS,
  semanticModelDirectory,
  type SemanticModelStatus,
  SEMANTIC_EMBEDDING_ID,
  SEMANTIC_MAX_TOKENS,
  semanticModelStatus,
} from "./semantic-model.js";
import { hashText, writeJsonAtomic } from "./storage.js";
import type { SemanticEvidence } from "./semantic-types.js";

interface LocalEmbedder {
  embed(text: string): Promise<number[]>;
  dispose(): Promise<void>;
}

let verifiedModel: { directory: string; stamp: string; status: SemanticModelStatus } | undefined;
let sharedEmbedder: LocalEmbedder | undefined;

serveSemanticRequests(run);

function modelAssetStamp(directory: string): string {
  return SEMANTIC_MODEL_ASSETS.map(asset => {
    const stat = fs.statSync(path.join(directory, asset.file), { bigint: true });
    return `${asset.file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }).join("|");
}

async function currentModel(request: SemanticWorkerRequest): Promise<SemanticModelStatus> {
  const directory = semanticModelDirectory(request.dataDir, request.modelDir);
  let stamp: string | undefined;
  try {
    stamp = modelAssetStamp(directory);
  } catch {
    // Full inspection below supplies the missing/unreadable asset diagnostic.
  }
  if (stamp && verifiedModel?.directory === directory && verifiedModel.stamp === stamp) return verifiedModel.status;
  const previous = sharedEmbedder;
  sharedEmbedder = undefined;
  verifiedModel = undefined;
  if (previous) await previous.dispose();
  const status = semanticModelStatus(request.dataDir, request.modelDir);
  if (status.status !== "ready") return status;
  if (!stamp || modelAssetStamp(directory) !== stamp) throw new Error("Semantic model changed during verification");
  verifiedModel = { directory, stamp, status };
  return status;
}

function assertModelUnchanged(directory: string): void {
  if (!verifiedModel || modelAssetStamp(directory) !== verifiedModel.stamp) {
    throw new Error("Semantic model changed during inference");
  }
}

async function run(request: SemanticWorkerRequest): Promise<SemanticWorkerResponse> {
  const texts = new Map<string, string>();
  for (const card of request.cards) {
    for (const text of [card.positiveText, ...card.negativeTexts]) texts.set(hashText(text), text);
  }
  const response: SemanticWorkerResponse = {
    type: "semantic-result",
    status: "ready",
    reason: null,
    scores: [],
    textCount: texts.size,
    cacheHits: 0,
    embeddedTexts: 0,
  };
  const model = await currentModel(request);
  if (model.status !== "ready") return { ...response, status: "unavailable", reason: model.reason };
  if (!request.cards.length) return response;
  // Establish the root before containment checks resolve macOS /tmp aliases.
  fs.mkdirSync(request.dataDir, { recursive: true, mode: 0o700 });
  const cacheDir = semanticCacheDirectory(request.dataDir);
  const vectors = new Map<string, number[]>();
  const embedding = async (text: string): Promise<number[]> => {
    if (!sharedEmbedder) {
      const loaded = await createEmbedder(model.modelDir);
      try {
        assertModelUnchanged(model.modelDir);
      } catch (error) {
        await loaded.dispose();
        throw error;
      }
      sharedEmbedder = loaded;
    }
    return sharedEmbedder.embed(text);
  };
  for (const [textHash, text] of texts) {
    const filePath = path.join(cacheDir, `${textHash}.json`);
    const cached = readVector(filePath, textHash);
    if (cached) {
      vectors.set(textHash, cached);
      response.cacheHits++;
      continue;
    }
    const vector = await embedding(text);
    writeJsonAtomic(filePath, {
      version: 1,
      modelId: SEMANTIC_EMBEDDING_ID,
      textHash,
      vector,
    }, request.dataDir);
    vectors.set(textHash, vector);
    response.embeddedTexts++;
  }
  assertModelUnchanged(model.modelDir);
  if (request.mode === "index") return response;
  // Query text and its vector are deliberately never passed to the cache writer.
  const query = await embedding(request.prompt || "");
  const scores: Array<[string, SemanticEvidence]> = [];
  for (const card of request.cards) {
    const positive = vectors.get(hashText(card.positiveText));
    if (!positive) throw new Error("Positive card vector is missing");
    let negativeSimilarity: number | null = null;
    for (const condition of card.negativeTexts) {
      const negative = vectors.get(hashText(condition));
      if (!negative) throw new Error("Exclusion card vector is missing");
      const similarity = cosine(query, negative);
      negativeSimilarity = negativeSimilarity === null ? similarity : Math.max(negativeSimilarity, similarity);
    }
    scores.push([card.identity, { similarity: cosine(query, positive), negativeSimilarity }]);
  }
  assertModelUnchanged(model.modelDir);
  return { ...response, scores };
}

function readVector(filePath: string, textHash: string): number[] | null {
  try {
    if (fs.statSync(filePath).size > 16384) return null;
    const entry = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (entry.version !== 1 || entry.modelId !== SEMANTIC_EMBEDDING_ID || entry.textHash !== textHash) return null;
    if (!Array.isArray(entry.vector) || entry.vector.length !== SEMANTIC_DIMENSIONS) return null;
    let norm = 0;
    for (const value of entry.vector) {
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      norm += value * value;
    }
    return Math.abs(norm - 1) <= 0.001 ? entry.vector : null;
  } catch {
    // A missing or interrupted cache entry is recomputed from the current card text.
    return null;
  }
}

function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length !== SEMANTIC_DIMENSIONS || right.length !== SEMANTIC_DIMENSIONS) {
    throw new Error("Semantic vector dimensions do not match the pinned model");
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < SEMANTIC_DIMENSIONS; i++) {
    dot += left[i] * right[i];
    leftNorm += left[i] * left[i];
    rightNorm += right[i] * right[i];
  }
  const value = dot / Math.sqrt(leftNorm * rightNorm);
  if (!Number.isFinite(value)) throw new Error("Semantic model returned a non-finite cosine");
  return Math.max(-1, Math.min(1, value));
}

async function createEmbedder(modelDir: string): Promise<LocalEmbedder> {
  // tokenizer.json contains this model's complete Unigram normalization and
  // special-token pipeline. No remote tokenizer/config resolution is performed.
  const tokenizer = new Tokenizer(JSON.parse(fs.readFileSync(path.join(modelDir, "tokenizer.json"), "utf8")), {
    unk_token: "<unk>",
    model_max_length: SEMANTIC_MAX_TOKENS,
  });
  const separator = tokenizer.token_to_id("</s>");
  if (separator === undefined) throw new Error("Pinned tokenizer is missing its separator token");
  const session = await ort.InferenceSession.create(path.join(modelDir, "model_int8.onnx"), {
    executionProviders: ["cpu"],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    executionMode: "sequential",
    graphOptimizationLevel: "all",
  });
  const outputName = "last_hidden_state";
  if (!session.outputNames.includes(outputName)) throw new Error("Pinned model has no last_hidden_state output");
  const embed = async (text: string): Promise<number[]> => {
    const encoded = tokenizer.encode(text, { add_special_tokens: true });
    const ids = encoded.ids;
    // Truncate content from the right while retaining the final separator.
    // The tokenizer asset's saved 128-token setting does not define our 512-token contract.
    if (ids.length > SEMANTIC_MAX_TOKENS) {
      ids.length = SEMANTIC_MAX_TOKENS;
      ids[SEMANTIC_MAX_TOKENS - 1] = separator;
    }
    if (!ids.length) throw new Error("Pinned tokenizer returned no tokens");
    const attentionMask = new BigInt64Array(ids.length).fill(1n);
    const feeds: Record<string, Tensor> = {};
    for (const name of session.inputNames) {
      if (name === "input_ids") feeds[name] = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
      else if (name === "attention_mask") feeds[name] = new ort.Tensor("int64", attentionMask, [1, ids.length]);
      else if (name === "token_type_ids") feeds[name] = new ort.Tensor("int64", new BigInt64Array(ids.length), [1, ids.length]);
      else throw new Error(`Pinned model has an unsupported input: ${name}`);
    }
    const output = await session.run(feeds as InferenceSession.FeedsType, [outputName]);
    const hidden = output[outputName];
    if (
      !hidden || hidden.type !== "float32" || !(hidden.data instanceof Float32Array)
      || hidden.dims.length !== 3 || hidden.dims[0] !== 1
      || hidden.dims[1] !== ids.length || hidden.dims[2] !== SEMANTIC_DIMENSIONS
    ) throw new Error("Pinned model returned an unexpected hidden-state tensor");
    const pooled = new Float64Array(SEMANTIC_DIMENSIONS);
    let tokenCount = 0;
    for (let token = 0; token < ids.length; token++) {
      if (attentionMask[token] === 0n) continue;
      tokenCount++;
      const offset = token * SEMANTIC_DIMENSIONS;
      for (let dimension = 0; dimension < SEMANTIC_DIMENSIONS; dimension++) {
        pooled[dimension] += hidden.data[offset + dimension];
      }
    }
    let norm = 0;
    for (let dimension = 0; dimension < SEMANTIC_DIMENSIONS; dimension++) {
      pooled[dimension] /= tokenCount;
      norm += pooled[dimension] * pooled[dimension];
    }
    norm = Math.sqrt(norm);
    if (!Number.isFinite(norm) || norm <= 0) throw new Error("Pinned model returned an invalid embedding norm");
    return Array.from(pooled, (value) => value / norm);
  };
  return { embed, dispose: () => session.release() };
}
