import { Button } from "@/components/ui/button";

export function HistoryError({ error }: { readonly error: unknown }): React.JSX.Element {
  return (
    <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
      {error instanceof Error ? error.message : "The request failed. Try again."}
    </div>
  );
}

export function NextPageButton({
  isFetching,
  onClick
}: {
  readonly isFetching: boolean;
  readonly onClick: () => void;
}): React.JSX.Element {
  return (
    <Button className="justify-self-center" disabled={isFetching} onClick={onClick} type="button" variant="outline">
      {isFetching ? "Loading…" : "Next page"}
    </Button>
  );
}
