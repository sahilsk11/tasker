import type {
  TaskMemorySearchIndexStatus,
  TaskMemorySearchSourceType
} from "@tasker/core";

export type {
  TaskMemorySearchIndexStatus,
  TaskMemorySearchResponse,
  TaskMemorySearchResult,
  TaskMemorySearchSourceType
} from "@tasker/core";

export type TaskMemorySearchFilters = {
  readonly sessionId?: string;
  readonly since?: string;
  readonly taskId?: string;
  readonly until?: string;
};

export type TaskMemorySearchInput = TaskMemorySearchFilters & {
  readonly limit: number;
  readonly query: string;
};

export type TaskMemorySearchJob = {
  readonly attempts: number;
  readonly entityId: string;
  readonly entityType: "message" | "session" | "task";
  readonly generationToken: string;
  readonly key: string;
  readonly leaseToken: string;
  readonly nextChunk: number;
  readonly taskId: string | null;
};

export type TaskMemoryIndexSource =
  | {
      readonly sessionId: string;
      readonly sessionTitle: string | null;
      readonly taskId: string | null;
      readonly taskTitle: string | null;
      readonly type: "session_title";
    }
  | {
      readonly messageId: string;
      readonly ordinal: number;
      readonly role: string;
      readonly sessionId: string;
      readonly sessionTitle: string | null;
      readonly taskId: string | null;
      readonly taskTitle: string | null;
      readonly text: string;
      readonly type: "message";
    }
  | {
      readonly taskId: string;
      readonly taskTitle: string;
      readonly type: "task_title";
    };

export type TaskMemoryIndexDocument = {
  readonly body: string;
  readonly messageId: string | null;
  readonly messageOrdinal: number | null;
  readonly messageRole: string | null;
  readonly sessionId: string | null;
  readonly sourceType: TaskMemorySearchSourceType;
  readonly taskId: string | null;
  readonly title: string;
  readonly vectorId: string;
};

export type TaskMemorySearchCandidate = {
  readonly body: string;
  readonly messageId: string | null;
  readonly messageOrdinal: number | null;
  readonly messageRole: string | null;
  readonly occurredAt?: string | null;
  readonly parentTaskId: string | null;
  readonly sessionId: string | null;
  readonly sessionSourceUrl: string | null;
  readonly sessionTitle: string | null;
  readonly sourceType: TaskMemorySearchSourceType;
  readonly taskId: string | null;
  readonly taskTitle: string | null;
  readonly title: string;
  readonly vectorId: string;
};

export type TaskMemoryMaybePromise<T> = T | Promise<T>;

export type TaskMemorySearchRepository = {
  readonly claimJobs: (
    limit: number
  ) => TaskMemoryMaybePromise<readonly TaskMemorySearchJob[]>;
  readonly completeJob: (
    job: TaskMemorySearchJob,
    nextChunk: number | null
  ) => TaskMemoryMaybePromise<void>;
  readonly deleteSource: (job: TaskMemorySearchJob) => TaskMemoryMaybePromise<boolean>;
  readonly failJob: (
    job: TaskMemorySearchJob,
    retryAt: string
  ) => TaskMemoryMaybePromise<void>;
  readonly getIndexStatus: () => TaskMemoryMaybePromise<TaskMemorySearchIndexStatus>;
  readonly getSource: (
    job: TaskMemorySearchJob
  ) => TaskMemoryMaybePromise<TaskMemoryIndexSource | null>;
  readonly lexicalSearch: (
    expression: string,
    limit: number,
    filters?: TaskMemorySearchFilters
  ) => TaskMemoryMaybePromise<readonly TaskMemorySearchCandidate[]>;
  readonly persistDocuments: (
    job: TaskMemorySearchJob,
    documents: readonly TaskMemoryIndexDocument[]
  ) => TaskMemoryMaybePromise<boolean>;
};
