import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod/v4";
import { NotFoundError } from "../service/errors.js";
import type { TaskMemorySearchService } from "../service/task-memory-search.js";
import type { TaskSessionMessageService } from "../service/task-session-message.service.js";
import { safeSessionUrl } from "../domain/task-session.js";
import { createAccessAssertionVerifier, type AccessAssertionVerifier } from "./access.js";

const MAX_TOOL_RESULTS = 20;
const MAX_HISTORY_PAGE = 25;
const DEFAULT_TOOL_RESULTS = 10;
const MESSAGE_CHUNK_CODE_POINTS = 16_000;
const COMMON_QUERY_FRAGMENTS = new Set(["thread", "session", "conversation", "assistant", "history", "task", "work", "code"]);
const MCP_SERVER_VERSION = "2.0.0";
export const TASK_HISTORY_MCP_INSTRUCTIONS = [
  "Read-only memory of past T3 and agent conversations stored in Tasker.",
  "Use these tools whenever the user refers to prior threads, past decisions, recent work across repos, or what was shipped or discussed earlier.",
  "Use search_sessions to find a session by identifier, title, or transcript text, or omit query to browse recent activity.",
  "Use read_session_history with the returned internal sessionId to read the full transcript oldest-first. Continue with its opaque cursor until nextCursor is null."
].join(" ");

export type TaskHistoryMcpOptions = {
  readonly accessAudience?: string;
  readonly search: Pick<TaskMemorySearchService, "search">;
  readonly transcripts: Pick<TaskSessionMessageService, "listRecentSessions" | "readTranscript"> & Partial<Pick<TaskSessionMessageService, "searchLiteralText">>;
  readonly verifyAccessAssertion?: AccessAssertionVerifier;
};

const resultLimit = z.number().int().min(1).max(MAX_TOOL_RESULTS).default(DEFAULT_TOOL_RESULTS);
const searchInput = {
  query: z.string().min(1).max(240).optional(),
  limit: resultLimit,
  cursor: z.string().min(1).max(512).optional()
};
const readInput = {
  sessionId: z.string().min(1),
  limit: z.number().int().min(1).max(MAX_HISTORY_PAGE).default(MAX_HISTORY_PAGE),
  cursor: z.string().min(1).max(512).optional()
};
const readAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

