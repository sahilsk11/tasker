import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createApp } from "../app.js";
import { getDefaultTaskActionsPath } from "../task-actions/catalog.js";

type App = Awaited<ReturnType<typeof createApp>>;

type SessionRow = {
  readonly id: string;
  readonly machineName: string | null;
  readonly projectName: string | null;
  readonly provider: string;
  readonly providerId: string | null;
  readonly providerScope: string | null;
  readonly sourceUrl: string | null;
  readonly taskId: string | null;
  readonly workingDirectory: string | null;
};

type Context = {
  readonly app: App;
  readonly cleanup: () => Promise<void>;
  readonly databasePath: string;
};

void test("the old POST /tasks/:id/sessions route is gone", async () => {
  await withContext(async ({ app }) => {
    const taskId = await createTask(app, "Old route");
    const response = await app.inject({
      method: "POST",
      payload: { provider: "codex" },
      url: `/tasks/${taskId}/sessions`
    });
    assert.ok([404, 405].includes(response.statusCode), `got ${String(response.statusCode)}`);
  });
});

void test("POST /sessions registers a standalone session and dedupes by scoped T3 identity", async () => {
  await withContext(async ({ app }) => {
    const first = await register(app, {
      providerId: "thread-1",
      providerScope: "env-a",
      provider: "t3"
    });
    assert.equal(first.statusCode, 201);
    assert.equal(first.session.taskId, null);
    assert.equal(first.session.providerScope, "env-a");

    const replay = await register(app, {
      providerId: "thread-1",
      providerScope: "env-a",
      provider: "t3"
    });
    assert.equal(replay.session.id, first.session.id);

    const otherEnvironment = await register(app, {
      providerId: "thread-1",
      providerScope: "env-b",
      provider: "t3"
    });
    assert.notEqual(otherEnvironment.session.id, first.session.id);
    assert.equal(otherEnvironment.session.providerScope, "env-b");

    const longDir = `/Users/sahil/Projects/${"deep-folder/".repeat(25)}repo`;
    const withProject = await register(app, {
      providerId: "thread-1",
      providerScope: "env-a",
      provider: "t3",
      projectName: "tasker",
      workingDirectory: longDir
    });
    assert.equal(withProject.session.id, first.session.id);
    assert.equal(withProject.session.projectName, "tasker");
    assert.equal(withProject.session.workingDirectory, longDir);
  });
});

void test("concurrent scoped registrations resolve to one session", async () => {
  await withContext(async ({ app }) => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        register(app, { provider: "t3", providerId: "thread-race", providerScope: "env-a" })
      )
    );
    assert.equal(new Set(results.map((result) => result.session.id)).size, 1);
  });
});

void test("a T3 deep link supplies the identity and must match an explicit identity", async () => {
  await withContext(async ({ app }) => {
    const linked = await register(app, {
      provider: "t3",
      sourceUrl: "t3-thread://v2/env-a/thread-9"
    });
    assert.equal(linked.session.providerScope, "env-a");
    assert.equal(linked.session.providerId, "thread-9");

    const explicit = await register(app, {
      provider: "t3",
      providerId: "thread-9",
      providerScope: "env-a",
      sourceUrl: "t3-thread://v2/env-a/thread-9"
    });
    assert.equal(explicit.session.id, linked.session.id);

    const mismatch = await post(app, {
      provider: "t3",
      providerId: "thread-9",
      providerScope: "env-b",
      sourceUrl: "t3-thread://v2/env-a/thread-9"
    });
    assert.equal(mismatch.statusCode, 400);

    const delegatedId = "thread:delegated-task:command%3Amcp%3Aabc";
    const delegated = await register(app, {
      provider: "t3",
      providerId: delegatedId,
      providerScope: "env-a",
      sourceUrl: `t3-thread://v2/env-a/${delegatedId}`
    });
    assert.equal(delegated.session.providerId, delegatedId);
  });
});

