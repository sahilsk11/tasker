import type { SessionHistorySummary } from "@tasker/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { searchSessions, type SearchSessionsArgs } from "@/api/session-history";
import { Badge } from "@/components/ui/badge";
import { highlightQueryTerms } from "@/lib/highlight";
import { getSessionHref } from "@/lib/session-source-url";
import { HistoryError, NextPageButton } from "./HistoryStates";
import { ToolCall } from "./ToolCall";

const matchLabels: Record<SessionHistorySummary["match"]["kind"], string> = {
  exact_id: "Exact ID",
  id_fragment: "ID fragment",
  message: "Message",
  recent: "Recent",
  title: "Title"
};

/** `search_sessions`, page by page, in the order the tool returns it. */
export function SessionResults({
  args,
  getSessionLink
}: {
  readonly args: SearchSessionsArgs;
  readonly getSessionLink: (sessionId: string) => string;
}): React.JSX.Element {
  const search = useInfiniteQuery({
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => searchSessions({ ...args, ...(pageParam === undefined ? {} : { cursor: pageParam }) }),
    queryKey: ["history-search", args],
    staleTime: 5_000,
    getNextPageParam: (page) => page.nextCursor ?? undefined
  });

  if (search.isError) {
    return <HistoryError error={search.error} />;
  }
  if (search.data == null) {
    return <p role="status" className="py-8 text-center text-sm text-muted-foreground">Searching…</p>;
  }

  const sessions = search.data.pages.flatMap((page) => page.sessions);
  const availableProviders = search.data.pages[0]?.availableProviders;

  return (
    <section aria-label="Conversations" className="grid gap-3">
      <ToolCall args={args} name="search_sessions" />
      {sessions.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
          No matching conversations.
          {availableProviders === undefined ? "" : ` Available providers: ${availableProviders.join(", ")}.`}
        </p>
      ) : (
        <ol className="grid gap-3">
          {sessions.map((session) => (
            <SessionCard key={session.sessionId} query={args.query} session={session} to={getSessionLink(session.sessionId)} />
          ))}
        </ol>
      )}
      {search.hasNextPage ? (
        <NextPageButton isFetching={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()} />
      ) : null}
    </section>
  );
}

function SessionCard({
  query,
  session,
  to
}: {
  readonly query: string | undefined;
  readonly session: SessionHistorySummary;
  readonly to: string;
}): React.JSX.Element {
  const sourceHref = getSessionHref(session.sourceUrl);
  return (
    <li className="rounded-xl border border-border bg-card/70 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="min-w-0 truncate text-base font-semibold">
          <Link className="underline-offset-4 hover:underline" to={to}>
            {session.title ?? "Untitled conversation"}
          </Link>
        </h2>
        <Badge variant="outline">{matchLabels[session.match.kind]}</Badge>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        {[
          session.provider,
          session.machineName,
          session.projectName,
          `${session.messageCount.toLocaleString()} messages`,
          new Date(session.lastActivityAt).toLocaleString()
        ].filter((part) => part != null).join(" · ")}
      </p>
      {session.workingDirectory === null ? null : (
        <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{session.workingDirectory}</p>
      )}
      {session.match.snippet === undefined ? null : (
        <p className="mt-2 whitespace-pre-wrap break-words text-sm text-muted-foreground">
          {highlightQueryTerms(session.match.snippet, query ?? "").map((segment, index) =>
            segment.match ? (
              <mark className="rounded bg-primary/25 text-foreground" key={index}>{segment.text}</mark>
            ) : (
              <span key={index}>{segment.text}</span>
            )
          )}
        </p>
      )}
      {sourceHref?.startsWith("http") ? (
        <a className="mt-2 inline-block text-xs text-primary underline-offset-4 hover:underline" href={sourceHref} rel="noreferrer" target="_blank">
          Open source
        </a>
      ) : null}
    </li>
  );
}
