import assert from "node:assert/strict";
import test from "node:test";
import { ZodError } from "zod";
import { parseTaskMemorySearchQuery } from "../command/task-memory-search.command.js";
import type {
  TaskMemorySearchCandidate,
  TaskMemorySearchRepository
} from "../domain/task-memory-search.js";
import {
  chunkText,
  TaskMemorySearchService,
  toFtsExpression
} from "./task-memory-search.js";

void test("search query parsing bounds lengths and limits", () => {
  assert.deepEqual(parseTaskMemorySearchQuery({ q: " latency " }), {
    limit: 12,
    query: "latency"
  });
  assert.deepEqual(parseTaskMemorySearchQuery({ q: "a unicode café", limit: "20" }), {
    limit: 20,
    query: "a unicode café"
  });
  assert.throws(
    () => parseTaskMemorySearchQuery({ q: "x".repeat(241) }),
    ZodError
  );
  assert.throws(() => parseTaskMemorySearchQuery({ q: "query", limit: "0" }), ZodError);
  assert.throws(() => parseTaskMemorySearchQuery({ q: "query", limit: "1e2" }), ZodError);
  assert.throws(() => parseTaskMemorySearchQuery({ q: "  " }), ZodError);
});

void test("FTS expressions quote user syntax and retain exact identifiers", () => {
  assert.equal(
    toFtsExpression('task_session_messages" OR *'),
    '"task_session_messages"" OR *" OR ("task_session_messages")'
  );
  assert.equal(
    toFtsExpression("café ☕ résumé"),
    '"café ☕ résumé" OR ("café" AND "résumé")'
  );
  assert.equal(
    toFtsExpression("best recipe for pistachio gelato"),
    '"best recipe for pistachio gelato" OR ("best" AND "recipe" AND "pistachio" AND "gelato")'
  );
  assert.equal(toFtsExpression("☕—"), '"__tasker_no_fts_tokens__"');
});

void test("long Unicode messages are split into bounded overlapping passages", () => {
  const text = "A paragraph about the request path and response startup. ".repeat(120)
    + "🧭 final marker SESSION_WAKE_GRACE_MS";
  const chunks = chunkText(text);

  assert.ok(chunks.length > 10);
  assert.ok(chunks.every((chunk) => chunk.length <= 480));
  assert.ok(chunks.some((chunk) => chunk.includes("🧭")));
  assert.ok(chunks.at(-1)?.includes("SESSION_WAKE_GRACE_MS"));
  assert.ok(chunks.every((chunk) => !chunk.includes("\uFFFD")));
});

void test("search ranks lexical matches, deduplicates sessions, and reports lexical mode", async () => {
  const chunkOne = candidate({
    body: "The first command waits for the machine to wake.",
    messageId: "message-a",
    sessionId: "session-a",
    sourceType: "message",
    vectorId: "message:message-a:0"
  });
  const chunkTwo = candidate({
    body: "The first command waits for the machine to wake.",
    messageId: "message-a",
    sessionId: "session-a",
    sourceType: "message",
    vectorId: "message:message-a:1"
  });
  const service = new TaskMemorySearchService(
    repository({ lexicalSearch: () => [chunkOne, chunkTwo] })
  );

  const response = await service.search({ limit: 10, query: "cold machine startup" });
  assert.equal(response.mode, "lexical");
  assert.equal(response.semanticStatus, "ready");
  assert.deepEqual(
    response.results.map((result) => result.sessionId),
    ["session-a"]
  );
  assert.equal(response.results[0]?.messageId, "message-a");
});

void test("pending indexing status is retained with lexical search", async () => {
  const lexical = candidate({
    sourceType: "task_title",
    title: "Slow startup task",
    vectorId: "task:task-a"
  });
  const service = new TaskMemorySearchService(
    repository({
      lexicalSearch: () => [lexical],
      getIndexStatus: () => ({ failedJobs: 0, indexedDocuments: 1, pendingJobs: 2 })
    })
  );

  const response = await service.search({ limit: 5, query: "slow startup" });
  assert.equal(response.mode, "lexical");
  assert.equal(response.semanticStatus, "indexing");
  assert.equal(response.results.length, 1);
});

void test("search passes task and session filters to repository before result ranking", async () => {
  let received: { taskId?: string; sessionId?: string } | undefined;
  const service = new TaskMemorySearchService(repository({
    lexicalSearch: (_expression, _limit, filters) => {
      received = filters;
      return [];
    }
  }));
  await service.search({
    limit: 5,
    query: "filter marker",
    taskId: "task-filter",
    sessionId: "session-filter"
  });
  assert.deepEqual(received, { taskId: "task-filter", sessionId: "session-filter" });
});

void test("standalone sessions have independent identities and do not share a task result cap", async () => {
  const candidates = Array.from({ length: 8 }, (_, index) => candidate({
    sessionId: `standalone-${String(index)}`,
    sessionTitle: `Conversation ${String(index)}`,
    taskId: null,
    taskTitle: null,
    vectorId: `standalone-vector-${String(index)}`
  }));
  const service = new TaskMemorySearchService(
    repository({ lexicalSearch: () => candidates })
  );
  const response = await service.search({ limit: 10, query: "conversation" });
  assert.equal(response.results.length, 8);
  assert.equal(new Set(response.results.map((r) => r.sessionId)).size, 8);
  assert.ok(response.results.every((r) => r.taskId === null && r.taskTitle === null));
});

function repository(
  overrides: Partial<TaskMemorySearchRepository> = {}
): TaskMemorySearchRepository {
  return {
    claimJobs: () => [],
    completeJob: () => undefined,
    deleteSource: () => true,
    failJob: () => undefined,
    getIndexStatus: () => ({ failedJobs: 0, indexedDocuments: 3, pendingJobs: 0 }),
    getSource: () => null,
    lexicalSearch: () => [],
    persistDocuments: () => true,
    ...overrides
  };
}

function candidate(
  overrides: Partial<TaskMemorySearchCandidate> = {}
): TaskMemorySearchCandidate {
  return {
    body: "The first request waited while the server initialized.",
    messageId: null,
    messageOrdinal: null,
    messageRole: null,
    parentTaskId: null,
    sessionId: null,
    sessionSourceUrl: null,
    sessionTitle: null,
    sourceType: "message",
    taskId: "task-a",
    taskTitle: "Generic task",
    title: "",
    vectorId: "message:message-a:0",
    ...overrides
  };
}
