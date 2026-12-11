import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod/v4";
import { NotFoundError } from "../service/errors.js";
import type { TaskMemorySearchService } from "../service/task-memory-search.js";
import type { TaskSessionMessageService } from "../service/task-session-message.service.js";
import { safeSessionUrl } from "../domain/task-session.js";
import { isValidApiKey, readBearerToken, unauthorized } from "../auth/api-key.js";
import { createAccessAssertionVerifier, type AccessAssertionVerifier } from "./access.js";

const MAX_TOOL_RESULTS = 20;
const DEFAULT_TOOL_RESULTS = 10;
const MAX_TURN_CHARACTERS = 2_000;
const MCP_SERVER_VERSION = "1.0.0";

export type TaskHistoryMcpOptions = {
  readonly accessAudience?: string;
  /** TASKER_API_KEY. A request with a bearer Authorization header is authenticated by this key alone. */
  readonly apiKey?: string;
  readonly search: Pick<TaskMemorySearchService, "search">;
  readonly transcripts: Pick<TaskSessionMessageService, "readAround" | "listMessages">;
  /** Resolver seam for tests. JWT signature, issuer, algorithm, expiry, and audience checks remain enforced. */
  readonly verifyAccessAssertion?: AccessAssertionVerifier;
};

const resultLimit = z.number().int().min(1).max(MAX_TOOL_RESULTS).default(DEFAULT_TOOL_RESULTS);
const searchInput = {
  query: z.string().min(1).max(240),
  taskId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  limit: resultLimit
};
const readInput = {
  sessionId: z.string().min(1),
  messageId: z.string().min(1).optional(),
  limit: resultLimit
};
const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false
};

/** Handles one stateless MCP Streamable HTTP request after validating a bearer API key or Cloudflare Access. */
export async function handleTaskHistoryMcp(
  request: Request,
  options: TaskHistoryMcpOptions
): Promise<Response> {
  if (!originMatches(request)) {
    return noStoreJson({ error: "Origin must match request origin" }, 403);
  }

  // Access Managed OAuth clients may also send a bearer token, so a bearer that is
  // not our key falls through to the Access assertion check instead of failing outright.
  const bearer = readBearerToken(request.headers.get("authorization"));
  if (bearer != null && await isValidApiKey(bearer, options.apiKey)) {
    return serve(request, options);
  }
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (bearer != null && (assertion == null || assertion.length === 0)) {
    return unauthorized();
  }

  const audience = options.accessAudience;
  if (audience == null || audience.trim().length === 0) {
    return noStoreJson({ error: "Task history MCP authentication is not configured" }, 503);
  }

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

  return serve(request, options);
}

async function serve(request: Request, options: TaskHistoryMcpOptions): Promise<Response> {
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
  const server = new McpServer({ name: "tasker-history", version: MCP_SERVER_VERSION });

  server.registerTool(
    "search_history",
    {
      title: "Search Tasker history",
      description: "Search indexed Tasker tasks, sessions, and original transcript turns.",
      inputSchema: searchInput,
      annotations: readAnnotations
    },
    async ({ query, taskId, sessionId, limit }) => {
      const response = await options.search.search({
        query,
        limit,
        ...(taskId === undefined ? {} : { taskId }),
        ...(sessionId === undefined ? {} : { sessionId })
      });
      return textResult(response.results.map((result) => ({
        id: result.messageId ?? `${result.sourceType}:${result.taskId ?? ""}:${result.sessionId ?? ""}`,
        messageId: result.messageId,
        messageOrdinal: result.messageOrdinal,
        messageRole: result.messageRole,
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
      description: "Read original transcript turns from a session, optionally around an exact message ID.",
      inputSchema: readInput,
      annotations: readAnnotations
    },
    async ({ sessionId, messageId, limit }) => {
      try {
        if (messageId != null) {
          const result = await options.transcripts.readAround(sessionId, messageId, limit);
          return textResult({
            sessionId,
            sourceUrl: safeSessionUrl(result.session.sourceUrl),
            messages: result.messages.map(toTurn)
          });
        }
        const page = await options.transcripts.listMessages(sessionId, { limit });
        return textResult({
          sessionId,
          nextAfter: page.nextAfter,
          messages: page.messages.map(toTurn)
        });
      } catch (error) {
        if (error instanceof NotFoundError) {
          return { ...textResult({ error: error.message }), isError: true };
        }
        throw error;
      }
    }
  );

  return server;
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
