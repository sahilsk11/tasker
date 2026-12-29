import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod/v4";
import { NotFoundError } from "../service/errors.js";
import type { TaskSessionMessageService } from "../service/task-session-message.service.js";
import { safeSessionUrl, type HistorySessionSearchAfter } from "../domain/task-session.js";
import { createAccessAssertionVerifier, type AccessAssertionVerifier } from "./access.js";

const MAX_TOOL_RESULTS = 20;
const MAX_HISTORY_MESSAGES = 25;
const MAX_HISTORY_TEXT_CODE_POINTS = 16_000;
const MAX_LISTED_PROVIDERS = 20;
const DEFAULT_TOOL_RESULTS = 10;
const MCP_SERVER_VERSION = "2.0.0";
const CURSOR_VERSION = 1;
export const TASK_HISTORY_MCP_INSTRUCTIONS = [
  "Read-only memory of past T3 and agent conversations stored in Tasker.",
  "Use these tools whenever the user refers to prior threads, past decisions, recent work across repos, or what was shipped or discussed earlier.",
  "Use search_sessions to find a session by identifier, title, or transcript text (optionally filtered by provider), or omit query to browse recent activity.",
  "Use read_session_history with the returned internal sessionId to read the transcript oldest-first. Continue with its opaque cursor until nextCursor is null."
].join(" ");

type HistoryTranscripts = Pick<TaskSessionMessageService, "listRecentSessions" | "listSessionProviders" | "readTranscript" | "searchHistorySessions">;
export type TaskHistoryMcpOptions = {
  readonly accessAudience?: string;
  readonly transcripts: HistoryTranscripts;
  readonly verifyAccessAssertion?: AccessAssertionVerifier;
};

type BrowseCursor = { readonly v: 1; readonly kind: "browse"; readonly before: string; readonly sessionId: string; readonly provider?: string };
type SearchCursor = { readonly v: 1; readonly kind: "search"; readonly queryKey: string; readonly after: HistorySessionSearchAfter };
type ReadCursor = { readonly v: 1; readonly kind: "read"; readonly sessionId: string; readonly afterOrdinal: number; readonly offset: number; readonly maxOrdinal: number | null };
type Cursor = BrowseCursor | SearchCursor | ReadCursor;
const resultLimit = z.number().int().min(1).max(MAX_TOOL_RESULTS).default(DEFAULT_TOOL_RESULTS);
const searchInputBase = {
  query: z.string().min(1).max(240).optional(),
  limit: resultLimit,
  cursor: z.string().min(1).max(512).optional()
};
const readInput = { sessionId: z.string().min(1), limit: z.number().int().min(1).max(MAX_HISTORY_MESSAGES).default(MAX_HISTORY_MESSAGES), cursor: z.string().min(1).max(512).optional() };
const readAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

export async function handleTaskHistoryMcp(request: Request, options: TaskHistoryMcpOptions): Promise<Response> {
  if (!originMatches(request)) { return noStoreJson({ error: "Origin must match request origin" }, 403); }
  const audience = options.accessAudience;
  if (audience == null || audience.trim().length === 0) { return noStoreJson({ error: "Task history MCP authentication is not configured" }, 503); }
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (assertion == null || assertion.length === 0) { return noStoreJson({ error: "Missing Cloudflare Access assertion" }, 401); }
  try {
    await (options.verifyAccessAssertion ?? createAccessAssertionVerifier())({ assertion, audience });
  } catch {
    return noStoreJson({ error: "Invalid Cloudflare Access assertion" }, 401);
  }
  const providers = await isToolsListRequest(request) ? await options.transcripts.listSessionProviders() : [];
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await makeServer(options, providers).connect(transport);
  const response = await transport.handleRequest(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { headers, status: response.status, statusText: response.statusText });
}

