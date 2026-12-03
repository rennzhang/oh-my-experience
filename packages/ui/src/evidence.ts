import fs from "node:fs";
import {
  classifySessionExclusion, cleanUserText, evidenceContentHash, hashText, parseSessionMessages,
  readSessionIndex, resolveSessionPath, toUserIndexMessage, verifyCandidateSourceAnchors,
  type EvidenceAnchor, type LibraryScope, type SessionSourceRecord, type UserIndexProviderName,
} from "../../core/src/index.js";

export type SessionRoots = Record<UserIndexProviderName, string>;
export type EvidenceIndex = Map<string, EvidenceAnchor | null>;
type SessionCatalog = Map<string, SessionSourceRecord>;

export function sessionCatalog(dataDir: string): SessionCatalog {
  return new Map(readSessionIndex(dataDir, { includeProtection: false }).sessions.map((session) => [`${session.provider}:${session.id}`, session]));
}

export function describeEvidence(scope: LibraryScope, index: EvidenceIndex, catalog: SessionCatalog,
  anchors: EvidenceAnchor[] = [], evidence: string[] = []) {
  const seen = new Set<string>();
  const descriptions = [];
  for (const anchor of anchors) {
    const { provider, sessionId, messageId, contentHash, quote } = anchor;
    const anchorKey = hashText(JSON.stringify([scope, provider, sessionId, messageId, contentHash, quote]));
    if (seen.has(anchorKey)) continue;
    seen.add(anchorKey);
    index.set(anchorKey, anchor);
    const session = catalog.get(`${provider}:${sessionId}`);
    descriptions.push({ anchorKey, kind: "structured", quote, provider, sessionId, createdAt: session?.startedAt, cwd: session?.cwd });
  }
  for (const text of evidence) {
    const direct = /^\s*\[direct(?:\|([^\]]+))?\]\s*(?:\[user\]\s*)?(.*)$/is.exec(text);
    if (direct && anchors.some((anchor) => {
      const source = direct[1]?.trim();
      return (!source || source === anchor.provider || source === `${anchor.provider}:${anchor.sessionId}`)
        && evidenceContentHash(direct[2]) === evidenceContentHash(anchor.quote);
    })) continue;
    const anchorKey = hashText(JSON.stringify([scope, "note", text]));
    if (seen.has(anchorKey)) continue;
    seen.add(anchorKey);
    index.set(anchorKey, null);
    descriptions.push({ anchorKey, kind: "note", quote: text });
  }
  return descriptions;
}

function unavailable(reason: string) {
  return { ok: true, verified: false, replayable: false, reason };
}

export function replayEvidence(anchor: EvidenceAnchor | null, roots: SessionRoots, paths: Set<string>) {
  if (!anchor) return unavailable("这条说明没有结构化会话锚点");
  const root = roots[anchor.provider];
  let readable = false;
  for (const sourcePath of paths) {
    try {
      const sessionPath = resolveSessionPath(root, sourcePath);
      if (!sessionPath || !sessionPath.endsWith(".jsonl") || !fs.statSync(sessionPath).isFile()) continue;
      if (classifySessionExclusion(sessionPath, anchor.provider, root)) continue;
      const { messages } = parseSessionMessages(anchor.provider, sessionPath, { root });
      readable = true;
      const turns = messages.filter((message) => message.sessionId === anchor.sessionId
        && !message.noise && (message.role === "user" || message.role === "assistant"));
      const hit = turns.findIndex((message) => message.role === "user" && message.id === anchor.messageId);
      if (hit === -1) continue;
      const message = toUserIndexMessage(turns[hit]);
      if (!message || !verifyCandidateSourceAnchors([{ id: "ui", evidence: [], evidenceAnchors: [anchor] }], { messages: [message] }).ok) continue;
      const start = Math.max(0, hit - 2);
      return {
        ok: true, verified: true, replayable: true,
        turns: turns.slice(start, hit + 3).map((turn, index) => ({
          role: turn.role,
          text: (turn.role === "user" ? turn.text : cleanUserText(turn.text)).slice(0, 1500),
          createdAt: turn.createdAt,
          isHit: start + index === hit,
        })),
      };
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error;
      // The indexed file can disappear or become unreadable between resolution and parsing.
    }
  }
  return unavailable(readable ? "引文与原会话不匹配" : "授权目录内的原会话文件不可用");
}
