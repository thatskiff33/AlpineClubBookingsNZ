import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { auditMovedInvariantCitations, loadChangedNotes } from "../ci/check-doc-index-integrity.mjs";
import { changedPrNotesFiles } from "./pr-notes.mjs";
import {
  MOVED_CITATIONS_HEADING,
  detectInvariantMoves,
  entrySentences,
  parseMovedCitationAcknowledgements,
} from "./invariant-moves.mjs";

/*
  ALP-1029: when a change moves invariant text from one id to another, every
  citation of the old id is retargeted or acknowledged in the change's own
  pr-notes file. The ids below are assembled at run time under a fixture
  prefix, so this file's source holds no citation-shaped token and
  `CITATION_EXEMPT_FILES` does not have to grow.
*/

const PREFIX = "TMV";
const id = (number) => ["INV", PREFIX, String(number).padStart(3, "0")].join("-");
const A = id(1);
const B = id(2);
const C = id(3);

const MOVED =
  "A refund that crosses a settlement boundary is recorded against the original payment.";
const STAYS =
  "Every refund is written to the ledger before the provider is asked to send it.";
const OTHER =
  "A waitlisted booking never holds a bed until an officer confirms its offer.";

const INVARIANT_FILE = "docs/invariants/fixture.md";
const INDEX = "docs/DOMAIN_INVARIANTS.md";

/** An invariant file with one `##` entry per `[id, body]` pair. */
function invariantFile(entries) {
  return ["# Fixture", "", ...entries.flatMap(([entryId, body]) => [`## ${entryId}`, "", body, ""])].join("\n");
}

function index(ids) {
  return ["# Index", "", "| Id | Rule |", "| --- | --- |", ...ids.map((entryId) => `| \`${entryId}\` | A rule. |`), ""].join("\n");
}

const BASELINE = new Map([
  [INVARIANT_FILE, invariantFile([[A, `${STAYS} ${MOVED}`], [B, OTHER]])],
]);

/** The tree after moving MOVED from A to B, plus whatever else `extra` adds. */
function movedTree(extra = {}) {
  return new Map([
    [INVARIANT_FILE, invariantFile([[A, `${STAYS} Moved to ${B}.`], [B, `${OTHER} ${MOVED}`]])],
    [INDEX, index([A, B])],
    ["src/lib/refunds.ts", `// Enforces ${A}.\nexport const x = 1;\n`],
    ...Object.entries(extra),
  ]);
}

function notes(lines) {
  return ["## Plan Deviation", "", "None", "", `## ${MOVED_CITATIONS_HEADING}`, "", ...lines, ""].join("\n");
}

const entriesOf = (pairs) => new Map(pairs);

describe("entrySentences", () => {
  it("joins wrapped lines, normalises whitespace and drops list markers", () => {
    const body = `- A refund that crosses a settlement\n  boundary   is recorded against the original payment.`;
    expect([...entrySentences(body)]).toEqual([MOVED]);
  });

  it("ignores a sentence under eight words, so short boilerplate never records a move", () => {
    expect(entrySentences("See the guide for detail. Superseded by the next rule.").size).toBe(0);
  });
});

describe("detectInvariantMoves", () => {
  it("records a sentence that left one id and now sits under another", () => {
    const moves = detectInvariantMoves(
      entriesOf([[A, `${STAYS} ${MOVED}`], [B, OTHER]]),
      entriesOf([[A, STAYS], [B, `${OTHER} ${MOVED}`]]),
    );
    expect([...moves.keys()]).toEqual([A]);
    expect([...moves.get(A).targets]).toEqual([B]);
    expect(moves.get(A).sentence).toBe(MOVED);
  });

  it("records a move into an id the change creates", () => {
    const moves = detectInvariantMoves(
      entriesOf([[A, `${STAYS} ${MOVED}`]]),
      entriesOf([[A, STAYS], [C, MOVED]]),
    );
    expect([...moves.get(A).targets]).toEqual([C]);
  });

  it("records nothing for an unchanged entry", () => {
    const entries = entriesOf([[A, `${STAYS} ${MOVED}`], [B, OTHER]]);
    expect(detectInvariantMoves(entries, new Map(entries)).size).toBe(0);
  });

  it("records nothing when a sentence is copied to another id and stays under its own", () => {
    const moves = detectInvariantMoves(
      entriesOf([[A, `${STAYS} ${MOVED}`], [B, OTHER]]),
      entriesOf([[A, `${STAYS} ${MOVED}`], [B, `${OTHER} ${MOVED}`]]),
    );
    expect(moves.size).toBe(0);
  });

  it("records nothing when a sentence is only reworded in place", () => {
    const moves = detectInvariantMoves(
      entriesOf([[A, MOVED], [B, OTHER]]),
      entriesOf([[A, MOVED.replace("original payment", "first payment")], [B, OTHER]]),
    );
    expect(moves.size).toBe(0);
  });

  it("records nothing when the sentence already sat under the other id at the baseline", () => {
    const moves = detectInvariantMoves(
      entriesOf([[A, `${STAYS} ${MOVED}`], [B, `${OTHER} ${MOVED}`]]),
      entriesOf([[A, STAYS], [B, `${OTHER} ${MOVED}`]]),
    );
    expect(moves.size).toBe(0);
  });

  it("records nothing when a moved sentence is shorter than eight words", () => {
    const moves = detectInvariantMoves(
      entriesOf([[A, `${STAYS} Refunds settle on the payment.`], [B, OTHER]]),
      entriesOf([[A, STAYS], [B, `${OTHER} Refunds settle on the payment.`]]),
    );
    expect(moves.size).toBe(0);
  });
});

