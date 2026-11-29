-- The search triggers reference the old table names, so drop them first. They
-- are recreated below against the new names.
DROP TRIGGER task_memory_search_message_task_update;
DROP TRIGGER task_memory_search_session_task_update;
DROP TRIGGER task_memory_search_message_delete;
DROP TRIGGER task_memory_search_message_update;
DROP TRIGGER task_memory_search_message_insert;
DROP TRIGGER task_memory_search_session_delete;
DROP TRIGGER task_memory_search_session_title_update;
DROP TRIGGER task_memory_search_session_insert;
DROP TRIGGER task_memory_search_task_title_update;

-- 1. sessions: task_id becomes nullable. Existing rows keep their IDs.
CREATE TABLE sessions (
  id text PRIMARY KEY,
  task_id text REFERENCES tasks(id) ON DELETE CASCADE,
  provider text NOT NULL,
  created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  action_id text,
  provider_id text,
  provider_scope text,
  transcript_path text,
  metadata_json text,
  claimed_at text,
  app_name text,
  client_name text,
  display_title text,
  machine_name text,
  source_url text
);

INSERT INTO sessions (
  id, task_id, provider, created_at, action_id, provider_id, transcript_path,
  metadata_json, claimed_at, app_name, client_name, display_title,
  machine_name, source_url
)
SELECT
  id, task_id, provider, created_at, action_id, provider_id, transcript_path,
  metadata_json, claimed_at, app_name, client_name, display_title,
  machine_name, source_url
FROM task_sessions;

