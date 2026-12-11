import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TaskMemorySearchResponse } from "@tasker/core";
import { createApp } from "../app.js";

for (const routePrefix of ["", "/api"]) {
  void test(`standalone registration, message ingestion, and lexical search work over HTTP at ${routePrefix || "/"}`, { timeout: 10_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "tasker-standalone-search-http-"));
    const app = await createApp({ databasePath: join(directory, "tasker.sqlite"), routePrefix });
    try {
      const base = `${await app.listen({ host: "127.0.0.1", port: 0 })}${routePrefix}`;
      const request = async <T>(path: string, body?: unknown): Promise<T> => {
        const response = await fetch(`${base}${path}`, body == null ? undefined : {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
          method: "POST"
        });
        assert.ok(response.ok, `${path}: ${String(response.status)} ${response.statusText}`);
        return response.json() as Promise<T>;
      };
      const ids: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        const { session } = await request<{ session: { id: string; taskId: string | null } }>("/sessions", {
          displayTitle: index === 0 ? undefined : `Standalone ${String(index)}`,
          provider: "t3",
          sourceUrl: `t3-thread://v2/search-test/thread-${String(index)}`
        });
        assert.equal(session.taskId, null);
        ids.push(session.id);
        await request(`/sessions/${session.id}/messages`, {
          messages: [{ externalId: `turn-${String(index)}`, ordinal: 0, role: "assistant", text: `standalonewiremarker preserved history ${String(index)}` }]
        });
      }

      let result: TaskMemorySearchResponse | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        result = await request<TaskMemorySearchResponse>("/search?q=standalonewiremarker&limit=10");
        if (result.results.length === 6) {break;}
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(result);
      assert.equal(result.mode, "lexical");
      assert.equal(result.semanticStatus, "ready");
      assert.equal(result.results.length, 6);
      assert.deepEqual(new Set(result.results.map((r) => r.sessionId)), new Set(ids));
      for (const hit of result.results) {
        assert.equal(hit.taskId, null);
        assert.equal(hit.taskTitle, null);
        assert.equal(hit.parentTaskId, null);
        assert.equal(hit.messageRole, "assistant");
        assert.equal(hit.messageOrdinal, 0);
        assert.match(hit.sessionSourceUrl ?? "", /^t3-thread:\/\/v2\/search-test\/thread-/u);
      }
      assert.equal(result.results.find((r) => r.sessionId === ids[0])?.sessionTitle, null);
      assert.deepEqual((await request<{ tasks: unknown[] }>("/tasks")).tasks, []);
    } finally {
      await app.close();
      await rm(directory, { force: true, recursive: true });
    }
  });
}
