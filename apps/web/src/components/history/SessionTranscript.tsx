import { useInfiniteQuery } from "@tanstack/react-query";
import { readSessionHistory } from "@/api/session-history";
import { Badge } from "@/components/ui/badge";
import { getSessionHref } from "@/lib/session-source-url";
import { HistoryError, NextPageButton } from "./HistoryStates";
import { ToolCall } from "./ToolCall";

/** `read_session_history`, page by page, oldest first. */
export function SessionTranscript({ sessionId }: { readonly sessionId: string }): React.JSX.Element {
  const transcript = useInfiniteQuery({
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => readSessionHistory(sessionId, pageParam === undefined ? {} : { cursor: pageParam }),
    queryKey: ["history-transcript", sessionId],
    staleTime: 5_000,
    getNextPageParam: (page) => page.nextCursor ?? undefined
  });

  if (transcript.isError) {
    return <HistoryError error={transcript.error} />;
  }
  if (transcript.data == null) {
    return <p role="status" className="py-8 text-center text-sm text-muted-foreground">Loading…</p>;
  }

  const first = transcript.data.pages[0];
  const sourceHref = getSessionHref(first?.sourceUrl ?? null);

  return (
    <section aria-label="Transcript" className="grid gap-3">
      <h2 className="text-lg font-semibold">{first?.title ?? "Untitled conversation"}</h2>
      <ToolCall args={{ sessionId }} name="read_session_history" />
      <p className="break-all text-xs text-muted-foreground">
        {[first?.projectName, first?.workingDirectory].filter((part) => part != null).join(" · ")}
      </p>
      {sourceHref?.startsWith("http") ? (
        <a className="text-xs text-primary underline-offset-4 hover:underline" href={sourceHref} rel="noreferrer" target="_blank">
          Open source
        </a>
      ) : null}
      <ol className="grid gap-3">
        {transcript.data.pages.flatMap((page, pageIndex) =>
          page.messages.map((message) => (
            <li className="rounded-xl border border-border bg-card/70 p-4" key={`${String(pageIndex)}:${String(message.ordinal)}`}>
              <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
                <span className="font-semibold uppercase">{message.role}</span>
                <span>#{message.ordinal}</span>
                {message.continued ? <Badge variant="outline">split across pages</Badge> : null}
              </div>
              <p className="whitespace-pre-wrap break-words text-sm">{message.text}</p>
            </li>
          ))
        )}
      </ol>
      {transcript.hasNextPage ? (
        <NextPageButton isFetching={transcript.isFetchingNextPage} onClick={() => void transcript.fetchNextPage()} />
      ) : null}
    </section>
  );
}