function makeServer(options: TaskHistoryMcpOptions, listedProviders: readonly string[]): McpServer {
  const server = new McpServer({ name: "tasker-history", version: MCP_SERVER_VERSION }, { instructions: TASK_HISTORY_MCP_INSTRUCTIONS });
  server.registerTool("search_sessions", {
    title: "Search Tasker sessions",
    description: "Find sessions by identifier, title, or transcript text, optionally filtered by provider. Omit query to browse recent sessions. Search relevance can change between pages as history is updated.",
    inputSchema: {
      ...searchInputBase,
      provider: z.string().trim().min(1).max(64).describe(providerDescription(listedProviders)).optional()
    },
    annotations: readAnnotations
  }, async ({ query, provider, limit, cursor }) => {
    const decoded = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && decoded === null) { return toolError("Invalid cursor"); }
    const queryKey = query === undefined ? null : hashQuery(queryTerms(query), provider);
    if (decoded != null && query === undefined && (decoded.kind !== "browse" || (decoded.provider ?? null) !== (provider ?? null))) { return toolError("Cursor does not belong to this session browsing query"); }
    if (decoded != null && query !== undefined && (decoded.kind !== "search" || decoded.queryKey !== queryKey)) { return toolError("Cursor does not belong to this search query"); }
    if (query === undefined) {
      const position = decoded?.kind === "browse" ? decoded : null;
      const page = await options.transcripts.listRecentSessions({
        limit: limit + 1,
        ...(provider === undefined ? {} : { provider }),
        ...(position === null ? {} : { before: position.before, beforeId: position.sessionId })
      });
      const sessions = page.sessions.slice(0, limit).map((session) => ({
        sessionId: session.id, title: session.displayTitle, provider: session.provider, providerId: session.providerId,
        providerScope: session.providerScope, machineName: session.machineName, projectName: session.projectName,
        workingDirectory: session.workingDirectory, sourceUrl: safeSessionUrl(session.sourceUrl),
        messageCount: session.messageCount, lastActivityAt: session.lastActivityAt.toISOString(), match: { kind: "recent" }
      }));
      const last = page.sessions.slice(0, limit).at(-1);
      const hasMore = page.sessions.length > limit || page.nextBefore !== null;
      const availableProviders = provider !== undefined && sessions.length === 0 ? await options.transcripts.listSessionProviders() : undefined;
      return textResult({
        nextCursor: hasMore && last ? encodeCursor({ v: CURSOR_VERSION, kind: "browse", before: last.lastActivityAt.toISOString(), sessionId: last.id, ...(provider === undefined ? {} : { provider }) } satisfies BrowseCursor) : null,
        sessions,
        ...(availableProviders === undefined ? {} : { availableProviders })
      });
    }

    const position = decoded?.kind === "search" ? decoded.after : undefined;
    const page = await options.transcripts.searchHistorySessions(queryTerms(query), {
      limit,
      ...(provider === undefined ? {} : { provider }),
      ...(position === undefined ? {} : { after: position })
    });
    const sessions = page.results.map((result) => ({
      sessionId: result.id, title: result.displayTitle, provider: result.provider, providerId: result.providerId,
      providerScope: result.providerScope, machineName: result.machineName, projectName: result.projectName,
      workingDirectory: result.workingDirectory, sourceUrl: safeSessionUrl(result.sourceUrl),
      messageCount: result.messageCount, lastActivityAt: result.lastActivityAt.toISOString(), match: result.match
    }));
    const last = page.results.at(-1);
    const nextCursor = page.hasMore && last ? encodeCursor({
      v: CURSOR_VERSION, kind: "search", queryKey: queryKey ?? "",
      after: { rank: matchRank(last.match.kind), lastActivityAt: last.lastActivityAt.toISOString(), sessionId: last.id }
    } satisfies SearchCursor) : null;
    const availableProviders = provider !== undefined && sessions.length === 0 ? await options.transcripts.listSessionProviders() : undefined;
    return textResult({ nextCursor, sessions, ...(availableProviders === undefined ? {} : { availableProviders }) });
  });

  server.registerTool("read_session_history", {
    title: "Read Tasker session history",
    description: "Read a session transcript oldest-first. Each page contains at most 16,000 Unicode code points. Large messages continue losslessly across pages.",
    inputSchema: readInput,
    annotations: readAnnotations
  }, async ({ sessionId, limit, cursor }) => {
    const decoded = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && decoded === null) { return toolError("Invalid cursor"); }
    if (decoded !== null && (decoded.kind !== "read" || decoded.sessionId !== sessionId)) { return toolError("Cursor does not belong to this session history"); }
    const position = decoded?.kind === "read" ? decoded : { v: CURSOR_VERSION, kind: "read" as const, sessionId, afterOrdinal: -1, offset: 0, maxOrdinal: null };
    try {
      const slice = await options.transcripts.readTranscript(sessionId, {
        limit: MAX_HISTORY_MESSAGES,
        ...(position.afterOrdinal < 0 ? { from: "start" as const } : { afterOrdinal: position.offset > 0 ? position.afterOrdinal - 1 : position.afterOrdinal })
      });
      const maxOrdinal = position.maxOrdinal ?? slice.lastOrdinal;
      const inputMessages = slice.messages.filter((message) => maxOrdinal === null || message.ordinal <= maxOrdinal);
      const page = pageHistory(inputMessages, limit, position.offset, maxOrdinal);
      return textResult({
        sessionId, title: slice.session.displayTitle, projectName: slice.session.projectName,
        workingDirectory: slice.session.workingDirectory, sourceUrl: safeSessionUrl(slice.session.sourceUrl), messages: page.messages,
        nextCursor: page.next === null ? null : encodeCursor({ v: CURSOR_VERSION, kind: "read", sessionId, ...page.next } satisfies ReadCursor)
      });
    } catch (error) {
      if (error instanceof NotFoundError) {
        return { ...textResult({ error: { code: "session_not_found", sessionId, hint: "Use search_sessions to find an available sessionId." } }), isError: true };
      }
      throw error;
    }
  });
  return server;
}

