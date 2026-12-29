/**
 * The one implementation of history search and transcript reading. The MCP tools
 * and the HTTP API behind the web search page both call these functions.
 */
import { createHash } from "node:crypto";
import type { SessionHistorySearchResponse, SessionHistorySummary, SessionHistoryTranscriptResponse } from "@tasker/core";
import { SESSION_HISTORY_MAX_MESSAGES } from "@tasker/core";
import type { ReadSessionHistoryInput, SearchSessionsInput } from "../command/session-history.command.js";
import { safeSessionUrl, type HistorySessionSearchAfter, type RecentTaskSession } from "../domain/task-session.js";
import { BadRequestError } from "./errors.js";
import type { TaskSessionMessageService } from "./task-session-message.service.js";

const MAX_HISTORY_TEXT_CODE_POINTS = 16_000;
const CURSOR_VERSION = 1;

export type HistoryTranscripts = Pick<TaskSessionMessageService, "listRecentSessions" | "listSessionProviders" | "readTranscript" | "searchHistorySessions">;

type BrowseCursor = { readonly v: 1; readonly kind: "browse"; readonly before: string; readonly sessionId: string; readonly provider?: string };
type SearchCursor = { readonly v: 1; readonly kind: "search"; readonly queryKey: string; readonly after: HistorySessionSearchAfter };
type ReadCursor = { readonly v: 1; readonly kind: "read"; readonly sessionId: string; readonly afterOrdinal: number; readonly offset: number; readonly maxOrdinal: number | null };
type Cursor = BrowseCursor | SearchCursor | ReadCursor;
export async function searchSessions(transcripts: HistoryTranscripts, input: SearchSessionsInput): Promise<SessionHistorySearchResponse> {
  const { query, provider, limit, cursor } = input;
  const decoded = cursor === undefined ? null : decodeCursor(cursor);
  if (cursor !== undefined && decoded === null) { throw new BadRequestError("Invalid cursor"); }
  const queryKey = query === undefined ? null : hashQuery(queryTerms(query), provider);
  if (decoded != null && query === undefined && (decoded.kind !== "browse" || (decoded.provider ?? null) !== (provider ?? null))) { throw new BadRequestError("Cursor does not belong to this session browsing query"); }
  if (decoded != null && query !== undefined && (decoded.kind !== "search" || decoded.queryKey !== queryKey)) { throw new BadRequestError("Cursor does not belong to this search query"); }

  if (query === undefined) {
    const position = decoded?.kind === "browse" ? decoded : null;
    const page = await transcripts.listRecentSessions({
      limit: limit + 1,
      ...(provider === undefined ? {} : { provider }),
      ...(position === null ? {} : { before: position.before, beforeId: position.sessionId })
    });
    const listed = page.sessions.slice(0, limit);
    const last = listed.at(-1);
    const hasMore = page.sessions.length > limit || page.nextBefore !== null;
    return withProviders(transcripts, provider, {
      nextCursor: hasMore && last ? encodeCursor({ v: CURSOR_VERSION, kind: "browse", before: last.lastActivityAt.toISOString(), sessionId: last.id, ...(provider === undefined ? {} : { provider }) } satisfies BrowseCursor) : null,
      sessions: listed.map((session) => summarize(session, { kind: "recent" }))
    });
  }

  const position = decoded?.kind === "search" ? decoded.after : undefined;
  const page = await transcripts.searchHistorySessions(queryTerms(query), {
    limit,
    ...(provider === undefined ? {} : { provider }),
    ...(position === undefined ? {} : { after: position })
  });
  const last = page.results.at(-1);
  return withProviders(transcripts, provider, {
    nextCursor: page.hasMore && last ? encodeCursor({
      v: CURSOR_VERSION, kind: "search", queryKey: queryKey ?? "",
      after: { rank: matchRank(last.match.kind), lastActivityAt: last.lastActivityAt.toISOString(), sessionId: last.id }
    } satisfies SearchCursor) : null,
    sessions: page.results.map((result) => summarize(result, result.match))
  });
}

/** Throws NotFoundError when the session does not exist. */
export async function readSessionHistory(transcripts: HistoryTranscripts, input: ReadSessionHistoryInput): Promise<SessionHistoryTranscriptResponse> {
  const { sessionId, limit, cursor } = input;
  const decoded = cursor === undefined ? null : decodeCursor(cursor);
  if (cursor !== undefined && decoded === null) { throw new BadRequestError("Invalid cursor"); }
  if (decoded !== null && (decoded.kind !== "read" || decoded.sessionId !== sessionId)) { throw new BadRequestError("Cursor does not belong to this session history"); }
  const position = decoded?.kind === "read" ? decoded : { v: CURSOR_VERSION, kind: "read" as const, sessionId, afterOrdinal: -1, offset: 0, maxOrdinal: null };
  const slice = await transcripts.readTranscript(sessionId, {
    limit: SESSION_HISTORY_MAX_MESSAGES,
    ...(position.afterOrdinal < 0 ? { from: "start" as const } : { afterOrdinal: position.offset > 0 ? position.afterOrdinal - 1 : position.afterOrdinal })
  });
  const maxOrdinal = position.maxOrdinal ?? slice.lastOrdinal;
  const inputMessages = slice.messages.filter((message) => maxOrdinal === null || message.ordinal <= maxOrdinal);
  const page = pageHistory(inputMessages, limit, position.offset, maxOrdinal);
  return {
    sessionId, title: slice.session.displayTitle, projectName: slice.session.projectName,
    workingDirectory: slice.session.workingDirectory, sourceUrl: safeSessionUrl(slice.session.sourceUrl), messages: page.messages,
    nextCursor: page.next === null ? null : encodeCursor({ v: CURSOR_VERSION, kind: "read", sessionId, ...page.next } satisfies ReadCursor)
  };
}

function summarize(session: RecentTaskSession, match: SessionHistorySummary["match"]): SessionHistorySummary {
  return {
    sessionId: session.id, title: session.displayTitle, provider: session.provider, providerId: session.providerId,
    providerScope: session.providerScope, machineName: session.machineName, projectName: session.projectName,
    workingDirectory: session.workingDirectory, sourceUrl: safeSessionUrl(session.sourceUrl),
    messageCount: session.messageCount, lastActivityAt: session.lastActivityAt.toISOString(), match
  };
}

async function withProviders(transcripts: HistoryTranscripts, provider: string | undefined, response: SessionHistorySearchResponse): Promise<SessionHistorySearchResponse> {
  if (provider === undefined || response.sessions.length > 0) { return response; }
  return { ...response, availableProviders: await transcripts.listSessionProviders() };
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
