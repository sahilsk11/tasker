import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod/v4";
import { NotFoundError } from "../service/errors.js";
import type { TaskMemorySearchService } from "../service/task-memory-search.js";
import type { TaskSessionMessageService } from "../service/task-session-message.service.js";
import { safeSessionUrl } from "../domain/task-session.js";
import { createAccessAssertionVerifier, type AccessAssertionVerifier } from "./access.js";

const MAX_TOOL_RESULTS = 20;
const DEFAULT_TOOL_RESULTS = 10;
const MAX_TURN_CHARACTERS = 2_000;
const MCP_SERVER_VERSION = "1.1.0";
export const TASK_HISTORY_MCP_INSTRUCTIONS = [
  "Read-only memory of past T3 and agent conversations stored in Tasker.",
  "Use these tools whenever the user refers to prior threads, past decisions, recent work across repos, or what was shipped or discussed earlier.",
  "Start with list_recent_sessions to browse recent threads by latest activity, or search_history to find specific topics (narrow by since/until when time matters).",
  "Use read_history to inspect a session transcript: it defaults to the latest turns (from: 'end'), supports messageId to read around a search hit, and pages with beforeOrdinal/afterOrdinal."
].join(" ");

export type TaskHistoryMcpOptions = {
  readonly accessAudience?: string;
  readonly search: Pick<TaskMemorySearchService, "search">;
  readonly transcripts: Pick<TaskSessionMessageService, "listRecentSessions" | "readTranscript">;
  /** Resolver seam for tests. JWT signature, issuer, algorithm, expiry, and audience checks remain enforced. */
  readonly verifyAccessAssertion?: AccessAssertionVerifier;
};

const resultLimit = z.number().int().min(1).max(MAX_TOOL_RESULTS).default(DEFAULT_TOOL_RESULTS);
const isoTimestamp = z.string().min(1).max(64).describe("ISO-8601 date or timestamp (UTC assumed if no offset)");
const recentSessionsInput = {
  limit: resultLimit,
  taskId: z.string().min(1).optional(),
  since: isoTimestamp.optional().describe("Only include sessions with activity at or after this ISO-8601 timestamp"),
  before: isoTimestamp.optional().describe("Pagination cursor: only include sessions with activity strictly before this ISO-8601 timestamp")
};
const searchInput = {
  query: z.string().min(1).max(240),
  taskId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  since: isoTimestamp.optional().describe("Only include hits at or after this ISO-8601 timestamp"),
  until: isoTimestamp.optional().describe("Only include hits at or before this ISO-8601 timestamp"),
  limit: resultLimit
};
const readInput = {
  sessionId: z.string().min(1),
  from: z.enum(["end", "start"]).optional().describe("Read from the latest turns ('end', default) or the beginning ('start')"),
  messageId: z.string().min(1).optional().describe("Center the window around this exact message ID"),
  afterOrdinal: z.number().int().min(0).optional().describe("Page forward: return messages with ordinal > afterOrdinal"),
  beforeOrdinal: z.number().int().min(0).optional().describe("Page backward: return messages with ordinal < beforeOrdinal"),
  limit: resultLimit
};
const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false
};

/** Handles one stateless MCP Streamable HTTP request after validating Cloudflare Access. */
export async function handleTaskHistoryMcp(
  request: Request,
  options: TaskHistoryMcpOptions
): Promise<Response> {
  if (!originMatches(request)) {
    return noStoreJson({ error: "Origin must match request origin" }, 403);
  }

  const audience = options.accessAudience;
  if (audience == null || audience.trim().length === 0) {
    return noStoreJson({ error: "Task history MCP authentication is not configured" }, 503);
  }

  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (assertion == null || assertion.length === 0) {
    return noStoreJson({ error: "Missing Cloudflare Access assertion" }, 401);
  }

  try {
    await (options.verifyAccessAssertion ?? createAccessAssertionVerifier())({
      assertion,
      audience
    });
  } catch {
    return noStoreJson({ error: "Invalid Cloudflare Access assertion" }, 401);
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true
  });
  const server = makeServer(options);
  await server.connect(transport);
  const response = await transport.handleRequest(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText
  });
}