function pageHistory(messages: ReadonlyArray<{ ordinal: number; role: string; text: string }>, messageLimit: number, startingOffset: number, maxOrdinal: number | null) {
  const output: Array<{ ordinal: number; role: string; text: string; continued: boolean }> = [];
  let remaining = MAX_HISTORY_TEXT_CODE_POINTS;
  let next: Omit<ReadCursor, "v" | "kind" | "sessionId"> | null = null;
  for (let index = 0; index < messages.length && output.length < messageLimit && remaining > 0; index += 1) {
    const message = messages[index];
    if (message === undefined) { continue; }
    const points = Array.from(message.text);
    let offset = index === 0 ? startingOffset : 0;
    if (points.length === 0 && offset === 0) { output.push({ ordinal: message.ordinal, role: message.role, text: "", continued: false }); continue; }
    while (offset < points.length && output.length < messageLimit && remaining > 0) {
      const end = Math.min(offset + remaining, points.length);
      output.push({ ordinal: message.ordinal, role: message.role, text: points.slice(offset, end).join(""), continued: offset > 0 || end < points.length });
      remaining -= end - offset;
      offset = end;
      if (offset < points.length) { next = { afterOrdinal: message.ordinal, offset, maxOrdinal }; break; }
    }
    if (next !== null) { break; }
    if (output.length >= messageLimit || remaining === 0) {
      if (index + 1 < messages.length || (maxOrdinal !== null && message.ordinal < maxOrdinal)) { next = { afterOrdinal: message.ordinal, offset: 0, maxOrdinal }; }
      break;
    }
  }
  if (next === null && messages.length > 0) {
    const last = messages.at(-1);
    if (last && maxOrdinal !== null && last.ordinal < maxOrdinal) { next = { afterOrdinal: last.ordinal, offset: 0, maxOrdinal }; }
  }
  return { messages: output, next };
}

function queryTerms(query: string): string[] {
  const terms = new Set([query]);
  try { terms.add(decodeURIComponent(query)); } catch { /* malformed escapes remain searchable as literal text */ }
  return [...terms].map((term) => term.trim()).filter(Boolean);
}
function hashQuery(terms: readonly string[], provider?: string): string {
  const payload = provider === undefined ? terms : { provider, terms };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
function matchRank(kind: string): number { return kind === "exact_id" ? 0 : kind === "id_fragment" ? 1 : kind === "title" ? 2 : 3; }
function encodeCursor(cursor: Cursor): string { return Buffer.from(JSON.stringify(cursor)).toString("base64url"); }
function decodeCursor(encoded: string): Cursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null || !("v" in value) || value.v !== CURSOR_VERSION || !("kind" in value)) { return null; }
    if (value.kind === "browse" && "before" in value && typeof value.before === "string" && !Number.isNaN(Date.parse(value.before)) && "sessionId" in value && typeof value.sessionId === "string" && (!("provider" in value) || value.provider === undefined || (typeof value.provider === "string" && value.provider.length > 0))) { return value as BrowseCursor; }
    if (value.kind === "search" && "queryKey" in value && typeof value.queryKey === "string" && "after" in value && isSearchAfter(value.after)) { return value as SearchCursor; }
    if (value.kind === "read" && "sessionId" in value && typeof value.sessionId === "string" && "afterOrdinal" in value && typeof value.afterOrdinal === "number" && Number.isSafeInteger(value.afterOrdinal) && value.afterOrdinal >= -1 && "offset" in value && typeof value.offset === "number" && Number.isSafeInteger(value.offset) && value.offset >= 0 && "maxOrdinal" in value && (value.maxOrdinal === null || (typeof value.maxOrdinal === "number" && Number.isSafeInteger(value.maxOrdinal) && value.maxOrdinal >= 0))) { return value as ReadCursor; }
    return null;
  } catch { return null; }
}
function isSearchAfter(value: unknown): value is HistorySessionSearchAfter {
  return typeof value === "object" && value !== null && "rank" in value && typeof value.rank === "number" && Number.isSafeInteger(value.rank) && value.rank >= 0 && value.rank <= 3 && "lastActivityAt" in value && typeof value.lastActivityAt === "string" && !Number.isNaN(Date.parse(value.lastActivityAt)) && "sessionId" in value && typeof value.sessionId === "string";
}
function toolError(message: string) { return { ...textResult({ error: message }), isError: true }; }
function textResult(value: unknown) { return { content: [{ type: "text" as const, text: JSON.stringify(value) }] }; }
function providerDescription(providers: readonly string[]): string {
  if (providers.length === 0) {
    return "Optional exact provider filter (for example 't3', 'codex', or 'grokbot').";
  }
  const shown = providers.slice(0, MAX_LISTED_PROVIDERS).map((provider) => `'${provider}'`).join(", ");
  const suffix = providers.length > MAX_LISTED_PROVIDERS ? `, and ${String(providers.length - MAX_LISTED_PROVIDERS)} more` : "";
  return `Optional exact provider filter. Available providers: ${shown}${suffix}.`;
}
async function isToolsListRequest(request: Request): Promise<boolean> {
  if (request.method !== "POST") { return false; }
  try {
    const payload: unknown = await request.clone().json();
    const messages: readonly unknown[] = Array.isArray(payload) ? payload : [payload];
    return messages.some((message) => typeof message === "object" && message !== null && "method" in message && message.method === "tools/list");
  } catch {
    return false;
  }
}
function originMatches(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (origin == null) { return true; }
  try { return new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}
function noStoreJson(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { headers: { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" }, status });
}