export async function handleTaskHistoryMcp(request: Request, options: TaskHistoryMcpOptions): Promise<Response> {
  if (!originMatches(request)) {return noStoreJson({ error: "Origin must match request origin" }, 403);}
  const audience = options.accessAudience;
  if (audience == null || audience.trim().length === 0) {return noStoreJson({ error: "Task history MCP authentication is not configured" }, 503);}
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (assertion == null || assertion.length === 0) {return noStoreJson({ error: "Missing Cloudflare Access assertion" }, 401);}
  try {
    await (options.verifyAccessAssertion ?? createAccessAssertionVerifier())({ assertion, audience });
  } catch {
    return noStoreJson({ error: "Invalid Cloudflare Access assertion" }, 401);
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await makeServer(options).connect(transport);
  const response = await transport.handleRequest(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { headers, status: response.status, statusText: response.statusText });
}

function makeServer(options: TaskHistoryMcpOptions): McpServer {
  const server = new McpServer({ name: "tasker-history", version: MCP_SERVER_VERSION }, { instructions: TASK_HISTORY_MCP_INSTRUCTIONS });
  server.registerTool("search_sessions", {
    title: "Search Tasker sessions",
    description: "Find unique sessions by exact identifier, identifier fragment, title, or transcript text. Omit query to browse recent sessions.",
    inputSchema: searchInput,
    annotations: readAnnotations
  }, async ({ query, limit, cursor }) => {
    const cursorValue = cursor === undefined ? null : decodeCursor(cursor);
    const decodedCursor = cursorValue !== null && isSearchCursor(cursorValue) ? cursorValue : null;
    if (cursor !== undefined && decodedCursor === null) {return toolError("Invalid cursor");}
    if (query === undefined) {
      const page = await options.transcripts.listRecentSessions({ limit: limit + 1, ...(decodedCursor === null ? {} : { before: decodedCursor.before, ...(decodedCursor.id === undefined ? {} : { beforeId: decodedCursor.id }) }) });
      const sessions = page.sessions.slice(0, limit);
      const hasMore = page.sessions.length > limit || page.nextBefore !== null;
      const last = sessions.at(-1);
      return textResult({ nextCursor: hasMore && last ? encodeCursor({ before: last.lastActivityAt.toISOString(), id: last.id }) : null,
        sessions: sessions.map((s) => ({ sessionId: s.id, title: s.displayTitle, provider: s.provider, providerId: s.providerId, providerScope: s.providerScope, machineName: s.machineName, sourceUrl: safeSessionUrl(s.sourceUrl), messageCount: s.messageCount, lastActivityAt: s.lastActivityAt.toISOString(), match: "recent" })) });
    }
    const searchQueries = new Set([query]);
    try { searchQueries.add(decodeURIComponent(query)); } catch { /* retain literal query */ }
    const searchResponses = await Promise.all([...searchQueries].map((q) => options.search.search({ query: q, limit: Math.min(100, limit * 5) })));
    const normalizedQueries = [...searchQueries].map((q) => q.trim().toLocaleLowerCase()).filter(Boolean);
    const normalized = normalizedQueries[0] ?? query.toLocaleLowerCase();
    const allowFragment = normalized.length >= 4 && !COMMON_QUERY_FRAGMENTS.has(normalized);
    const results = new Map<string, { sessionId: string; title: string | null; provider: string | null; providerId: string | null; providerScope: string | null; machineName: string | null; sourceUrl: string | null; messageCount: number | null; lastActivityAt: string | null; match: string; snippet?: string }>();
    // Exact internal IDs are resolved from recent metadata first. Search hits then add title/message matches.
    const allRecent: Array<Awaited<ReturnType<TaskSessionMessageService["listRecentSessions"]>>["sessions"][number]> = [];
    let before: string | undefined;
    let beforeId: string | undefined;
    let hasMorePages = true;
    while (hasMorePages) {
      const page = await options.transcripts.listRecentSessions({ limit: 100, ...(before === undefined ? {} : { before, ...(beforeId === undefined ? {} : { beforeId }) }) });
      allRecent.push(...page.sessions);
      const last = page.sessions.at(-1);
      if (last === undefined || page.nextBefore === null) {hasMorePages = false;}
      else {
        before = last.lastActivityAt.toISOString();
        beforeId = last.id;
      }
    }
    for (const s of allRecent) {
      const id = s.id.toLocaleLowerCase();
      const providerId = s.providerId?.toLocaleLowerCase() ?? "";
      const title = s.displayTitle?.toLocaleLowerCase() ?? "";
      const match = normalizedQueries.some((q) => id === q || providerId === q) ? "exact_id" : allowFragment && ((id.length >= 4 && normalizedQueries.some((q) => (id.includes(q) || q.includes(id)) && q.length >= 4)) || (providerId.length >= 4 && normalizedQueries.some((q) => (providerId.includes(q) || q.includes(providerId)) && q.length >= 4))) ? "id_fragment" : null;
      const titleMatch = allowFragment && title.length >= 4 && normalizedQueries.some((q) => title.includes(q) || q.includes(title));
      if (match || titleMatch) {results.set(s.id, { sessionId: s.id, title: s.displayTitle, provider: s.provider, providerId: s.providerId, providerScope: s.providerScope, machineName: s.machineName, sourceUrl: safeSessionUrl(s.sourceUrl), messageCount: s.messageCount, lastActivityAt: s.lastActivityAt.toISOString(), match: match ?? "title" });}
    }
    const literalMatches = allowFragment && options.transcripts.searchLiteralText ? await options.transcripts.searchLiteralText(normalizedQueries) : [];
    for (const hit of literalMatches) {
      const metadata = allRecent.find((s) => s.id === hit.sessionId);
      const existing = results.get(hit.sessionId);
      const snippet = hit.text.slice(0, 400);
      if (existing) {
        if (existing.match !== "exact_id" && existing.match !== "id_fragment") {results.set(hit.sessionId, { ...existing, snippet });}
      } else {
        results.set(hit.sessionId, { sessionId: hit.sessionId, title: metadata?.displayTitle ?? null, provider: metadata?.provider ?? null, providerId: metadata?.providerId ?? null, providerScope: metadata?.providerScope ?? null, machineName: metadata?.machineName ?? null, sourceUrl: safeSessionUrl(metadata?.sourceUrl), messageCount: metadata?.messageCount ?? null, lastActivityAt: metadata?.lastActivityAt.toISOString() ?? null, match: "message", snippet });
      }
    }
    for (const searchResponse of searchResponses) {for (const hit of searchResponse.results) {
      if (!hit.sessionId) {continue;}
      const existing = results.get(hit.sessionId);
      if (existing) {
        if (hit.sourceType === "message" && existing.match !== "exact_id" && existing.match !== "id_fragment") {results.set(hit.sessionId, { ...existing, match: existing.match === "title" ? "title" : "message", snippet: hit.snippet.slice(0, 400) });}
        continue;
      }
      const metadata = allRecent.find((s) => s.id === hit.sessionId);
      results.set(hit.sessionId, { sessionId: hit.sessionId, title: metadata?.displayTitle ?? hit.sessionTitle, provider: metadata?.provider ?? null, providerId: metadata?.providerId ?? null, providerScope: metadata?.providerScope ?? null, machineName: metadata?.machineName ?? null, sourceUrl: safeSessionUrl(metadata?.sourceUrl ?? hit.sessionSourceUrl), messageCount: metadata?.messageCount ?? null, lastActivityAt: metadata?.lastActivityAt.toISOString() ?? hit.occurredAt ?? null, match: hit.sourceType === "session_title" ? "title" : "message", ...(hit.sourceType === "message" ? { snippet: hit.snippet.slice(0, 400) } : {}) });
    }}
    const matchPriority = (match: string) => match === "exact_id" ? 0 : match === "id_fragment" ? 1 : match === "title" ? 2 : match === "message" ? 3 : 4;
    const sorted = [...results.values()].sort((a, b) => matchPriority(a.match) - matchPriority(b.match) || (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "") || b.sessionId.localeCompare(a.sessionId));
    const cursorTime = decodedCursor?.before;
    const cursorId = decodedCursor?.id;
    const cursorRank = decodedCursor?.rank;
    const afterCursor = cursorTime === undefined ? sorted : sorted.filter((s) => {
      const rank = matchPriority(s.match);
      const currentRank = cursorRank ?? 0;
      return rank > currentRank || (rank === currentRank && s.lastActivityAt !== null && (s.lastActivityAt < cursorTime || (s.lastActivityAt === cursorTime && cursorId !== undefined && s.sessionId < cursorId)));
    });
    const sessions = afterCursor.slice(0, limit);
    const last = sessions.at(-1);
    const hasMore = afterCursor.length > limit;
    return textResult({ nextCursor: hasMore && last?.lastActivityAt ? encodeCursor({ before: last.lastActivityAt, id: last.sessionId, rank: matchPriority(last.match) }) : null, sessions });
  });
  server.registerTool("read_session_history", {
    title: "Read Tasker session history",
    description: "Read a session transcript oldest-first. Large messages are split losslessly across pages. Continue with nextCursor until it is null.",
    inputSchema: readInput,
    annotations: readAnnotations
  }, async ({ sessionId, limit, cursor }) => {
    const cursorValue = cursor === undefined ? null : decodeCursor(cursor);
    const position = cursor === undefined ? { afterOrdinal: -1, offset: 0, maxOrdinal: null as number | null } : cursorValue !== null && isReadCursor(cursorValue) ? cursorValue : null;
    if (position === null) {return toolError("Invalid cursor");}
    try {
      const slice = await options.transcripts.readTranscript(sessionId, { limit: Math.max(limit, 1), ...(position.afterOrdinal < 0 ? { from: "start" as const } : { afterOrdinal: position.afterOrdinal }) });
      const maxOrdinal = position.maxOrdinal ?? slice.lastOrdinal;
      const inputMessages = slice.messages.filter((m) => maxOrdinal === null || m.ordinal <= maxOrdinal);
      const messages: Array<{ ordinal: number; role: string; text: string; continued: boolean }> = [];
      let next: { afterOrdinal: number; offset: number; maxOrdinal: number | null } | null = null;
      let firstOffset = position.offset;
      for (let i = 0; i < inputMessages.length; i += 1) {
        const m = inputMessages[i];
        if (m === undefined) {continue;}
        const points = Array.from(m.text);
        let offset = i === 0 ? firstOffset : 0;
        if (points.length === 0 && offset === 0 && messages.length < limit) {messages.push({ ordinal: m.ordinal, role: m.role, text: "", continued: false });}
        while (offset < points.length && messages.length < limit) {
          const end = Math.min(offset + MESSAGE_CHUNK_CODE_POINTS, points.length);
          messages.push({ ordinal: m.ordinal, role: m.role, text: points.slice(offset, end).join(""), continued: offset > 0 || end < points.length });
          offset = end;
          if (offset < points.length) {next = { afterOrdinal: m.ordinal - 1, offset, maxOrdinal }; break;}
        }
        firstOffset = 0;
        if (next || messages.length >= limit) {
          if (!next && (i + 1 < inputMessages.length || (maxOrdinal !== null && m.ordinal < maxOrdinal))) {next = { afterOrdinal: m.ordinal, offset: 0, maxOrdinal };}
          break;
        }
      }
      if (!next && inputMessages.length > 0) {
        const last = inputMessages.at(-1);
        if (last && maxOrdinal !== null && last.ordinal < maxOrdinal) {next = { afterOrdinal: last.ordinal, offset: 0, maxOrdinal };}
      }
      return textResult({ sessionId, title: slice.session.displayTitle, sourceUrl: safeSessionUrl(slice.session.sourceUrl), messages, nextCursor: next ? encodeCursor(next) : null });
    } catch (error) {
      if (error instanceof NotFoundError) {return { ...textResult({ error: { code: "session_not_found", sessionId } }), isError: true };}
      throw error;
    }
  });
  return server;
}

function encodeCursor(value: unknown): string { return Buffer.from(JSON.stringify(value)).toString("base64url"); }
function decodeCursor(value: string): unknown {
  try { return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown; } catch { return null; }
}
function isSearchCursor(value: unknown): value is { before: string; id?: string; rank?: number } {
  return typeof value === "object" && value !== null && "before" in value && typeof value.before === "string" && (! ("id" in value) || typeof value.id === "string") && (! ("rank" in value) || (typeof value.rank === "number" && Number.isSafeInteger(value.rank)));
}
function isReadCursor(value: unknown): value is { afterOrdinal: number; offset: number; maxOrdinal: number | null } {
  return typeof value === "object" && value !== null && "afterOrdinal" in value && typeof value.afterOrdinal === "number" && Number.isSafeInteger(value.afterOrdinal) && "offset" in value && typeof value.offset === "number" && Number.isSafeInteger(value.offset) && value.offset >= 0 && "maxOrdinal" in value && (value.maxOrdinal === null || (typeof value.maxOrdinal === "number" && Number.isSafeInteger(value.maxOrdinal)));
}
function toolError(message: string) { return { ...textResult({ error: message }), isError: true }; }
function textResult(value: unknown) { return { content: [{ type: "text" as const, text: JSON.stringify(value) }] }; }
function originMatches(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (origin == null) {return true;}
  try { return new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}
function noStoreJson(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { headers: { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" }, status });
}