describe("parseMovedCitationAcknowledgements", () => {
  it("reads each line of the section and nothing outside it", () => {
    const text = `${notes([`- \`src/lib/refunds.ts\` \`${A}\` — names the rule's history`])}\n## Other\n\n\`src/x.ts\` \`${B}\` — not read\n`;
    const { acknowledgements, problems } = parseMovedCitationAcknowledgements("pr-notes/x.md", text);
    expect(problems).toEqual([]);
    expect(acknowledgements).toEqual([{ file: "src/lib/refunds.ts", id: A, at: "pr-notes/x.md:7" }]);
  });

  it("refuses a line in the section that is not the acknowledgement form, or has no reason", () => {
    const { acknowledgements, problems } = parseMovedCitationAcknowledgements(
      "pr-notes/x.md",
      notes([`\`src/lib/refunds.ts\` \`${A}\``, "the refunds file still cites it"]),
    );
    expect(acknowledgements).toEqual([]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("pr-notes/x.md:7");
  });

  it("ignores HTML comments in the section, a multi-line one included", () => {
    const { acknowledgements, problems } = parseMovedCitationAcknowledgements(
      "pr-notes/x.md",
      notes([
        `<!-- \`src/lib/refunds.ts\` \`${A}\` — a one-line comment -->`,
        "<!--",
        `\`src/lib/refunds.ts\` \`${B}\` — hidden in a multi-line comment`,
        "a template hint that is not an acknowledgement",
        "-->",
      ]),
    );
    expect(problems).toEqual([]);
    expect(acknowledgements).toEqual([]);
  });
});

describe("changedPrNotesFiles", () => {
  it("reads the notes files a change adds or edits, never one it deletes or the README", () => {
    expect(
      changedPrNotesFiles([
        { status: "A", path: "pr-notes/new.md" },
        { status: "M", path: "pr-notes/edited.md" },
        { status: "D", path: "pr-notes/gone.md" },
        { status: "M", path: "pr-notes/README.md" },
        { status: "M", path: "docs/README.md" },
      ]),
    ).toEqual(["pr-notes/new.md", "pr-notes/edited.md"]);
  });
});

/** The notes files of `tree` named in `paths`, as the change's own and still in the tree. */
const notesOf = (tree, paths) => paths.map((rel) => ({ rel, text: tree.get(rel), current: true }));
const audit = (tree, paths = [], baseline = BASELINE) =>
  auditMovedInvariantCitations(tree, baseline, { notes: notesOf(tree, paths) });

