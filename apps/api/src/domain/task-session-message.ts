import type { SessionMessage } from "@tasker/core";
import type { TaskSession, TaskSessionId } from "./task-session.js";

export type TaskSessionMessageId = string;

export const MAX_TASK_SESSION_MESSAGES_AROUND = 500;

export type TaskSessionMessageRole = SessionMessage["role"];

export type TaskSessionMessage = {
  readonly contentHash: string;
  readonly createdAt: Date;
  readonly externalId: string;
  readonly id: TaskSessionMessageId;
  readonly occurredAt: Date | null;
  readonly ordinal: number;
  readonly role: TaskSessionMessageRole;
  readonly sessionId: TaskSessionId;
  readonly text: string;
};

export type PreparedTaskSessionMessage = {
  readonly contentHash: string;
  readonly externalId: string;
  readonly occurredAt: string | null;
  readonly ordinal: number;
  readonly role: TaskSessionMessageRole;
  readonly text: string;
};

export type PushTaskSessionMessagesResult = {
  readonly inserted: number;
  readonly skipped: number;
  readonly total: number;
};

export type TaskSessionMessagesHead = {
  readonly count: number;
  readonly lastExternalId: string | null;
  readonly lastOrdinal: number | null;
};

export type ListTaskSessionMessagesOptions = {
  readonly after?: number;
  readonly limit?: number;
};

export type TaskSessionMessagesPage = {
  readonly messages: readonly TaskSessionMessage[];
  readonly nextAfter: number | null;
};

/** A bounded window of original transcript turns, centered on an exact message. */
export type TaskSessionMessagesAround = {
  readonly messages: readonly TaskSessionMessage[];
  readonly session: TaskSession;
};

export type TaskSessionMessagesBounds = {
  readonly count: number;
  readonly firstOrdinal: number | null;
  readonly lastOrdinal: number | null;
};

export type ReadTaskSessionTranscriptOptions = {
  readonly afterOrdinal?: number;
  readonly beforeOrdinal?: number;
  readonly from?: "end" | "start";
  readonly limit: number;
  readonly messageId?: string;
};

/** A navigated slice of original transcript turns with session metadata and pagination bounds. */
export type TaskSessionTranscriptSlice = {
  readonly hasMoreAfter: boolean;
  readonly hasMoreBefore: boolean;
  readonly lastOrdinal: number | null;
  readonly messages: readonly TaskSessionMessage[];
  readonly nextAfterOrdinal: number | null;
  readonly nextBeforeOrdinal: number | null;
  readonly session: TaskSession;
  readonly totalMessages: number;
};
