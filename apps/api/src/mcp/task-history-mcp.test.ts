import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { NotFoundError } from "../service/errors.js";
import type { RecentTaskSession, TaskSession } from "../domain/task-session.js";
import type { TaskSessionMessage, TaskSessionTranscriptSlice } from "../domain/task-session-message.js";
import type { TaskHistoryMcpOptions } from "./task-history-mcp.js";
import { handleTaskHistoryMcp, TASK_HISTORY_MCP_INSTRUCTIONS } from "./task-history-mcp.js";
import { createAccessAssertionVerifier, TASKER_ACCESS_ISSUER } from "./access.js";

const audience = "tasker-history-test-audience";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const resolver: JWTVerifyGetKey = () => Promise.resolve(publicKey);
const verifier = createAccessAssertionVerifier(resolver);
const timestamp = new Date("2026-12-10T12:00:00.000Z");
const sampleMessage: TaskSessionMessage = {
  contentHash: "hash",
  createdAt: timestamp,
  externalId: "external-1",
  id: "message-1",
  occurredAt: null,
  ordinal: 1,
  role: "assistant",
  sessionId: "session-1",
  text: "original transcript turn"
};
const sampleSession: TaskSession = {
  actionId: null,
  appName: null,
  claimedAt: null,
  clientName: null,
  createdAt: timestamp,
  displayTitle: "Test session",
  id: "session-1",
  machineName: null,
  metadata: null,
  provider: "test",
  providerId: null,
  providerScope: null,
  sourceUrl: "https://example.test/session/1",
  taskId: null,
  transcriptPath: null
};

const sampleRecentSession: RecentTaskSession = {
  createdAt: timestamp,
  displayTitle: "Test session",
  id: "session-1",
  lastActivityAt: timestamp,
  lastOrdinal: 1,
  messageCount: 2,
  provider: "t3",
  sourceUrl: "https://example.test/session/1",
  taskId: "task-1",
  taskTitle: "Test task"
};
const sampleSlice: TaskSessionTranscriptSlice = {
  hasMoreAfter: false,
  hasMoreBefore: false,
  lastOrdinal: 1,
  messages: [sampleMessage],
  nextAfterOrdinal: null,
  nextBeforeOrdinal: null,
  session: sampleSession,
  totalMessages: 1
};

function options(overrides: Partial<TaskHistoryMcpOptions> = {}): TaskHistoryMcpOptions {
  return {
    accessAudience: audience,
    verifyAccessAssertion: verifier,
    search: {
      search: (input) => Promise.resolve({
        failedJobs: 0,
        indexedDocuments: 1,
        mode: "lexical",
        pendingJobs: 0,
        results: [{
          messageId: "message-1",
          messageOrdinal: 1,
          messageRole: "assistant",
          occurredAt: timestamp.toISOString(),
          parentTaskId: null,
          score: 1,
          sessionId: input.sessionId ?? "session-1",
          sessionSourceUrl: "https://example.test/session/1",
          sessionTitle: "Test session",
          snippet: "A search excerpt",
          sourceType: "message",
          taskId: "task-1",
          taskTitle: "Test task"
        }],
        semanticStatus: "degraded"
      })
    },
    transcripts: {
      listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [sampleRecentSession] }),
      readTranscript: () => Promise.resolve(sampleSlice)
    },
    ...overrides
  };
}

async function assertion(claims: {
  aud?: string | string[];
  exp?: number;
  iss?: string;
} = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(claims.iss ?? TASKER_ACCESS_ISSUER)
    .setAudience(claims.aud ?? audience)
    .setExpirationTime(claims.exp ?? now + 120)
    .sign(privateKey);
}

