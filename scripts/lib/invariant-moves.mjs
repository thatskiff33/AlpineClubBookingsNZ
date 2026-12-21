/**
 * Invariant text that a change moves from one id to another (ALP-1029).
 *
 * Ids are permanent, so a split or a renumbering keeps the old heading and
 * moves the rule's text to a new or neighbouring id. Every citation of the old
 * id then points at a rule that no longer says what the citation relied on,
 * and `auditInvariantIds` cannot see it: the old id still resolves. #5930 left
 * such citations behind. This module finds the moves; the audit that judges
 * the citations is `auditMovedInvariantCitations` in
 * `scripts/ci/check-doc-index-integrity.mjs`, which owns the entry bounds and
 * the citation scan.
 *
 * A move is found by sentence: a sentence that sat under id A at the baseline,
 * is gone from A now, and now sits under id B, where it did not sit at the
 * baseline. Matching whole sentences means a move whose every sentence was
 * also reworded is not seen; that is a stated limit. Short sentences ("See the
 * guide.") are ignored, because boilerplate repeated across entries would
 * otherwise read as a move.
 *
 * Dependency-free apart from `markdown-blocks.mjs`, so the doc-index check can
 * import it without a cycle.
 */
import { scannableLines, sectionHeading } from "./markdown-blocks.mjs";

/**
 * The fewest whitespace-separated words a sentence needs to count as evidence
 * of a move. Eight keeps cross-references and one-line boilerplate out while
 * keeping any sentence that states a rule.
 */
export const MOVE_SENTENCE_MIN_WORDS = 8;

/**
 * The `pr-notes/<branch>.md` section that acknowledges a citation left on a
 * moved id (`pr-notes/README.md`). Each line is
 * `` `<file>` `<old id>` — <reason> ``.
 */
export const MOVED_CITATIONS_HEADING = "Citations Left On Moved Invariants";

const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;
const QUOTE_MARKER = /^(?:>\s?)+/;
// The id cell is loose on purpose: the id shape has one home, the doc-index
// check, and an acknowledgement of anything that is not a moved id's citation
// fails there as matching nothing.
const ACKNOWLEDGEMENT_LINE = /^(?:[-*+]\s+)?`([^`\s]+)`\s+`(INV-[^`\s]+)`\s+(?:—|--?)\s+(\S.*)$/;
const PLACEHOLDER = /^(?:tbd|todo|x|n\/a)$/i;

/**
 * The sentences of an entry's body, whitespace-normalised, each of at least
 * {@link MOVE_SENTENCE_MIN_WORDS} words. A blank line, a heading or a new list
 * item ends a paragraph; list and quote markers are dropped, so re-wrapping or
 * re-indenting a moved sentence does not hide it.
 */
export function entrySentences(body) {
  const paragraphs = [];
  let current = [];
  const flush = () => {
    if (current.length > 0) paragraphs.push(current.join(" "));
    current = [];
  };
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim().replace(QUOTE_MARKER, "").trim();
    if (line === "" || /^#{1,6}(?:[ \t]|$)/.test(line)) {
      flush();
      continue;
    }
    if (LIST_MARKER.test(line)) flush();
    current.push(line.replace(LIST_MARKER, ""));
  }
  flush();

  const sentences = new Set();
  for (const paragraph of paragraphs) {
    for (const sentence of paragraph.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/)) {
      const trimmed = sentence.trim();
      if (trimmed.split(" ").length >= MOVE_SENTENCE_MIN_WORDS) sentences.add(trimmed);
    }
  }
  return sentences;
}

/**
 * The moves between two sets of entries, each a map of id -> entry body.
 * Returns moved-from id -> `{ targets, sentence }`: every id that received a
 * sentence from it, and the first such sentence, as evidence for the message.
 */
export function detectInvariantMoves(baselineEntries, entries) {
  const baselineSentences = new Map(
    [...baselineEntries].map(([id, body]) => [id, entrySentences(body)]),
  );
  const currentSentences = new Map([...entries].map(([id, body]) => [id, entrySentences(body)]));
  const holders = new Map();
  for (const [id, sentences] of currentSentences) {
    for (const sentence of sentences) {
      if (!holders.has(sentence)) holders.set(sentence, []);
      holders.get(sentence).push(id);
    }
  }

  const moves = new Map();
  for (const [from, sentences] of baselineSentences) {
    for (const sentence of sentences) {
      if (currentSentences.get(from)?.has(sentence)) continue;
      for (const to of holders.get(sentence) ?? []) {
        if (to === from || baselineSentences.get(to)?.has(sentence)) continue;
        if (!moves.has(from)) moves.set(from, { targets: new Set(), sentence });
        moves.get(from).targets.add(to);
      }
    }
  }
  return moves;
}

/**
 * The acknowledgements in one notes file's {@link MOVED_CITATIONS_HEADING}
 * section: `{ acknowledgements: [{ file, id, at }], problems }`. A non-blank
 * line in the section that is not the acknowledgement form, reason included,
 * is a problem rather than a line quietly read as nothing.
 */
export function parseMovedCitationAcknowledgements(rel, text) {
  const acknowledgements = [];
  const problems = [];
  let inSection = false;
  for (const { number, text: line } of scannableLines(text)) {
    const heading = sectionHeading(line);
    if (heading !== null) {
      inSection = heading === MOVED_CITATIONS_HEADING;
      continue;
    }
    // HTML comments, one line or many, never reach here: scannableLines drops
    // raw HTML blocks the way GitHub's CommonMark renderer hides them.
    if (!inSection || line.trim() === "") continue;
    const match = line.trim().match(ACKNOWLEDGEMENT_LINE);
    const words = match?.[3].split(/\s+/) ?? [];
    if (words.length >= 3 && !words.some((word) => PLACEHOLDER.test(word))) {
      acknowledgements.push({ file: match[1], id: match[2], at: `${rel}:${number}` });
    } else {
      problems.push(
        `${rel}:${number} is in "## ${MOVED_CITATIONS_HEADING}" but is not an acknowledgement. ` +
          "Write each as `` `<file>` `<old id>` — <reason> `` with at least three words and no placeholders (pr-notes/README.md).",
      );
    }
  }
  return { acknowledgements, problems };
}
