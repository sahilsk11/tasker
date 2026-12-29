import assert from "node:assert/strict";
import SqliteDatabase from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";
import test from "node:test";
import type { Database } from "../db/schema.js";
import type { TaskSession } from "../domain/task-session.js";
import { SqliteTaskSessionMessageRepository } from "../repository/task-session-message.repository.js";
import type { TaskSessionRepository } from "../repository/task-session.repository.js";
import { NotFoundError } from "./errors.js";
import { TaskSessionMessageService } from "./task-session-message.service.js";

void test("readAround returns a bounded chronological window around the exact turn", async () => {
  const sqlite = new SqliteDatabase(":memory:");
  sqlite.exec(`
    CREATE TABLE session_messages (
      id text PRIMARY KEY,
      session_id text NOT NULL,
      external_id text NOT NULL,
      ordinal integer NOT NULL,
      role text NOT NULL,
      text text NOT NULL,
      content_hash text NOT NULL,
      occurred_at text,
      created_at text NOT NULL,
      UNIQUE (session_id, external_id)
    );
    CREATE INDEX session_messages_session_ordinal_idx
      ON session_messages(session_id, ordinal);
  `);

  const db = new Kysely<Database>({ dialect: new SqliteDialect({ database: sqlite }) });
  const messages = new SqliteTaskSessionMessageRepository(db);
  const sessionId = "session-around";
  const session = createSession(sessionId);
  const otherSession = createSession("session-other");
  const sessions = {
    findById: (id: string) =>
      Promise.resolve(id === sessionId ? session : id === otherSession.id ? otherSession : null)
  } as unknown as TaskSessionRepository;
  const service = new TaskSessionMessageService(sessions, messages);

  try {
    await service.pushMessages(sessionId, {
      messages: [2, 10, 40, 50, 50, 100].map((ordinal, index) => ({
        externalId: index === 4 ? "turn-50-sibling" : `turn-${String(ordinal)}`,
        ordinal,
        role: ordinal % 2 === 0 ? "user" : "assistant",
        text: `Original transcript evidence ${String(ordinal)}`
      }))
    });

    const completeTranscript = await messages.listBySessionId(sessionId, { limit: 20 });
    const anchorId = completeTranscript.messages.find(({ externalId }) => externalId === "turn-40")?.id;
    const lastMessageId = completeTranscript.messages.find(({ externalId }) => externalId === "turn-100")?.id;
    assert.ok(anchorId);
    assert.ok(lastMessageId);
    const window = await service.readAround(sessionId, anchorId, 3);
    assert.equal(window.session, session);
    const sameOrdinalIds = completeTranscript.messages
      .filter(({ ordinal }) => ordinal === 50)
      .map(({ id }) => id)
      .sort();
    assert.equal(window.messages[2]?.id, sameOrdinalIds[0]);
    assert.deepEqual(
      window.messages.map(({ externalId, ordinal }) => ({ externalId, ordinal })),
      [
        { externalId: "turn-10", ordinal: 10 },
        { externalId: "turn-40", ordinal: 40 },
        { externalId: completeTranscript.messages.find(({ id }) => id === sameOrdinalIds[0])?.externalId, ordinal: 50 }
      ]
    );
    assert.deepEqual(
      window.messages.map(({ text }) => text),
      [
        "Original transcript evidence 10",
        "Original transcript evidence 40",
        "Original transcript evidence 50"
      ]
    );

    const firstMessageId = completeTranscript.messages[0]?.id;
    assert.ok(firstMessageId);
    const startWindow = await service.readAround(sessionId, firstMessageId, 4);
    assert.deepEqual(
      startWindow.messages.map(({ ordinal }) => ordinal),
      [2, 10, 40, 50]
    );
    const lastWindow = await service.readAround(sessionId, lastMessageId, 2);
    assert.deepEqual(
      lastWindow.messages.map(({ ordinal }) => ordinal),
      [50, 100]
    );
    assert.equal(lastWindow.messages[0]?.id, sameOrdinalIds.at(-1));

    await assert.rejects(
      service.readAround(sessionId, "missing-turn", 4),
      (error: unknown) =>
        error instanceof NotFoundError && error.message.includes("not found in session")
    );
    await assert.rejects(
      service.readAround(otherSession.id, anchorId, 4),
      (error: unknown) =>
        error instanceof NotFoundError && error.message.includes("not found in session")
    );
    await assert.rejects(service.readAround(sessionId, "turn-10", 501), RangeError);
  } finally {
    await db.destroy();
    sqlite.close();
  }
});

function createSession(id: string): TaskSession {
  return {
    actionId: null,
    appName: null,
    claimedAt: null,
    clientName: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    displayTitle: "Transcript fixture",
    id,
    machineName: null,
    metadata: null,
    projectName: null,
    provider: "fixture",
    providerId: null,
    providerScope: null,
    sourceUrl: null,
    taskId: null,
    transcriptPath: null,
    workingDirectory: null
  };
}
