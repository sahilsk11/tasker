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
