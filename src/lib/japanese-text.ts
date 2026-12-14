import { isBareKanaQuery, type JapaneseToken } from "@/services/japanese";

export function isClickableDictionaryToken(token: JapaneseToken): boolean {
  if (!token.is_japanese) return false;
  if (token.pos === "記号" || token.pos === "UNKNOWN") return false;
  return token.surface.trim().length > 0;
}

export function getTokenLookupParams(token: JapaneseToken): {
  query: string;
  readingHint: string | null;
} {
  const query = token.base_form.trim() || token.surface.trim();
  // Bare kana queries omit readingHint so JMdict returns all matching homographs
  const readingHint = isBareKanaQuery(query) ? null : token.reading;
  return { query, readingHint };
}

export function shouldRenderRubyForToken(token: JapaneseToken, showFurigana: boolean): boolean {
  if (!showFurigana || !token.is_japanese) {
    return false;
  }
  return token.ruby_segments.some((seg) => Boolean(seg.reading));
}
