-- Remove the search index. Search reads sessions and session_messages directly.
-- Everything dropped here was derived from those tables, which are untouched.
DROP TRIGGER IF EXISTS task_memory_search_fts_insert;
DROP TRIGGER IF EXISTS task_memory_search_fts_delete;
DROP TRIGGER IF EXISTS task_memory_search_fts_update;
DROP TRIGGER IF EXISTS task_memory_search_task_insert;
DROP TRIGGER IF EXISTS task_memory_search_task_title_update;
DROP TRIGGER IF EXISTS task_memory_search_task_delete;
DROP TRIGGER IF EXISTS task_memory_search_session_insert;
DROP TRIGGER IF EXISTS task_memory_search_session_title_update;
DROP TRIGGER IF EXISTS task_memory_search_session_delete;
DROP TRIGGER IF EXISTS task_memory_search_standalone_session_delete;
DROP TRIGGER IF EXISTS task_memory_search_message_insert;
DROP TRIGGER IF EXISTS task_memory_search_message_update;
DROP TRIGGER IF EXISTS task_memory_search_message_delete;
DROP TRIGGER IF EXISTS task_memory_search_session_task_update;
DROP TRIGGER IF EXISTS task_memory_search_message_task_update;
DROP TABLE IF EXISTS task_memory_search_fts;
DROP TABLE IF EXISTS task_memory_search_vectors;
DROP TABLE IF EXISTS task_memory_search_documents;
DROP TABLE IF EXISTS task_memory_search_jobs;
