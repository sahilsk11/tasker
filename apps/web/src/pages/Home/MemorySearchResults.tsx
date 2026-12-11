import { MemorySearchResultCard } from "@/components/MemorySearchResultCard";
import type { TaskMemorySearchResponse } from "@/api/task-memory-search";

export function MemorySearchResults({
  data,
  error,
  isLoading,
  query
}: {
  readonly data: TaskMemorySearchResponse | undefined;
  readonly error: unknown;
  readonly isLoading: boolean;
  readonly query: string;
}): React.JSX.Element {
  if (isLoading) {
    return (
      <div role="status" className="mx-auto w-full max-w-[76rem] py-8 text-center text-sm text-muted-foreground">
        Searching tasks and saved conversations…
      </div>
    );
  }
  if (error != null) {
    return (
      <div role="alert" className="mx-auto w-full max-w-[76rem] rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        {error instanceof Error ? error.message : "Search failed. Try again."}
      </div>
    );
  }
  if (data == null) {
    return (
      <div role="status" className="mx-auto w-full max-w-[76rem] py-8 text-center text-sm text-muted-foreground">
        Searching…
      </div>
    );
  }
  if (data.results.length === 0) {
    return (
      <div
        className="mx-auto w-full max-w-[76rem] rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground"
        role={data.semanticStatus === "indexing" ? "status" : undefined}
      >
        {data.semanticStatus === "indexing"
          ? "Keyword index is still updating. Results will update automatically."
          : data.semanticStatus === "degraded"
            ? `No keyword matches found for “${query}”.`
            : `No matches found for “${query}”.`}
      </div>
    );
  }

  return (
    <section className="mx-auto w-full max-w-[76rem]" aria-label="Search results">
      {data.semanticStatus === "indexing" ? (
        <p role="status" className="mb-3 text-xs text-muted-foreground">
          Keyword index is updating. Results may be incomplete briefly.
        </p>
      ) : null}
      {data.semanticStatus === "degraded" ? (
        <p role="status" className="mb-3 text-xs text-amber-400">
          Keyword search is temporarily limited while the index is unavailable.
        </p>
      ) : null}
      <ol className="grid gap-3">
        {data.results.map((result) => (
          <MemorySearchResultCard key={result.sessionId ?? result.taskId} result={result} />
        ))}
      </ol>
    </section>
  );
}
