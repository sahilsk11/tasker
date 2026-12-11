import type { D1Database } from "@cloudflare/workers-types";
import { Hono } from "hono";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { ZodError } from "zod";
import taskActions from "../task-actions.json" with { type: "json" };
import { parseUpdateTaskActionInput } from "./command/task-action.command.js";
import {
  parseCreateArtifactInput,
  parseCreatePullRequestInput,
  parseCreateTicketInput
} from "./command/task-resource.command.js";
import {
  parseListSessionMessagesQuery,
  parsePushSessionMessagesInput
} from "./command/task-session-message.command.js";
import { parseTaskMemorySearchQuery } from "./command/task-memory-search.command.js";
import {
  parseClaimSessionInput,
  parseCreateSessionInput,
  parseLookupSessionsQuery,
  parseSessionContext
} from "./command/task-session.command.js";
import { parseCreateTaskInput, parseUpdateTaskInput } from "./command/task.command.js";
import { hasValidApiKey, unauthorized } from "./auth/api-key.js";
import { handleTaskHistoryMcp } from "./mcp/index.js";
import type { Database } from "./db/schema.js";
import { D1TaskActionRepository } from "./repository/d1-task-action.repository.js";
import { parseTaskActionCatalog } from "./task-actions/catalog.js";
import { SqliteTaskArtifactRepository } from "./repository/task-artifact.repository.js";
import { SqliteTaskPullRequestRepository } from "./repository/task-pull-request.repository.js";
import { SqliteTaskSessionMessageRepository } from "./repository/task-session-message.repository.js";
import {
  D1TaskMemorySearchRepository
} from "./repository/d1-task-memory-search.repository.js";
import { SqliteTaskSessionRepository } from "./repository/task-session.repository.js";
import { SqliteTaskTicketRepository } from "./repository/task-ticket.repository.js";
import { SqliteTaskRepository } from "./repository/task.repository.js";
import { ArtifactStorageService } from "./service/artifact-storage.service.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  SessionMessageConflictError
} from "./service/errors.js";
import { TaskSessionProviderRegistry } from "./service/session-provider.js";
import { TaskSessionMessageService } from "./service/task-session-message.service.js";
import { TaskMemorySearchService } from "./service/task-memory-search.js";
import { TaskService } from "./service/task.service.js";

type Bindings = {
  readonly ASSETS: { readonly fetch: (request: Request) => Promise<Response> };
  readonly DB: D1Database;
  /** Cloudflare Access audience tag for the MCP application; unset disables MCP auth. */
  readonly TASKER_MCP_ACCESS_AUD?: string;
  /** Hostname served exclusively by the MCP endpoint. */
  readonly TASKER_MCP_HOSTNAME?: string;
  /** Worker secret: shared bearer key for non-interactive API and MCP clients. */
  readonly TASKER_API_KEY?: string;
  /**
   * Hostname that is not behind Cloudflare Access. It serves only /api/* and /mcp,
   * and every request must carry `Authorization: Bearer <TASKER_API_KEY>`.
   */
  readonly TASKER_API_KEY_HOSTNAME?: string;
};

type Variables = {
  readonly sessionMessages: TaskSessionMessageService;
  readonly memorySearch: TaskMemorySearchService;
  readonly tasks: TaskService;
};

type WorkerExecutionContext = NonNullable<Parameters<typeof app.fetch>[2]>;

const actionCatalog = parseTaskActionCatalog(taskActions);

function createCloudServices(
  binding: D1Database,
  origin: string
): Variables {
  const db = new Kysely<Database>({ dialect: new D1Dialect({ database: binding }) });
  const sessions = new SqliteTaskSessionRepository(db);
  const sessionMessagesRepo = new SqliteTaskSessionMessageRepository(db, {
    d1: binding
  });
  const searchRepository = new D1TaskMemorySearchRepository(binding);
  return {
    memorySearch: new TaskMemorySearchService(searchRepository),
    sessionMessages: new TaskSessionMessageService(sessions, sessionMessagesRepo),
    tasks: new TaskService(
      new SqliteTaskRepository(db),
      new SqliteTaskArtifactRepository(db),
      new SqliteTaskPullRequestRepository(db),
      sessions,
      new SqliteTaskTicketRepository(db),
      new D1TaskActionRepository(db, actionCatalog),
      `${origin}/api`,
      new TaskSessionProviderRegistry(),
      new ArtifactStorageService({ activeRoot: "/tmp/artifacts", archiveRoot: "/tmp/archive" }),
      (directory) => {
        const path = directory?.trim();
        return Promise.resolve(path == null || path.length === 0 ? null : path);
      }
    )
  };
}

