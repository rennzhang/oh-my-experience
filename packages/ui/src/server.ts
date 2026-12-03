import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  ApplicabilitySchema, ExperienceCardSchema, archiveCard, commitCandidateAction, conflict, getCard,
  previewCardRecall, promoteDraftLocked, resolveLibraryStack, undoCandidateSkip, updateCardLocked,
  validateDraftForEnable, withLock,
} from "../../core/src/index.js";
import { EMBEDDED_UI_ASSETS } from "./embedded-assets.js";
import type { SessionRoots } from "./evidence.js";
import { reviewEvidence, reviewState } from "./review-state.js";

const HOST = "127.0.0.1";
const BODY_LIMIT = 512 * 1024;
const TOKEN_PLACEHOLDER = '<meta name="ome-token" content="">';
const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const Scope = z.enum(["global", "project"]).default("global");
const Id = z.string().min(1);
const FileId = Id.refine((id) => id !== "." && id !== ".." && !/[\\/\0]/.test(id), "invalid file ID");
const Patch = ExperienceCardSchema.pick({
  title: true, category: true, summary: true, rule: true, triggers: true, negativeTriggers: true,
  topics: true, appliesTo: true, recallPolicy: true, risk: true, requiredSignals: true,
  requiredAllSignals: true, blockedSignals: true,
}).extend({ scope: ApplicabilitySchema }).partial().strict();
const ActionRequest = z.object({
  scope: Scope, runId: FileId.optional(), candidateId: Id.optional(), cardId: FileId.optional(),
  action: z.enum(["save_draft", "approve_and_enable", "skip"]), patch: z.unknown(),
});
const UndoRequest = z.object({ scope: Scope, runId: FileId, candidateId: Id, expectedDecisionId: Id });
const ArchiveRequest = z.object({ scope: Scope, cardId: FileId });
const PreviewRequest = z.object({
  scope: Scope, prompt: z.string().trim().min(1),
  card: z.object({ id: FileId }).passthrough(),
});

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new HttpError(400, `${issue.path.join(".") || "request"}: ${issue.message}`);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep the socket writable for the 413 response if the stream exceeds the limit.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > BODY_LIMIT) throw new HttpError(413, "JSON body exceeds 512 KB");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")); }
  catch { throw new HttpError(400, "invalid JSON body"); }
}

function standaloneAction(dataDir: string, cardId: string, action: "save_draft" | "approve_and_enable", patch: z.infer<typeof Patch> | undefined) {
  return withLock(dataDir, "cards", () => {
    let card = getCard(dataDir, cardId);
    if (card.status !== "draft" || card.id !== cardId) throw conflict("card is no longer a draft");
    if (patch) card = updateCardLocked(dataDir, cardId, patch);
    if (action === "save_draft") return { ok: true, stage: "draft", card };
    try {
      validateDraftForEnable(card);
    } catch (error) {
      return { ok: false, stage: "enable_validation", draftId: cardId, errors: [error instanceof Error ? error.message : String(error)] };
    }
    return { ok: true, stage: "active", card: promoteDraftLocked(dataDir, cardId) };
  });
}

type ServerOptions = { dataDir: string; cwd: string; port?: number; sessionRoots: SessionRoots };

