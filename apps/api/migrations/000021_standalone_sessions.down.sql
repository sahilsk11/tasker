-- The previous schema requires a task. Refuse the downgrade while standalone
-- conversations exist so neither their messages nor their attribution is lost.
CREATE TEMP TABLE standalone_sessions_rollback_guard (
  session_count integer CONSTRAINT cannot_downgrade_with_standalone_sessions CHECK (session_count = 0)
);
INSERT INTO standalone_sessions_rollback_guard
SELECT count(*) FROM sessions WHERE task_id IS NULL;
DROP TABLE standalone_sessions_rollback_guard;

DROP TRIGGER task_memory_search_message_task_update;
DROP TRIGGER task_memory_search_session_task_update;
DROP TRIGGER task_memory_search_standalone_session_delete;
DROP TRIGGER task_memory_search_message_delete;
DROP TRIGGER task_memory_search_message_update;
DROP TRIGGER task_memory_search_message_insert;
DROP TRIGGER task_memory_search_session_delete;
DROP TRIGGER task_memory_search_session_title_update;
DROP TRIGGER task_memory_search_session_insert;
DROP TRIGGER task_memory_search_task_title_update;

CREATE TABLE task_sessions (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  provider text NOT NULL,
  created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  action_id text,
  provider_id text,
  transcript_path text,
  metadata_json text,
  claimed_at text,
  app_name text,
  client_name text,
  display_title text,
  machine_name text,
  source_url text
);

INSERT INTO task_sessions (
  id, task_id, provider, created_at, action_id, provider_id, transcript_path,
  metadata_json, claimed_at, app_name, client_name, display_title,
  machine_name, source_url
)
SELECT
  id, task_id, provider, created_at, action_id, provider_id, transcript_path,
  metadata_json, claimed_at, app_name, client_name, display_title,
  machine_name, source_url
FROM sessions;

CREATE TABLE task_session_messages (
  id text PRIMARY KEY,
  session_id text NOT NULL REFERENCES task_sessions(id) ON DELETE CASCADE,
  external_id text NOT NULL,
  ordinal integer NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  text text NOT NULL,
  content_hash text NOT NULL,
  occurred_at text,
  created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),

  UNIQUE (session_id, external_id)
);

INSERT INTO task_session_messages (
  id, session_id, external_id, ordinal, role, text, content_hash, occurred_at,
  created_at
)
SELECT
  id, session_id, external_id, ordinal, role, text, content_hash, occurred_at,
  created_at
FROM session_messages;

CREATE TABLE task_artifacts_rebuilt (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  label text NOT NULL CHECK (label IN ('research', 'plan', 'implement', 'other')),
  uri text NOT NULL,
  dedupe_key text NOT NULL,
  created_at text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by_session_id text REFERENCES task_sessions(id) ON DELETE SET NULL,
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

DROP TABLE session_messages;
DROP TABLE sessions;

CREATE INDEX task_sessions_task_id_idx ON task_sessions(task_id);
CREATE INDEX task_sessions_action_id_idx ON task_sessions(action_id);
CREATE INDEX task_sessions_provider_provider_id_idx
  ON task_sessions(provider, provider_id);
CREATE INDEX task_session_messages_session_ordinal_idx
ON task_session_messages(session_id, ordinal);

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
  FROM task_sessions AS s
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
  FROM task_session_messages AS m
  JOIN task_sessions AS s ON s.id = m.session_id
  WHERE s.task_id = new.id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_session_insert
AFTER INSERT ON task_sessions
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
AFTER UPDATE OF display_title ON task_sessions
WHEN old.display_title IS NOT new.display_title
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
  FROM task_session_messages
  WHERE session_id = new.id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_session_delete
AFTER DELETE ON task_sessions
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

CREATE TRIGGER task_memory_search_message_insert
AFTER INSERT ON task_session_messages
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || new.id, 'message', new.id, s.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM task_sessions AS s
  WHERE s.id = new.session_id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_message_update
AFTER UPDATE OF text, role, ordinal, session_id ON task_session_messages
WHEN old.text IS NOT new.text
  OR old.role IS NOT new.role
  OR old.ordinal IS NOT new.ordinal
  OR old.session_id IS NOT new.session_id
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || new.id, 'message', new.id, s.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM task_sessions AS s
  WHERE s.id = new.session_id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_message_delete
AFTER DELETE ON task_session_messages
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  ) VALUES (
    'message:' || old.id, 'message', old.id,
    coalesce((SELECT task_id FROM task_sessions WHERE id = old.session_id), ''),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    next_chunk = 0, attempts = 0, queued_at = excluded.queued_at,
    available_at = excluded.available_at, claimed_at = NULL,
    lease_token = NULL, last_error = NULL;
END;

CREATE TRIGGER task_memory_search_session_task_update
AFTER UPDATE OF task_id ON task_sessions
WHEN old.task_id IS NOT new.task_id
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

CREATE TRIGGER task_memory_search_message_task_update
AFTER UPDATE OF task_id ON task_sessions
WHEN old.task_id IS NOT new.task_id
BEGIN
  INSERT INTO task_memory_search_jobs (
    job_key, entity_type, entity_id, task_id, queued_at, available_at
  )
  SELECT
    'message:' || m.id, 'message', m.id, new.task_id,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM task_session_messages AS m
  WHERE m.session_id = new.id
  ON CONFLICT(job_key) DO UPDATE SET
    generation_token = excluded.generation_token,
    task_id = excluded.task_id, next_chunk = 0, attempts = 0,
    queued_at = excluded.queued_at, available_at = excluded.available_at,
    claimed_at = NULL, lease_token = NULL, last_error = NULL;
END;
