import type { CreateSessionInput, SessionContext, TaskSession } from "../domain/task-session.js";
import { parseT3ThreadLink, t3SessionProvider } from "../domain/task-session.js";
import { isUniqueConstraintError, type TaskSessionRepository } from "../repository/task-session.repository.js";
import { BadRequestError, ConflictError } from "./errors.js";

const maxRegistrationAttempts = 3;

/**
 * Registers a session. Scoped source identities are unique. For unscoped T3
 * requests, look for a single existing row with that thread ID.
 */
export async function registerSession(
  sessions: TaskSessionRepository,
  input: CreateSessionInput
): Promise<TaskSession> {
  if (input.taskId == null && (input.actionId != null || input.claimedAt === null)) {
    throw new BadRequestError("actionId and unclaimed sessions require taskId");
  }

  // Action launches and unclaimed placeholders are always new task-bound rows.
  const launchesAction = input.actionId != null || input.claimedAt === null;
  if (launchesAction || !isIdempotentSource(input)) {
    return createWithIdentityGuard(sessions, input);
  }
  if (input.providerScope == null) {
    return registerUnscopedSource(sessions, input);
  }
  return registerScopedSource(sessions, input, input.providerScope);
}

function isIdempotentSource(input: CreateSessionInput): boolean {
  return input.providerId != null && (input.providerScope != null || input.provider === "t3");
}

async function createWithIdentityGuard(
  sessions: TaskSessionRepository,
  input: CreateSessionInput
): Promise<TaskSession> {
  try {
    return await sessions.create(input);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ConflictError(
        `Session ${input.provider}/${input.providerScope ?? ""}/${input.providerId ?? ""} is already registered`
      );
    }
    throw error;
  }
}

async function registerScopedSource(
  sessions: TaskSessionRepository,
  input: CreateSessionInput,
  providerScope: string
): Promise<TaskSession> {
  const providerId = input.providerId ?? "";
  for (let attempt = 0; attempt < maxRegistrationAttempts; attempt += 1) {
    const exact = await sessions.findByIdentity(input.provider, providerScope, providerId);
    if (exact != null) {
      return reconcileExisting(sessions, exact, input);
    }

    // Legacy rows that could not be backfilled with a scope are unscoped.
    const legacy = (await sessions.listByIdentity(input.provider, providerId, null)).filter((row) => {
      const source = input.provider === t3SessionProvider ? parseT3ThreadLink(row.sourceUrl) : null;
      return source == null || source.environmentId === providerScope;
    });
    if (legacy.length > 1) {
      throw ambiguousIdentityError(input, legacy);
    }
    const [legacyRow] = legacy;
    if (legacyRow !== undefined) {
      requireCompatibleTask(legacyRow, input.taskId);
      try {
        const adopted = await sessions.adoptProviderScope(legacyRow.id, providerScope);
        if (adopted != null) {
          return await reconcileExisting(sessions, adopted, input);
        }
      } catch (error) {
        if (!isUniqueConstraintError(error)) {
          throw error;
        }
      }
      continue;
    }

    const created = await sessions.createIfIdentityFree(input);
    if (created != null) {
      return created;
    }
  }
  throw new ConflictError(
    `Session ${input.provider}/${providerScope}/${providerId} changed while registering; retry`
  );
}

async function registerUnscopedSource(
  sessions: TaskSessionRepository,
  input: CreateSessionInput
): Promise<TaskSession> {
  const matches = await sessions.listByIdentity(input.provider, input.providerId ?? "");
  if (matches.length > 1) {
    throw ambiguousIdentityError(input, matches);
  }
  const [match] = matches;
  return await (match === undefined
    ? sessions.create(input)
    : reconcileExisting(sessions, match, input));
}

/** Applies an explicit task link and any supplied context to an already-registered session. */
async function reconcileExisting(
  sessions: TaskSessionRepository,
  existing: TaskSession,
  input: CreateSessionInput
): Promise<TaskSession> {
  let session = existing;
  requireCompatibleTask(session, input.taskId);
  if (input.taskId != null && session.taskId !== input.taskId) {
    const linked =
      (await sessions.linkToTask(session.id, input.taskId)) ?? (await sessions.findById(session.id));
    if (linked?.taskId !== input.taskId) {
      throw linkedElsewhereError(linked ?? session);
    }
    session = linked;
  }

  const context = contextOf(input);
  if (Object.keys(context).length === 0) {
    return session;
  }
  return (await sessions.updateContextById(session.id, context)) ?? session;
}

function requireCompatibleTask(session: TaskSession, taskId: CreateSessionInput["taskId"]): void {
  if (taskId != null && session.taskId != null && session.taskId !== taskId) {
    throw linkedElsewhereError(session);
  }
}

function contextOf(input: CreateSessionInput): SessionContext {
  return {
    ...(input.appName !== undefined ? { appName: input.appName } : {}),
    ...(input.clientName !== undefined ? { clientName: input.clientName } : {}),
    ...(input.displayTitle !== undefined ? { displayTitle: input.displayTitle } : {}),
    ...(input.machineName !== undefined ? { machineName: input.machineName } : {}),
    ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
    ...(input.sourceUrl !== undefined ? { sourceUrl: input.sourceUrl } : {}),
    ...(input.workingDirectory !== undefined ? { workingDirectory: input.workingDirectory } : {})
  };
}

function linkedElsewhereError(session: TaskSession): ConflictError {
  return new ConflictError(`Session ${session.id} is already linked to task ${session.taskId ?? ""}`);
}

function ambiguousIdentityError(
  input: CreateSessionInput,
  rows: readonly TaskSession[]
): ConflictError {
  return new ConflictError(
    `Multiple sessions match ${input.provider} ${input.providerId ?? ""}; resolve the duplicates first: ` +
      rows.map((row) => row.id).join(", ")
  );
}
