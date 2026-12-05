/** Convert T3's internal source links into browser-openable thread links. */
export function getSessionHref(sourceUrl: string | null): string | null {
  const prefix = "t3-thread://v2/";
  if (!sourceUrl?.startsWith(prefix)) {
    return sourceUrl;
  }
  const address = sourceUrl.slice(prefix.length);
  const split = address.indexOf("/");
  if (split <= 0 || split === address.length - 1) {
    return null;
  }
  return `https://app.t3.codes/threads/${encodeURIComponent(address.slice(0, split))}/${encodeURIComponent(address.slice(split + 1))}`;
}
