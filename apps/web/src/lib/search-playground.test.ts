import assert from "node:assert/strict";
import test from "node:test";
import type { TaskMemorySearchResult } from "@tasker/core";
import { groupResultsByTask, highlightQueryTerms, parseSearchView } from "./search-playground.js";

function result(overrides: Partial<TaskMemorySearchResult>): TaskMemorySearchResult {
  return {
    messageId: null,
    messageOrdinal: null,
    messageRole: null,
    parentTaskId: null,
    score: 0.01,
    sessionId: null,
    sessionSourceUrl: null,
    sessionTitle: null,
    snippet: "",
    sourceType: "message",
    taskId: null,
    taskTitle: null,
    ...overrides
  };
}

void test("unknown or missing views fall back to sessions", () => {
  assert.equal(parseSearchView("tasks"), "tasks");
  assert.equal(parseSearchView("sessions"), "sessions");
  assert.equal(parseSearchView("nope"), "sessions");
  assert.equal(parseSearchView(null), "sessions");
});

void test("results group by task in best-result order, with task-less conversations together", () => {
  const groups = groupResultsByTask([
    result({ sessionId: "s1", taskId: "t1", taskTitle: "Task one" }),
    result({ sessionId: "s2" }),
    result({ sessionId: "s3", taskId: "t1", taskTitle: "Task one" }),
    result({ sessionId: "s4" }),
    result({ sessionId: "s5", taskId: "t2", taskTitle: "Task two" })
  ]);
  assert.deepEqual(
    groups.map((group) => [group.taskId, group.results.map((entry) => entry.sessionId)]),
    [["t1", ["s1", "s3"]], [null, ["s2", "s4"]], ["t2", ["s5"]]]
  );
});

void test("highlighting matches terms case-insensitively and escapes regex syntax", () => {
  assert.deepEqual(highlightQueryTerms("The Daemon ran. Daemons rest.", "daemon"), [
    { match: false, text: "The " },
    { match: true, text: "Daemon" },
    { match: false, text: " ran. " },
    { match: true, text: "Daemon" },
    { match: false, text: "s rest." }
  ]);
  assert.deepEqual(highlightQueryTerms("a+b (c)", "a+b (c) ["), [{ match: false, text: "a+b (c)" }]);
  assert.deepEqual(highlightQueryTerms("nothing here", "zzz"), [{ match: false, text: "nothing here" }]);
  assert.deepEqual(highlightQueryTerms("text", ""), [{ match: false, text: "text" }]);
});
