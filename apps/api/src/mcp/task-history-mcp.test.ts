import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { NotFoundError } from "../service/errors.js";
import type { RecentTaskSession, TaskSession } from "../domain/task-session.js";
import type { TaskSessionMessage, TaskSessionTranscriptSlice } from "../domain/task-session-message.js";
import type { HistorySessionSearchPage } from "../domain/task-session.js";
import type { TaskHistoryMcpOptions } from "./task-history-mcp.js";
import { handleTaskHistoryMcp, TASK_HISTORY_MCP_INSTRUCTIONS } from "./task-history-mcp.js";
import { createAccessAssertionVerifier, TASKER_ACCESS_ISSUER } from "./access.js";

const audience = "tasker-history-test-audience";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const resolver: JWTVerifyGetKey = () => Promise.resolve(publicKey);
const verifier = createAccessAssertionVerifier(resolver);
const timestamp = new Date("2026-12-10T12:00:00.000Z");
const sampleMessage: TaskSessionMessage = { contentHash: "hash", createdAt: timestamp, externalId: "external-1", id: "message-1", occurredAt: null, ordinal: 0, role: "assistant", sessionId: "session-1", text: "original transcript turn" };
const sampleSession: TaskSession = { actionId: null, appName: null, claimedAt: null, clientName: null, createdAt: timestamp, displayTitle: "Test session", id: "session-1", machineName: "macbook", metadata: null, projectName: "tasker", provider: "t3", providerId: "thread-1", providerScope: "env-1", sourceUrl: "https://example.test/session/1", taskId: null, transcriptPath: null, workingDirectory: "/repo/tasker" };
const sampleRecentSession: RecentTaskSession = { createdAt: timestamp, displayTitle: "Test session", id: "session-1", lastActivityAt: timestamp, lastOrdinal: 0, machineName: "macbook", messageCount: 1, projectName: "tasker", provider: "t3", providerId: "thread-1", providerScope: "env-1", sourceUrl: "https://example.test/session/1", taskId: null, taskTitle: null, workingDirectory: "/repo/tasker" };
const sampleSlice: TaskSessionTranscriptSlice = { hasMoreAfter: false, hasMoreBefore: false, lastOrdinal: 0, messages: [sampleMessage], nextAfterOrdinal: null, nextBeforeOrdinal: null, session: sampleSession, totalMessages: 1 };

function options(overrides: Partial<TaskHistoryMcpOptions> = {}): TaskHistoryMcpOptions {
  return { accessAudience: audience, verifyAccessAssertion: verifier,
    transcripts: { listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [sampleRecentSession] }), listSessionProviders: () => Promise.resolve(["grokbot", "t3"]), readTranscript: () => Promise.resolve(sampleSlice), searchHistorySessions: () => Promise.resolve({ results: [{ ...sampleRecentSession, match: { kind: "exact_id" } }], hasMore: false } satisfies HistorySessionSearchPage) }, ...overrides };
}
async function assertion(claims: { aud?: string | string[]; exp?: number; iss?: string } = {}): Promise<string> {
  return new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "test-key" }).setIssuer(claims.iss ?? TASKER_ACCESS_ISSUER).setAudience(claims.aud ?? audience).setExpirationTime(claims.exp ?? Math.floor(Date.now() / 1000) + 120).sign(privateKey);
}
async function send(method: string, params: unknown, opts = options(), jwt?: string, headers: Record<string, string> = {}) {
  return handleTaskHistoryMcp(new Request("https://tasker.test/api/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": jwt ?? await assertion(), ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), opts);
}
type RpcBody = { result: { content: ReadonlyArray<{ text: string }>; instructions?: string; isError?: boolean; serverInfo: { name: string }; tools: ReadonlyArray<{ name: string; annotations?: { readOnlyHint?: boolean }; inputSchema?: { properties?: Record<string, { type?: string; description?: string; enum?: readonly string[] }> } }> } };
const body = async (r: Response) => await r.json() as RpcBody;
type Payload = { error?: string | { code: string; sessionId: string; hint: string }; availableProviders?: string[]; projectName?: string | null; workingDirectory?: string | null; sessions?: Array<{ sessionId: string; match: { kind: string; snippet?: string }; providerScope: string | null; projectName: string | null; workingDirectory: string | null }>; messages?: Array<{ ordinal: number; text: string; continued: boolean }>; nextCursor?: string | null };
const payload = (b: RpcBody) => JSON.parse(b.result.content[0]?.text ?? "") as Payload;