void test("taskId links a standalone session once and an omitted taskId preserves the link", async () => {
  await withContext(async ({ app }) => {
    const taskOne = await createTask(app, "Task one");
    const taskTwo = await createTask(app, "Task two");
    const identity = { provider: "t3", providerId: "thread-link", providerScope: "env-a" };

    const standalone = await register(app, identity);
    assert.equal(standalone.session.taskId, null);

    const linked = await register(app, { ...identity, taskId: taskOne });
    assert.equal(linked.session.id, standalone.session.id);
    assert.equal(linked.session.taskId, taskOne);

    const preserved = await register(app, { ...identity, displayTitle: "Renamed" });
    assert.equal(preserved.session.id, standalone.session.id);
    assert.equal(preserved.session.taskId, taskOne);

    const conflict = await post(app, { ...identity, taskId: taskTwo });
    assert.equal(conflict.statusCode, 409);
  });
});

void test("actionId and claimed:false require a taskId", async () => {
  await withContext(async ({ app }) => {
    const action = await post(app, { actionId: "scope", provider: "codex" });
    assert.equal(action.statusCode, 400);
    const unclaimed = await post(app, { claimed: false, provider: "codex" });
    assert.equal(unclaimed.statusCode, 400);
    const unknownTask = await post(app, { provider: "codex", taskId: randomUUID() });
    assert.equal(unknownTask.statusCode, 404);
  });
});

void test("non-T3 manual registrations without a scope are not deduplicated", async () => {
  await withContext(async ({ app }) => {
    const taskId = await createTask(app, "Manual");
    const first = await register(app, { provider: "codex", providerId: "thread-1", taskId });
    const second = await register(app, { provider: "codex", providerId: "thread-1", taskId });
    assert.notEqual(second.session.id, first.session.id);
  });
});

void test("legacy unscoped T3 rows are adopted once and conflict when ambiguous", async () => {
  await withContext(async ({ app, databasePath }) => {
    const taskId = await createTask(app, "Legacy");
    insertLegacySession(databasePath, { providerId: "thread-single", taskId });
    insertLegacySession(databasePath, { providerId: "thread-dup", taskId });
    insertLegacySession(databasePath, { providerId: "thread-dup", taskId });

    const adopted = await register(app, {
      provider: "t3",
      providerId: "thread-single",
      providerScope: "env-a"
    });
    assert.equal(adopted.session.providerScope, "env-a");
    assert.equal(adopted.session.taskId, taskId);
    const again = await register(app, {
      provider: "t3",
      providerId: "thread-single",
      providerScope: "env-a"
    });
    assert.equal(again.session.id, adopted.session.id);

    const ambiguous = await post(app, {
      provider: "t3",
      providerId: "thread-dup",
      providerScope: "env-a"
    });
    assert.equal(ambiguous.statusCode, 409);
    assert.equal(countSessions(databasePath, "thread-dup"), 2);

    insertLegacySession(databasePath, {
      providerId: "thread-other-env",
      sourceUrl: "t3-thread://v2/env-b/thread-other-env",
      taskId
    });
    const scoped = await register(app, {
      provider: "t3",
      providerId: "thread-other-env",
      providerScope: "env-a"
    });
    assert.equal(scoped.session.taskId, null);
    assert.equal(countSessions(databasePath, "thread-other-env"), 2);
  });
});

void test("claiming an identity that another session already owns returns 409", async () => {
  await withContext(async ({ app }) => {
    const taskId = await createTask(app, "Claim");
    const owner = await register(app, {
      provider: "t3",
      providerId: "thread-owned",
      providerScope: "env-a",
      taskId
    });
    const placeholder = await register(app, {
      actionId: "scope",
      claimed: false,
      provider: "t3",
      taskId
    });
    assert.notEqual(placeholder.session.id, owner.session.id);

    const claim = await app.inject({
      method: "POST",
      payload: { providerId: "thread-owned", providerScope: "env-a" },
      url: `/sessions/${placeholder.session.id}/claim`
    });
    assert.equal(claim.statusCode, 409);
  });
});

