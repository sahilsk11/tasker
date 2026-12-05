import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TaskMemorySearchResponse } from "@tasker/core";
import { createApp } from "../app.js";
import { SqliteTaskMemorySearchRepository } from "../repository/sqlite-task-memory-search.repository.js";
import { LocalTaskMemoryEmbeddings } from "../service/local-task-memory-embeddings.js";
import { TaskMemorySearchService } from "../service/task-memory-search.js";

for (const routePrefix of ["", "/api"]) {
  void test(`standalone registration, message ingestion, and search work over HTTP at ${routePrefix || "/"}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "tasker-standalone-search-http-"));
    const databasePath = join(directory, "tasker.sqlite");
    // Replace only external inference, not storage, routes, indexing, or ranking.
    t.mock.method(LocalTaskMemoryEmbeddings.prototype, "embed", (texts: readonly string[]) =>
      Promise.resolve(texts.map(() => {
        const embedding = new Float32Array(384);
        embedding[0] = 1;
        return embedding;
      }))
    );
    const app = await createApp({ databasePath, routePrefix });
    const repository = new SqliteTaskMemorySearchRepository(databasePath);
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
          messages: [{
            externalId: `turn-${String(index)}`, ordinal: 0, role: "assistant",
            text: `standalonewiremarker preserved history ${String(index)}`
          }]
        });
      }
      const search = new TaskMemorySearchService(repository, new LocalTaskMemoryEmbeddings());
      for (let attempts = 0; repository.getIndexStatus().pendingJobs > 0 && attempts < 10; attempts += 1) {
        await search.processPendingJobs(20);
      }
      assert.equal(repository.getIndexStatus().pendingJobs, 0);
      const result = await request<TaskMemorySearchResponse>("/search?q=standalonewiremarker&limit=10");
      assert.equal(result.mode, "hybrid");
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
      repository.close();
      await rm(directory, { force: true, recursive: true });
    }
  });
}