async function send(method: string, params: unknown, opts = options(), jwt?: string, headers: Record<string, string> = {}) {
  const request = new Request("https://tasker.test/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "Cf-Access-Jwt-Assertion": jwt ?? await assertion(),
      ...headers
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  return handleTaskHistoryMcp(request, opts);
}

type RpcBody = {
  readonly result: {
    readonly content: ReadonlyArray<{ readonly text: string }>;
    readonly instructions?: string;
    readonly isError?: boolean;
    readonly serverInfo: { readonly name: string };
    readonly tools: ReadonlyArray<{
      readonly annotations?: { readonly readOnlyHint?: boolean };
      readonly name: string;
    }>;
  };
};
type TranscriptPayload = {
  readonly hasMoreAfter: boolean;
  readonly hasMoreBefore: boolean;
  readonly lastOrdinal: number | null;
  readonly messages: ReadonlyArray<{ readonly text: string; readonly truncated: boolean }>;
  readonly nextAfterOrdinal: number | null;
  readonly nextBeforeOrdinal: number | null;
  readonly sessionTitle: string | null;
  readonly sourceUrl?: string | null;
  readonly totalMessages: number;
};

async function json(response: Response): Promise<RpcBody> {
  return (await response.json()) as RpcBody;
}

function toolText(body: RpcBody): string {
  return body.result.content[0]?.text ?? "";
}

void test("stateless MCP initializes with instructions, lists three read-only tools, and calls all three", async () => {
  const init = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" }
  });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("cache-control"), "no-store");
  const initBody = await json(init);
  assert.equal(initBody.result.serverInfo.name, "tasker-history");
  assert.equal(initBody.result.instructions, TASK_HISTORY_MCP_INSTRUCTIONS);

  const listed = await send("tools/list", {});
  const toolList = await json(listed);
  assert.deepEqual(
    toolList.result.tools.map((tool) => tool.name).sort(),
    ["list_recent_sessions", "read_history", "search_history"]
  );
  assert.ok(toolList.result.tools.every((tool) => tool.annotations?.readOnlyHint === true));
  assert.equal(listed.headers.get("mcp-session-id"), null);

  const recent = await send("tools/call", {
    name: "list_recent_sessions",
    arguments: { limit: 5, since: "2026-12-10T00:00:00Z" }
  });
  const recentResult = await json(recent);
  assert.equal(recentResult.result.isError, undefined);
  assert.deepEqual(JSON.parse(toolText(recentResult)), {
    nextBefore: null,
    sessions: [{
      sessionId: "session-1",
      sessionTitle: "Test session",
      taskId: "task-1",
      taskTitle: "Test task",
      sourceUrl: "https://example.test/session/1",
      provider: "t3",
      messageCount: 2,
      lastOrdinal: 1,
      lastActivityAt: timestamp.toISOString(),
      createdAt: timestamp.toISOString()
    }]
  });

  const searched = await send("tools/call", {
    name: "search_history",
    arguments: { query: "deploy pipeline", taskId: "task-1", limit: 5 }
  });
  const searchResult = await json(searched);
  assert.equal(searchResult.result.isError, undefined);
  assert.deepEqual((JSON.parse(toolText(searchResult)) as readonly unknown[])[0], {
    id: "message-1",
    messageId: "message-1",
    messageOrdinal: 1,
    messageRole: "assistant",
    occurredAt: timestamp.toISOString(),
    parentTaskId: null,
    score: 1,
    sessionId: "session-1",
    sourceUrl: "https://example.test/session/1",
    sessionTitle: "Test session",
    snippet: "A search excerpt",
    sourceType: "message",
    taskId: "task-1",
    taskTitle: "Test task"
  });

  const read = await send("tools/call", {
    name: "read_history",
    arguments: { sessionId: "session-1", messageId: "message-1", limit: 3 }
  });
  const readResult = await json(read);
  const transcript = JSON.parse(toolText(readResult)) as TranscriptPayload;
  assert.equal(transcript.sourceUrl, "https://example.test/session/1");
  assert.equal(transcript.sessionTitle, "Test session");
  assert.equal(transcript.totalMessages, 1);
  assert.equal(transcript.lastOrdinal, 1);
  assert.equal(transcript.hasMoreBefore, false);
  assert.equal(transcript.hasMoreAfter, false);
  assert.deepEqual(transcript.messages[0], {
    id: "message-1",
    ordinal: 1,
    role: "assistant",
    createdAt: timestamp.toISOString(),
    occurredAt: null,
    text: "original transcript turn",
    truncated: false
  });
});

