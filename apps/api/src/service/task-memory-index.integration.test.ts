import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import SqliteDatabase from "better-sqlite3";
import { migrate } from "../db/migrate.js";
import type { TaskMemorySearchRepository } from "../domain/task-memory-search.js";
import { SqliteTaskMemorySearchRepository } from "../repository/sqlite-task-memory-search.repository.js";
import { TaskMemorySearchService, toFtsExpression } from "./task-memory-search.js";

const migrationsDirectory = new URL("../../migrations", import.meta.url).pathname;

void test("durable lexical indexing replaces stale chunks and removes deleted messages", async () => {
  const { databasePath, directory } = await createSearchDatabase("retiredlastmarker");
  const repository = new SqliteTaskMemorySearchRepository(databasePath);
  const search = new TaskMemorySearchService(repository);
  try {
    await drainIndex(search, repository);
    assert.equal(repository.lexicalSearch(toFtsExpression("retiredlastmarker"), 10)[0]?.messageId, "message-search");
    const originalStatus = repository.getIndexStatus();
    assert.ok(originalStatus.indexedDocuments >= 3);

    updateMessage(databasePath, "Current passage activefreshmarker");
    await drainIndex(search, repository);
    assert.deepEqual(repository.lexicalSearch(toFtsExpression("retiredlastmarker"), 10), []);
    assert.equal(repository.lexicalSearch(toFtsExpression("activefreshmarker"), 10)[0]?.messageId, "message-search");

    deleteMessage(databasePath);
    await drainIndex(search, repository);
    assert.deepEqual(repository.lexicalSearch(toFtsExpression("activefreshmarker"), 10), []);
    assert.equal(repository.getIndexStatus().pendingJobs, 0);
    assert.equal(repository.getIndexStatus().failedJobs, 0);
  } finally {
    repository.close();
    await rm(directory, { force: true, recursive: true });
  }
});

void test("standalone sessions index searchable titles and messages without a task", async () => {
  const { databasePath, directory } = await createSearchDatabase("standalonepassagemarker", null);
  const repository = new SqliteTaskMemorySearchRepository(databasePath);
  const search = new TaskMemorySearchService(repository);
  try {
    await drainIndex(search, repository);
    const [hit] = repository.lexicalSearch(toFtsExpression("standalonepassagemarker"), 10);
    assert.ok(hit);
    assert.equal(hit.taskId, null);
    assert.equal(hit.taskTitle, null);
    assert.equal(hit.sessionId, "session-search");
    assert.equal(hit.messageRole, "user");
    assert.equal(hit.messageOrdinal, 0);
    assert.equal(repository.getIndexStatus().failedJobs, 0);
  } finally {
    repository.close();
    await rm(directory, { force: true, recursive: true });
  }
});

void test("task and session title updates and session relinks reindex lexical records", async () => {
  const { databasePath, directory } = await createSearchDatabase("historymarker");
  const repository = new SqliteTaskMemorySearchRepository(databasePath);
  const search = new TaskMemorySearchService(repository);
  const database = new SqliteDatabase(databasePath);
  try {
    await drainIndex(search, repository);
    database.prepare("UPDATE tasks SET title = ? WHERE id = ?").run("Updated Task Title", "task-search");
    database.prepare("UPDATE sessions SET display_title = ? WHERE id = ?").run("Updated Session Title", "session-search");
    await drainIndex(search, repository);

    assert.equal(repository.lexicalSearch(toFtsExpression("Updated Task Title"), 10)[0]?.sourceType, "task_title");
    assert.equal(repository.lexicalSearch(toFtsExpression("Updated Session Title"), 10)[0]?.sourceType, "session_title");
    assert.deepEqual(repository.lexicalSearch(toFtsExpression("Existing Session"), 10), []);

    database.exec("UPDATE sessions SET task_id = NULL WHERE id = 'session-search'");
    await drainIndex(search, repository);
    assert.equal(repository.lexicalSearch(toFtsExpression("historymarker"), 10)[0]?.taskId, null);
    database.exec("UPDATE sessions SET task_id = 'task-search' WHERE id = 'session-search'");
    await drainIndex(search, repository);
    assert.equal(repository.lexicalSearch(toFtsExpression("historymarker"), 10)[0]?.taskId, "task-search");
    assert.equal(repository.getIndexStatus().failedJobs, 0);
  } finally {
    database.close();
    repository.close();
    await rm(directory, { force: true, recursive: true });
  }
});

void test("an expired message generation cannot overwrite a newer lexical write", async () => {
  const { databasePath, directory } = await createSearchDatabase("Initial text");
  const oldRepository = new SqliteTaskMemorySearchRepository(databasePath);
  const currentRepository = new SqliteTaskMemorySearchRepository(databasePath);
  let signalWrite!: () => void;
  let releaseWrite!: () => void;
  const writeStarted = new Promise<void>((resolve) => { signalWrite = resolve; });
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let blocked = false;
  const delayedRepository: TaskMemorySearchRepository = {
    claimJobs: oldRepository.claimJobs.bind(oldRepository),
    completeJob: oldRepository.completeJob.bind(oldRepository),
    deleteSource: oldRepository.deleteSource.bind(oldRepository),
    failJob: oldRepository.failJob.bind(oldRepository),
    getIndexStatus: oldRepository.getIndexStatus.bind(oldRepository),
    getSource: oldRepository.getSource.bind(oldRepository),
    lexicalSearch: oldRepository.lexicalSearch.bind(oldRepository),
    persistDocuments: async (job, documents) => {
      if (!blocked && documents.some((document) => document.body.includes("staleraceoldmarker"))) {
        blocked = true;
        signalWrite();
        await writeGate;
      }
      return oldRepository.persistDocuments(job, documents);
    }
  };
  try {
    await drainIndex(new TaskMemorySearchService(oldRepository), oldRepository);
    updateMessage(databasePath, "staleraceoldmarker");
    const oldWork = new TaskMemorySearchService(delayedRepository).processPendingJobs(1);
    await writeStarted;
    updateMessage(databasePath, "freshracecurrentmarker");
    await drainIndex(new TaskMemorySearchService(currentRepository), currentRepository);
    releaseWrite();
    await oldWork;

    assert.deepEqual(currentRepository.lexicalSearch(toFtsExpression("staleraceoldmarker"), 10), []);
    assert.equal(currentRepository.lexicalSearch(toFtsExpression("freshracecurrentmarker"), 10)[0]?.messageId, "message-search");
    assert.equal(currentRepository.getIndexStatus().pendingJobs, 0);
  } finally {
    releaseWrite();
    oldRepository.close();
    currentRepository.close();
    await rm(directory, { force: true, recursive: true });
  }
});