function makeServer(options: TaskHistoryMcpOptions): McpServer {
  const server = new McpServer(
    { name: "tasker-history", version: MCP_SERVER_VERSION },
    { instructions: TASK_HISTORY_MCP_INSTRUCTIONS }
  );

  server.registerTool(
    "list_recent_sessions",
    {
      title: "List recent Tasker sessions",
      description:
        "List recent Tasker sessions ordered by latest message activity. Use to catch up on recent threads or browse activity without guessing search keywords.",
      inputSchema: recentSessionsInput,
      annotations: readAnnotations
    },
    async ({ limit, taskId, since, before }) => {
      const normalizedSince = parseOptionalTimestamp(since, "since");
      if (!normalizedSince.ok) {
        return toolError(normalizedSince.error);
      }
      const normalizedBefore = parseOptionalTimestamp(before, "before");
      if (!normalizedBefore.ok) {
        return toolError(normalizedBefore.error);
      }
      const page = await options.transcripts.listRecentSessions({
        limit,
        ...(taskId === undefined ? {} : { taskId }),
        ...(normalizedSince.value === undefined ? {} : { since: normalizedSince.value }),
        ...(normalizedBefore.value === undefined ? {} : { before: normalizedBefore.value })
      });
      return textResult({
        nextBefore: page.nextBefore,
        sessions: page.sessions.map((session) => ({
          sessionId: session.id,
          sessionTitle: session.displayTitle,
          taskId: session.taskId,
          taskTitle: session.taskTitle,
          sourceUrl: safeSessionUrl(session.sourceUrl),
          provider: session.provider,
          messageCount: session.messageCount,
          lastOrdinal: session.lastOrdinal,
          lastActivityAt: session.lastActivityAt.toISOString(),
          createdAt: session.createdAt.toISOString()
        }))
      });
    }
  );

  server.registerTool(
    "search_history",
    {
      title: "Search Tasker history",
      description:
        "Search indexed Tasker tasks, sessions, and original transcript turns by keyword. Returns timestamps and supports optional since/until date filtering.",
      inputSchema: searchInput,
      annotations: readAnnotations
    },
    async ({ query, taskId, sessionId, since, until, limit }) => {
      const normalizedSince = parseOptionalTimestamp(since, "since");
      if (!normalizedSince.ok) {
        return toolError(normalizedSince.error);
      }
      const normalizedUntil = parseOptionalTimestamp(until, "until");
      if (!normalizedUntil.ok) {
        return toolError(normalizedUntil.error);
      }
      const response = await options.search.search({
        query,
        limit,
        ...(taskId === undefined ? {} : { taskId }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(normalizedSince.value === undefined ? {} : { since: normalizedSince.value }),
        ...(normalizedUntil.value === undefined ? {} : { until: normalizedUntil.value })
      });
      return textResult(response.results.map((result) => ({
        id: result.messageId ?? `${result.sourceType}:${result.taskId ?? ""}:${result.sessionId ?? ""}`,
        messageId: result.messageId,
        messageOrdinal: result.messageOrdinal,
        messageRole: result.messageRole,
        occurredAt: result.occurredAt ?? null,
        parentTaskId: result.parentTaskId,
        score: result.score,
        sessionId: result.sessionId,
        sourceUrl: safeSessionUrl(result.sessionSourceUrl),
        sessionTitle: result.sessionTitle,
        snippet: result.snippet,
        sourceType: result.sourceType,
        taskId: result.taskId,
        taskTitle: result.taskTitle
      })));
    }
  );

  server.registerTool(
    "read_history",
    {
      title: "Read Tasker transcript history",
      description:
        "Read original transcript turns from a session. Defaults to the latest turns (from: 'end'); jump around with from: 'start', messageId (window around a hit), afterOrdinal, or beforeOrdinal.",
      inputSchema: readInput,
      annotations: readAnnotations
    },
    async ({ sessionId, from, messageId, afterOrdinal, beforeOrdinal, limit }) => {
      const modeCount = [from, messageId, afterOrdinal, beforeOrdinal].filter(
        (value) => value !== undefined
      ).length;
      if (modeCount > 1) {
        return toolError(
          "Specify at most one of from, messageId, afterOrdinal, or beforeOrdinal"
        );
      }

      try {
        const slice = await options.transcripts.readTranscript(sessionId, {
          limit,
          ...(from === undefined ? {} : { from }),
          ...(messageId === undefined ? {} : { messageId }),
          ...(afterOrdinal === undefined ? {} : { afterOrdinal }),
          ...(beforeOrdinal === undefined ? {} : { beforeOrdinal })
        });
        return textResult({
          sessionId,
          sessionTitle: slice.session.displayTitle,
          sourceUrl: safeSessionUrl(slice.session.sourceUrl),
          totalMessages: slice.totalMessages,
          lastOrdinal: slice.lastOrdinal,
          hasMoreBefore: slice.hasMoreBefore,
          hasMoreAfter: slice.hasMoreAfter,
          nextBeforeOrdinal: slice.nextBeforeOrdinal,
          nextAfterOrdinal: slice.nextAfterOrdinal,
          messages: slice.messages.map(toTurn)
        });
      } catch (error) {
        if (error instanceof NotFoundError) {
          return toolError(error.message);
        }
        throw error;
      }
    }
  );

  return server;
}

function parseOptionalTimestamp(
  value: string | undefined,
  field: string
): { readonly ok: true; readonly value: string | undefined } | { readonly error: string; readonly ok: false } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return { ok: false, error: `Invalid ${field} timestamp: expected an ISO-8601 date or timestamp` };
  }
  return { ok: true, value: new Date(parsed).toISOString() };
}

function toolError(message: string) {
  return { ...textResult({ error: message }), isError: true };
}

function toTurn(message: {
  readonly createdAt: Date;
  readonly id: string;
  readonly occurredAt: Date | null;
  readonly ordinal: number;
  readonly role: string;
  readonly text: string;
}): Record<string, unknown> {
  const truncated = message.text.length > MAX_TURN_CHARACTERS;
  return {
    id: message.id,
    ordinal: message.ordinal,
    role: message.role,
    createdAt: message.createdAt.toISOString(),
    occurredAt: message.occurredAt?.toISOString() ?? null,
    text: truncated ? `${message.text.slice(0, MAX_TURN_CHARACTERS)}…` : message.text,
    truncated
  };
}

function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function originMatches(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (origin == null) {return true;}
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function noStoreJson(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), {
    headers: { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" },
    status
  });
}
