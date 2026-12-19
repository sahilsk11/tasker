import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { Database, TaskSessionRow } from "../db/schema.js";
import type {
  ClaimTaskSessionInput,
  CreateSessionInput,
  ListRecentTaskSessionsOptions,
  RecentTaskSession,
  RecentTaskSessionsPage,
  SessionContext,
  SessionProvider,
  TaskSession
} from "../domain/task-session.js";
import { safeSessionUrl } from "../domain/task-session.js";
import type { TaskId } from "../domain/task.js";

function nullableIsoDate(value: Date | null): string | null {
  return value == null ? null : value.toISOString();
}

function serializeMetadata(value: Record<string, unknown> | null | undefined): string | null {
  return value == null ? null : JSON.stringify(value);
}

export type TaskSessionRepository = {
  readonly updateContext: (taskId: TaskId, sessionId: string, input: SessionContext) => Promise<TaskSession | null>;
  readonly claim: (
    sessionId: string,
    input: ClaimTaskSessionInput
  ) => Promise<TaskSession | null>;
  readonly adoptProviderScope: (
    sessionId: string,
    providerScope: string
  ) => Promise<TaskSession | null>;
  readonly create: (input: CreateSessionInput) => Promise<TaskSession>;
  /** Inserts unless the (provider, providerScope, providerId) identity is already registered. */
  readonly createIfIdentityFree: (input: CreateSessionInput) => Promise<TaskSession | null>;
  readonly findById: (sessionId: string) => Promise<TaskSession | null>;
  readonly findByIdentity: (
    provider: SessionProvider,
    providerScope: string,
    providerId: string
  ) => Promise<TaskSession | null>;
  /** `providerScope`: undefined matches any scope, null only unscoped rows. */
  readonly listByIdentity: (
    provider: SessionProvider,
    providerId: string,
    providerScope?: string | null
  ) => Promise<readonly TaskSession[]>;
  readonly linkToTask: (sessionId: string, taskId: TaskId) => Promise<TaskSession | null>;
  readonly listByProviderAndProviderId: (
    provider: SessionProvider,
    providerId: string,
    providerScope?: string
  ) => Promise<readonly TaskSession[]>;
  readonly updateContextById: (sessionId: string, input: SessionContext) => Promise<TaskSession | null>;
  readonly listByTaskId: (taskId: TaskId) => Promise<readonly TaskSession[]>;
  readonly listRecent: (options?: ListRecentTaskSessionsOptions) => Promise<RecentTaskSessionsPage>;
};

export class SqliteTaskSessionRepository implements TaskSessionRepository {
  public constructor(private readonly db: Kysely<Database>) {}

  public async claim(
    sessionId: string,
    input: ClaimTaskSessionInput
  ): Promise<TaskSession | null> {
    const values: Partial<{
      app_name: string | null;
      client_name: string | null;
      display_title: string | null;
      machine_name: string | null;
      source_url: string | null;
      claimed_at: string;
      metadata_json: string | null;
      provider: string;
      provider_id: string | null;
      provider_scope: string | null;
      transcript_path: string | null;
    }> = {
      ...contextValues(input),
      claimed_at: new Date().toISOString()
    };

    if (input.metadata !== undefined) {
      values.metadata_json = serializeMetadata(input.metadata);
      const url = safeSessionUrl(input.metadata?.["url"]);
      if (input.sourceUrl === undefined && url != null) {
        values.source_url = url;
      }
    }
    if (input.provider != null) {
      values.provider = input.provider;
    }
    if (input.providerId !== undefined) {
      values.provider_id = input.providerId;
    }
    if (input.providerScope !== undefined) {
      values.provider_scope = input.providerScope;
    }
    if (input.transcriptPath !== undefined) {
      values.transcript_path = input.transcriptPath;
    }

    const row = await this.db
      .updateTable("sessions")
      .set(values)
      .where("id", "=", sessionId)
      .where("claimed_at", "is", null)
      .returningAll()
      .executeTakeFirst();

    return row == null ? null : toTaskSession(row);
  }

  public async create(input: CreateSessionInput): Promise<TaskSession> {
    const row = await this.db
      .insertInto("sessions")
      .values(toInsertRow(input))
      .returningAll()
      .executeTakeFirstOrThrow();

    return toTaskSession(row);
  }

  public async createIfIdentityFree(input: CreateSessionInput): Promise<TaskSession | null> {
    const row = await this.db
      .insertInto("sessions")
      .values(toInsertRow(input))
      .onConflict((conflict) =>
        conflict
          .columns(["provider", "provider_scope", "provider_id"])
          .where("provider_scope", "is not", null)
          .where("provider_id", "is not", null)
          .doNothing()
      )
      .returningAll()
      .executeTakeFirst();

    return row == null ? null : toTaskSession(row);
  }

