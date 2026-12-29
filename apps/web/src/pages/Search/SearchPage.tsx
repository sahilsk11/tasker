import { SESSION_HISTORY_DEFAULT_RESULTS, SESSION_HISTORY_MAX_QUERY_LENGTH } from "@tasker/core";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { listHistoryProviders } from "@/api/session-history";
import { SessionResults } from "@/components/history/SessionResults";
import { SessionTranscript } from "@/components/history/SessionTranscript";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";

const limits = [5, SESSION_HISTORY_DEFAULT_RESULTS, 20];

export function SearchPage(): React.JSX.Element {
  const [params, setParams] = useSearchParams();
  const urlQuery = params.get("q") ?? "";
  const query = urlQuery.trim().slice(0, SESSION_HISTORY_MAX_QUERY_LENGTH);
  const provider = params.get("provider") ?? "";
  const limit = parseLimit(params.get("limit"));
  const sessionId = params.get("session");
  const [draft, setDraft] = useState(urlQuery);
  const providers = useQuery({ queryFn: listHistoryProviders, queryKey: ["history-providers"] });

  useEffect(() => {
    setDraft(urlQuery);
  }, [urlQuery]);

  const withChanges = (changes: Readonly<Record<string, string | null>>): URLSearchParams => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value == null || value === "") {
        next.delete(key);
      } else {
        next.set(key, value);
      }
    }
    return next;
  };
  const update = (changes: Readonly<Record<string, string | null>>): void => {
    setParams(withChanges({ ...changes, session: null }), { replace: true });
  };

  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-5 sm:px-6 lg:px-8 2xl:max-w-[96rem]">
        <header className="flex items-center justify-between gap-4 border-b border-border/70 pb-5">
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 className="truncate text-2xl font-extrabold tracking-[-0.01em] text-[#f4f5f7] sm:text-3xl">
              <Link to="/">Tasker</Link>
            </h1>
            <span className="text-sm text-muted-foreground">/ Search</span>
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
              maxLength={SESSION_HISTORY_MAX_QUERY_LENGTH}
              aria-label="Search saved conversations"
              autoFocus
              className="h-10 pl-9 pr-10"
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Search titles, messages, or IDs. Empty shows recent."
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
          <NativeSelect
            aria-label="Provider"
            className="h-10 sm:w-40"
            onChange={(event) => update({ provider: event.target.value })}
            value={provider}
          >
            <option value="">All providers</option>
            {(providers.data?.providers ?? []).map((option) => (
              <option key={option} value={option}>{option}</option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Result limit"
            className="h-10 sm:w-32"
            onChange={(event) => update({ limit: event.target.value === String(SESSION_HISTORY_DEFAULT_RESULTS) ? null : event.target.value })}
            value={String(limit)}
          >
            {limits.map((option) => (
              <option key={option} value={option}>{option} per page</option>
            ))}
          </NativeSelect>
        </form>

        <div className="mx-auto w-full max-w-[76rem]">
          {sessionId == null ? (
            <SessionResults
              args={{
                ...(query === "" ? {} : { query }),
                ...(provider === "" ? {} : { provider }),
                limit
              }}
              getSessionLink={(id) => `/search?${withChanges({ session: id }).toString()}`}
            />
          ) : (
            <div className="grid gap-4">
              <Button asChild className="justify-self-start" variant="ghost">
                <Link to={`/search?${withChanges({ session: null }).toString()}`}><ArrowLeft className="size-4" />Results</Link>
              </Button>
              <SessionTranscript key={sessionId} sessionId={sessionId} />
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

function parseLimit(value: string | null): number {
  const parsed = Number(value);
  return limits.includes(parsed) ? parsed : SESSION_HISTORY_DEFAULT_RESULTS;
}
