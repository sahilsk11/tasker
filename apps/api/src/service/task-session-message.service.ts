import type { PushSessionMessagesRequest } from "@tasker/core";
import { createHash } from "node:crypto";
import { MAX_TASK_SESSION_MESSAGES_AROUND } from "../domain/task-session-message.js";
import type {
  ListTaskSessionMessagesOptions,
  PreparedTaskSessionMessage,
  PushTaskSessionMessagesResult,
  ReadTaskSessionTranscriptOptions,
  TaskSessionMessagesAround,
  TaskSessionMessagesHead,
  TaskSessionMessagesPage,
  TaskSessionTranscriptSlice
} from "../domain/task-session-message.js";
import type {
  ListRecentTaskSessionsOptions,
  RecentTaskSessionsPage,
  SearchHistorySessionsOptions,
  TaskSessionId
} from "../domain/task-session.js";
import type { TaskSessionMessageRepository } from "../repository/task-session-message.repository.js";
import type { TaskSessionRepository } from "../repository/task-session.repository.js";
import { NotFoundError, SessionMessageConflictError } from "./errors.js";

export class TaskSessionMessageService {
  public constructor(
    private readonly sessions: TaskSessionRepository,
    private readonly messages: TaskSessionMessageRepository
  ) {}

  public async pushMessages(
    sessionId: TaskSessionId,
    input: PushSessionMessagesRequest
  ): Promise<PushTaskSessionMessagesResult> {
    await this.requireSession(sessionId);

    const dedupedByExternalId = new Map<string, PreparedTaskSessionMessage>();
    const inBatchConflictIds = new Set<string>();
    let inBatchSkipped = 0;

    for (const message of input.messages) {
      const contentHash = hashMessageText(message.text);
      const existing = dedupedByExternalId.get(message.externalId);
      if (existing !== undefined) {
        if (existing.contentHash !== contentHash) {
          inBatchConflictIds.add(message.externalId);
        } else {
          inBatchSkipped += 1;
        }
        continue;
      }

      dedupedByExternalId.set(message.externalId, {
        contentHash,
        externalId: message.externalId,
        occurredAt:
          message.occurredAt == null
            ? null
            : new Date(message.occurredAt).toISOString(),
        ordinal: message.ordinal,
        role: message.role,
        text: message.text
      });
    }

    const result = await this.messages.appendBatch(
      sessionId,
      [...dedupedByExternalId.values()],
      {
        inBatchConflictIds: [...inBatchConflictIds],
        inBatchSkipped
      }
    );

    if (result.kind === "conflict") {
      throw new SessionMessageConflictError(
        sessionId,
        result.conflictingExternalIds
      );
    }

    return {
      inserted: result.inserted,
      skipped: result.skipped,
      total: result.total
    };
  }

  public async getHead(
    sessionId: TaskSessionId
  ): Promise<TaskSessionMessagesHead> {
    await this.requireSession(sessionId);
    return this.messages.getHead(sessionId);
  }

  public async listMessages(
    sessionId: TaskSessionId,
    options: ListTaskSessionMessagesOptions = {}
  ): Promise<TaskSessionMessagesPage> {
    await this.requireSession(sessionId);
    return this.messages.listBySessionId(sessionId, options);
  }

  public async readAround(
    sessionId: TaskSessionId,
    messageId: string,
    limit: number
  ): Promise<TaskSessionMessagesAround> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TASK_SESSION_MESSAGES_AROUND) {
      throw new RangeError(
        `Transcript window limit must be an integer between 1 and ${String(MAX_TASK_SESSION_MESSAGES_AROUND)}`
      );
    }

    const session = await this.sessions.findById(sessionId);
    if (session == null) {
      throw new NotFoundError(`Task session ${sessionId} not found`);
    }

    const messages = await this.messages.readAround(sessionId, messageId, limit);
    if (messages.length === 0) {
      throw new NotFoundError(
        `Task session message ${messageId} not found in session ${sessionId}`
      );
    }

    return { messages, session };
  }

  public async listSessionProviders(): Promise<readonly string[]> {
    return this.sessions.listProviders();
  }

  public async listRecentSessions(
    options: ListRecentTaskSessionsOptions = {}
  ): Promise<RecentTaskSessionsPage> {
    return this.sessions.listRecent(options);
  }

  public async searchHistorySessions(
    terms: readonly string[],
    options: SearchHistorySessionsOptions
  ) {
    return this.sessions.searchHistory(terms, options);
  }

  public async readTranscript(
    sessionId: TaskSessionId,
    options: ReadTaskSessionTranscriptOptions
  ): Promise<TaskSessionTranscriptSlice> {
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > MAX_TASK_SESSION_MESSAGES_AROUND
    ) {
      throw new RangeError(
        `Transcript window limit must be an integer between 1 and ${String(MAX_TASK_SESSION_MESSAGES_AROUND)}`
      );
    }

    const session = await this.sessions.findById(sessionId);
    if (session == null) {
      throw new NotFoundError(`Task session ${sessionId} not found`);
    }

    const [bounds, messages] = await Promise.all([
      this.messages.getBounds(sessionId),
      this.loadTranscriptMessages(sessionId, options)
    ]);

    if (options.messageId != null && messages.length === 0) {
      throw new NotFoundError(
        `Task session message ${options.messageId} not found in session ${sessionId}`
      );
    }

    const first = messages.at(0);
    const last = messages.at(-1);
    if (first == null || last == null) {
      return {
        hasMoreAfter: false,
        hasMoreBefore: false,
        lastOrdinal: bounds.lastOrdinal,
        messages,
        nextAfterOrdinal: null,
        nextBeforeOrdinal: null,
        session,
        totalMessages: bounds.count
      };
    }

    const hasMoreBefore = bounds.firstOrdinal != null && first.ordinal > bounds.firstOrdinal;
    const hasMoreAfter = bounds.lastOrdinal != null && last.ordinal < bounds.lastOrdinal;

    return {
      hasMoreAfter,
      hasMoreBefore,
      lastOrdinal: bounds.lastOrdinal,
      messages,
      nextAfterOrdinal: hasMoreAfter ? last.ordinal : null,
      nextBeforeOrdinal: hasMoreBefore ? first.ordinal : null,
      session,
      totalMessages: bounds.count
    };
  }

  private async loadTranscriptMessages(
    sessionId: TaskSessionId,
    options: ReadTaskSessionTranscriptOptions
  ) {
    if (options.messageId != null) {
      return this.messages.readAround(sessionId, options.messageId, options.limit);
    }
    if (options.afterOrdinal !== undefined) {
      const page = await this.messages.listBySessionId(sessionId, {
        after: options.afterOrdinal,
        limit: options.limit
      });
      return page.messages;
    }
    if (options.beforeOrdinal !== undefined) {
      return this.messages.listBeforeOrdinal(sessionId, options.beforeOrdinal, options.limit);
    }
    if (options.from === "start") {
      const page = await this.messages.listBySessionId(sessionId, { limit: options.limit });
      return page.messages;
    }
    return this.messages.listLatest(sessionId, options.limit);
  }

  private async requireSession(sessionId: TaskSessionId): Promise<void> {
    const session = await this.sessions.findById(sessionId);
    if (session == null) {
      throw new NotFoundError(`Task session ${sessionId} not found`);
    }
  }
}

export function hashMessageText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
