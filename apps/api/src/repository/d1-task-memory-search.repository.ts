import type { D1Database } from "@cloudflare/workers-types";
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
const D1_MAX_BIND_PARAMETERS = 100;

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

export class D1TaskMemorySearchRepository
implements TaskMemorySearchRepository {
  public constructor(private readonly database: D1Database) {}

  public async claimJobs(limit: number): Promise<readonly TaskMemorySearchJob[]> {
    const now = new Date();
    const leaseToken = crypto.randomUUID();
    const staleBefore = new Date(now.getTime() - JOB_LEASE_MS).toISOString();
    await this.database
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
      .bind(leaseToken, now.toISOString(), now.toISOString(), staleBefore, limit)
      .run();
    const rows = await this.database
      .prepare(
        `
          SELECT job_key, entity_type, entity_id, task_id, generation_token, next_chunk,
            attempts, lease_token
          FROM task_memory_search_jobs
          WHERE lease_token = ?
          ORDER BY queued_at, job_key
        `
      )
      .bind(leaseToken)
      .all<TaskMemorySearchJobRow>();
    return rows.results.map(taskMemorySearchJobFromRow);
  }

  public async getSource(
    job: TaskMemorySearchJob
  ): Promise<TaskMemoryIndexSource | null> {
    if (job.entityType === "task") {
      const row = await this.database
        .prepare("SELECT id AS task_id, title AS task_title FROM tasks WHERE id = ?")
        .bind(job.entityId)
        .first<TaskSourceRow>();
      return row == null
        ? null
        : { taskId: row.task_id, taskTitle: row.task_title, type: "task_title" };
    }
    if (job.entityType === "session") {
      const row = await this.database
        .prepare(
          `
            SELECT s.id AS session_id, s.display_title AS session_title,
              t.id AS task_id, t.title AS task_title
            FROM sessions AS s
            LEFT JOIN tasks AS t ON t.id = s.task_id
            WHERE s.id = ?
          `
        )
        .bind(job.entityId)
        .first<SessionSourceRow>();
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
    const row = await this.database
      .prepare(
        `
          SELECT m.id AS message_id, m.ordinal AS message_ordinal,
            m.role AS message_role, m.text AS message_text,
            s.id AS session_id, s.display_title AS session_title,
            t.id AS task_id, t.title AS task_title
          FROM session_messages AS m
          JOIN sessions AS s ON s.id = m.session_id
          LEFT JOIN tasks AS t ON t.id = s.task_id
          WHERE m.id = ?
        `
      )
      .bind(job.entityId)
      .first<MessageSourceRow>();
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

  public async persistDocuments(
    job: TaskMemorySearchJob,
    documents: readonly TaskMemoryIndexDocument[]
  ): Promise<boolean> {
    if (documents.length > 0) {
      if (!(await this.hasActiveLease(job))) {
        return false;
      }
    }

    const statements = documents.map((document) =>
      this.database
        .prepare(
          `
            INSERT INTO task_memory_search_documents (
              vector_id, task_id, session_id, message_id, source_type, role,
              ordinal, title, body
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM task_memory_search_jobs
              WHERE job_key = ? AND lease_token = ? AND generation_token = ?
            )
            ON CONFLICT(vector_id) DO UPDATE SET
              task_id = excluded.task_id,
              session_id = excluded.session_id,
              message_id = excluded.message_id,
              source_type = excluded.source_type,
              role = excluded.role,
              ordinal = excluded.ordinal,
              title = excluded.title,
              body = excluded.body
          `
        )
        .bind(
          document.vectorId,
          document.taskId,
          document.sessionId,
          document.messageId,
          document.sourceType,
          document.messageRole,
          document.messageOrdinal,
          document.title,
          document.body,
          job.key,
          job.leaseToken,
          job.generationToken
        )
    );
    if (statements.length > 0) {
      const results = await this.database.batch(statements);
      if (!results.every((result) => result.meta.changes > 0)) {
        return false;
      }
    }

    return this.hasActiveLease(job);
  }

  public async completeJob(
    job: TaskMemorySearchJob,
    nextChunk: number | null
  ): Promise<void> {
    if (nextChunk == null) {
      await this.database
        .prepare(
          "DELETE FROM task_memory_search_jobs WHERE job_key = ? AND lease_token = ? AND generation_token = ?"
        )
        .bind(job.key, job.leaseToken, job.generationToken)
        .run();
      return;
    }
    await this.database
      .prepare(
        `
          UPDATE task_memory_search_jobs
          SET next_chunk = ?, lease_token = NULL, claimed_at = NULL
          WHERE job_key = ? AND lease_token = ? AND generation_token = ?
        `
      )
      .bind(nextChunk, job.key, job.leaseToken, job.generationToken)
      .run();
  }

  public async deleteSource(job: TaskMemorySearchJob): Promise<boolean> {
    if (!(await this.hasActiveLease(job))) {
      return false;
    }
    const predicate = taskMemorySearchSourcePredicate(job);
    const leasePredicate =
      " AND EXISTS (SELECT 1 FROM task_memory_search_jobs WHERE job_key = ? AND lease_token = ? AND generation_token = ?)";
    const rows = await this.database
      .prepare(
        `SELECT vector_id FROM task_memory_search_documents WHERE ${predicate.sql}${leasePredicate}`
      )
      .bind(...predicate.parameters, job.key, job.leaseToken, job.generationToken)
      .all<{ vector_id: string }>();
    const obsoleteVectorIds = rows.results
      .map((row) => row.vector_id)
      .filter((vectorId) => !vectorId.endsWith(`:${job.generationToken}`));
    if (obsoleteVectorIds.length > 0) {
      const maxVectorIdsPerDelete =
        D1_MAX_BIND_PARAMETERS - predicate.parameters.length - 3;
      for (
        let offset = 0;
        offset < obsoleteVectorIds.length;
        offset += maxVectorIdsPerDelete
      ) {
        const batch = obsoleteVectorIds.slice(
          offset,
          offset + maxVectorIdsPerDelete
        );
        const placeholders = batch.map(() => "?").join(", ");
        await this.database
          .prepare(
            `DELETE FROM task_memory_search_documents WHERE ${predicate.sql} AND vector_id IN (${placeholders})${leasePredicate}`
          )
          .bind(
            ...predicate.parameters,
            ...batch,
            job.key,
            job.leaseToken,
            job.generationToken
          )
          .run();
      }
    }
    return true;
  }

  public async failJob(job: TaskMemorySearchJob, retryAt: string): Promise<void> {
    await this.database
      .prepare(
        `
          UPDATE task_memory_search_jobs
          SET available_at = ?, lease_token = NULL, claimed_at = NULL,
            last_error = 'Lexical indexing failed; retry scheduled'
          WHERE job_key = ? AND lease_token = ? AND generation_token = ?
        `
      )
      .bind(retryAt, job.key, job.leaseToken, job.generationToken)
      .run();
  }

  public async lexicalSearch(
    expression: string,
    limit: number,
    filters: TaskMemorySearchFilters = {}
  ): Promise<readonly TaskMemorySearchCandidate[]> {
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
    const result = await this.database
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
      .bind(...parameters)
      .all<CandidateRow>();
    return result.results.map(toCandidate);
  }


  public async getIndexStatus(): Promise<TaskMemorySearchIndexStatus> {
    const row = await this.database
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
      .first<{
        failed_jobs: number;
        indexed_documents: number;
        pending_jobs: number;
      }>();
    return {
      failedJobs: row?.failed_jobs ?? 0,
      indexedDocuments: row?.indexed_documents ?? 0,
      pendingJobs: row?.pending_jobs ?? 0
    };
  }

  private async hasActiveLease(job: TaskMemorySearchJob): Promise<boolean> {
    const row = await this.database
      .prepare(
        "SELECT 1 AS active FROM task_memory_search_jobs WHERE job_key = ? AND lease_token = ? AND generation_token = ?"
      )
      .bind(job.key, job.leaseToken, job.generationToken)
      .first<{ active: number }>();
    return row != null;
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