void test("read_history forwards navigation options, rejects conflicting modes, and bounds oversized turns", async () => {
  const calls: unknown[] = [];
  const longText = "a".repeat(2_100);
  const opts = options({
    transcripts: {
      listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [] }),
      readTranscript: (sessionId, requestOptions) => {
        calls.push({ sessionId, requestOptions });
        return Promise.resolve({
          ...sampleSlice,
          hasMoreBefore: true,
          nextBeforeOrdinal: 10,
          totalMessages: 50,
          lastOrdinal: 49,
          messages: [{ ...sampleMessage, ordinal: 10, text: longText }]
        });
      }
    }
  });
  const response = await send("tools/call", {
    name: "read_history",
    arguments: { sessionId: "session-1", beforeOrdinal: 20, limit: 1 }
  }, opts);
  const result = await json(response);
  const data = JSON.parse(toolText(result)) as TranscriptPayload;
  assert.deepEqual(calls, [{ sessionId: "session-1", requestOptions: { beforeOrdinal: 20, limit: 1 } }]);
  const [first] = data.messages;
  assert.ok(first);
  assert.equal(first.text.length, 2_001);
  assert.equal(first.truncated, true);
  assert.equal(data.hasMoreBefore, true);
  assert.equal(data.nextBeforeOrdinal, 10);
  assert.equal(data.totalMessages, 50);

  const conflict = await send("tools/call", {
    name: "read_history",
    arguments: { sessionId: "session-1", from: "start", beforeOrdinal: 5 }
  }, opts);
  assert.equal((await json(conflict)).result.isError, true);
});

void test("not-found transcript reads are returned as MCP tool errors", async () => {
  const response = await send("tools/call", {
    name: "read_history",
    arguments: { sessionId: "missing" }
  }, options({
    transcripts: {
      listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [] }),
      readTranscript: () => Promise.reject(new NotFoundError("missing"))
    }
  }));
  const result = await json(response);
  assert.equal(result.result.isError, true);
});

void test("missing configuration, missing or opaque assertion, and mismatched Origin fail closed", async () => {
  const missingAudienceOptions = options();
  delete (missingAudienceOptions as { accessAudience?: string }).accessAudience;
  const missingConfig = await send("initialize", {}, missingAudienceOptions);
  assert.equal(missingConfig.status, 503);
  const missingAssertion = await send("initialize", {}, options(), "");
  assert.equal(missingAssertion.status, 401);
  const opaque = await send("initialize", {}, options(), "opaque-oauth-access-token");
  assert.equal(opaque.status, 401);
  const wrongOrigin = await send("initialize", {}, options(), await assertion(), { Origin: "https://evil.test" });
  assert.equal(wrongOrigin.status, 403);
});

void test("Cloudflare Access verification rejects wrong audience, wrong issuer, and expired tokens", async () => {
  const wrongAudience = await send("initialize", {}, options(), await assertion({ aud: "other-audience" }));
  assert.equal(wrongAudience.status, 401);
  const multipleAudiences = await send("initialize", {}, options(), await assertion({ aud: [audience, "other-audience"] }));
  assert.equal(multipleAudiences.status, 401);
  const wrongIssuer = await send("initialize", {}, options(), await assertion({ iss: "https://elsewhere.example" }));
  assert.equal(wrongIssuer.status, 401);
  const expired = await send("initialize", {}, options(), await assertion({ exp: Math.floor(Date.now() / 1000) - 10 }));
  assert.equal(expired.status, 401);
});

void test("search validates query, normalizes date filters, and rejects invalid timestamps", async () => {
  const calls: unknown[] = [];
  const opts = options({ search: { search: (input) => {
    calls.push(input);
    return Promise.resolve({ failedJobs: 0, indexedDocuments: 0, mode: "lexical", pendingJobs: 0, results: [], semanticStatus: "degraded" });
  } } });
  const invalid = await send("tools/call", { name: "search_history", arguments: { query: "x".repeat(241) } }, opts);
  const invalidBody = await json(invalid);
  assert.equal(invalidBody.result.isError, true);
  const badDate = await send("tools/call", { name: "search_history", arguments: { query: "short", since: "not-a-date" } }, opts);
  assert.equal((await json(badDate)).result.isError, true);
  const response = await send("tools/call", {
    name: "search_history",
    arguments: {
      query: "short query",
      sessionId: "session-9",
      since: "2026-12-10",
      until: "2026-12-11T12:00:00-08:00",
      limit: 20
    }
  }, opts);
  assert.deepEqual(calls, [{
    query: "short query",
    sessionId: "session-9",
    since: "2026-12-10T00:00:00.000Z",
    until: "2026-12-11T20:00:00.000Z",
    limit: 20
  }]);
  assert.equal((await json(response)).result.isError, undefined);
});
