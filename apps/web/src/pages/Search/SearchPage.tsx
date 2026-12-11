import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { searchTaskMemory, type TaskMemorySearchResponse } from "@/api/task-memory-search";
import { MemorySearchResultCard } from "@/components/MemorySearchResultCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { groupResultsByTask, parseSearchView, type SearchView } from "@/lib/search-playground";
import { cn } from "@/lib/utils";

const views: ReadonlyArray<{ readonly label: string; readonly value: SearchView }> = [
  { label: "Sessions", value: "sessions" },
  { label: "Tasks", value: "tasks" }
];
const limits = [5, 12, 20] as const;
const defaultLimit = 12;

type TimedResponse = { readonly elapsedMs: number; readonly response: TaskMemorySearchResponse };

export function SearchPage(): React.JSX.Element {
  const [params, setParams] = useSearchParams();
  const urlQuery = params.get("q") ?? "";
  const view = parseSearchView(params.get("view"));
  const limit = parseLimit(params.get("limit"));
  const [draft, setDraft] = useState(urlQuery);
  const query = urlQuery.trim();

  useEffect(() => {
    setDraft(urlQuery);
  }, [urlQuery]);

  const search = useQuery({
    enabled: query.length > 0,
    queryFn: async (): Promise<TimedResponse> => {
      const startedAt = performance.now();
      const response = await searchTaskMemory(query, limit);
      return { elapsedMs: Math.round(performance.now() - startedAt), response };
    },
    queryKey: ["search-playground", query, limit],
    refetchInterval: (state) =>
      state.state.data?.response.semanticStatus === "indexing" ? 1_000 : false,
    staleTime: 5_000
  });

  const update = (changes: Readonly<Record<string, string | null>>): void => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value == null || value === "") {
        next.delete(key);
      } else {
        next.set(key, value);
      }
    }
    setParams(next, { replace: true });
  };

  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-5 sm:px-6 lg:px-8 2xl:max-w-[96rem]">
        <header className="flex items-center justify-between gap-4 border-b border-border/70 pb-5">
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 className="truncate text-2xl font-extrabold tracking-[-0.01em] text-[#f4f5f7] sm:text-3xl">
              <Link to="/">Tasker</Link>
            </h1>
            <span className="text-sm text-muted-foreground">/ Search playground</span>
          </div>
        </header>

        <form
          className="mx-auto flex w-full max-w-[76rem] flex-col gap-3 sm:flex-row sm:items-center"
          onSubmit={(event) => {
            event.preventDefault();
            update({ q: draft.trim() });
          }}
          role="search"
        >
          <div className="relative w-full sm:max-w-xl">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Search saved conversations and tasks"
              autoFocus
              className="h-10 pl-9 pr-10"
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Search tasks, sessions, and messages..."
              value={draft}
            />
            {draft.length === 0 ? null : (
              <Button
                aria-label="Clear search"
                className="absolute right-1 top-1/2 size-8 -translate-y-1/2"
                onClick={() => {
                  setDraft("");
                  update({ q: null });
                }}
                type="button"
                variant="ghost"
              >
                <X aria-hidden="true" className="size-4" />
              </Button>
            )}
          </div>
          <div aria-label="Group results by" className="flex rounded-md border border-border p-0.5" role="group">
            {views.map((option) => (
              <button
                aria-pressed={view === option.value}
                className={cn(
                  "h-9 rounded px-3 text-sm font-medium transition-colors",
                  view === option.value
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
                key={option.value}
                onClick={() => update({ view: option.value === "sessions" ? null : option.value })}
                type="button"
              >
                {option.label}
              </button>
            ))}
          </div>
          <NativeSelect
            aria-label="Result limit"
            className="h-10 sm:w-32"
            onChange={(event) => update({ limit: event.target.value === String(defaultLimit) ? null : event.target.value })}
            value={String(limit)}
          >
            {limits.map((option) => (
              <option key={option} value={option}>{option} results</option>
            ))}
          </NativeSelect>
        </form>

        <div className="mx-auto w-full max-w-[76rem]">
          <SearchBody
            data={search.data}
            error={search.error}
            isLoading={search.isLoading}
            query={query}
            view={view}
          />
        </div>
      </div>
    </main>
  );
}

function SearchBody({
  data,
  error,
  isLoading,
  query,
  view
}: {
  readonly data: TimedResponse | undefined;
  readonly error: unknown;
  readonly isLoading: boolean;
  readonly query: string;
  readonly view: SearchView;
}): React.JSX.Element {
  if (query.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
        Search every saved conversation and task. Try a phrase you remember saying.
      </p>
    );
  }
  if (error != null) {
    return (
      <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        {error instanceof Error ? error.message : "Search failed. Try again."}
      </div>
    );
  }
  if (isLoading || data == null) {
    return <p role="status" className="py-8 text-center text-sm text-muted-foreground">Searching…</p>;
  }

  const { elapsedMs, response } = data;
  return (
    <section aria-label="Search results" className="grid gap-4">
      <IndexStats elapsedMs={elapsedMs} response={response} />
      {response.results.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
          {response.semanticStatus === "indexing"
            ? "Keyword index is still updating. Results will update automatically."
            : `No matches found for “${query}”.`}
        </p>
      ) : view === "sessions" ? (
        <ol className="grid gap-3">
          {response.results.map((result) => (
            <MemorySearchResultCard
              key={result.sessionId ?? result.taskId}
              query={query}
              result={result}
              showScore
            />
          ))}
        </ol>
      ) : (
        <div className="grid gap-5">
          {groupResultsByTask(response.results).map((group) => (
            <section key={group.taskId ?? "no-task"}>
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                {group.taskId == null ? (
                  <span className="text-muted-foreground">No task</span>
                ) : (
                  <Link className="text-primary underline-offset-4 hover:underline" to={`/?parentTask=${encodeURIComponent(group.taskId)}`}>
                    {group.taskTitle ?? "Untitled task"}
                  </Link>
                )}
                <Badge variant="outline">{group.results.length}</Badge>
              </h2>
              <ol className="grid gap-3">
                {group.results.map((result) => (
                  <MemorySearchResultCard
                    key={result.sessionId ?? result.taskId}
                    query={query}
                    result={result}
                    showScore
                  />
                ))}
              </ol>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

function IndexStats({
  elapsedMs,
  response
}: {
  readonly elapsedMs: number;
  readonly response: TaskMemorySearchResponse;
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Badge variant="outline">{response.results.length} results · {elapsedMs} ms</Badge>
      <Badge variant="outline">{response.mode}</Badge>
      <Badge variant="outline">{response.indexedDocuments.toLocaleString()} documents indexed</Badge>
      {response.pendingJobs > 0 ? <Badge variant="warning">{response.pendingJobs} jobs pending</Badge> : null}
      {response.failedJobs > 0 ? <Badge variant="destructive">{response.failedJobs} jobs failed</Badge> : null}
    </div>
  );
}

function parseLimit(value: string | null): number {
  const parsed = Number(value);
  return limits.some((option) => option === parsed) ? parsed : defaultLimit;
}
