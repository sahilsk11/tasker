import type { FastifyInstance } from "fastify";
import { parseReadSessionHistoryQuery, parseSearchSessionsQuery } from "../command/session-history.command.js";
import { readSessionHistory, searchSessions, type HistoryTranscripts } from "../service/session-history.js";

export function registerSessionHistoryResolver(server: FastifyInstance, transcripts: HistoryTranscripts): void {
  server.get("/history/providers", async () => ({ providers: await transcripts.listSessionProviders() }));
  server.get("/history/sessions", async (request) =>
    searchSessions(transcripts, parseSearchSessionsQuery(request.query))
  );
  server.get<{ Params: { sessionId: string } }>("/history/sessions/:sessionId", async (request) =>
    readSessionHistory(transcripts, parseReadSessionHistoryQuery(request.params.sessionId, request.query))
  );
}
