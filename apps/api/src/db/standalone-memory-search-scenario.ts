import type { ScenarioStep } from "./standalone-sessions-scenario.js";

/** Run against SQLite 000021 / D1 0006, before the search upgrade. */
export const MEMORY_SEARCH_SEED = [
  "INSERT INTO tasks (id, title) VALUES ('memory-task', 'Retained task')",
  `INSERT INTO sessions (id, task_id, provider, display_title) VALUES
    ('memory-linked', 'memory-task', 't3', 'Linked title'),
    ('memory-standalone', NULL, 't3', 'Saved standalone'),
    ('memory-untitled', NULL, 't3', NULL)`,
  `INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash) VALUES
    ('memory-history', 'memory-standalone', 'external-one', 0, 'user', 'Saved history', 'hash-one'),
    ('memory-untitled-history', 'memory-untitled', 'external-two', 0, 'assistant', 'Untitled history', 'hash-two')`,
  `INSERT INTO task_memory_search_documents (rowid, vector_id, task_id, session_id, source_type, title)
    VALUES (700, 'memory-existing-vector', 'memory-task', 'memory-linked', 'session_title', 'retainedtitlemarker')`,
  "DELETE FROM task_memory_search_jobs WHERE job_key <> 'session:memory-linked'",
  `UPDATE task_memory_search_jobs SET generation_token = 'retained-generation', lease_token = 'retained-lease',
    claimed_at = '2026-01-01T00:00:00.000Z', next_chunk = 32, attempts = 2,
    last_error = 'retained-error' WHERE job_key = 'session:memory-linked'`
] as const;

/** The same assertions run in better-sqlite3 and real local D1. */
export const MEMORY_SEARCH_UPGRADE_STEPS: readonly ScenarioStep[] = [
  {
    name: "saved standalone titles and messages are queued, including untitled sessions",
    query: `SELECT entity_id, task_id FROM task_memory_search_jobs
      WHERE task_id IS NULL AND entity_id LIKE 'memory-%' ORDER BY entity_id`,
    expect: [
      { entity_id: "memory-history", task_id: null },
      { entity_id: "memory-standalone", task_id: null },
      { entity_id: "memory-untitled", task_id: null },
      { entity_id: "memory-untitled-history", task_id: null }
    ]
  },
  {
    name: "linked leases, generations, and chunk progress survive the upgrade",
    query: `SELECT generation_token, lease_token, claimed_at, next_chunk, attempts, last_error
      FROM task_memory_search_jobs WHERE job_key = 'session:memory-linked'`,
    expect: [{
      generation_token: "retained-generation", lease_token: "retained-lease",
      claimed_at: "2026-01-01T00:00:00.000Z", next_chunk: 32, attempts: 2, last_error: "retained-error"
    }]
  },
  {
    name: "document rowids, vector IDs, and existing FTS postings survive",
    query: `SELECT d.rowid, d.vector_id FROM task_memory_search_fts AS f
      JOIN task_memory_search_documents AS d ON d.rowid = f.rowid
      WHERE task_memory_search_fts MATCH '"retainedtitlemarker"'`,
    expect: [{ rowid: 700, vector_id: "memory-existing-vector" }]
  },
  {
    name: "new standalone writes enqueue both source kinds",
    exec: [
      "INSERT INTO sessions (id, provider) VALUES ('memory-fresh', 't3')",
      `INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash)
        VALUES ('memory-fresh-message', 'memory-fresh', 'external-fresh', 0, 'user', 'Fresh history', 'hash-fresh')`
    ],
    query: "SELECT entity_id, task_id FROM task_memory_search_jobs WHERE entity_id LIKE 'memory-fresh%' ORDER BY entity_id",
    expect: [{ entity_id: "memory-fresh", task_id: null }, { entity_id: "memory-fresh-message", task_id: null }]
  },
  {
    name: "linking refreshes title and message task ownership",
    exec: ["UPDATE sessions SET task_id = 'memory-task' WHERE id = 'memory-fresh'"],
    query: "SELECT entity_id, task_id FROM task_memory_search_jobs WHERE entity_id LIKE 'memory-fresh%' ORDER BY entity_id",
    expect: [{ entity_id: "memory-fresh", task_id: "memory-task" }, { entity_id: "memory-fresh-message", task_id: "memory-task" }]
  },
  {
    name: "unlinking and renaming keep both jobs with no task and reset their leases",
    exec: ["UPDATE sessions SET task_id = NULL, display_title = 'Renamed' WHERE id = 'memory-fresh'"],
    query: `SELECT entity_id, task_id, lease_token FROM task_memory_search_jobs
      WHERE entity_id LIKE 'memory-fresh%' ORDER BY entity_id`,
    expect: [
      { entity_id: "memory-fresh", task_id: null, lease_token: null },
      { entity_id: "memory-fresh-message", task_id: null, lease_token: null }
    ]
  },
  {
    name: "nullable documents participate in FTS and receive fresh rowids",
    exec: [`INSERT INTO task_memory_search_documents (vector_id, task_id, session_id, source_type, title)
      VALUES ('memory-free-vector', NULL, 'memory-fresh', 'session_title', 'standalonetitlemarker')`],
    query: `SELECT d.task_id, d.rowid > 700 AS fresh_rowid FROM task_memory_search_fts AS f
      JOIN task_memory_search_documents AS d ON d.rowid = f.rowid
      WHERE task_memory_search_fts MATCH '"standalonetitlemarker"'`,
    expect: [{ task_id: null, fresh_rowid: 1 }]
  },
  {
    name: "nullable document update and delete triggers clean FTS",
    exec: [
      "UPDATE task_memory_search_documents SET title = 'replacementtitlemarker' WHERE vector_id = 'memory-free-vector'",
      "DELETE FROM task_memory_search_documents WHERE vector_id = 'memory-free-vector'"
    ],
    query: `SELECT rowid FROM task_memory_search_fts WHERE task_memory_search_fts
      MATCH '"standalonetitlemarker" OR "replacementtitlemarker"'`,
    expect: []
  },
  {
    name: "a moved message and all cascade-deleted standalone sources queue cleanup",
    exec: [
      "UPDATE session_messages SET session_id = 'memory-standalone' WHERE id = 'memory-fresh-message'",
      "DELETE FROM task_memory_search_jobs WHERE task_id IS NULL",
      "DELETE FROM sessions WHERE id = 'memory-standalone'"
    ],
    query: "SELECT entity_id, task_id FROM task_memory_search_jobs WHERE task_id IS NULL ORDER BY entity_id",
    expect: [
      { entity_id: "memory-fresh-message", task_id: null },
      { entity_id: "memory-history", task_id: null },
      { entity_id: "memory-standalone", task_id: null }
    ]
  },
  { name: "foreign keys remain valid", query: "PRAGMA foreign_key_check", expect: [] }
];