void test("SQLite index writes require the active generation and lease", async () => {
  const { databasePath, directory } = await createSearchDatabase("Generation check");
  const repository = new SqliteTaskMemorySearchRepository(databasePath);
  try {
    const [job] = repository.claimJobs(1);
    assert.ok(job);
    const staleJob = { ...job, generationToken: `${job.generationToken}-stale` };
    assert.equal(repository.deleteSource(staleJob), false);
    assert.equal(repository.persistDocuments(staleJob, []), false);
    assert.equal(repository.getIndexStatus().indexedDocuments, 0);
  } finally {
    repository.close();
    await rm(directory, { force: true, recursive: true });
  }
});

void test("SQLite applies session filters before the lexical result limit", async () => {
  const { databasePath, directory } = await createSearchDatabase("sharedfiltermarker");
  const database = new SqliteDatabase(databasePath);
  const repository = new SqliteTaskMemorySearchRepository(databasePath);
  const search = new TaskMemorySearchService(repository);
  try {
    database.prepare("INSERT INTO tasks (id, title) VALUES (?, ?)").run("task-other", "Other Task");
    database.prepare("INSERT INTO sessions (id, task_id, provider, display_title) VALUES (?, ?, ?, ?)")
      .run("session-other", "task-other", "codex", "Other Session");
    database.prepare("INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("message-other", "session-other", "external-other", 0, "user", "sharedfiltermarker", "other");
    await drainIndex(search, repository);

    const all = repository.lexicalSearch(toFtsExpression("sharedfiltermarker"), 10);
    assert.equal(all.length, 2);
    const lastSessionId = all.at(-1)?.sessionId;
    assert.ok(lastSessionId);
    const filtered = repository.lexicalSearch(toFtsExpression("sharedfiltermarker"), 1, { sessionId: lastSessionId });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.sessionId, lastSessionId);
  } finally {
    database.close();
    repository.close();
    await rm(directory, { force: true, recursive: true });
  }
});

void test("search finds passages matching only some terms when no passage has them all", async () => {
  const { databasePath, directory } = await createSearchDatabase("ordinal index is not unique");
  const database = new SqliteDatabase(databasePath);
  const repository = new SqliteTaskMemorySearchRepository(databasePath);
  const search = new TaskMemorySearchService(repository);
  try {
    database.prepare("INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("message-dedupe", "session-search", "external-dedupe", 1, "assistant", "dedupe key is session and external id", "dedupe");
    await drainIndex(search, repository);

    assert.deepEqual(repository.lexicalSearch(toFtsExpression("ordinal duplicate dedupe"), 10), []);
    const response = await search.search({ limit: 5, query: "ordinal duplicate dedupe" });
    assert.equal(response.results.length, 1);
    assert.equal(response.results[0]?.sessionId, "session-search");
    assert.equal(response.results[0].sourceType, "message");
  } finally {
    database.close();
    repository.close();
    await rm(directory, { force: true, recursive: true });
  }
});

async function drainIndex(search: TaskMemorySearchService, repository: SqliteTaskMemorySearchRepository): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (repository.getIndexStatus().pendingJobs === 0) {return;}
    await search.processPendingJobs(8);
  }
  assert.fail("Search index jobs did not drain");
}

async function createSearchDatabase(initialMessage: string, taskId: string | null = "task-search"): Promise<{ databasePath: string; directory: string }> {
  const directory = await mkdtemp(join(tmpdir(), "tasker-memory-index-"));
  const databasePath = join(directory, "tasker.sqlite");
  migrate({ databasePath, migrationsDirectory });
  const database = new SqliteDatabase(databasePath);
  try {
    database.pragma("foreign_keys = ON");
    if (taskId != null) {database.prepare("INSERT INTO tasks (id, title) VALUES (?, ?)").run(taskId, "Existing Task");}
    database.prepare("INSERT INTO sessions (id, task_id, provider, display_title) VALUES (?, ?, ?, ?)").run("session-search", taskId, "codex", "Existing Session");
    database.prepare("INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)").run("message-search", "session-search", "external-search", 0, "user", initialMessage, "initial");
  } finally {
    database.close();
  }
  return { databasePath, directory };
}

function updateMessage(databasePath: string, text: string): void {
  const database = new SqliteDatabase(databasePath);
  try { database.prepare("UPDATE session_messages SET text = ?, content_hash = ? WHERE id = ?").run(text, text, "message-search"); }
  finally { database.close(); }
}

function deleteMessage(databasePath: string): void {
  const database = new SqliteDatabase(databasePath);
  try { database.prepare("DELETE FROM session_messages WHERE id = ?").run("message-search"); }
  finally { database.close(); }
}