  public async adoptProviderScope(
    sessionId: string,
    providerScope: string
  ): Promise<TaskSession | null> {
    const row = await this.db
      .updateTable("sessions")
      .set({ provider_scope: providerScope })
      .where("id", "=", sessionId)
      .where("provider_scope", "is", null)
      .returningAll()
      .executeTakeFirst();
    return row == null ? null : toTaskSession(row);
  }

  public async linkToTask(sessionId: string, taskId: TaskId): Promise<TaskSession | null> {
    const row = await this.db
      .updateTable("sessions")
      .set({ task_id: taskId })
      .where("id", "=", sessionId)
      .where("task_id", "is", null)
      .returningAll()
      .executeTakeFirst();
    return row == null ? null : toTaskSession(row);
  }

  public async findByIdentity(
    provider: SessionProvider,
    providerScope: string,
    providerId: string
  ): Promise<TaskSession | null> {
    const row = await this.db
      .selectFrom("sessions")
      .selectAll()
      .where("provider", "=", provider)
      .where("provider_scope", "=", providerScope)
      .where("provider_id", "=", providerId)
      .executeTakeFirst();
    return row == null ? null : toTaskSession(row);
  }

  public async listByIdentity(
    provider: SessionProvider,
    providerId: string,
    providerScope?: string | null
  ): Promise<readonly TaskSession[]> {
    let query = this.db
      .selectFrom("sessions")
      .selectAll()
      .where("provider", "=", provider)
      .where("provider_id", "=", providerId);
    if (providerScope === null) {
      query = query.where("provider_scope", "is", null);
    } else if (providerScope !== undefined) {
      query = query.where("provider_scope", "=", providerScope);
    }
    const rows = await query.orderBy("created_at", "asc").orderBy("id", "asc").execute();
    return rows.map(toTaskSession);
  }

  public async updateContextById(
    sessionId: string,
    input: SessionContext
  ): Promise<TaskSession | null> {
    const values = contextValues(input);
    if (Object.keys(values).length === 0) {
      return this.findById(sessionId);
    }
    const row = await this.db
      .updateTable("sessions")
      .set(values)
      .where("id", "=", sessionId)
      .returningAll()
      .executeTakeFirst();
    return row == null ? null : toTaskSession(row);
  }

  public async updateContext(taskId: TaskId, sessionId: string, input: SessionContext): Promise<TaskSession | null> {
    const values = contextValues(input);
    if (Object.keys(values).length === 0) {
      const session = await this.findById(sessionId);
      return session?.taskId === taskId ? session : null;
    }

    const row = await this.db
      .updateTable("sessions")
      .set(values)
      .where("task_id", "=", taskId)
      .where("id", "=", sessionId)
      .returningAll()
      .executeTakeFirst();
    return row == null ? null : toTaskSession(row);
  }

  public async findById(sessionId: string): Promise<TaskSession | null> {
    const row = await this.db
      .selectFrom("sessions")
      .selectAll()
      .where("id", "=", sessionId)
      .executeTakeFirst();

    return row == null ? null : toTaskSession(row);
  }

  public async listByProviderAndProviderId(
    provider: SessionProvider,
    providerId: string,
    providerScope?: string
  ): Promise<readonly TaskSession[]> {
    let query = this.db
      .selectFrom("sessions")
      .selectAll()
      .where("provider", "=", provider)
      .where("provider_id", "=", providerId)
      .where("claimed_at", "is not", null);
    if (providerScope !== undefined) {
      query = query.where("provider_scope", "=", providerScope);
    }
    const rows = await query.orderBy("created_at", "asc").orderBy("id", "asc").execute();

    return rows.map(toTaskSession);
  }

  public async listByTaskId(taskId: TaskId): Promise<readonly TaskSession[]> {
    const rows = await this.db
      .selectFrom("sessions")
      .selectAll()
      .where("task_id", "=", taskId)
      .where("claimed_at", "is not", null)
      .orderBy("created_at", "asc")
      .execute();

    return rows.map(toTaskSession);
  }

