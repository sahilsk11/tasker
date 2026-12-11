import type { TaskMemorySearchResult } from "@tasker/core";

export type SearchView = "sessions" | "tasks";

export type SearchTaskGroup = {
  /** Null for conversations that are not attached to a task. */
  readonly taskId: string | null;
  readonly taskTitle: string | null;
  readonly results: readonly TaskMemorySearchResult[];
};

export function parseSearchView(value: string | null): SearchView {
  return value === "tasks" ? "tasks" : "sessions";
}

/** Group ranked results by task, keeping the order of each group's best (first) result. */
export function groupResultsByTask(
  results: readonly TaskMemorySearchResult[]
): readonly SearchTaskGroup[] {
  const groups = new Map<string, { taskId: string | null; taskTitle: string | null; results: TaskMemorySearchResult[] }>();
  for (const result of results) {
    const key = result.taskId ?? "";
    const group = groups.get(key);
    if (group == null) {
      groups.set(key, { results: [result], taskId: result.taskId, taskTitle: result.taskTitle });
    } else {
      group.results.push(result);
    }
  }
  return [...groups.values()];
}

export type TextSegment = { readonly text: string; readonly match: boolean };

/** Split text into segments, flagging the ones that match any query term (case-insensitive). */
export function highlightQueryTerms(text: string, query: string): readonly TextSegment[] {
  const terms = [...new Set(query.match(/[\p{L}\p{N}_-]+/gu) ?? [])]
    .filter((term) => term.length > 1)
    .sort((left, right) => right.length - left.length);
  if (terms.length === 0) {
    return [{ match: false, text }];
  }
  const pattern = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "giu");
  return text
    .split(pattern)
    .filter((part) => part.length > 0)
    .map((part) => ({ match: terms.some((term) => term.toLowerCase() === part.toLowerCase()), text: part }));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
