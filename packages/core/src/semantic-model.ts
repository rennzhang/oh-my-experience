import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { EnvHttpProxyAgent, fetch } from "undici";

export const SEMANTIC_MODEL_REPOSITORY = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
export const SEMANTIC_MODEL_REVISION = "2c4055b12046f11709e9df2c122e59ffbdc2f900";
export const SEMANTIC_MODEL_ID = `${SEMANTIC_MODEL_REPOSITORY}@${SEMANTIC_MODEL_REVISION}`;
export const SEMANTIC_DIMENSIONS = 384;
export const SEMANTIC_MAX_TOKENS = 512;
// The cache identity includes preprocessing and runtime versions as well as weights.
export const SEMANTIC_EMBEDDING_ID = `${SEMANTIC_MODEL_ID}:int8:mean:l2:max512:tokenizers0.2.0:onnx1.31.1:v1`;
export const SEMANTIC_MODEL_ASSETS = [
  {
    file: "model_int8.onnx",
    remotePath: "onnx/model_int8.onnx",
    size: 118054609,
    sha256: "d6ea442ff6a891daefed7c83b2f596fc5dc66bf697e4d006236f64f34bbcf4c8",
  },
  {
    file: "tokenizer.json",
    remotePath: "tokenizer.json",
    size: 17082913,
    sha256: "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441",
  },
] as const;

export interface SemanticModelStatus {
  status: "ready" | "unavailable";
  reason: string | null;
  modelId: string;
  modelDir: string;
  dimensions: number;
  maxTokens: number;
  assets: Array<{ file: string; valid: boolean; reason: string | null }>;
}

export function semanticModelDirectory(dataDir: string, modelDir?: string | null): string {
  return modelDir
    ? path.resolve(modelDir)
    : path.join(path.resolve(dataDir), "models", "paraphrase-multilingual-MiniLM-L12-v2", SEMANTIC_MODEL_REVISION);
}

/** Explicit inspection only. Recall performs this work inside its bounded child. */
export function semanticModelStatus(dataDir: string, modelDir?: string | null): SemanticModelStatus {
  const directory = semanticModelDirectory(dataDir, modelDir);
  const assets = SEMANTIC_MODEL_ASSETS.map((asset) => {
    let reason: string | null = null;
    try {
      const filePath = path.join(directory, asset.file);
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) throw new Error("is not a regular file");
      if (stat.size !== asset.size) throw new Error(`size mismatch: expected ${asset.size}, received ${stat.size}`);
      if (hashFile(filePath) !== asset.sha256) throw new Error("SHA-256 mismatch");
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    return { file: asset.file, valid: reason === null, reason };
  });
  const invalid = assets.find((asset) => !asset.valid);
  return {
    status: invalid ? "unavailable" : "ready",
    reason: invalid ? `Semantic model unavailable: ${invalid.file}: ${invalid.reason}. Run ome semantic install.` : null,
    modelId: SEMANTIC_MODEL_ID,
    modelDir: directory,
    dimensions: SEMANTIC_DIMENSIONS,
    maxTokens: SEMANTIC_MAX_TOKENS,
    assets,
  };
}

/** The only semantic path that accesses the network. */
export async function installSemanticModel(dataDir: string, modelDir?: string | null): Promise<SemanticModelStatus> {
  const directory = semanticModelDirectory(dataDir, modelDir);
  const installed = semanticModelStatus(dataDir, directory);
  if (installed.status === "ready") return installed;
  assertReplaceableDirectory(directory);
  const parent = path.dirname(directory);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, ".ome-semantic-install-"));
  let previous: string | null = null;
  try {
    for (const asset of SEMANTIC_MODEL_ASSETS) {
      await downloadAsset(asset, path.join(staging, asset.file));
    }
    const verified = semanticModelStatus(dataDir, staging);
    if (verified.status !== "ready") throw new Error(verified.reason || "Semantic model verification failed");
    // Another explicit installer may have completed while downloads were running.
    const current = semanticModelStatus(dataDir, directory);
    if (current.status === "ready") return current;
    assertReplaceableDirectory(directory);
    if (fs.existsSync(directory)) {
      previous = `${staging}.previous`;
      fs.renameSync(directory, previous);
    }
    try {
      // Both verified assets become visible together; readers never see partial downloads.
      fs.renameSync(staging, directory);
    } catch (error) {
      if (previous && !fs.existsSync(directory)) {
        fs.renameSync(previous, directory);
        previous = null;
      }
      throw error;
    }
    if (previous) {
      fs.rmSync(previous, { recursive: true, force: true });
      previous = null;
    }
    return { ...verified, modelDir: directory };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    // Preserve the old directory if publication failed and another writer owns the target.
  }
}

function assertReplaceableDirectory(directory: string): void {
  if (!fs.existsSync(directory)) return;
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Refusing to replace a non-directory model path: ${directory}`);
  }
  const expected = new Set<string>(SEMANTIC_MODEL_ASSETS.map((asset) => asset.file));
  if (fs.readdirSync(directory).some((entry) => !expected.has(entry) || !fs.lstatSync(path.join(directory, entry)).isFile())) {
    throw new Error(`Refusing to replace a model directory containing unrelated files: ${directory}`);
  }
}

function hashFile(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, "r");
  try {
    let bytes: number;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) {
      hash.update(buffer.subarray(0, bytes));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

async function downloadAsset(asset: typeof SEMANTIC_MODEL_ASSETS[number], destination: string): Promise<void> {
  const dispatcher = new EnvHttpProxyAgent();
  const url = `https://huggingface.co/${SEMANTIC_MODEL_REPOSITORY}/resolve/${SEMANTIC_MODEL_REVISION}/${asset.remotePath}`;
  const signal = AbortSignal.timeout(10 * 60 * 1000);
  try {
    const response = await fetch(url, { signal, dispatcher });
    if (!response.ok || !response.body) throw new Error(`Semantic model download failed for ${asset.file}: HTTP ${response.status}`);
    const hash = crypto.createHash("sha256");
    let size = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > asset.size) {
          callback(new Error(`Semantic model download exceeds expected size: ${asset.file}`));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      verify,
      fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if (size !== asset.size || hash.digest("hex") !== asset.sha256) {
      throw new Error(`Semantic model download verification failed: ${asset.file} (size or SHA-256 mismatch)`);
    }
  } finally {
    await dispatcher.destroy();
  }
}
