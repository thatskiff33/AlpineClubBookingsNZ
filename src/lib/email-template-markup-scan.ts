/**
 * The two kinds of markup a saved email template is refused for: a
 * square-bracketed note (`bracket_annotation`) and a raw HTML tag
 * (`raw_html`). Each reads its text once, so a long run of `[` or `<a` costs
 * time in step with its length (#5639).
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

// How an HTML tag opens: `<` or `</`, then a letter from A to Z in either case.
const HTML_TAG_START = /<\/?[a-z]/i;

// Whether the text holds an HTML tag: a tag start with a `>` anywhere after
// it. The answer is the one `/<\/?[a-z][^>]*>/i` gives; that pattern looks for
// the `>` again from every tag start. Only the first start needs it: a `>`
// that closes a later start closes the first one too.
export function containsHtmlTag(value: string): boolean {
  const start = HTML_TAG_START.exec(value);
  return start !== null && value.includes(">", start.index + start[0].length);
}
