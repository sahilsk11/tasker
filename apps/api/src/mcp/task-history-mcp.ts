import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { readSessionHistoryShape, searchSessionsShape } from "../command/session-history.command.js";
import { BadRequestError, NotFoundError } from "../service/errors.js";
import { readSessionHistory, searchSessions, type HistoryTranscripts } from "../service/session-history.js";
import { createAccessAssertionVerifier, type AccessAssertionVerifier } from "./access.js";

const MAX_LISTED_PROVIDERS = 20;
const MCP_SERVER_VERSION = "2.0.0";
export const TASK_HISTORY_MCP_INSTRUCTIONS = [
  "Read-only memory of past T3 and agent conversations stored in Tasker.",
  "Use these tools whenever the user refers to prior threads, past decisions, recent work across repos, or what was shipped or discussed earlier.",
  "Use search_sessions to find a session by identifier, title, or transcript text (optionally filtered by provider), or omit query to browse recent activity.",
  "Use read_session_history with the returned internal sessionId to read the transcript oldest-first. Continue with its opaque cursor until nextCursor is null."
].join(" ");

export type TaskHistoryMcpOptions = {
  readonly accessAudience?: string;
  readonly transcripts: HistoryTranscripts;
  readonly verifyAccessAssertion?: AccessAssertionVerifier;
};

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
      ...searchSessionsShape,
      provider: searchSessionsShape.provider.describe(providerDescription(listedProviders))
    },
    annotations: readAnnotations
  }, async (input) => {
    try {
      return textResult(await searchSessions(options.transcripts, input));
    } catch (error) {
      if (error instanceof BadRequestError) { return toolError(error.message); }
      throw error;
    }
  });

  server.registerTool("read_session_history", {
    title: "Read Tasker session history",
    description: "Read a session transcript oldest-first. Each page contains at most 16,000 Unicode code points. Large messages continue losslessly across pages.",
    inputSchema: readSessionHistoryShape,
    annotations: readAnnotations
  }, async (input) => {
    try {
      return textResult(await readSessionHistory(options.transcripts, input));
    } catch (error) {
      if (error instanceof BadRequestError) { return toolError(error.message); }
      if (error instanceof NotFoundError) {
        return { ...textResult({ error: { code: "session_not_found", sessionId: input.sessionId, hint: "Use search_sessions to find an available sessionId." } }), isError: true };
      }
      throw error;
    }
  });
  return server;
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
