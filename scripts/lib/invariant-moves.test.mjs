import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { auditMovedInvariantCitations, loadChangedNotes } from "../ci/check-doc-index-integrity.mjs";
import { realElapsedMs, linearReadBudgetMs } from "../../src/lib/__tests__/helpers/clock";
import { sectionHeading } from "./markdown-blocks.mjs";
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
  it("keeps wrapped issue numbers but flushes on a heading", () => {
    expect([...entrySentences("The rule in\r\n#5930 applies to every refund made here.\r\n### Next\r\n" + STAYS)])
      .toEqual(["The rule in #5930 applies to every refund made here.", STAYS]);
    expect(entrySentences("The first four words\n## Title\nthen four more words.").size).toBe(0);
  });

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
  const line = `\`src/lib/refunds.ts\` \`${A}\` — still cites history`;
  const parse = (text) => parseMovedCitationAcknowledgements("pr-notes/x.md", text);

  it("reads long whitespace in linear time and trims closing hashes", () => {
    const title = `a${" ".repeat(8000)}x`;
    const start = process.hrtime.bigint();
    const heading = sectionHeading(`## ${title} ###  `);
    expect(realElapsedMs(start)).toBeLessThan(linearReadBudgetMs(title.length));
    expect(heading).toBe(title);
  });

  it("requires exact heading case and level and ignores fenced sections", () => {
    for (const header of [`## ${MOVED_CITATIONS_HEADING.toLowerCase()}`, `### ${MOVED_CITATIONS_HEADING}`]) {
      expect(parse(`${header}\n${line}`).acknowledgements).toEqual([]);
    }
    expect(parse(`~~~\n${notes([line])}~~~`)).toEqual({ acknowledgements: [], problems: [] });
  });

  it("reads both duplicate sections with CRLF and either ASCII dash form", () => {
    const text = ["--", "-"].map((dash) => notes([line.replace("—", dash)])).join("\n");
    const result = parse(text.replaceAll("\n", "\r\n"));
    expect(result.problems).toEqual([]);
    expect(result.acknowledgements).toHaveLength(2);
  });

  it.each(["too short", "TBD", "todo", "x", "n/a", "TODO more later", "x x x", "N/A for now", "tbd for now"])("rejects reason %s", (reason) => {
    expect(parse(notes([line.replace("still cites history", reason)])).problems).toHaveLength(1);
  });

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

const notesOf = (tree, paths) => paths.map((rel) => ({ rel, text: tree.get(rel) }));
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
      ["pr-notes/x.md", notes([`\`src/lib/refunds.ts\` \`${A}\` — still enforces history`])],
    ]);
    expect(audit(tree, ["pr-notes/x.md"])).toHaveLength(1);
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

  it("reads only the changed branch file at HEAD, never a sibling, working edit or retired file", () => {
    git("init", "-q", "-b", "fix/refunds");
    mkdirSync(path.join(repo, "pr-notes"));
    const own = "pr-notes/fix--refunds.md";
    const text = notes([`\`src/lib/refunds.ts\` \`${A}\` — still enforces history`]);
    const commit = (message) => {
      git("add", "-A");
      git("commit", "-q", "-m", message);
    };
    writeFileSync(path.join(repo, "pr-notes/earlier.md"), text);
    commit("base");
    const base = git("rev-parse", "HEAD");
    const pr = { GITHUB_EVENT_NAME: "pull_request", GITHUB_HEAD_REF: "fix/refunds" };
    const auditHead = () => auditMovedInvariantCitations(movedTree(), BASELINE, { notes: loadChangedNotes(repo, base, pr) });
    writeFileSync(path.join(repo, "pr-notes/other.md"), text);
    commit("another branch's notes");
    expect(auditHead()).toEqual([expect.stringContaining("src/lib/refunds.ts:1")]);
    writeFileSync(path.join(repo, own), text);
    commit("own notes");
    expect(loadChangedNotes(repo, base, {})).toEqual([{ rel: own, text }]);
    git("checkout", "-q", "--detach");
    writeFileSync(path.join(repo, own), "uncommitted");
    expect(auditHead()).toEqual([]);
    writeFileSync(path.join(repo, own), `${text}malformed\n`);
    commit("malformed line before retirement");
    git("rm", "-q", own);
    commit("retire notes");
    expect(auditHead()).toEqual([expect.stringContaining("src/lib/refunds.ts:1")]);
  });

  it("on push, reads each merged PR's notes at its head and does not reject an acknowledgement a later PR retargeted", () => {
    const root = mkdtempSync(path.join(repo, "push-"));
    const pushGit = (...args) => git("-C", root, ...args);
    pushGit("init", "-q", "-b", "main");
    pushGit("commit", "-q", "--allow-empty", "-m", "base");
    const base = pushGit("rev-parse", "HEAD");
    const tree = movedTree({ "src/lib/refunds.ts": `// ${B}` });
    const notesFile = { rel: "pr-notes/fix.md", text: notes([`\`src/lib/refunds.ts\` \`${A}\` — still enforces history`]) };
    mkdirSync(path.join(root, "pr-notes"));
    for (const [branch, number] of [["fix", 1], ["retarget", 2]]) {
      pushGit("checkout", "-q", "-b", branch);
      if (branch === "fix") writeFileSync(path.join(root, notesFile.rel), notesFile.text);
      writeFileSync(path.join(root, "refunds.ts"), branch === "fix" ? A : B);
      pushGit("add", "-A");
      pushGit("commit", "-q", "-m", branch);
      pushGit("checkout", "-q", "main");
      pushGit("merge", "--no-ff", branch, "-m", `Merge pull request #${number} from owner/${branch}`);
    }
    // A release in the same push retires the notes file; the merged PR's own
    // head still holds it.
    pushGit("checkout", "-q", "-b", "release");
    pushGit("rm", "-q", notesFile.rel);
    pushGit("commit", "-q", "-m", "retire notes");
    pushGit("checkout", "-q", "main");
    pushGit("merge", "--no-ff", "release", "-m", "Merge pull request #3 from owner/release");
    const loaded = loadChangedNotes(root, base, { GITHUB_EVENT_NAME: "push" });
    expect(loaded).toEqual([notesFile]);
    const options = { notes: loaded, isPush: true };
    expect(auditMovedInvariantCitations(tree, BASELINE, options)).toEqual([]);
    expect(auditMovedInvariantCitations(movedTree(), BASELINE, options)).toEqual([]);
    expect(auditMovedInvariantCitations(movedTree(), BASELINE, { isPush: true })).toHaveLength(1);
  });
});
