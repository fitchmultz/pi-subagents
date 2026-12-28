export function isSurrogatePairAt(text: string, index: number): boolean {
  return (text.codePointAt(index) ?? 0) > 0xffff;
}

/** Align both boundaries to code points, advancing even when a pair exceeds the limit. */
export function sliceUtf16Page(
  text: string,
  offset: number,
  limit: number,
): { text: string; offset: number; endOffset: number } {
  let start = Math.max(0, Math.min(offset, text.length));
  if (isSurrogatePairAt(text, start - 1)) {
    start--;
  }
  let end = Math.min(text.length, start + limit);
  if (isSurrogatePairAt(text, end - 1)) {
    end += end === start + 1 ? 1 : -1;
  }
  return { text: text.slice(start, end), offset: start, endOffset: end };
}