async function readJson(request: { json: () => Promise<unknown> }): Promise<unknown> {
  return request.json().catch(() => {
    throw new BadRequestError("Expected a JSON request body");
  });
}

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
const api = app.basePath("/api");

function getOptionalExecutionContext(
  context: { readonly executionCtx: WorkerExecutionContext }
): WorkerExecutionContext | undefined {
  try {
    return context.executionCtx;
  } catch {
    // Hono throws when the app is called without a Worker execution context.
    return undefined;
  }
}

// The key hostname bypasses Access, so the Worker authenticates every request
// itself. It serves only /api/* and /mcp (which checks the key in its handler).
// The MCP hostname has its own Access application, so it may reach only /mcp.
// The REST API and its Access policy live on the main hostname.
app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  if (c.env.TASKER_API_KEY_HOSTNAME !== undefined && url.hostname === c.env.TASKER_API_KEY_HOSTNAME) {
    if (url.pathname === "/mcp") {
      return next();
    }
    if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) {
      return c.json({ error: "Not found" }, 404);
    }
    return (await hasValidApiKey(c.req.raw, c.env.TASKER_API_KEY)) ? next() : unauthorized();
  }
  const onMcpHost = c.env.TASKER_MCP_HOSTNAME !== undefined && url.hostname === c.env.TASKER_MCP_HOSTNAME;
  if (onMcpHost !== (url.pathname === "/mcp")) {
    return c.json({ error: "Not found" }, 404);
  }
  return next();
});

app.all("/mcp", (c) => {
  const services = createCloudServices(c.env.DB, new URL(c.req.url).origin);
  return handleTaskHistoryMcp(c.req.raw, {
    ...(c.env.TASKER_MCP_ACCESS_AUD === undefined ? {} : { accessAudience: c.env.TASKER_MCP_ACCESS_AUD }),
    ...(c.env.TASKER_API_KEY === undefined ? {} : { apiKey: c.env.TASKER_API_KEY }),
    search: services.memorySearch,
    transcripts: services.sessionMessages
  });
});

api.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (["POST", "PATCH", "PUT", "DELETE"].includes(c.req.method)) {
    const origin = c.req.header("Origin");
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      return c.json({ error: "Cross-origin writes are disabled" }, 403);
    }
  }
  const services = createCloudServices(
    c.env.DB,
    new URL(c.req.url).origin
  );
  c.set("tasks", services.tasks);
  c.set("sessionMessages", services.sessionMessages);
  c.set("memorySearch", services.memorySearch);
  await next();
  if (
    c.res.status < 400 &&
    ["POST", "PATCH", "PUT", "DELETE"].includes(c.req.method)
  ) {
    getOptionalExecutionContext(c)?.waitUntil(
      services.memorySearch.processPendingJobs(4)
    );
  }
  return c.res;
});