-- Legacy T3 sessions carry their environment only in source_url
-- (t3-thread://v2/<environment>/<thread>). Derive it when the URL is valid, the
-- thread matches provider_id, and exactly one row claims that identity. Groups
-- with several rows stay unscoped so they cannot violate the unique index.
WITH parsed AS (
  SELECT
    id, provider, provider_id,
    substr(substr(source_url, 16), 1, instr(substr(source_url, 16), '/') - 1) AS environment_id,
    substr(substr(source_url, 16), instr(substr(source_url, 16), '/') + 1) AS thread_id
  FROM sessions
  WHERE provider = 't3'
    AND provider_id IS NOT NULL
    AND source_url GLOB 't3-thread://v2/*'
    AND instr(substr(source_url, 16), '/') > 1
),
candidates AS (
  SELECT id, provider, provider_id, environment_id
  FROM parsed
  WHERE thread_id = provider_id
    AND environment_id NOT GLOB '*[^A-Za-z0-9-]*'
    AND thread_id NOT GLOB '*[^A-Za-z0-9:%._-]*'
)
UPDATE sessions
SET provider_scope = (
  SELECT c.environment_id FROM candidates AS c WHERE c.id = sessions.id
)
WHERE id IN (
  SELECT id FROM candidates
  WHERE (provider, environment_id, provider_id) IN (
    SELECT provider, environment_id, provider_id
    FROM candidates
    GROUP BY provider, environment_id, provider_id
    HAVING count(*) = 1
  )
);

-- 2. session_messages: new FK to sessions, then copy.
CREATE TABLE session_messages (
  id text PRIMARY KEY,
  session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  external_id text NOT NULL,
  ordinal integer NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  text text NOT NULL,
  content_hash text NOT NULL,
  occurred_at text,
  created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

  UNIQUE (session_id, external_id)
);

INSERT INTO session_messages (
  id, session_id, external_id, ordinal, role, text, content_hash, occurred_at,
  created_at
)
SELECT
  id, session_id, external_id, ordinal, role, text, content_hash, occurred_at,
  created_at
FROM task_session_messages;

-- 3. task_artifacts: rebuild so attribution points at sessions. Nothing
-- references task_artifacts, so it can be dropped and renamed.
CREATE TABLE task_artifacts_rebuilt (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  label text NOT NULL CHECK (label IN ('research', 'plan', 'implement', 'other')),
  uri text NOT NULL,
  dedupe_key text NOT NULL,
  created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by_session_id text REFERENCES sessions(id) ON DELETE SET NULL,
  archived_at text DEFAULT NULL
);

INSERT INTO task_artifacts_rebuilt (
  id, task_id, label, uri, dedupe_key, created_at, created_by_session_id,
  archived_at
)
SELECT
  id, task_id, label, uri, dedupe_key, created_at, created_by_session_id,
  archived_at
FROM task_artifacts;

DROP TABLE task_artifacts;
ALTER TABLE task_artifacts_rebuilt RENAME TO task_artifacts;

CREATE INDEX task_artifacts_task_id_idx ON task_artifacts(task_id);
CREATE UNIQUE INDEX task_artifacts_task_dedupe_key_unique_idx
ON task_artifacts(task_id, dedupe_key);
CREATE INDEX task_artifacts_task_archived_created_at_idx
ON task_artifacts(task_id, archived_at, created_at);

-- 4. Drop the old tables, children first. Nothing references them any more.
DROP TABLE task_session_messages;
DROP TABLE task_sessions;

CREATE INDEX sessions_task_id_idx ON sessions(task_id);
CREATE INDEX sessions_action_id_idx ON sessions(action_id);
CREATE INDEX sessions_provider_provider_id_idx ON sessions(provider, provider_id);
CREATE UNIQUE INDEX sessions_provider_scope_provider_id_unique_idx
ON sessions(provider, provider_scope, provider_id)
WHERE provider_scope IS NOT NULL AND provider_id IS NOT NULL;
CREATE INDEX session_messages_session_ordinal_idx
ON session_messages(session_id, ordinal);

-- 5. Search triggers. Search jobs stay task-linked by design, so every
-- session/message trigger is a no-op while sessions.task_id IS NULL and no job
-- ever carries a NULL task_id.

CREATE TRIGGER task_memory_search_task_title_update
AFTER UPDATE OF title ON tasks
WHEN old.title IS NOT new.title
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  ) VALUES (
    'task:' || new.id, 'task', new.id, new.id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;

  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'session:' || s.id, 'session', s.id, s.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sessions AS s
  WHERE s.task_id = new.id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;

  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || m.id, 'message', m.id, s.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM session_messages AS m
  JOIN sessions AS s ON s.id = m.session_id
  WHERE s.task_id = new.id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_session_insert
AFTER INSERT ON sessions
WHEN new.task_id IS NOT NULL
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  ) VALUES (
    'session:' || new.id, 'session', new.id, new.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_session_title_update
AFTER UPDATE OF display_title ON sessions
WHEN old.display_title IS NOT new.display_title AND new.task_id IS NOT NULL
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  ) VALUES (
    'session:' || new.id, 'session', new.id, new.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;

  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || id, 'message', id, new.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM session_messages
  WHERE session_id = new.id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_session_delete
AFTER DELETE ON sessions
WHEN old.task_id IS NOT NULL
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  ) VALUES (
    'session:' || old.id, 'session', old.id, old.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_standalone_session_delete
BEFORE DELETE ON sessions
WHEN old.task_id IS NULL
BEGIN
  -- Remove messages while the session row still exists so their delete trigger
  -- can see the session is standalone. Otherwise the cascade would enqueue
  -- cleanup jobs for rows that were never indexed.
  DELETE FROM session_messages WHERE session_id = old.id;
END;

CREATE TRIGGER task_memory_search_message_insert
AFTER INSERT ON session_messages
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || new.id, 'message', new.id, s.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sessions AS s
  WHERE s.id = new.session_id AND s.task_id IS NOT NULL
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_message_update
AFTER UPDATE OF text, role, ordinal, session_id ON session_messages
WHEN old.text IS NOT new.text
  OR old.role IS NOT new.role
  OR old.ordinal IS NOT new.ordinal
  OR old.session_id IS NOT new.session_id
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || new.id, 'message', new.id, coalesce(ns.task_id, os.task_id),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sessions AS ns
  LEFT JOIN sessions AS os ON os.id = old.session_id
  WHERE ns.id = new.session_id
    AND coalesce(ns.task_id, os.task_id) IS NOT NULL
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_message_delete
AFTER DELETE ON session_messages
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || old.id, 'message', old.id, coalesce(s.task_id, ''),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM (SELECT 1) AS one
  LEFT JOIN sessions AS s ON s.id = old.session_id
  WHERE s.id IS NULL OR s.task_id IS NOT NULL
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    next_chunk = 0, attempts = 0, queued_at = excluded.queued_at,
    available_at = excluded.available_at, claimed_at = NULL,
    lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_session_task_update
AFTER UPDATE OF task_id ON sessions
WHEN old.task_id IS NOT new.task_id
BEGIN
  -- Linking or relinking indexes under the new task. Unlinking enqueues
  -- cleanup under the previous task, so the job never carries a NULL task_id.
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  ) VALUES (
    'session:' || new.id, 'session', new.id, coalesce(new.task_id, old.task_id),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_message_task_update
AFTER UPDATE OF task_id ON sessions
WHEN old.task_id IS NOT new.task_id
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || m.id, 'message', m.id, coalesce(new.task_id, old.task_id),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM session_messages AS m
  WHERE m.session_id = new.id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;
