import { must } from "@/lib/indexed-access";

/**
 * The upload type check's SVG sniff (#5360 split it out of
 * `@/lib/image-metadata`): what may come before an SVG's `<svg` root. It only
 * decides the type; `stripSvgMetadata` still cleans every accepted file and
 * removes the prolog, comments and DOCTYPE this skips.
 */

const BOM = "﻿";

function startsWithCaseInsensitive(
  text: string,
  search: string,
  index: number,
): boolean {
  return (
    text.slice(index, index + search.length).toLowerCase() ===
    search.toLowerCase()
  );
}

function skipWhitespace(text: string, index: number): number {
  let next = index;
  while (next < text.length && /\s/.test(must(text[next], "skipWhitespace: index within text.length"))) {
    next += 1;
  }
  return next;
}

/**
 * XML's whitespace: space, tab, CR and LF only (XML 1.0 `S`). `\s` would
 * also take a non-breaking space or U+FEFF, which XML does not.
 */
function skipXmlSpace(text: string, index: number): number {
  let next = index;
  while (next < text.length && isXmlSpace(text[next])) next += 1;
  return next;
}

function isXmlSpace(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n";
}

/** The index after any comments at `index`, or -1 for an unterminated one. */
function skipComments(head: string, index: number): number {
  let next = index;
  while (head.startsWith("<!--", next)) {
    const end = head.indexOf("-->", next + 4);
    if (end === -1) {
      return -1;
    }
    next = skipWhitespace(head, end + 3);
  }
  return next;
}

/**
 * The index after a plain `<!DOCTYPE svg ...>` at `index` (#5360), `index`
 * itself when there is no DOCTYPE, or -1 to refuse the file. Plain means an
 * `svg` root and no internal subset: a `[` outside a quoted identifier (where
 * entity declarations live, the way to entity-expansion and external-entity
 * attacks) is refused, as is a `<`, an unclosed quote or a DOCTYPE not closed
 * within the scanned head. The cleaner drops the DOCTYPE either way.
 */
function skipPlainSvgDoctype(head: string, index: number): number {
  if (!head.startsWith("<!DOCTYPE", index)) {
    return index;
  }
  const name = skipXmlSpace(head, index + 9);
  if (name === index + 9 || !startsWithCaseInsensitive(head, "svg", name)) {
    return -1;
  }
  const afterName = head[name + 3];
  if (afterName !== ">" && !isXmlSpace(afterName)) {
    return -1;
  }
  // Quoted public and system identifiers are stepped over whole, so a `>` in
  // one cannot end the DOCTYPE early and hide what follows it.
  let next = name + 3;
  while (next < head.length) {
    const char = head[next];
    if (char === ">") {
      return skipWhitespace(head, next + 1);
    }
    if (char === "[" || char === "<") {
      return -1;
    }
    if (char === '"' || char === "'") {
      const close = head.indexOf(char, next + 1);
      if (close === -1) {
        return -1;
      }
      next = close;
    }
    next += 1;
  }
  return -1;
}

/**
 * Check whether `head` is the start of an SVG document: optionally
 * preceded by a BOM, an XML prolog, comments and a plain DOCTYPE
 * (`skipPlainSvgDoctype`), followed by a `<svg` root element. Written as a
 * manual scanner (rather than a single regex) to avoid catastrophic
 * backtracking on adversarial input such as many repeated, unterminated
 * `<!--` sequences.
 */
export function isSvgPrefix(head: string): boolean {
  let index = 0;
  if (head.startsWith(BOM, index)) {
    index += 1;
  }
  index = skipWhitespace(head, index);

  if (startsWithCaseInsensitive(head, "<?xml", index)) {
    const end = head.indexOf("?>", index + 5);
    if (end === -1) {
      return false;
    }
    index = skipWhitespace(head, end + 2);
  }

  // XML allows comments either side of the DOCTYPE, and one DOCTYPE at most.
  index = skipComments(head, index);
  if (index === -1) return false;
  index = skipPlainSvgDoctype(head, index);
  if (index === -1) return false;
  index = skipComments(head, index);
  if (index === -1) return false;

  if (!startsWithCaseInsensitive(head, "<svg", index)) {
    return false;
  }
  const afterTag = head[index + 4];
  return afterTag === undefined ? false : /[\s>]/.test(afterTag);
}
