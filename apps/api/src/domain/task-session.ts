import type { TaskId } from "./task.js";

export type TaskSessionId = string;

export type SessionProvider = string;

export type TaskSessionMetadata = Record<string, unknown>;

export type SessionContext = {
  readonly appName?: string | null;
  readonly clientName?: string | null;
  readonly displayTitle?: string | null;
  readonly machineName?: string | null;
  readonly projectName?: string | null;
  readonly sourceUrl?: string | null;
  readonly workingDirectory?: string | null;
};

export type TaskSession = Required<SessionContext> & {
  readonly actionId: string | null;
  readonly claimedAt: Date | null;
  readonly createdAt: Date;
  readonly id: TaskSessionId;
  readonly metadata: TaskSessionMetadata | null;
  readonly provider: SessionProvider;
  readonly providerId: string | null;
  readonly providerScope: string | null;
  readonly taskId: TaskId | null;
  readonly transcriptPath: string | null;
};

export type CreateSessionInput = SessionContext & {
  readonly actionId?: string | null;
  readonly claimedAt?: Date | null;
  readonly metadata?: TaskSessionMetadata | null;
  readonly provider: SessionProvider;
  readonly providerId?: string | null;
  readonly providerScope?: string | null;
  readonly taskId?: TaskId | null;
  readonly transcriptPath?: string | null;
};

export type ClaimTaskSessionInput = SessionContext & {
  readonly metadata?: TaskSessionMetadata | null;
  readonly provider?: SessionProvider | null;
  readonly providerId?: string | null;
  readonly providerScope?: string | null;
  readonly transcriptPath?: string | null;
};

export type ListRecentTaskSessionsOptions = {
  readonly beforeId?: string;
  readonly before?: string;
  readonly limit?: number;
  readonly provider?: SessionProvider;
  readonly since?: string;
  readonly taskId?: TaskId;
};

export type RecentTaskSession = {
  readonly createdAt: Date;
  readonly displayTitle: string | null;
  readonly id: TaskSessionId;
  readonly lastActivityAt: Date;
  readonly lastOrdinal: number | null;
  readonly messageCount: number;
  readonly provider: SessionProvider;
  readonly providerId: string | null;
  readonly providerScope: string | null;
  readonly machineName: string | null;
  readonly projectName: string | null;
  readonly sourceUrl: string | null;
  readonly taskId: TaskId | null;
  readonly taskTitle: string | null;
  readonly workingDirectory: string | null;
};

export type RecentTaskSessionsPage = {
  readonly nextBefore: string | null;
  readonly sessions: readonly RecentTaskSession[];
};

export type HistorySessionMatchKind = "exact_id" | "id_fragment" | "title" | "message";
export type HistorySessionSearchAfter = {
  readonly rank: number;
  readonly lastActivityAt: string;
  readonly sessionId: string;
};
export type SearchHistorySessionsOptions = {
  readonly after?: HistorySessionSearchAfter;
  readonly limit: number;
  readonly provider?: SessionProvider;
};
export type HistorySessionSearchResult = RecentTaskSession & {
  readonly match: { readonly kind: HistorySessionMatchKind; readonly snippet?: string };
};
export type HistorySessionSearchPage = {
  readonly results: readonly HistorySessionSearchResult[];
  readonly hasMore: boolean;
};

export const t3SessionProvider: SessionProvider = "t3";

export type SessionSourceIdentity = {
  readonly providerId: string | null;
  readonly providerScope: string | null;
};

export type ResolvedSessionSourceIdentity =
  | ({ readonly ok: true } & SessionSourceIdentity)
  | { readonly message: string; readonly ok: false };

/** Reads `t3-thread://v2/<environmentId>/<threadId>` into its source identity. */
export function parseT3ThreadLink(value: string | null | undefined): {
  readonly environmentId: string;
  readonly threadId: string;
} | null {
  const url = value == null ? null : URL.parse(value);
  if (url?.protocol !== "t3-thread:" || url.host !== "v2") {
    return null;
  }
  const [environmentId, threadId, ...rest] = url.pathname.slice(1).split("/");
  if (!environmentId || !threadId || rest.length > 0) {
    return null;
  }
  // T3 writes the ID verbatim in a v2 link, including percent escapes
  // that are part of the ID for delegated threads.
  return { environmentId, threadId };
}

/**
 * Combines explicit source identity with a T3 deep link. The link supplies
 * whichever part is missing and must agree with the parts that are present.
 */
export function resolveSessionSourceIdentity(input: {
  readonly provider: SessionProvider;
  readonly providerId?: string | null | undefined;
  readonly providerScope?: string | null | undefined;
  readonly sourceUrl?: string | null | undefined;
}): ResolvedSessionSourceIdentity {
  const providerId = input.providerId ?? null;
  const providerScope = input.providerScope ?? null;
  const link = input.provider === t3SessionProvider ? parseT3ThreadLink(input.sourceUrl) : null;
  if (link == null) {
    return { ok: true, providerId, providerScope };
  }
  if (providerScope !== null && providerScope !== link.environmentId) {
    return { ok: false, message: "providerScope does not match the T3 sourceUrl environment" };
  }
  if (providerId !== null && providerId !== link.threadId) {
    return { ok: false, message: "providerId does not match the T3 sourceUrl thread" };
  }
  return { ok: true, providerId: link.threadId, providerScope: link.environmentId };
}

export function safeSessionUrl(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const url = URL.parse(value);
  if (url == null || url.username.length > 0 || url.password.length > 0) {
    return null;
  }
  if (url.protocol === "https:" || url.protocol === "http:") {
    return url.href;
  }
  if (url.protocol === "t3-thread:" && url.host === "v2" && url.search === "" && url.hash === "" &&
      /^\/[a-z\d-]+\/[a-z\d:%._-]+$/iu.test(url.pathname)) {
    return url.href;
  }
  if (url.protocol === "codex:" && url.host === "threads" && url.search === "" && url.hash === "" &&
      /^\/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(url.pathname)) {
    return url.href;
  }
  return null;
}
