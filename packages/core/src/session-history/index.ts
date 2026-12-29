/**
 * Saved conversation history. The MCP tools and the web search page both return
 * exactly these shapes.
 */

export const SESSION_HISTORY_MAX_RESULTS = 20;
export const SESSION_HISTORY_DEFAULT_RESULTS = 10;
export const SESSION_HISTORY_MAX_MESSAGES = 25;
export const SESSION_HISTORY_MAX_QUERY_LENGTH = 240;

export type SessionHistoryMatch = {
  readonly kind: "recent" | "exact_id" | "id_fragment" | "title" | "message";
  readonly snippet?: string;
};

export type SessionHistorySummary = {
  readonly sessionId: string;
  readonly title: string | null;
  readonly provider: string;
  readonly providerId: string | null;
  readonly providerScope: string | null;
  readonly machineName: string | null;
  readonly projectName: string | null;
  readonly workingDirectory: string | null;
  readonly sourceUrl: string | null;
  readonly messageCount: number;
  /** ISO 8601. */
  readonly lastActivityAt: string;
  readonly match: SessionHistoryMatch;
};

export type SessionHistorySearchResponse = {
  readonly nextCursor: string | null;
  readonly sessions: readonly SessionHistorySummary[];
  /** Present only when a provider filter returned nothing. */
  readonly availableProviders?: readonly string[];
};

export type SessionHistoryMessage = {
  readonly ordinal: number;
  readonly role: string;
  readonly text: string;
  /** True when this is one part of a message split across pages. */
  readonly continued: boolean;
};

export type SessionHistoryTranscriptResponse = {
  readonly sessionId: string;
  readonly title: string | null;
  readonly projectName: string | null;
  readonly workingDirectory: string | null;
  readonly sourceUrl: string | null;
  readonly messages: readonly SessionHistoryMessage[];
  readonly nextCursor: string | null;
};

export type SessionHistoryProvidersResponse = {
  readonly providers: readonly string[];
};
