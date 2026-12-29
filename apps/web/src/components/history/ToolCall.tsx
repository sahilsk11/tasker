/** The MCP tool call that returns what is on screen. */
export function ToolCall({
  args,
  name
}: {
  readonly args: Readonly<Record<string, string | number | undefined>>;
  readonly name: "search_sessions" | "read_session_history";
}): React.JSX.Element {
  return (
    <code className="block break-all text-xs text-muted-foreground">
      {name}({JSON.stringify(args)})
    </code>
  );
}
