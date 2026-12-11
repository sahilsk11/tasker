import SqliteDatabase from "better-sqlite3";
import type { TaskMemorySearchSourceType } from "@tasker/core";
import type {
  TaskMemoryIndexDocument,
  TaskMemoryIndexSource,
  TaskMemorySearchCandidate,
  TaskMemorySearchFilters,
  TaskMemorySearchIndexStatus,
  TaskMemorySearchRepository
} from "../domain/task-memory-search.js";
import type { TaskMemorySearchJob } from "../domain/task-memory-search.js";
import {
  TASK_MEMORY_SEARCH_OCCURRED_AT_SQL,
  taskMemorySearchJobFromRow,
  taskMemorySearchSourcePredicate,
  type TaskMemorySearchJobRow
} from "./task-memory-search-repository.shared.js";

const JOB_LEASE_MS = 5 * 60_000;

type TaskSourceRow = {
  task_id: string;
  task_title: string;
};

type SessionSourceRow = {
  session_id: string;
  session_title: string | null;
  task_id: string | null;
  task_title: string | null;
};

type MessageSourceRow = SessionSourceRow & {
  message_id: string;
  message_ordinal: number;
  message_role: string;
  message_text: string;
};

type CandidateRow = {
  body: string;
  message_id: string | null;
  message_ordinal: number | null;
  message_role: string | null;
  occurred_at: string | null;
  parent_task_id: string | null;
  session_id: string | null;
  session_source_url: string | null;
  session_title: string | null;
  source_type: TaskMemorySearchSourceType;
  task_id: string | null;
  task_title: string | null;
  title: string;
  vector_id: string;
};