void test("MCP exposes only search_sessions and read_session_history", async () => {
  const initialized = await body(await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }));
  assert.equal(initialized.result.instructions, TASK_HISTORY_MCP_INSTRUCTIONS);
  const listed = await body(await send("tools/list", {}));
  assert.deepEqual(listed.result.tools.map((t) => t.name).sort(), ["read_session_history", "search_sessions"]);
  assert.ok(listed.result.tools.every((t) => t.annotations?.readOnlyHint));
  const providerSchema = listed.result.tools.find((t) => t.name === "search_sessions")?.inputSchema?.properties?.["provider"];
  assert.ok(providerSchema);
  assert.equal(providerSchema.type, "string");
  assert.equal(providerSchema.enum, undefined);
  assert.match(providerSchema.description ?? "", /'grokbot', 't3'/);
  const recent = payload(await body(await send("tools/call", { name: "search_sessions", arguments: {} })));
  const recentSession = recent.sessions?.[0];
  assert.ok(recentSession);
  assert.equal(recentSession.sessionId, "session-1");
  assert.equal(recentSession.providerScope, "env-1");
  assert.equal(recentSession.projectName, "tasker");
  assert.equal(recentSession.workingDirectory, "/repo/tasker");
  assert.equal(recentSession.match.kind, "recent");
  const searched = payload(await body(await send("tools/call", { name: "search_sessions", arguments: { query: "thread-1" } })));
  const foundSession = searched.sessions?.[0];
  assert.ok(foundSession);
  assert.equal(foundSession.match.kind, "exact_id");
});

void test("read_session_history returns full text oldest-first and carries lossless Unicode continuation", async () => {
  const longText = "🙂e\u0301".repeat(9_000);
  const oversized = { ...sampleMessage, ordinal: 2, text: longText };
  const opts = options({ transcripts: { listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [] }), listSessionProviders: () => Promise.resolve(["t3"]), readTranscript: (_id, request) => Promise.resolve({ ...sampleSlice, lastOrdinal: 2, messages: request.afterOrdinal === undefined ? [sampleMessage, oversized] : [oversized], session: sampleSession }), searchHistorySessions: () => Promise.resolve({ results: [], hasMore: false }) } });
  const first = payload(await body(await send("tools/call", { name: "read_session_history", arguments: { sessionId: "session-1", limit: 2 } }, opts)));
  assert.equal(first.projectName, "tasker");
  assert.equal(first.workingDirectory, "/repo/tasker");
  const firstMessages = first.messages;
  assert.ok(firstMessages);
  assert.equal(firstMessages[0]?.text, sampleMessage.text);
  assert.equal(firstMessages[1]?.continued, true);
  assert.ok(first.nextCursor);
  const second = payload(await body(await send("tools/call", { name: "read_session_history", arguments: { sessionId: "session-1", limit: 2, cursor: first.nextCursor } }, opts)));
  const secondMessages = second.messages;
  assert.ok(secondMessages);
  const firstChunk = firstMessages[1];
  const secondChunk = secondMessages[0];
  assert.ok(firstChunk);
  assert.ok(secondChunk);
  assert.equal(firstChunk.text + secondChunk.text, longText);
  assert.equal(secondChunk.continued, true);
  assert.equal(second.nextCursor, null);
});

