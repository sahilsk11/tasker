/**
 * Engine-neutral upgrade scenario for the standalone sessions migration
 * (SQLite 000021 / D1 0006). The same statements and expectations run against
 * better-sqlite3 and against local D1 through wrangler, so both engines prove
 * the same behavior with foreign keys enforced.
 */

export type Row = Readonly<Record<string, unknown>>;

export type ScenarioStep = {
  readonly name: string;
  /** Single statements run in order before the query. */
  readonly exec?: readonly string[];
  readonly query: string;
  readonly expect: readonly Row[];
};

/**
 * Rows seeded without an explicit created_at get the engine default, which
 * the test cannot know, so compare only that a timestamp string exists.
 */
export const ANY_TIMESTAMP = Symbol.for("tasker.any-timestamp");

const NOW = "'2026-01-01T00:00:00.000Z'";

/** Statements run against the schema from before the migration. */
export const LEGACY_SEED: readonly string[] = [
  `INSERT INTO tasks (id, title) VALUES ('t1', 'Linked task')`,
  `INSERT INTO tasks (id, title) VALUES ('t2', 'Other task')`,
  `INSERT INTO task_sessions (
     id, task_id, provider, created_at, action_id, provider_id, transcript_path,
     metadata_json, claimed_at, app_name, client_name, display_title,
     machine_name, source_url
   ) VALUES (
     's-linked', 't1', 't3', ${NOW}, 'scope', 'thread-1', '/tmp/transcript',
     '{"k":1}', '2026-01-02T00:00:00.000Z', 'T3', 'T3 Code', 'Linked session',
     'Strucker', 't3-thread://v2/env-a/thread-1'
   )`,
  ...([
    ["s-dup-a", "t1", "t3", "thread-dup", "t3-thread://v2/env-b/thread-dup"],
    ["s-dup-b", "t2", "t3", "thread-dup", "t3-thread://v2/env-b/thread-dup"],
    ["s-mismatch", "t2", "t3", "thread-x", "t3-thread://v2/env-a/thread-y"],
    ["s-bad-env", "t2", "t3", "thread-z", "t3-thread://v2/env_c/thread-z"],
    ["s-extra", "t2", "t3", "thread-e", "t3-thread://v2/env-a/thread-e/extra"],
    ["s-https", "t2", "codex", "thread-h", "https://example.com/x"]
  ] as const).map(
    ([id, task, provider, providerId, url]) =>
      `INSERT INTO task_sessions (id, task_id, provider, provider_id, source_url)
       VALUES ('${id}', '${task}', '${provider}', '${providerId}', '${url}')`
  ),
  `INSERT INTO task_sessions (id, task_id, provider, source_url)
   VALUES ('s-no-provider-id', 't2', 't3', 't3-thread://v2/env-a/thread-n')`,
  `INSERT INTO task_session_messages (
     id, session_id, external_id, ordinal, role, text, content_hash, occurred_at
   ) VALUES ('m-1', 's-linked', 'e-1', 0, 'user', 'zebra question', 'h1', ${NOW})`,
  `INSERT INTO task_session_messages (
     id, session_id, external_id, ordinal, role, text, content_hash
   ) VALUES ('m-2', 's-linked', 'e-2', 1, 'assistant', 'quokka answer', 'h2')`,
  `INSERT INTO task_session_messages (
     id, session_id, external_id, ordinal, role, text, content_hash
   ) VALUES ('m-3', 's-dup-a', 'e-3', 0, 'user', 'duplicate thread', 'h3')`,
  `INSERT INTO task_artifacts (id, task_id, label, uri, dedupe_key, created_by_session_id)
   VALUES ('a-attributed', 't1', 'plan', '/plan.md', 'plan', 's-linked')`,
  `INSERT INTO task_artifacts (id, task_id, label, uri, dedupe_key, archived_at)
   VALUES ('a-plain', 't1', 'other', '/other.md', 'other', '2026-01-03T00:00:00.000Z')`,
  `INSERT INTO task_memory_search_documents (
     vector_id, task_id, session_id, message_id, source_type, role, ordinal, title, body
   ) VALUES ('doc-message', 't1', 's-linked', 'm-2', 'message', 'assistant', 1,
     'Linked task', 'quokka answer')`,
  // Indexed state before the upgrade. The migration must leave search state
  // alone, so start from an empty queue and assert it is still empty after.
  `DELETE FROM task_memory_search_jobs`
];