export class SqliteTaskMemorySearchRepository
implements TaskMemorySearchRepository {
  private readonly database: SqliteDatabase.Database;

  public constructor(databasePath: string) {
    this.database = new SqliteDatabase(databasePath);
    this.database.pragma("foreign_keys = ON");
    this.database.pragma("busy_timeout = 5000");
  }

  public claimJobs(limit: number): readonly TaskMemorySearchJob[] {
    const now = new Date();
    const leaseToken = crypto.randomUUID();
    const staleBefore = new Date(now.getTime() - JOB_LEASE_MS).toISOString();
    this.database
      .prepare(
        `
          UPDATE task_memory_search_jobs
          SET lease_token = ?, claimed_at = ?, attempts = attempts + 1,
            last_error = NULL
          WHERE job_key IN (
            SELECT job_key
            FROM task_memory_search_jobs
            WHERE available_at <= ?
              AND (claimed_at IS NULL OR claimed_at < ?)
            ORDER BY queued_at, job_key
            LIMIT ?
          )
        `
      )
      .run(leaseToken, now.toISOString(), now.toISOString(), staleBefore, limit);

    return this.database
      .prepare(
        `
          SELECT job_key, entity_type, entity_id, task_id, generation_token, next_chunk,
            attempts, lease_token
          FROM task_memory_search_jobs
          WHERE lease_token = ?
          ORDER BY queued_at, job_key
        `
      )
      .all(leaseToken)
      .map((row) => taskMemorySearchJobFromRow(row as TaskMemorySearchJobRow));
  }

  public getSource(job: TaskMemorySearchJob): TaskMemoryIndexSource | null {
    if (job.entityType === "task") {
      const row = this.database
        .prepare(
          `
            SELECT id AS task_id, title AS task_title
            FROM tasks
            WHERE id = ?
          `
        )
        .get(job.entityId) as TaskSourceRow | undefined;
      return row == null
        ? null
        : { taskId: row.task_id, taskTitle: row.task_title, type: "task_title" };
    }

    if (job.entityType === "session") {
      const row = this.database
        .prepare(
          `
            SELECT s.id AS session_id, s.display_title AS session_title,
              s.source_url AS session_source_url,
              t.id AS task_id, t.title AS task_title
            FROM sessions AS s
            LEFT JOIN tasks AS t ON t.id = s.task_id
            WHERE s.id = ?
          `
        )
        .get(job.entityId) as SessionSourceRow | undefined;
      return row == null
        ? null
        : {
            sessionId: row.session_id,
            sessionTitle: row.session_title ?? null,
            taskId: row.task_id,
            taskTitle: row.task_title,
            type: "session_title"
          };
    }

    const row = this.database
      .prepare(
        `
          SELECT m.id AS message_id, m.ordinal AS message_ordinal,
            m.role AS message_role, m.text AS message_text,
            s.id AS session_id, s.display_title AS session_title,
            s.source_url AS session_source_url,
            t.id AS task_id, t.title AS task_title
          FROM session_messages AS m
          JOIN sessions AS s ON s.id = m.session_id
          LEFT JOIN tasks AS t ON t.id = s.task_id
          WHERE m.id = ?
        `
      )
      .get(job.entityId) as MessageSourceRow | undefined;
    return row == null
      ? null
      : {
          messageId: row.message_id,
          ordinal: row.message_ordinal,
          role: row.message_role,
          sessionId: row.session_id,
          sessionTitle: row.session_title ?? null,
          taskId: row.task_id,
          taskTitle: row.task_title,
          text: row.message_text,
          type: "message"
        };
  }

  public persistDocuments(
    job: TaskMemorySearchJob,
    documents: readonly TaskMemoryIndexDocument[]
  ): boolean {
    const insertDocument = this.database.prepare(
      `
        INSERT INTO task_memory_search_documents (
          vector_id, task_id, session_id, message_id, source_type, role,
          ordinal, title, body
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(vector_id) DO UPDATE SET
          task_id = excluded.task_id,
          session_id = excluded.session_id,
          message_id = excluded.message_id,
          source_type = excluded.source_type,
          role = excluded.role,
          ordinal = excluded.ordinal,
          title = excluded.title,
          body = excluded.body
        RETURNING rowid
      `
    );
    const persist = this.database.transaction(() => {
      if (!this.hasActiveLease(job)) {
        return false;
      }
      for (const document of documents) {
        insertDocument.run(
          document.vectorId,
          document.taskId,
          document.sessionId,
          document.messageId,
          document.sourceType,
          document.messageRole,
          document.messageOrdinal,
          document.title,
          document.body
        );
      }
      return true;
    });
    return persist();
  }

  public completeJob(job: TaskMemorySearchJob, nextChunk: number | null): void {
    if (nextChunk == null) {
      this.database
        .prepare(
          "DELETE FROM task_memory_search_jobs WHERE job_key = ? AND lease_token = ? AND generation_token = ?"
        )
        .run(job.key, job.leaseToken, job.generationToken);
      return;
    }
    this.database
      .prepare(
        `
          UPDATE task_memory_search_jobs
          SET next_chunk = ?, lease_token = NULL, claimed_at = NULL
          WHERE job_key = ? AND lease_token = ? AND generation_token = ?
        `
      )
      .run(nextChunk, job.key, job.leaseToken, job.generationToken);
  }

  public deleteSource(job: TaskMemorySearchJob): boolean {
    const predicate = taskMemorySearchSourcePredicate(job);
    const remove = this.database.transaction(() => {
      if (!this.hasActiveLease(job)) {
        return false;
      }
      this.database
        .prepare(
          `DELETE FROM task_memory_search_documents WHERE ${predicate.sql}`
        )
        .run(...predicate.parameters);
      return true;
    });
    return remove();
  }

  public failJob(job: TaskMemorySearchJob, retryAt: string): void {
    this.database
      .prepare(
        `
          UPDATE task_memory_search_jobs
          SET available_at = ?, lease_token = NULL, claimed_at = NULL,
            last_error = 'Lexical indexing failed; retry scheduled'
          WHERE job_key = ? AND lease_token = ? AND generation_token = ?
        `
      )
      .run(retryAt, job.key, job.leaseToken, job.generationToken);
  }

  public lexicalSearch(
    expression: string,
    limit: number,
    filters: TaskMemorySearchFilters = {}
  ): readonly TaskMemorySearchCandidate[] {
    const predicates = ["task_memory_search_fts MATCH ?"];
    const parameters: Array<number | string> = [expression];
    if (filters.taskId !== undefined) {
      predicates.push("d.task_id = ?");
      parameters.push(filters.taskId);
    }
    if (filters.sessionId !== undefined) {
      predicates.push("d.session_id = ?");
      parameters.push(filters.sessionId);
    }
    if (filters.since !== undefined) {
      predicates.push(`(${TASK_MEMORY_SEARCH_OCCURRED_AT_SQL}) >= ?`);
      parameters.push(filters.since);
    }
    if (filters.until !== undefined) {
      predicates.push(`(${TASK_MEMORY_SEARCH_OCCURRED_AT_SQL}) <= ?`);
      parameters.push(filters.until);
    }
    parameters.push(limit);
    const rows = this.database
      .prepare(
        `
          SELECT d.vector_id, d.source_type, d.task_id,
            t.parent_task_id, t.title AS task_title, d.session_id,
            s.display_title AS session_title, s.source_url AS session_source_url,
            d.message_id,
            d.role AS message_role, d.ordinal AS message_ordinal,
            ${TASK_MEMORY_SEARCH_OCCURRED_AT_SQL} AS occurred_at,
            d.title, d.body
          FROM task_memory_search_fts AS f
          JOIN task_memory_search_documents AS d ON d.rowid = f.rowid
          LEFT JOIN tasks AS t ON t.id = d.task_id
          LEFT JOIN sessions AS s ON s.id = d.session_id
          LEFT JOIN session_messages AS m ON m.id = d.message_id
          WHERE ${predicates.join(" AND ")}
          ORDER BY bm25(task_memory_search_fts, 8.0, 1.0), d.vector_id
          LIMIT ?
        `
      )
      .all(...parameters) as CandidateRow[];
    return rows.map(toCandidate);
  }

  public getIndexStatus(): TaskMemorySearchIndexStatus {
    const row = this.database
      .prepare(
        `
          SELECT
            (SELECT count(*) FROM task_memory_search_documents) AS indexed_documents,
            (SELECT count(*) FROM task_memory_search_jobs) AS pending_jobs,
            (
              SELECT count(*) FROM task_memory_search_jobs
              WHERE last_error IS NOT NULL
            ) AS failed_jobs
        `
      )
      .get() as {
        failed_jobs: number;
        indexed_documents: number;
        pending_jobs: number;
      };
    return {
      failedJobs: row.failed_jobs,
      indexedDocuments: row.indexed_documents,
      pendingJobs: row.pending_jobs
    };
  }

  private hasActiveLease(job: TaskMemorySearchJob): boolean {
    return this.database
      .prepare(
        "SELECT 1 FROM task_memory_search_jobs WHERE job_key = ? AND lease_token = ? AND generation_token = ?"
      )
      .get(job.key, job.leaseToken, job.generationToken) != null;
  }

  public close(): void {
    this.database.close();
  }
}

function toCandidate(row: CandidateRow): TaskMemorySearchCandidate {
  return {
    body: row.body,
    messageId: row.message_id,
    messageOrdinal: row.message_ordinal,
    messageRole: row.message_role,
    occurredAt: row.occurred_at,
    parentTaskId: row.parent_task_id,
    sessionId: row.session_id,
    sessionSourceUrl: row.session_source_url,
    sessionTitle: row.session_title,
    sourceType: row.source_type,
    taskId: row.task_id,
    taskTitle: row.task_title,
    title: row.title,
    vectorId: row.vector_id
  };
}
