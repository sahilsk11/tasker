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

async function makeJwt(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(TASKER_ACCESS_ISSUER)
    .setAudience(audience)
    .setExpirationTime(now + 120)
    .sign(privateKey);
}

type McpToolResponse = {
  readonly result: {
    readonly content: ReadonlyArray<{ readonly text: string }>;
    readonly isError?: boolean;
  };
};

void test("MCP list_recent_sessions, search_history date filters, and read_history navigation work against real SQLite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tasker-mcp-integration-"));
  const runtime = createTaskerRuntime({ databasePath: join(directory, "tasker.sqlite") });

  try {
    const task = await runtime.services.task.createTask({
      description: null,
      parentTaskId: null,
      title: "MCP Navigation Task"
    });
    const olderSession = await runtime.repositories.session.create({
      displayTitle: "Older Thread",
      provider: "t3",
      sourceUrl: "t3-thread://v2/env-1/older-thread"
    });
    const newerSession = await runtime.repositories.session.create({
      displayTitle: "Newer Thread",
      provider: "t3",
      sourceUrl: "t3-thread://v2/env-1/newer-thread",
      taskId: task.id
    });

    await runtime.services.sessionMessage.pushMessages(olderSession.id, {
      messages: [
        {
          externalId: "old-0",
          occurredAt: "2026-12-08T10:00:00.000Z",
          ordinal: 0,
          role: "user",
          text: "deploymarker discussed on Dec 8"
        },
        {
          externalId: "old-1",
          occurredAt: "2026-12-08T10:05:00.000Z",
          ordinal: 1,
          role: "assistant",
          text: "follow-up from Dec 8"
        }
      ]
    });

    await runtime.services.sessionMessage.pushMessages(newerSession.id, {
      messages: [0, 1, 2, 3, 4].map((ordinal) => ({
        externalId: `new-${String(ordinal)}`,
        occurredAt: `2026-12-10T10:0${String(ordinal)}:00.000Z`,
        ordinal,
        role: ordinal % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: ordinal === 2 ? "deploymarker landed on Dec 10" : `turn ${String(ordinal)} on Dec 10`
      }))
    });

    for (let pass = 0; pass < 10; pass += 1) {
      const processed = await runtime.services.memorySearch.processPendingJobs(20);
      if (processed === 0) {break;}
    }

    const jwt = await makeJwt();
    const callTool = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      const response = await handleTaskHistoryMcp(
        new Request("https://tasker-mcp.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "Cf-Access-Jwt-Assertion": jwt
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args }
          })
        }),
        {
          accessAudience: audience,
          search: runtime.services.memorySearch,
          transcripts: runtime.services.sessionMessage,
          verifyAccessAssertion: verifier
        }
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as McpToolResponse;
      assert.equal(body.result.isError, undefined, body.result.content[0]?.text);
      return JSON.parse(body.result.content[0]?.text ?? "") as T;
    };

    // 1. list_recent_sessions orders by real message occurred_at and paginates with nextBefore
    const page1 = await callTool<{
      nextBefore: string | null;
      sessions: ReadonlyArray<{
        lastActivityAt: string;
        lastOrdinal: number | null;
        messageCount: number;
        sessionId: string;
        taskTitle: string | null;
      }>;
    }>("list_recent_sessions", { limit: 1 });
    assert.equal(page1.sessions.length, 1);
    const [firstRecent] = page1.sessions;
    assert.ok(firstRecent);
    assert.equal(firstRecent.sessionId, newerSession.id);
    assert.equal(firstRecent.taskTitle, "MCP Navigation Task");
    assert.equal(firstRecent.messageCount, 5);
    assert.equal(firstRecent.lastOrdinal, 4);
    assert.equal(firstRecent.lastActivityAt, "2026-12-10T10:04:00.000Z");
    assert.equal(page1.nextBefore, "2026-12-10T10:04:00.000Z");

    const page2 = await callTool<{
      nextBefore: string | null;
      sessions: ReadonlyArray<{ sessionId: string; lastActivityAt: string }>;
    }>("list_recent_sessions", { limit: 5, before: page1.nextBefore });
    assert.equal(page2.sessions.length, 1);
    const [secondRecent] = page2.sessions;
    assert.ok(secondRecent);
    assert.equal(secondRecent.sessionId, olderSession.id);
    assert.equal(secondRecent.lastActivityAt, "2026-12-08T10:05:00.000Z");
    assert.equal(page2.nextBefore, null);

    // 2. search_history returns occurredAt and honors since/until filters
    const recentSearch = await callTool<
      ReadonlyArray<{ messageId: string | null; occurredAt: string | null; sessionId: string | null }>
    >("search_history", { query: "deploymarker", since: "2026-12-09T00:00:00Z" });
    assert.equal(recentSearch.length, 1);
    const [recentHit] = recentSearch;
    assert.ok(recentHit);
    assert.equal(recentHit.sessionId, newerSession.id);
    assert.equal(recentHit.occurredAt, "2026-12-10T10:02:00.000Z");

    const olderSearch = await callTool<
      ReadonlyArray<{ occurredAt: string | null; sessionId: string | null }>
    >("search_history", { query: "deploymarker", until: "2026-12-09T00:00:00Z" });
    assert.equal(olderSearch.length, 1);
    const [olderHit] = olderSearch;
    assert.ok(olderHit);
    assert.equal(olderHit.sessionId, olderSession.id);
    assert.equal(olderHit.occurredAt, "2026-12-08T10:00:00.000Z");

    // 3. read_history defaults to latest turns (tail) and supports beforeOrdinal, afterOrdinal, from: 'start', and messageId
    type ReadResult = {
      hasMoreAfter: boolean;
      hasMoreBefore: boolean;
      lastOrdinal: number | null;
      messages: ReadonlyArray<{ id: string; ordinal: number; text: string }>;
      nextAfterOrdinal: number | null;
      nextBeforeOrdinal: number | null;
      sessionTitle: string | null;
      totalMessages: number;
    };

    const tail = await callTool<ReadResult>("read_history", { sessionId: newerSession.id, limit: 2 });
    assert.equal(tail.sessionTitle, "Newer Thread");
    assert.equal(tail.totalMessages, 5);
    assert.equal(tail.lastOrdinal, 4);
    assert.deepEqual(tail.messages.map((m) => m.ordinal), [3, 4]);
    assert.equal(tail.hasMoreBefore, true);
    assert.equal(tail.hasMoreAfter, false);
    assert.equal(tail.nextBeforeOrdinal, 3);
    assert.equal(tail.nextAfterOrdinal, null);

    const prev = await callTool<ReadResult>("read_history", {
      sessionId: newerSession.id,
      beforeOrdinal: tail.nextBeforeOrdinal,
      limit: 2
    });
    assert.deepEqual(prev.messages.map((m) => m.ordinal), [1, 2]);
    assert.equal(prev.hasMoreBefore, true);
    assert.equal(prev.hasMoreAfter, true);
    assert.equal(prev.nextBeforeOrdinal, 1);
    assert.equal(prev.nextAfterOrdinal, 2);

    const head = await callTool<ReadResult>("read_history", {
      sessionId: newerSession.id,
      from: "start",
      limit: 2
    });
    assert.deepEqual(head.messages.map((m) => m.ordinal), [0, 1]);
    assert.equal(head.hasMoreBefore, false);
    assert.equal(head.hasMoreAfter, true);
    assert.equal(head.nextAfterOrdinal, 1);

    const next = await callTool<ReadResult>("read_history", {
      sessionId: newerSession.id,
      afterOrdinal: head.nextAfterOrdinal,
      limit: 2
    });
    assert.deepEqual(next.messages.map((m) => m.ordinal), [2, 3]);

    const around = await callTool<ReadResult>("read_history", {
      sessionId: newerSession.id,
      messageId: recentHit.messageId ?? "",
      limit: 3
    });
    assert.deepEqual(around.messages.map((m) => m.ordinal), [1, 2, 3]);
    assert.equal(around.hasMoreBefore, true);
    assert.equal(around.hasMoreAfter, true);
  } finally {
    await runtime.close();
    await rm(directory, { force: true, recursive: true });
  }
});