describe("auditMovedInvariantCitations", () => {
  it("flags a citation of the moved-from id, naming the file, the new id and the fix", () => {
    const problems = audit(movedTree());
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${A} at src/lib/refunds.ts:1`);
    expect(problems[0]).toContain(B);
    expect(problems[0]).toContain(MOVED_CITATIONS_HEADING);
  });

  it("never flags the old id's own heading, its index row or its word-budget row", () => {
    const tree = movedTree({
      "docs/invariants/WORD_BUDGETS.md": `| Id | Ceiling |\n| --- | --- |\n| \`${A}\` | 320 |\n`,
    });
    tree.delete("src/lib/refunds.ts");
    expect(audit(tree)).toEqual([]);
  });

  it("never flags a mention inside the old entry or the entry that received its text", () => {
    const tree = movedTree();
    tree.delete("src/lib/refunds.ts");
    tree.set(
      INVARIANT_FILE,
      invariantFile([[A, `${STAYS} Moved to ${B}; ${A} keeps the rest.`], [B, `${OTHER} ${MOVED} Split from ${A}.`]]),
    );
    expect(audit(tree)).toEqual([]);
  });

  it("leaves records of earlier changes alone: notes, changelog fragments and the changelog", () => {
    const tree = movedTree({
      "pr-notes/old.md": `Moved a sentence out of ${A}.\n`,
      "changelog.d/1-x.md": `Split ${A}.\n`,
      "CHANGELOG.md": `- Split ${A}.\n`,
    });
    tree.delete("src/lib/refunds.ts");
    expect(audit(tree)).toEqual([]);
  });

  it("passes a citation acknowledged in a notes file the change writes", () => {
    const tree = movedTree({
      "pr-notes/x.md": notes([`\`src/lib/refunds.ts\` \`${A}\` — the comment names the rule's origin`]),
    });
    expect(audit(tree, ["pr-notes/x.md"])).toEqual([]);
  });

  it("does not read an acknowledgement from a notes file the change did not write", () => {
    const tree = movedTree({
      "pr-notes/old.md": notes([`\`src/lib/refunds.ts\` \`${A}\` — from an earlier change`]),
    });
    expect(audit(tree)).toHaveLength(1);
  });

  it("fails an acknowledgement that matches no remaining citation", () => {
    const tree = movedTree({
      "pr-notes/x.md": notes([
        `\`src/lib/refunds.ts\` \`${A}\` — kept on purpose`,
        `\`src/lib/gone.ts\` \`${A}\` — this file no longer cites it`,
      ]),
    });
    const problems = audit(tree, ["pr-notes/x.md"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("pr-notes/x.md:8");
    expect(problems[0]).toContain("src/lib/gone.ts");
  });

  it("fails an acknowledgement when the change moves nothing", () => {
    const tree = new Map([
      [INVARIANT_FILE, BASELINE.get(INVARIANT_FILE)],
      ["src/lib/refunds.ts", `// Enforces ${A}.\n`],
      ["pr-notes/x.md", notes([`\`src/lib/refunds.ts\` \`${A}\` — stale`])],
    ]);
    expect(audit(tree, ["pr-notes/x.md"])).toHaveLength(1);
  });

  it("reads, but does not judge, the notes of a change a release has since retired", () => {
    const retired = notes([
      `\`src/lib/refunds.ts\` \`${A}\` — kept on purpose`,
      `\`src/lib/gone.ts\` \`${A}\` — nobody can edit this file now`,
    ]);
    const problems = auditMovedInvariantCitations(movedTree(), BASELINE, {
      notes: [{ rel: "pr-notes/x.md", text: retired, current: false }],
    });
    expect(problems).toEqual([]);
  });

  it("does not judge a move the baseline already holds", () => {
    const after = movedTree().get(INVARIANT_FILE);
    expect(audit(movedTree(), [], new Map([[INVARIANT_FILE, after]]))).toEqual([]);
  });
});

describe("loadChangedNotes", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "invariant-moves-"));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();

  it("reads every notes file the range wrote, a retired one from its last commit", () => {
    git("init", "-q", "-b", "main");
    mkdirSync(path.join(repo, "pr-notes"));
    writeFileSync(path.join(repo, "pr-notes", "README.md"), "readme\n");
    writeFileSync(path.join(repo, "pr-notes", "earlier.md"), "earlier\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(repo, "pr-notes", "kept.md"), "kept\n");
    writeFileSync(path.join(repo, "pr-notes", "retired.md"), "first\n");
    writeFileSync(path.join(repo, "pr-notes", "README.md"), "readme, edited\n");
    git("add", "-A");
    git("commit", "-q", "-m", "a change");
    writeFileSync(path.join(repo, "pr-notes", "retired.md"), "second\n");
    git("commit", "-q", "-am", "the change again");
    git("rm", "-q", "pr-notes/retired.md");
    git("commit", "-q", "-m", "a release retires it");

    const files = new Map([["pr-notes/kept.md", "kept, in the working tree\n"]]);
    expect(loadChangedNotes(repo, base, files).sort((a, b) => a.rel.localeCompare(b.rel))).toEqual([
      { rel: "pr-notes/kept.md", text: "kept, in the working tree\n", current: true },
      { rel: "pr-notes/retired.md", text: "second\n", current: false },
    ]);
  });
});
