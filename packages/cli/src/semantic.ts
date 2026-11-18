import path from "node:path";
import { loadConfig } from "../../core/src/config.js";
import { readLibraryStackCards, resolveLibraryStack } from "../../core/src/library-stack.js";
import { indexSemanticCards, type SemanticIndexResult } from "../../core/src/semantic-embedding.js";
import { installSemanticModel, semanticModelStatus, type SemanticModelStatus } from "../../core/src/semantic-model.js";

type SemanticArgs = { flags: Record<string, any>; positionals: string[] };

export async function semanticCommand(dataDir: string, subcommand: string | undefined, args: SemanticArgs): Promise<void> {
  if (!["install", "status", "index"].includes(subcommand || "")) {
    throw new Error("usage: ome semantic install|status|index [--cwd <path>] [--json]");
  }
  const config = loadConfig(dataDir).retrieval.semantic;
  if (subcommand === "index") {
    const cwd = args.flags.cwd ? path.resolve(args.flags.cwd) : process.cwd();
    const stack = resolveLibraryStack(dataDir, cwd);
    const cards = readLibraryStackCards(stack);
    const result = await indexSemanticCards(cards, { dataDir, config });
    printSemantic({
      ...result,
      enabled: config.enabled,
      projectContext: stack.projectContext,
      libraries: stack.libraries,
      warnings: stack.warnings,
    }, args, renderIndex(result, config.enabled, stack.warnings));
    return;
  }
  const result = subcommand === "install"
    ? await installSemanticModel(dataDir, config.modelDir)
    : semanticModelStatus(dataDir, config.modelDir);
  printSemantic({ ...result, enabled: config.enabled }, args, renderModel(result, config.enabled, subcommand === "install"));
}

function printSemantic<T extends { status: string }>(result: T, args: SemanticArgs, human: string): void {
  if (args.flags.json || args.flags.format === "json") console.log(JSON.stringify(result, null, 2));
  else console.log(human);
  if (result.status !== "ready") process.exitCode = 1;
}

function renderModel(result: SemanticModelStatus, enabled: boolean, installed: boolean): string {
  const lines = [
    installed && result.status === "ready" ? "Semantic model installed" : `Semantic model: ${result.status}`,
    `Model: ${result.modelId}`,
    `Directory: ${result.modelDir}`,
    `Semantic recall: ${enabled ? "enabled" : "disabled"}`,
  ];
  if (result.reason) lines.push(`Reason: ${result.reason}`);
  for (const asset of result.assets) {
    lines.push(`Asset: ${asset.file} — ${asset.valid ? "verified" : asset.reason || "unavailable"}`);
  }
  if (result.status !== "ready") lines.push("Install model assets: ome semantic install");
  else if (!enabled) lines.push("Enable recall separately: ome config set retrieval.semantic.enabled true");
  lines.push("Use --json for full details.");
  return lines.join("\n");
}

function renderIndex(result: SemanticIndexResult, enabled: boolean, warnings: string[]): string {
  const lines = [
    `Semantic index: ${result.status}`,
    `Model: ${result.modelId}`,
    `Directory: ${result.modelDir}`,
    `Cache: ${result.cacheDir}`,
    `Cards: ${result.cardCount}; texts: ${result.textCount}; cache hits: ${result.cacheHits}; embedded: ${result.embeddedTexts}`,
    `Semantic recall: ${enabled ? "enabled" : "disabled"}`,
  ];
  if (result.reason) lines.push(`Reason: ${result.reason}`);
  for (const warning of warnings) lines.push(`Warning: ${warning}`);
  if (!enabled && result.status === "ready") lines.push("Enable recall separately: ome config set retrieval.semantic.enabled true");
  lines.push("Use --json for full details.");
  return lines.join("\n");
}
