import type {
  SessionHistoryProvidersResponse,
  SessionHistorySearchResponse,
  SessionHistoryTranscriptResponse
} from "@tasker/core";
import { apiClient } from "@/lib/api";

/** Arguments of the MCP `search_sessions` tool. */
export type SearchSessionsArgs = {
  readonly query?: string;
  readonly provider?: string;
  readonly limit?: number;
  readonly cursor?: string;
};

/** Arguments of the MCP `read_session_history` tool, minus the session ID. */
export type ReadSessionHistoryArgs = {
  readonly limit?: number;
  readonly cursor?: string;
};

export function searchSessions(args: SearchSessionsArgs): Promise<SessionHistorySearchResponse> {
  return apiClient.get(`/history/sessions${toQueryString(args)}`);
}

export function readSessionHistory(sessionId: string, args: ReadSessionHistoryArgs): Promise<SessionHistoryTranscriptResponse> {
  return apiClient.get(`/history/sessions/${encodeURIComponent(sessionId)}${toQueryString(args)}`);
}

export function listHistoryProviders(): Promise<SessionHistoryProvidersResponse> {
  return apiClient.get("/history/providers");
}

function toQueryString(args: Readonly<Record<string, string | number | undefined>>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) {
      params.set(key, String(value));
    }
  }
  return params.size === 0 ? "" : `?${params.toString()}`;
}