app.onError((error, c) => {
  if (error instanceof ZodError) {
    return c.json({ error: "Invalid request", details: error.flatten() }, 400);
  }
  if (error instanceof BadRequestError) {
    return c.json({ error: error.message }, 400);
  }
  if (error instanceof NotFoundError) {
    return c.json({ error: error.message }, 404);
  }
  if (error instanceof SessionMessageConflictError) {
    return c.json(
      {
        conflictingExternalIds: error.conflictingExternalIds,
        error: error.message
      },
      409
    );
  }
  if (error instanceof ConflictError) {
    return c.json({ error: error.message }, 409);
  }
  console.error(error);
  return c.json({ error: "Internal server error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));
api.get("/health", async (c) => {
  await c.env.DB.prepare("SELECT id FROM tasks LIMIT 1").first();
  return c.json({ ok: true });
});
api.get("/search", async (c) =>
  c.json(
    await c.var.memorySearch.search(
      parseTaskMemorySearchQuery({
        q: c.req.query("q"),
        limit: c.req.query("limit")
      })
    )
  )
);
api.get("/search/status", async (c) =>
  c.json(await c.var.memorySearch.getIndexStatus())
);
api.get("/tasks", async (c) => c.json({
  tasks: await c.var.tasks.listTasks({ parentTaskId: c.req.query("parentTaskId") ?? null })
}));
api.post("/tasks", async (c) => c.json({
  task: await c.var.tasks.createTask(parseCreateTaskInput(await readJson(c.req)))
}, 201));
api.get("/tasks/:id", async (c) => c.json({
  task: await c.var.tasks.getTask(c.req.param("id"))
}));
api.patch("/tasks/:id", async (c) => c.json({
  task: await c.var.tasks.updateTask(c.req.param("id"), parseUpdateTaskInput(await readJson(c.req)))
}));
api.get("/tasks/:id/children", async (c) => c.json({
  tasks: await c.var.tasks.listChildren(c.req.param("id"))
}));
api.get("/actions", async (c) => c.json({ actions: await c.var.tasks.listActionSettings() }));
api.patch("/actions/:actionId", async (c) => c.json({
  action: await c.var.tasks.updateActionSettings(c.req.param("actionId"),
    parseUpdateTaskActionInput(await readJson(c.req)))
}));
api.get("/tasks/:id/actions", async (c) => c.json({
  actions: await c.var.tasks.listActions(c.req.param("id"))
}));
api.get("/tasks/:id/resources", async (c) => c.json({
  resources: await c.var.tasks.getResources(c.req.param("id"))
}));
api.get("/tasks/:id/sessions", async (c) => c.json({
  sessions: await c.var.tasks.listSessions(c.req.param("id"))
}));
api.patch("/tasks/:id/sessions/:sessionId", async (c) => c.json({
  session: await c.var.tasks.updateSessionContext(c.req.param("id"), c.req.param("sessionId"),
    parseSessionContext(await readJson(c.req)))
}));
api.get("/sessions", async (c) => {
  const { provider, providerId, providerScope } = parseLookupSessionsQuery({
    provider: c.req.query("provider"),
    providerId: c.req.query("providerId"),
    providerScope: c.req.query("providerScope")
  });
  return c.json({
    sessions: await c.var.tasks.findSessionsByProvider(provider, providerId, providerScope)
  });
});
api.post("/sessions", async (c) => c.json({
  session: await c.var.tasks.addSession(parseCreateSessionInput(await readJson(c.req)))
}, 201));
api.post("/sessions/:id/claim", async (c) =>
  c.json(await c.var.tasks.claimSession(c.req.param("id"), parseClaimSessionInput(await readJson(c.req))))
);
api.post("/sessions/:sessionId/messages", async (c) =>
  c.json(
    await c.var.sessionMessages.pushMessages(
      c.req.param("sessionId"),
      parsePushSessionMessagesInput(await readJson(c.req))
    )
  )
);
api.get("/sessions/:sessionId/messages/head", async (c) =>
  c.json(await c.var.sessionMessages.getHead(c.req.param("sessionId")))
);
api.get("/sessions/:sessionId/messages", async (c) =>
  c.json(
    await c.var.sessionMessages.listMessages(
      c.req.param("sessionId"),
      parseListSessionMessagesQuery({
        after: c.req.query("after"),
        limit: c.req.query("limit")
      })
    )
  )
);
api.get("/tasks/:id/artifacts", async (c) => c.json({
  artifacts: await c.var.tasks.listArtifacts(c.req.param("id"), {
    includeArchived: c.req.query("includeArchived") === "true"
  })
}));
api.post("/tasks/:id/artifacts", async (c) => c.json({
  artifact: await c.var.tasks.addArtifact(c.req.param("id"), parseCreateArtifactInput(await readJson(c.req)))
}, 201));
api.get("/tasks/:id/pull-requests", async (c) => c.json({
  pullRequests: await c.var.tasks.listPullRequests(c.req.param("id"))
}));
api.post("/tasks/:id/pull-requests", async (c) => c.json({
  pullRequest: await c.var.tasks.addPullRequest(
    c.req.param("id"),
    parseCreatePullRequestInput(await readJson(c.req))
  )
}, 201));
api.get("/tasks/:id/tickets", async (c) => c.json({
  tickets: await c.var.tasks.listTickets(c.req.param("id"))
}));
api.post("/tasks/:id/tickets", async (c) => c.json({
  ticket: await c.var.tasks.addTicket(c.req.param("id"), parseCreateTicketInput(await readJson(c.req)))
}, 201));

app.all("/api", (c) => c.json({ error: "Endpoint unavailable in hosted Tasker" }, 404));
app.all("/api/*", (c) => c.json({ error: "Endpoint unavailable in hosted Tasker" }, 404));

app.notFound((c) => c.env.ASSETS.fetch(c.req.raw));

const worker = {
  fetch: (request: Request, env: Bindings, context?: WorkerExecutionContext) =>
    app.fetch(request, env, context),
  scheduled: (
    _controller: unknown,
    env: Bindings,
    context: WorkerExecutionContext
  ) => {
    const search = new TaskMemorySearchService(
      new D1TaskMemorySearchRepository(env.DB)
    );
    context.waitUntil(search.processPendingJobs(16));
  }
};

export default worker;
