import {
  SESSION_HISTORY_DEFAULT_RESULTS,
  SESSION_HISTORY_MAX_MESSAGES,
  SESSION_HISTORY_MAX_QUERY_LENGTH,
  SESSION_HISTORY_MAX_RESULTS
} from "@tasker/core";
import { z } from "zod/v4";
import { BadRequestError } from "../service/errors.js";

const cursor = z.string().min(1).max(512).optional();

/** Argument shapes shared by the MCP tools and the HTTP routes. */
export const searchSessionsShape = {
  query: z.string().min(1).max(SESSION_HISTORY_MAX_QUERY_LENGTH).optional(),
  provider: z.string().trim().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(SESSION_HISTORY_MAX_RESULTS).default(SESSION_HISTORY_DEFAULT_RESULTS),
  cursor
};
export const readSessionHistoryShape = {
  sessionId: z.string().min(1),
  limit: z.number().int().min(1).max(SESSION_HISTORY_MAX_MESSAGES).default(SESSION_HISTORY_MAX_MESSAGES),
  cursor
};

const searchSessionsSchema = z.object(searchSessionsShape);
const readSessionHistorySchema = z.object(readSessionHistoryShape);

export type SearchSessionsInput = z.infer<typeof searchSessionsSchema>;
export type ReadSessionHistoryInput = z.infer<typeof readSessionHistorySchema>;

export function parseSearchSessionsQuery(query: unknown): SearchSessionsInput {
  return parseQuery(searchSessionsSchema, query);
}

export function parseReadSessionHistoryQuery(sessionId: string, query: unknown): ReadSessionHistoryInput {
  return parseQuery(readSessionHistorySchema, { ...(query as object), sessionId });
}

/** Query strings carry numbers as text; everything else is validated as sent. */
function parseQuery<T>(schema: z.ZodType<T>, query: unknown): T {
  const values = Object.fromEntries(Object.entries(query as Record<string, unknown>).filter(([, value]) => value !== undefined));
  const parsed = schema.safeParse(typeof values["limit"] === "string" ? { ...values, limit: Number(values["limit"]) } : values);
  if (!parsed.success) {
    throw new BadRequestError(`Invalid request: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  }
  return parsed.data;
}
