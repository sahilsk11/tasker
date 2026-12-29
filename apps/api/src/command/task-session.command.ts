import { agentPromptProviderValues, defaultAgentPromptProvider } from "@tasker/core";
import { z } from "zod";
import {
  resolveSessionSourceIdentity,
  safeSessionUrl,
  type CreateSessionInput,
  type SessionContext
} from "../domain/task-session.js";
import { taskActionPromptValuesSchema } from "../domain/task-action-prompt-values.js";
import type { ClaimTaskSessionRequestInput } from "../service/task.service.js";

const contextText = z.string().trim().min(1).max(200).nullable().optional();
const workingDirectorySchema = z.string().trim().min(1).max(2048).nullable().optional();
const sessionContextSchema = z.object({
  appName: contextText,
  clientName: contextText,
  displayTitle: contextText,
  machineName: contextText,
  projectName: contextText,
  sourceUrl: z.string().trim().max(2048).refine((value) => safeSessionUrl(value) !== null, {
    message: "Expected an HTTP, HTTPS, T3 or Codex session link"
  }).nullable().optional(),
  workingDirectory: workingDirectorySchema
});

const providerScopeSchema = z.string().trim().min(1).max(200).nullable().optional();

const createSessionSchema = sessionContextSchema.extend({
  actionId: z.string().min(1).nullable().optional(),
  claimed: z.boolean().default(true),
  metadata: z.record(z.unknown()).nullable().optional(),
  provider: z.string().min(1),
  providerId: z.string().min(1).nullable().optional(),
  providerScope: providerScopeSchema,
  taskId: z.string().min(1).nullable().optional(),
  transcriptPath: z.string().min(1).nullable().optional()
}).superRefine((value, context) => {
  if (value.taskId == null && value.actionId != null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "actionId requires taskId",
      path: ["taskId"]
    });
  }
  if (value.taskId == null && !value.claimed) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "claimed: false requires taskId",
      path: ["taskId"]
    });
  }
  const identity = resolveSessionSourceIdentity(value);
  if (!identity.ok) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: identity.message,
      path: ["sourceUrl"]
    });
  } else if (identity.providerScope !== null && identity.providerId === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "providerScope requires providerId",
      path: ["providerId"]
    });
  }
});

const claimSessionSchema = sessionContextSchema.extend({
  metadata: z.record(z.unknown()).nullable().optional(),
  provider: z.string().min(1).nullable().optional(),
  providerId: z.string().min(1).nullable().optional(),
  providerScope: providerScopeSchema,
  transcriptPath: z.string().min(1).nullable().optional()
}).passthrough();

export function parseSessionContext(body: unknown): SessionContext {
  const parsed = sessionContextSchema.strict().parse(body);
  return {
    ...(parsed.appName !== undefined ? { appName: parsed.appName } : {}),
    ...(parsed.clientName !== undefined ? { clientName: parsed.clientName } : {}),
    ...(parsed.displayTitle !== undefined ? { displayTitle: parsed.displayTitle } : {}),
    ...(parsed.machineName !== undefined ? { machineName: parsed.machineName } : {}),
    ...(parsed.projectName !== undefined ? { projectName: parsed.projectName } : {}),
    ...(parsed.sourceUrl !== undefined ? { sourceUrl: parsed.sourceUrl } : {}),
    ...(parsed.workingDirectory !== undefined ? { workingDirectory: parsed.workingDirectory } : {})
  };
}

export function parseCreateSessionInput(body: unknown): CreateSessionInput {
  const parsed = createSessionSchema.parse(body);
  const identity = resolveSessionSourceIdentity(parsed);
  return {
    ...parseSessionContext(sessionContextSchema.parse(parsed)),
    ...(parsed.actionId !== undefined ? { actionId: parsed.actionId } : {}),
    ...(parsed.claimed ? {} : { claimedAt: null }),
    ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
    provider: parsed.provider,
    ...(identity.ok && identity.providerId !== null ? { providerId: identity.providerId } : {}),
    ...(identity.ok && identity.providerScope !== null
      ? { providerScope: identity.providerScope }
      : {}),
    ...(parsed.taskId != null ? { taskId: parsed.taskId } : {}),
    ...(parsed.transcriptPath !== undefined
      ? { transcriptPath: parsed.transcriptPath }
      : {})
  };
}

export function parseClaimSessionInput(body: unknown): ClaimTaskSessionRequestInput {
  return claimSessionSchema.parse(body) as ClaimTaskSessionRequestInput;
}

export type LookupSessionsByProviderInput = {
  readonly provider: string;
  readonly providerId: string;
  readonly providerScope?: string;
};

const lookupSessionsQuerySchema = z.object({
  provider: z.string().trim().min(1),
  providerId: z.string().trim().min(1),
  providerScope: z.string().trim().min(1).optional()
});

export function parseLookupSessionsQuery(query: unknown): LookupSessionsByProviderInput {
  const parsed = lookupSessionsQuerySchema.parse(query ?? {});
  return {
    provider: parsed.provider,
    providerId: parsed.providerId,
    ...(parsed.providerScope !== undefined ? { providerScope: parsed.providerScope } : {})
  };
}

export const renderSessionPromptSchema = z.object({
  provider: z.enum(agentPromptProviderValues).default(defaultAgentPromptProvider),
  promptOptions: taskActionPromptValuesSchema.optional()
});