const JOBS = `SELECT job_key, task_id FROM task_memory_search_jobs ORDER BY job_key`;
const CLEAR_JOBS = `DELETE FROM task_memory_search_jobs`;

function insertSession(id: string, taskId: string | null, extra = ""): string {
  return `INSERT INTO sessions (id, task_id, provider, provider_id, display_title${extra === "" ? "" : ", provider_scope"})
    VALUES ('${id}', ${taskId == null ? "NULL" : `'${taskId}'`}, 't3', 'pid-${id}', 'Title ${id}'${extra === "" ? "" : `, '${extra}'`})`;
}

function insertMessage(id: string, sessionId: string, ordinal: number): string {
  return `INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash)
    VALUES ('${id}', '${sessionId}', 'ext-${id}', ${String(ordinal)}, 'user', 'text ${id}', 'hash-${id}')`;
}

export const UPGRADE_STEPS: readonly ScenarioStep[] = [
  {
    name: "old tables and triggers are gone",
    query: `SELECT name FROM sqlite_master
      WHERE name IN ('task_sessions', 'task_session_messages')
        OR (type = 'trigger' AND sql LIKE '%task_session%')
        OR (type = 'index' AND sql LIKE '%task_session%')`,
    expect: []
  },
  {
    name: "session rows keep IDs and fields; only valid unique T3 identities gain scope",
    query: `SELECT id, task_id, provider, provider_id, provider_scope, action_id, claimed_at,
        display_title, app_name, client_name, machine_name, source_url, metadata_json,
        transcript_path, created_at
      FROM sessions ORDER BY id`,
    expect: [
      {
        action_id: null, app_name: null, claimed_at: null, client_name: null,
        created_at: ANY_TIMESTAMP, display_title: null, id: "s-bad-env",
        machine_name: null, metadata_json: null, provider: "t3", provider_id: "thread-z",
        provider_scope: null, source_url: "t3-thread://v2/env_c/thread-z", task_id: "t2",
        transcript_path: null
      },
      unscoped("s-dup-a", "t1", "t3", "thread-dup", "t3-thread://v2/env-b/thread-dup"),
      unscoped("s-dup-b", "t2", "t3", "thread-dup", "t3-thread://v2/env-b/thread-dup"),
      unscoped("s-extra", "t2", "t3", "thread-e", "t3-thread://v2/env-a/thread-e/extra"),
      unscoped("s-https", "t2", "codex", "thread-h", "https://example.com/x"),
      {
        action_id: "scope", app_name: "T3", claimed_at: "2026-01-02T00:00:00.000Z",
        client_name: "T3 Code", created_at: "2026-01-01T00:00:00.000Z",
        display_title: "Linked session", id: "s-linked", machine_name: "Strucker",
        metadata_json: '{"k":1}', provider: "t3", provider_id: "thread-1",
        provider_scope: "env-a", source_url: "t3-thread://v2/env-a/thread-1", task_id: "t1",
        transcript_path: "/tmp/transcript"
      },
      unscoped("s-mismatch", "t2", "t3", "thread-x", "t3-thread://v2/env-a/thread-y"),
      {
        action_id: null, app_name: null, claimed_at: null, client_name: null,
        created_at: ANY_TIMESTAMP, display_title: null,
        id: "s-no-provider-id", machine_name: null, metadata_json: null, provider: "t3",
        provider_id: null, provider_scope: null,
        source_url: "t3-thread://v2/env-a/thread-n", task_id: "t2", transcript_path: null
      }
    ]
  },
  {
    name: "messages keep IDs and content",
    query: `SELECT id, session_id, external_id, ordinal, role, text, content_hash, occurred_at
      FROM session_messages ORDER BY id`,
    expect: [
      { content_hash: "h1", external_id: "e-1", id: "m-1", occurred_at: "2026-01-01T00:00:00.000Z", ordinal: 0, role: "user", session_id: "s-linked", text: "zebra question" },
      { content_hash: "h2", external_id: "e-2", id: "m-2", occurred_at: null, ordinal: 1, role: "assistant", session_id: "s-linked", text: "quokka answer" },
      { content_hash: "h3", external_id: "e-3", id: "m-3", occurred_at: null, ordinal: 0, role: "user", session_id: "s-dup-a", text: "duplicate thread" }
    ]
  },
  {
    name: "artifacts keep attribution, archive state, and point at sessions",
    query: `SELECT id, task_id, label, uri, dedupe_key, created_by_session_id, archived_at
      FROM task_artifacts ORDER BY id`,
    expect: [
      { archived_at: null, created_by_session_id: "s-linked", dedupe_key: "plan", id: "a-attributed", label: "plan", task_id: "t1", uri: "/plan.md" },
      { archived_at: "2026-01-03T00:00:00.000Z", created_by_session_id: null, dedupe_key: "other", id: "a-plain", label: "other", task_id: "t1", uri: "/other.md" }
    ]
  },
  {
    name: "foreign keys reference the new tables and hold",
    query: `SELECT m."table" AS parent, 'messages' AS child FROM pragma_foreign_key_list('session_messages') AS m
      UNION ALL SELECT a."table", 'artifacts' FROM pragma_foreign_key_list('task_artifacts') AS a
      WHERE a."from" = 'created_by_session_id'
      UNION ALL SELECT 'violation', 'check' FROM pragma_foreign_key_check
      ORDER BY 2, 1`,
    expect: [
      { child: "artifacts", parent: "sessions" },
      { child: "messages", parent: "sessions" }
    ]
  },
  {
    name: "task_artifacts indexes were recreated",
    query: `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_artifacts'
      AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    expect: [
      { name: "task_artifacts_task_archived_created_at_idx" },
      { name: "task_artifacts_task_dedupe_key_unique_idx" },
      { name: "task_artifacts_task_id_idx" }
    ]
  },
  {
    name: "search documents and FTS survive without a reindex",
    query: `SELECT d.vector_id FROM task_memory_search_fts AS f
      JOIN task_memory_search_documents AS d ON d.rowid = f.rowid
      WHERE task_memory_search_fts MATCH 'quokka'`,
    expect: [{ vector_id: "doc-message" }]
  },
  {
    name: "the upgrade enqueues no search jobs",
    query: JOBS,
    expect: []
  },
  {
    name: "linked session and message inserts enqueue task-linked jobs",
    exec: [insertSession("s-new", "t2"), insertMessage("m-new", "s-new", 0)],
    query: JOBS,
    expect: [
      { job_key: "message:m-new", task_id: "t2" },
      { job_key: "session:s-new", task_id: "t2" }
    ]
  },
  {
    name: "standalone insert, title update, append, update, and delete enqueue nothing",
    exec: [
      CLEAR_JOBS,
      insertSession("s-solo", null, "env-a"),
      insertMessage("m-solo-1", "s-solo", 0),
      `UPDATE sessions SET display_title = 'Renamed solo' WHERE id = 's-solo'`,
      `UPDATE session_messages SET text = 'edited' WHERE id = 'm-solo-1'`,
      insertMessage("m-solo-2", "s-solo", 1),
      `DELETE FROM session_messages WHERE id = 'm-solo-2'`
    ],
    query: JOBS,
    expect: []
  },
  {
    name: "linking a standalone session indexes its existing title and messages",
    exec: [`UPDATE sessions SET task_id = 't2' WHERE id = 's-solo'`],
    query: JOBS,
    expect: [
      { job_key: "message:m-solo-1", task_id: "t2" },
      { job_key: "session:s-solo", task_id: "t2" }
    ]
  },
  {
    name: "unlinking enqueues cleanup under the previous task, never NULL",
    exec: [CLEAR_JOBS, `UPDATE sessions SET task_id = NULL WHERE id = 's-solo'`],
    query: JOBS,
    expect: [
      { job_key: "message:m-solo-1", task_id: "t2" },
      { job_key: "session:s-solo", task_id: "t2" }
    ]
  },
  {
    name: "moving a message into a standalone session cleans up under its old task",
    exec: [
      CLEAR_JOBS,
      `UPDATE session_messages SET session_id = 's-solo', ordinal = 5 WHERE id = 'm-3'`
    ],
    query: JOBS,
    expect: [{ job_key: "message:m-3", task_id: "t1" }]
  },
  {
    name: "moving it back re-indexes it under the linked task",
    exec: [
      CLEAR_JOBS,
      `UPDATE session_messages SET session_id = 's-dup-a', ordinal = 0 WHERE id = 'm-3'`
    ],
    query: JOBS,
    expect: [{ job_key: "message:m-3", task_id: "t1" }]
  },
  {
    name: "deleting a standalone session with messages enqueues nothing",
    exec: [CLEAR_JOBS, `DELETE FROM sessions WHERE id = 's-solo'`],
    query: `SELECT
      (SELECT count(*) FROM task_memory_search_jobs) AS jobs,
      (SELECT count(*) FROM session_messages WHERE session_id = 's-solo') AS messages`,
    expect: [{ jobs: 0, messages: 0 }]
  },
  {
    name: "deleting a linked session cleans up its search rows and clears attribution",
    exec: [CLEAR_JOBS, `DELETE FROM sessions WHERE id = 's-linked'`],
    // Cascaded message deletes run after the session row is gone, so they
    // carry '' exactly as before the rename. None is ever NULL.
    query: JOBS,
    expect: [
      { job_key: "message:m-1", task_id: "" },
      { job_key: "message:m-2", task_id: "" },
      { job_key: "session:s-linked", task_id: "t1" }
    ]
  },
  {
    name: "attribution falls back to NULL",
    query: `SELECT created_by_session_id FROM task_artifacts WHERE id = 'a-attributed'`,
    expect: [{ created_by_session_id: null }]
  },
  {
    name: "deleting a task still cascades its linked sessions and messages",
    exec: [`DELETE FROM tasks WHERE id = 't1'`],
    query: `SELECT
      (SELECT count(*) FROM sessions WHERE task_id = 't1') AS sessions,
      (SELECT count(*) FROM session_messages WHERE session_id = 's-dup-a') AS messages,
      (SELECT count(*) FROM task_artifacts) AS artifacts`,
    expect: [{ artifacts: 0, messages: 0, sessions: 0 }]
  }
];

/** Runs after the upgrade steps, when s-linked is already deleted. */
export const SCOPED_IDENTITY_ALLOWED: readonly string[] = [
  `INSERT INTO sessions (id, task_id, provider, provider_id, provider_scope)
   VALUES ('s-scoped-base', NULL, 't3', 'thread-base', 'env-a')`,
  // Same thread in another environment, another provider, and unscoped twice.
  `INSERT INTO sessions (id, task_id, provider, provider_id, provider_scope)
   VALUES ('s-other-env', NULL, 't3', 'thread-base', 'env-z')`,
  `INSERT INTO sessions (id, task_id, provider, provider_id, provider_scope)
   VALUES ('s-other-provider', NULL, 'codex', 'thread-base', 'env-a')`,
  `INSERT INTO sessions (id, task_id, provider, provider_id) VALUES ('s-unscoped-1', NULL, 't3', 'thread-base')`,
  `INSERT INTO sessions (id, task_id, provider, provider_id) VALUES ('s-unscoped-2', NULL, 't3', 'thread-base')`
];

/** Must be rejected by the partial unique index once the base row exists. */
export const DUPLICATE_SCOPED_IDENTITY = `INSERT INTO sessions (id, task_id, provider, provider_id, provider_scope)
  VALUES ('s-conflict', NULL, 't3', 'thread-base', 'env-a')`;

function unscoped(
  id: string,
  taskId: string,
  provider: string,
  providerId: string,
  sourceUrl: string
): Row {
  return {
    action_id: null, app_name: null, claimed_at: null, client_name: null,
    created_at: ANY_TIMESTAMP, display_title: null, id, machine_name: null,
    metadata_json: null, provider, provider_id: providerId, provider_scope: null,
    source_url: sourceUrl, task_id: taskId, transcript_path: null
  };
}

export function rowsMatch(actual: readonly Row[], expected: readonly Row[]): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  return expected.every((want, index) => {
    const got = actual[index];
    if (got == null) {
      return false;
    }
    return Object.keys(want).length === Object.keys(got).length &&
      Object.entries(want).every(([key, value]) =>
        value === ANY_TIMESTAMP
          ? typeof got[key] === "string"
          : got[key] === value
      );
  });
}
