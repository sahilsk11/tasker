import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { createTaskerRuntime } from "../runtime.js";
import { createAccessAssertionVerifier, TASKER_ACCESS_ISSUER } from "./access.js";
import { handleTaskHistoryMcp } from "./task-history-mcp.js";

const audience = "tasker-history-integration-audience";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const resolver: JWTVerifyGetKey = () => Promise.resolve(publicKey);
const verifier = createAccessAssertionVerifier(resolver);

void test("the two MCP tools search and read real SQLite session history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tasker-mcp-integration-"));
  const runtime = createTaskerRuntime({ databasePath: join(directory, "tasker.sqlite") });
  try {
    const session = await runtime.repositories.session.create({ displayTitle: "Deploy marker integration", provider: "t3", providerId: "thread-integration", providerScope: "machine-a", machineName: "laptop", sourceUrl: "t3-thread://v2/machine-a/thread-integration" });
    await runtime.services.sessionMessage.pushMessages(session.id, { messages: [
      { externalId: "one", ordinal: 0, role: "user", text: "We discussed deploymarker rollout" },
      { externalId: "two", ordinal: 1, role: "assistant", text: "The rollout completed safely" }
    ] });
    for (let i = 0; i < 10; i += 1) {if (await runtime.services.memorySearch.processPendingJobs(20) === 0) {break;}}
    const jwt = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "integration-key" }).setIssuer(TASKER_ACCESS_ISSUER).setAudience(audience).setExpirationTime(Math.floor(Date.now() / 1000) + 120).sign(privateKey);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await handleTaskHistoryMcp(new Request("https://tasker-mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": jwt }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), { accessAudience: audience, search: runtime.services.memorySearch, transcripts: runtime.services.sessionMessage, verifyAccessAssertion: verifier });
      const result = await response.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
      assert.equal(result.result.isError, undefined, result.result.content[0]?.text);
      return JSON.parse(result.result.content[0]?.text ?? "") as { sessions?: Array<{ sessionId: string; match: string; providerScope: string | null; snippet?: string }>; messages?: Array<{ ordinal: number }>; nextCursor?: string | null };
    };
    const exact = await call("search_sessions", { query: "thread-integration" });
    const exactSession = exact.sessions?.[0];
    assert.ok(exactSession);
    assert.equal(exactSession.match, "exact_id");
    assert.equal(exactSession.providerScope, "machine-a");
    const byMessage = await call("search_sessions", { query: "deploymarker" });
    const messageSession = byMessage.sessions?.[0];
    assert.ok(messageSession);
    assert.equal(messageSession.sessionId, session.id);
    assert.equal(messageSession.match, "message");
    assert.match(messageSession.snippet ?? "", /deploymarker/);
    const literalSubstring = await call("search_sessions", { query: "ploymarker" });
    const substringSession = literalSubstring.sessions?.[0];
    assert.ok(substringSession);
    assert.equal(substringSession.sessionId, session.id);
    assert.equal(substringSession.match, "message");
    const containingQuery = await call("search_sessions", { query: "We discussed deploymarker rollout with extra context" });
    const containingSession = containingQuery.sessions?.[0];
    assert.ok(containingSession);
    assert.equal(containingSession.sessionId, session.id);
    const history = await call("read_session_history", { sessionId: session.id, limit: 1 });
    const historyMessages = history.messages;
    assert.ok(historyMessages);
    assert.deepEqual(historyMessages.map((m) => m.ordinal), [0]);
    assert.ok(history.nextCursor);
    const next = await call("read_session_history", { sessionId: session.id, limit: 1, cursor: history.nextCursor });
    const nextMessages = next.messages;
    assert.ok(nextMessages);
    assert.deepEqual(nextMessages.map((m) => m.ordinal), [1]);
    assert.equal(next.nextCursor, null);
  } finally {
    await runtime.close();
    await rm(directory, { force: true, recursive: true });
  }
});
