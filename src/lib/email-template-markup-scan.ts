/**
 * The square-bracketed notes a saved email template is refused for
 * (`bracket_annotation`). The text is read once, so a long run of `[` costs
 * time in step with its length (#5639). The raw HTML check (`raw_html`) reads
 * `containsHtmlTag` in `html-tag-scan.ts`.
 */

// Every square-bracketed span, left to right: from a `[` to the first `]`
// after it, then on from that `]`. These are the spans `/\[[^\]]*\]/g` finds;
// once no `]` is left, that pattern reads to the end of the text from every
// remaining `[`, where this stops.
export function findBracketedSpans(value: string): string[] {
  const spans: string[] = [];
  let open = value.indexOf("[");
  while (open !== -1) {
    const close = value.indexOf("]", open + 1);
    if (close === -1) break;
    spans.push(value.slice(open, close + 1));
    open = value.indexOf("[", close + 1);
  }
  return spans;
}