void test("unknown sessions use structured session_not_found errors and malformed cursors are rejected", async () => {
  const opts = options({ transcripts: { listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [] }), listSessionProviders: () => Promise.resolve(["t3"]), readTranscript: () => Promise.reject(new NotFoundError("gone")), searchHistorySessions: () => Promise.resolve({ results: [], hasMore: false }) } });
  const missing = await body(await send("tools/call", { name: "read_session_history", arguments: { sessionId: "missing" } }, opts));
  assert.equal(missing.result.isError, true);
  assert.deepEqual(payload(missing).error, { code: "session_not_found", sessionId: "missing", hint: "Use search_sessions to find an available sessionId." });
  const invalid = await body(await send("tools/call", { name: "search_sessions", arguments: { cursor: "bad" } }));
  assert.equal(invalid.result.isError, true);
});

void test("MCP authentication, origin, and query validation fail closed", async () => {
  const missingAssertion = await send("initialize", {}, options(), "");
  assert.equal(missingAssertion.status, 401);
  assert.equal((await send("initialize", {}, options(), await assertion({ aud: "wrong" }))).status, 401);
  assert.equal((await send("initialize", {}, options(), await assertion({ aud: [audience, "other"] }))).status, 401);
  assert.equal((await send("initialize", {}, options(), await assertion({ iss: "https://elsewhere.test" }))).status, 401);
  assert.equal((await send("initialize", {}, options(), await assertion({ exp: Math.floor(Date.now() / 1000) - 1 }))).status, 401);
  assert.equal((await send("initialize", {}, options(), await assertion(), { Origin: "https://evil.test" })).status, 403);
  const invalid = await body(await send("tools/call", { name: "search_sessions", arguments: { query: "" } }));
  assert.equal(invalid.result.isError, true);
  const blankProvider = await body(await send("tools/call", { name: "search_sessions", arguments: { provider: "   " } }));
  assert.equal(blankProvider.result.isError, true);
});

void test("search_sessions trims provider filter and forwards it to browse and search", async () => {
  const seenBrowse: Array<string | undefined> = [];
  const seenSearch: Array<string | undefined> = [];
  let providerListCalls = 0;
  const opts = options({
    transcripts: {
      listRecentSessions: (request) => {
        seenBrowse.push(request?.provider);
        return Promise.resolve({ nextBefore: null, sessions: [sampleRecentSession] });
      },
      listSessionProviders: () => {
        providerListCalls += 1;
        return Promise.resolve(["codex", "t3"]);
      },
      readTranscript: () => Promise.resolve(sampleSlice),
      searchHistorySessions: (_terms, request) => {
        seenSearch.push(request.provider);
        return Promise.resolve({ results: [{ ...sampleRecentSession, match: { kind: "exact_id" } }], hasMore: false });
      }
    }
  });
  await body(await send("tools/call", { name: "search_sessions", arguments: { provider: "  t3  " } }, opts));
  await body(await send("tools/call", { name: "search_sessions", arguments: { query: "thread-1", provider: "  codex  " } }, opts));
  assert.deepEqual(seenBrowse, ["t3"]);
  assert.deepEqual(seenSearch, ["codex"]);
  assert.equal(providerListCalls, 0);
});

void test("provider discovery falls back when empty and caps long descriptions", async () => {
  const emptyOpts = options({ transcripts: { listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [] }), listSessionProviders: () => Promise.resolve([]), readTranscript: () => Promise.resolve(sampleSlice), searchHistorySessions: () => Promise.resolve({ results: [], hasMore: false }) } });
  const emptyList = await body(await send("tools/list", {}, emptyOpts));
  assert.match(emptyList.result.tools.find((t) => t.name === "search_sessions")?.inputSchema?.properties?.["provider"]?.description ?? "", /for example 't3'/);

  const manyProviders = Array.from({ length: 22 }, (_, index) => `provider-${String(index).padStart(2, "0")}`);
  const manyOpts = options({ transcripts: { listRecentSessions: () => Promise.resolve({ nextBefore: null, sessions: [] }), listSessionProviders: () => Promise.resolve(manyProviders), readTranscript: () => Promise.resolve(sampleSlice), searchHistorySessions: () => Promise.resolve({ results: [], hasMore: false }) } });
  const manyList = await body(await send("tools/list", {}, manyOpts));
  assert.match(manyList.result.tools.find((t) => t.name === "search_sessions")?.inputSchema?.properties?.["provider"]?.description ?? "", /and 2 more\./);
});
