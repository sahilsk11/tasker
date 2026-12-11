import { Link } from "react-router";
import type { TaskMemorySearchResult } from "@/api/task-memory-search";
import { highlightQueryTerms } from "@/lib/search-playground";
import { getSessionHref } from "@/lib/session-source-url";

export function MemorySearchResultCard({
  query,
  result,
  showScore = false
}: {
  /** When set, matching terms are highlighted in the snippet. */
  readonly query?: string;
  readonly result: TaskMemorySearchResult;
  readonly showScore?: boolean;
}): React.JSX.Element {
  const taskContextId = result.parentTaskId ?? result.taskId;
  const taskHref = taskContextId == null
    ? null
    : `/?parentTask=${encodeURIComponent(taskContextId)}`;
  const sourceHref = toSafeHttpUrl(getSessionHref(result.sessionSourceUrl));
  const title = result.sessionTitle ?? result.taskTitle ?? "Untitled conversation";
  const sourceLabel =
    result.sourceType === "task_title"
      ? "Task title"
      : result.sourceType === "session_title"
        ? "Session title"
        : formatMessageSource(result);

  return (
    <li className="rounded-xl border border-border bg-card/70 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {sourceLabel}
          </p>
          <h2 className="mt-1 truncate text-base font-semibold text-foreground">
            {title}
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {result.taskTitle == null ? "Standalone conversation" : `Task: ${result.taskTitle}`}
            {result.sessionId == null ? null : (
              <> · Session {result.sessionId.slice(0, 8)}</>
            )}
            {showScore ? <> · score {result.score.toFixed(4)}</> : null}
          </p>
        </div>
        <div className="flex shrink-0 gap-3 text-sm">
          {sourceHref == null ? null : (
            <a
              className="text-primary underline-offset-4 hover:underline"
              href={sourceHref}
              rel="noreferrer"
              target="_blank"
            >
              Open source session
            </a>
          )}
          {taskHref == null ? null : <Link
            className="text-primary underline-offset-4 hover:underline"
            to={taskHref}
          >
            Open task
          </Link>}
        </div>
      </div>
      <p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-foreground/90">
        {(query == null
          ? [{ match: false, text: result.snippet }]
          : highlightQueryTerms(result.snippet, query)
        ).map((segment, index) =>
          segment.match ? (
            <mark className="rounded-sm bg-primary/25 px-0.5 text-foreground" key={index}>{segment.text}</mark>
          ) : (
            segment.text
          )
        )}
      </p>
    </li>
  );
}

function formatMessageSource(result: TaskMemorySearchResult): string {
  const role = result.messageRole ?? "message";
  const ordinal =
    result.messageOrdinal == null ? "" : ` · Message ${String(result.messageOrdinal)}`;
  return `${role}${ordinal}`;
}

function toSafeHttpUrl(value: string | null): string | null {
  if (value == null) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