  public async listRecent(
    options: ListRecentTaskSessionsOptions = {}
  ): Promise<RecentTaskSessionsPage> {
    const limit = options.limit ?? 10;
    const predicates = [sql`s.claimed_at IS NOT NULL`];
    if (options.taskId !== undefined) {
      predicates.push(sql`s.task_id = ${options.taskId}`);
    }
    if (options.since !== undefined) {
      predicates.push(sql`COALESCE(m.last_message_at, s.created_at) >= ${options.since}`);
    }
    if (options.before !== undefined) {
      predicates.push(options.beforeId === undefined
        ? sql`COALESCE(m.last_message_at, s.created_at) < ${options.before}`
        : sql`(COALESCE(m.last_message_at, s.created_at) < ${options.before} OR (COALESCE(m.last_message_at, s.created_at) = ${options.before} AND s.id < ${options.beforeId}))`);
    }

    const result = await sql<RecentSessionRow>`
      SELECT
        s.id,
        s.display_title,
        s.source_url,
        s.provider,
        s.provider_id,
        s.provider_scope,
        s.machine_name,
        s.task_id,
        t.title AS task_title,
        s.created_at,
        COALESCE(m.message_count, 0) AS message_count,
        m.last_ordinal,
        COALESCE(m.last_message_at, s.created_at) AS last_activity_at
      FROM sessions AS s
      LEFT JOIN tasks AS t ON t.id = s.task_id
      LEFT JOIN (
        SELECT
          session_id,
          COUNT(*) AS message_count,
          MAX(ordinal) AS last_ordinal,
          MAX(COALESCE(occurred_at, created_at)) AS last_message_at
        FROM session_messages
        GROUP BY session_id
      ) AS m ON m.session_id = s.id
      WHERE ${sql.join(predicates, sql` AND `)}
      ORDER BY last_activity_at DESC, s.id DESC
      LIMIT ${limit + 1}
    `.execute(this.db);

    const hasMore = result.rows.length > limit;
    const pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;
    const sessions = pageRows.map(toRecentTaskSession);
    const lastSession = sessions.at(-1);

    return {
      nextBefore: hasMore && lastSession != null ? lastSession.lastActivityAt.toISOString() : null,
      sessions
    };
  }
}

type RecentSessionRow = {
  readonly created_at: string;
  readonly display_title: string | null;
  readonly id: string;
  readonly last_activity_at: string;
  readonly last_ordinal: number | string | null;
  readonly message_count: number | string;
  readonly provider: string;
  readonly provider_id: string | null;
  readonly provider_scope: string | null;
  readonly machine_name: string | null;
  readonly source_url: string | null;
  readonly task_id: string | null;
  readonly task_title: string | null;
};

function toRecentTaskSession(row: RecentSessionRow): RecentTaskSession {
  return {
    createdAt: new Date(row.created_at),
    displayTitle: row.display_title,
    id: row.id,
    lastActivityAt: new Date(row.last_activity_at),
    lastOrdinal: row.last_ordinal == null ? null : Number(row.last_ordinal),
    messageCount: Number(row.message_count),
    provider: row.provider,
    providerId: row.provider_id,
    providerScope: row.provider_scope,
    machineName: row.machine_name,
    sourceUrl: safeSessionUrl(row.source_url),
    taskId: row.task_id,
    taskTitle: row.task_title
  };
}

function toInsertRow(input: CreateSessionInput) {
  const now = new Date();
  const claimedAt = input.claimedAt === undefined ? now : input.claimedAt;
  return {
    action_id: input.actionId ?? null,
    app_name: input.appName ?? null,
    claimed_at: nullableIsoDate(claimedAt),
    client_name: input.clientName ?? null,
    created_at: now.toISOString(),
    display_title: input.displayTitle ?? null,
    id: randomUUID(),
    machine_name: input.machineName ?? null,
    metadata_json: serializeMetadata(input.metadata),
    provider: input.provider,
    provider_id: input.providerId ?? null,
    provider_scope: input.providerScope ?? null,
    source_url: input.sourceUrl === undefined ? safeSessionUrl(input.metadata?.["url"]) : input.sourceUrl,
    task_id: input.taskId ?? null,
    transcript_path: input.transcriptPath ?? null
  };
}

/** True for SQLite/D1 unique-index violations, such as a duplicate session identity. */
export function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/iu.test(error.message);
}

function contextValues(input: SessionContext) {
  return {
    ...(input.appName !== undefined ? { app_name: input.appName } : {}),
    ...(input.clientName !== undefined ? { client_name: input.clientName } : {}),
    ...(input.displayTitle !== undefined ? { display_title: input.displayTitle } : {}),
    ...(input.machineName !== undefined ? { machine_name: input.machineName } : {}),
    ...(input.sourceUrl !== undefined ? { source_url: input.sourceUrl } : {})
  };
}

function toTaskSession(row: TaskSessionRow): TaskSession {
  const metadata = parseMetadata(row.metadata_json);
  return {
    actionId: row.action_id,
    claimedAt: row.claimed_at == null ? null : new Date(row.claimed_at),
    createdAt: new Date(row.created_at),
    appName: row.app_name,
    clientName: row.client_name,
    displayTitle: row.display_title,
    machineName: row.machine_name,
    id: row.id,
    metadata,
    sourceUrl: safeSessionUrl(row.source_url),
    provider: row.provider,
    providerId: row.provider_id,
    providerScope: row.provider_scope,
    taskId: row.task_id,
    transcriptPath: row.transcript_path
  };
}

function parseMetadata(value: string | null): Record<string, unknown> | null {
  if (value == null) {
    return null;
  }

  const parsed = JSON.parse(value) as unknown;
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  return parsed as Record<string, unknown>;
}
