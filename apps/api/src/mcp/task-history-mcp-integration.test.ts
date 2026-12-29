import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { createApp } from "../app.js";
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
    const session = await runtime.repositories.session.create({ displayTitle: "Deploy marker integration", projectName: "tasker", provider: "t3", providerId: "thread-integration", providerScope: "machine-a", machineName: "laptop", sourceUrl: "t3-thread://v2/machine-a/thread-integration", workingDirectory: `/Users/sahil/Projects/tasker/${"nested/".repeat(35)}leaf` });
    await runtime.services.sessionMessage.pushMessages(session.id, { messages: [
      { externalId: "one", ordinal: 0, role: "user", text: "We discussed deploymarker rollout" },
      { externalId: "two", ordinal: 1, role: "assistant", text: "The rollout completed safely" }
    ] });
    const ambiguousA = await runtime.repositories.session.create({ provider: "t3", providerId: "ambiguous-history-id", providerScope: "scope-a" });
    const ambiguousB = await runtime.repositories.session.create({ provider: "codex", providerId: "ambiguous-history-id", providerScope: "scope-b" });
    const scopedOnly = await runtime.repositories.session.create({ provider: "t3", providerId: "different-provider-id", providerScope: "scope-only-history-marker" });
    const urlSession = await runtime.repositories.session.create({ provider: "t3", providerId: "url-id", providerScope: "another-scope", sourceUrl: "https://history.example.test/sessions/url-only-marker" });
    const manyMessages = await runtime.repositories.session.create({ provider: "t3", providerId: "many-messages" });
    await runtime.services.sessionMessage.pushMessages(manyMessages.id, { messages: Array.from({ length: 501 }, (_, ordinal) => ({ externalId: `many-${String(ordinal)}`, ordinal, role: "user", text: ordinal === 500 ? "needle after five hundred messages" : `ordinary message ${String(ordinal)}` })) });
    const oversized = await runtime.repositories.session.create({ provider: "t3", providerId: "oversized-history" });
    const oversizedText = "🙂e\u0301".repeat(12_000);
    await runtime.services.sessionMessage.pushMessages(oversized.id, { messages: [{ externalId: "oversized", ordinal: 0, role: "assistant", text: oversizedText }] });
    const jwt = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "integration-key" }).setIssuer(TASKER_ACCESS_ISSUER).setAudience(audience).setExpirationTime(Math.floor(Date.now() / 1000) + 120).sign(privateKey);
    const call = async (name: string, args: Record<string, unknown>, expectError = false) => {
      const response = await handleTaskHistoryMcp(new Request("https://tasker-mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": jwt }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), { accessAudience: audience, transcripts: runtime.services.sessionMessage, verifyAccessAssertion: verifier });
      const result = await response.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
      assert.equal(result.result.isError, expectError ? true : undefined, result.result.content[0]?.text);
      return JSON.parse(result.result.content[0]?.text ?? "") as { availableProviders?: string[]; projectName?: string | null; workingDirectory?: string | null; sessions?: Array<{ sessionId: string; provider: string; match: { kind: string; snippet?: string }; providerScope: string | null; projectName: string | null; workingDirectory: string | null }>; messages?: Array<{ ordinal: number; text: string; continued: boolean }>; nextCursor?: string | null };
    };
    const listResponse = await handleTaskHistoryMcp(new Request("https://tasker-mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": jwt }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }), { accessAudience: audience, transcripts: runtime.services.sessionMessage, verifyAccessAssertion: verifier });
    const listBody = await listResponse.json() as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, { description?: string; enum?: readonly string[] }> } }> } };
    const providerProperty = listBody.result.tools.find((tool) => tool.name === "search_sessions")?.inputSchema.properties["provider"];
    assert.equal(providerProperty?.enum, undefined);
    assert.match(providerProperty?.description ?? "", /'codex', 't3'/);
    const exact = await call("search_sessions", { query: "thread-integration" });
    const exactSession = exact.sessions?.[0];
    assert.ok(exactSession);
    assert.equal(exactSession.match.kind, "exact_id");
    assert.equal(exactSession.providerScope, "machine-a");
    assert.equal(exactSession.projectName, "tasker");
    assert.equal(exactSession.workingDirectory, session.workingDirectory);
    const byProject = await call("search_sessions", { query: "tasker" });
    assert.equal(byProject.sessions?.some((item) => item.sessionId === session.id && item.match.kind === "title"), true);
    const byProjectTopic = await call("search_sessions", { query: "tasker deploy" });
    assert.equal(byProjectTopic.sessions?.some((item) => item.sessionId === session.id && item.match.kind === "title"), true);
    const reverseProject = await call("search_sessions", { query: "unrelated note mentioning tasker briefly" });
    assert.equal(reverseProject.sessions?.some((item) => item.sessionId === session.id), false);
    const byMessage = await call("search_sessions", { query: "deploymarker" });
    const messageSession = byMessage.sessions?.[0];
    assert.ok(messageSession);
    assert.equal(messageSession.sessionId, session.id);
    assert.equal(messageSession.match.kind, "message");
    assert.match(messageSession.match.snippet ?? "", /deploymarker/);
    const literalSubstring = await call("search_sessions", { query: "ploymarker" });
    const substringSession = literalSubstring.sessions?.[0];
    assert.ok(substringSession);
    assert.equal(substringSession.sessionId, session.id);
    assert.equal(substringSession.match.kind, "message");
    const containingQuery = await call("search_sessions", { query: "We discussed deploymarker rollout with extra context" });
    const containingSession = containingQuery.sessions?.[0];
    assert.ok(containingSession);
    assert.equal(containingSession.sessionId, session.id);
    const encodedId = await call("search_sessions", { query: "%61mbiguous-history-id" });
    assert.deepEqual(new Set(encodedId.sessions?.map((item) => item.sessionId)), new Set([ambiguousA.id, ambiguousB.id]));
    const prefixedId = await call("search_sessions", { query: "prefix ambiguous-history-id suffix" });
    assert.deepEqual(new Set(prefixedId.sessions?.map((item) => item.sessionId)), new Set([ambiguousA.id, ambiguousB.id]));
    const scopeOnly = await call("search_sessions", { query: "scope-only-history-marker" });
    assert.equal(scopeOnly.sessions?.some((item) => item.sessionId === scopedOnly.id), false);
    const fullUrl = await call("search_sessions", { query: "https://history.example.test/sessions/url-only-marker" });
    assert.equal(fullUrl.sessions?.[0]?.sessionId, urlSession.id);
    const urlFragment = await call("search_sessions", { query: "url-only-marker" });
    assert.equal(urlFragment.sessions?.some((item) => item.sessionId === urlSession.id), false);
    const topic = await call("search_sessions", { query: "rollout deploymarker" });
    assert.ok(topic.sessions?.some((item) => item.sessionId === session.id));
    const tinyFragment = await call("search_sessions", { query: "mcp" });
    assert.ok(tinyFragment.sessions?.every((item) => item.match.kind !== "id_fragment"));
    const lateMessage = await call("search_sessions", { query: "needle after five hundred" });
    assert.equal(lateMessage.sessions?.[0]?.sessionId, manyMessages.id);

    const tiedFirst = await call("search_sessions", { query: "ambiguous-history-id", limit: 1 });
    assert.ok(tiedFirst.nextCursor);
    const tiedSecond = await call("search_sessions", { query: "ambiguous-history-id", limit: 1, cursor: tiedFirst.nextCursor });
    assert.equal(tiedSecond.sessions?.length, 1);
    const tiedSecondSession = tiedSecond.sessions[0];
    assert.ok(tiedSecondSession);
    assert.notEqual(tiedSecondSession.sessionId, tiedFirst.sessions?.[0]?.sessionId);
    const crossedSearch = await call("search_sessions", { query: "different-query", limit: 1, cursor: tiedFirst.nextCursor }, true);
    assert.equal(crossedSearch.sessions, undefined);

    const codexOnly = await call("search_sessions", { provider: "codex" });
    assert.deepEqual(codexOnly.sessions?.map((item) => item.sessionId), [ambiguousB.id]);
    assert.equal(codexOnly.availableProviders, undefined);
    const unknownProvider = await call("search_sessions", { provider: "grokbot" });
    assert.deepEqual(unknownProvider.sessions, []);
    assert.deepEqual(unknownProvider.availableProviders, ["codex", "t3"]);
    const emptySearchProvider = await call("search_sessions", { query: "deploymarker", provider: "codex" });
    assert.deepEqual(emptySearchProvider.sessions, []);
    assert.deepEqual(emptySearchProvider.availableProviders, ["codex", "t3"]);
    const filteredExact = await call("search_sessions", { query: "ambiguous-history-id", provider: "codex" });
    assert.deepEqual(filteredExact.sessions?.map((item) => item.sessionId), [ambiguousB.id]);
    const filteredSearchFirst = await call("search_sessions", { query: "ambiguous-history-id", provider: "t3", limit: 1 });
    assert.deepEqual(filteredSearchFirst.sessions?.map((item) => item.sessionId), [ambiguousA.id]);
    assert.equal(filteredSearchFirst.nextCursor, null);
    const crossedSearchProvider = await call("search_sessions", { query: "ambiguous-history-id", provider: "codex", limit: 1, cursor: tiedFirst.nextCursor }, true);
    assert.equal(crossedSearchProvider.sessions, undefined);

    const filteredBrowseFirst = await call("search_sessions", { provider: "t3", limit: 2 });
    assert.ok(filteredBrowseFirst.nextCursor);
    const firstBrowseSessions = filteredBrowseFirst.sessions;
    assert.ok(firstBrowseSessions);
    assert.equal(firstBrowseSessions.length, 2);
    assert.equal(firstBrowseSessions.every((item) => item.provider === "t3"), true);
    const filteredBrowseSecond = await call("search_sessions", { provider: "t3", limit: 2, cursor: filteredBrowseFirst.nextCursor });
    const secondBrowseSessions = filteredBrowseSecond.sessions;
    assert.ok(secondBrowseSessions);
    assert.ok(secondBrowseSessions.length > 0);
    assert.equal(secondBrowseSessions.every((item) => item.provider === "t3"), true);
    assert.equal(secondBrowseSessions.some((item) => firstBrowseSessions.some((first) => first.sessionId === item.sessionId)), false);
    const crossedBrowseProvider = await call("search_sessions", { provider: "codex", limit: 2, cursor: filteredBrowseFirst.nextCursor }, true);
    assert.equal(crossedBrowseProvider.sessions, undefined);
    const crossedBrowseUnfiltered = await call("search_sessions", { limit: 2, cursor: filteredBrowseFirst.nextCursor }, true);
    assert.equal(crossedBrowseUnfiltered.sessions, undefined);

    const oversizedPage = await call("read_session_history", { sessionId: oversized.id, limit: 25 });
    assert.ok(oversizedPage.nextCursor);
    const oversizedChunks = [...(oversizedPage.messages ?? [])];
    assert.ok(oversizedChunks.reduce((sum, item) => sum + Array.from(item.text).length, 0) <= 16_000);
    let continuation: string | null = oversizedPage.nextCursor ?? null;
    while (continuation !== null) {
      const nextPage = await call("read_session_history", { sessionId: oversized.id, limit: 25, cursor: continuation });
      oversizedChunks.push(...(nextPage.messages ?? []));
      assert.ok((nextPage.messages ?? []).reduce((sum, item) => sum + Array.from(item.text).length, 0) <= 16_000);
      continuation = nextPage.nextCursor ?? null;
    }
    assert.equal(oversizedChunks.map((item) => item.text).join(""), oversizedText);
    const crossedRead = await call("read_session_history", { sessionId: manyMessages.id, cursor: oversizedPage.nextCursor }, true);
    assert.equal(crossedRead.messages, undefined);
    const history = await call("read_session_history", { sessionId: session.id, limit: 1 });
    assert.equal(history.projectName, "tasker");
    assert.equal(history.workingDirectory, session.workingDirectory);
    const historyMessages = history.messages;
    assert.ok(historyMessages);
    assert.deepEqual(historyMessages.map((m) => m.ordinal), [0]);
    assert.ok(history.nextCursor);
    const next = await call("read_session_history", { sessionId: session.id, limit: 1, cursor: history.nextCursor });
    const nextMessages = next.messages;
    assert.ok(nextMessages);
    assert.deepEqual(nextMessages.map((m) => m.ordinal), [1]);
    assert.equal(next.nextCursor, null);

    // The web search page reads these routes, so they must answer exactly as the tools do.
    const server = await createApp({ databasePath: join(directory, "tasker.sqlite") });
    try {
      const http = async (path: string) => (await server.inject(path)).json<unknown>();
      assert.deepEqual(await http("/history/sessions?query=deploymarker"), await call("search_sessions", { query: "deploymarker" }));
      assert.deepEqual(await http("/history/sessions?limit=2&provider=t3"), await call("search_sessions", { limit: 2, provider: "t3" }));
      assert.deepEqual(await http(`/history/sessions?limit=1&query=ambiguous-history-id&cursor=${tiedFirst.nextCursor}`), tiedSecond);
      assert.deepEqual(await http(`/history/sessions/${session.id}?limit=1`), await call("read_session_history", { sessionId: session.id, limit: 1 }));
      assert.deepEqual(await http("/history/providers"), { providers: ["codex", "t3"] });
      assert.equal((await server.inject("/history/sessions?limit=999")).statusCode, 400);
      assert.equal((await server.inject("/history/sessions?cursor=nonsense")).statusCode, 400);
      assert.equal((await server.inject("/history/sessions/missing")).statusCode, 404);
    } finally {
      await server.close();
    }
  } finally {
    await runtime.close();
    await rm(directory, { force: true, recursive: true });
  }
});