void test("standalone sessions accept messages with idempotent append", async () => {
  await withContext(async ({ app }) => {
    const { session } = await register(app, {
      provider: "t3",
      providerId: "thread-msgs",
      providerScope: "env-a"
    });
    const messages = [
      { externalId: "m1", occurredAt: null, ordinal: 0, role: "user", text: "Hello" },
      { externalId: "m2", occurredAt: null, ordinal: 1, role: "assistant", text: "Hi" }
    ];
    const url = `/sessions/${session.id}/messages`;
    const first = await app.inject({ method: "POST", payload: { messages }, url });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(JSON.parse(first.body), { inserted: 2, skipped: 0, total: 2 });
    const replay = await app.inject({ method: "POST", payload: { messages }, url });
    assert.deepEqual(JSON.parse(replay.body), { inserted: 0, skipped: 2, total: 2 });
    const head = await app.inject({ method: "GET", url: `${url}/head` });
    assert.deepEqual(JSON.parse(head.body), { count: 2, lastExternalId: "m2", lastOrdinal: 1 });
  });
});

void test("GET /sessions filters by providerScope", async () => {
  await withContext(async ({ app }) => {
    await register(app, { provider: "t3", providerId: "thread-f", providerScope: "env-a" });
    const other = await register(app, { provider: "t3", providerId: "thread-f", providerScope: "env-b" });

    const scoped = await app.inject({
      method: "GET",
      url: "/sessions?provider=t3&providerId=thread-f&providerScope=env-b"
    });
    assert.equal(scoped.statusCode, 200);
    const body = JSON.parse(scoped.body) as { readonly sessions: readonly SessionRow[] };
    assert.deepEqual(
      body.sessions.map((row) => row.id),
      [other.session.id]
    );

    const all = await app.inject({ method: "GET", url: "/sessions?provider=t3&providerId=thread-f" });
    assert.equal((JSON.parse(all.body) as { readonly sessions: readonly unknown[] }).sessions.length, 2);
  });
});

async function post(app: App, payload: Record<string, unknown>) {
  return app.inject({ method: "POST", payload, url: "/sessions" });
}

async function register(app: App, payload: Record<string, unknown>) {
  const response = await post(app, payload);
  assert.equal(response.statusCode, 201, response.body);
  return {
    session: (JSON.parse(response.body) as { readonly session: SessionRow }).session,
    statusCode: response.statusCode
  };
}

async function createTask(app: App, title: string): Promise<string> {
  const response = await app.inject({ method: "POST", payload: { title }, url: "/tasks" });
  assert.equal(response.statusCode, 201);
  return (JSON.parse(response.body) as { readonly task: { readonly id: string } }).task.id;
}

function insertLegacySession(
  databasePath: string,
  input: { readonly providerId: string; readonly sourceUrl?: string; readonly taskId: string }
): void {
  const db = new Database(databasePath);
  try {
    db.prepare("INSERT INTO sessions (id, task_id, provider, provider_id, source_url) VALUES (?, ?, 't3', ?, ?)").run(
      randomUUID(),
      input.taskId,
      input.providerId,
      input.sourceUrl ?? null
    );
  } finally {
    db.close();
  }
}

function countSessions(databasePath: string, providerId: string): number {
  const db = new Database(databasePath, { readonly: true });
  try {
    const row = db.prepare("SELECT count(*) AS count FROM sessions WHERE provider_id = ?").get(providerId) as {
      readonly count: number;
    };
    return row.count;
  } finally {
    db.close();
  }
}

async function withContext(run: (context: Context) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "tasker-standalone-session-"));
  const databasePath = join(dir, "tasker.sqlite");
  const taskActionsPath = join(dir, "task-actions.json");
  await copyFile(getDefaultTaskActionsPath(), taskActionsPath);
  const app = await createApp({ databasePath, taskActionsPath });
  const cleanup = async () => {
    await app.close();
    await rm(dir, { force: true, recursive: true });
  };
  try {
    await run({ app, cleanup, databasePath });
  } finally {
    await cleanup();
  }
}