export async function startUiServer({ dataDir, cwd, port = 4587, sessionRoots }: ServerOptions) {
  const sessionToken = randomBytes(32).toString("hex");
  const tokenBytes = Buffer.from(sessionToken);
  const assets: Record<string, [string, string]> = {
    "/": ["text/html", EMBEDDED_UI_ASSETS.indexHtml.replace(TOKEN_PLACEHOLDER, `<meta name="ome-token" content="${sessionToken}">`)],
    "/app.css": ["text/css", EMBEDDED_UI_ASSETS.appCss],
    "/app.js": ["text/javascript", EMBEDDED_UI_ASSETS.appJs],
  };
  let actualPort: number;

  function getLibrary(scope: z.infer<typeof Scope>) {
    const stack = resolveLibraryStack(dataDir, cwd);
    const library = stack.libraries.find((item) => item.scope === scope && item.readable);
    if (!library) throw new HttpError(404, `${scope} library is unavailable in the effective cwd`);
    return { stack, library };
  }

  function getApi(url: URL) {
    const scope = parse(Scope, url.searchParams.get("scope") ?? undefined);
    const { stack, library } = getLibrary(scope);
    if (url.pathname === "/api/state") return reviewState(stack, library, dataDir);
    if (url.pathname === "/api/evidence/context") {
      const anchorKey = url.searchParams.get("anchorKey");
      if (!anchorKey) throw new HttpError(400, "anchorKey is required");
      const context = reviewEvidence(library, dataDir, sessionRoots, anchorKey);
      if (context) return context;
    }
    throw new HttpError(404, "not found");
  }

  function postApi(pathname: string, body: unknown) {
    switch (pathname) {
      case "/api/match-preview": {
        const { scope, prompt, card } = parse(PreviewRequest, body);
        getLibrary(scope);
        // Editable rows send their card applicability as `scope` (the outer
        // `scope` selects the library). Active rows send `applicability`.
        const target = parse(ExperienceCardSchema, {
          ...card, applicability: card.applicability ?? card.scope, status: "active", createdAt: "", updatedAt: "",
        });
        return previewCardRecall(dataDir, { prompt, card: target, cwd, scope });
      }
      case "/api/candidates/action": {
        const { scope, runId, candidateId, cardId, action, patch } = parse(ActionRequest, body);
        const { library } = getLibrary(scope);
        const edits = action !== "skip" && patch !== undefined ? parse(Patch, patch) : undefined;
        if (runId && candidateId) return commitCandidateAction(library.dataDir, runId, candidateId, { action, patch: edits });
        if (runId || candidateId || !cardId || action === "skip") throw new HttpError(400, "invalid candidate or draft target");
        return standaloneAction(library.dataDir, cardId, action, edits);
      }
      case "/api/candidates/undo-skip": {
        const { scope, runId, candidateId, expectedDecisionId } = parse(UndoRequest, body);
        const { library } = getLibrary(scope);
        return { ok: true, decision: undoCandidateSkip(library.dataDir, runId, candidateId, expectedDecisionId) };
      }
      case "/api/cards/archive": {
        const { scope, cardId } = parse(ArchiveRequest, body);
        const { library } = getLibrary(scope);
        return { ok: true, card: archiveCard(library.dataDir, cardId) };
      }
      default: throw new HttpError(404, "not found");
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse, expectation?: "continue" | "unsupported") {
    for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
    try {
      const host = request.headers.host;
      if (host !== `${HOST}:${actualPort}` && host !== `localhost:${actualPort}` && host !== `[::1]:${actualPort}`) {
        throw new HttpError(403, "invalid Host");
      }
      if (!request.url?.startsWith("/")) throw new HttpError(400, "invalid request target");
      const url = new URL(`http://${HOST}${request.url}`);
      if (!url.pathname.startsWith("/api/")) {
        if (expectation === "unsupported") throw new HttpError(417, "unsupported expectation");
        const asset = request.method === "GET" && assets[url.pathname];
        if (!asset) throw new HttpError(404, "not found");
        response.writeHead(200, { "Content-Type": `${asset[0]}; charset=utf-8` });
        response.end(asset[1]);
        return;
      }
      const token = request.headers["x-ome-token"];
      if (typeof token !== "string") throw new HttpError(401, "missing OME session token");
      const submitted = Buffer.from(token);
      if (submitted.length !== tokenBytes.length || !timingSafeEqual(submitted, tokenBytes)) {
        throw new HttpError(403, "invalid OME session token");
      }
      if (expectation === "unsupported") throw new HttpError(417, "unsupported expectation");
      if (request.method === "GET") return json(response, getApi(url));
      if (request.method !== "POST") throw new HttpError(405, "method not allowed");
      if (request.headers.origin !== undefined && request.headers.origin !== `http://${host}`) {
        throw new HttpError(403, "invalid Origin");
      }
      if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        throw new HttpError(415, "expected application/json");
      }
      if (Number(request.headers["content-length"]) > BODY_LIMIT) throw new HttpError(413, "JSON body exceeds 512 KB");
      if (expectation === "continue") response.writeContinue();
      return json(response, postApi(url.pathname, await readBody(request)));
    } catch (error) {
      if (response.destroyed) return;
      const message = error instanceof Error ? error.message : "request failed";
      const status = error instanceof HttpError ? error.status
        : error instanceof Error && ("status" in error && error.status === 409 || message.startsWith("resource is locked:")) ? 409
        : /^(?:retrospective candidate|card) not found:/.test(message) ? 404 : 500;
      if (!request.complete || expectation || status === 413) response.setHeader("Connection", "close");
      json(response, { ok: false, error: message }, status);
    }
  }

  const server = createServer({ requestTimeout: 15_000 }, (request, response) => void handle(request, response));
  server.on("checkContinue", (request, response) => void handle(request, response, "continue"));
  server.on("checkExpectation", (request, response) => void handle(request, response, "unsupported"));
  server.listen(port, HOST);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("UI server did not bind a TCP port");
  }
  actualPort = address.port;
  return { server, host: HOST, port: actualPort, url: `http://${HOST}:${actualPort}`, cwd };
}
