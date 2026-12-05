/**
 * #4463: the `## Plan Deviation` section — missing, `None`, an item without a
 * link, items with one — and the rollout switch that turns its warning into a
 * failure.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  PLAN_DEVIATION_ENFORCED,
  PLAN_DEVIATION_HEADING,
  ownerAnswerLink,
  planDeviationItems,
  planDeviationVerdict,
  thisRepository,
  validatePlanDeviation as validateFor,
} from "./check-pr-plan-deviation.mjs";
import { readPrNotes } from "./pr-body.mjs";
import {
  isRetirablePrNotesPath,
  misnamedPrNotesHint,
  nonRegularPrNotesPaths,
  quotedPrNotesPaths,
  unretirablePrNotesPaths,
} from "../lib/pr-notes.mjs";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const gate = join(repoRoot, "scripts", "ci", "check-pr-plan-deviation.mjs");
const REPO = "example-owner/example-repo";
const COMMENT_URL = `https://github.com/${REPO}/issues/4463#issuecomment-1234567890`;
/** Every shape test names its repository, so none depends on this checkout's remote. */
const validatePlanDeviation = (text) => validateFor(text, { repository: REPO });

const body = (...sectionLines) =>
  ["## Summary", "", "- does a thing", "", PLAN_DEVIATION_HEADING, "", ...sectionLines, "", "## Risk Level", "", "- [x] Low", ""].join("\n");

describe("validatePlanDeviation", () => {
  it("fails a body with no section", () => {
    expect(() => validatePlanDeviation("## Summary\n\n- a thing\n")).toThrow(/must include ## Plan Deviation/);
  });

  it("fails the template's unfilled section, comment and empty bullet", () => {
    const template = readFileSync(join(repoRoot, ".github", "pull_request_template.md"), "utf8");
    expect(template).toContain(PLAN_DEVIATION_HEADING);
    expect(() => validatePlanDeviation(template)).toThrow(/is empty/);
  });

  it("passes None, in the shapes people write it", () => {
    for (const answer of ["- None", "None", "- **None** — built to the plan.", "- `None`", "* none."]) {
      expect(validatePlanDeviation(body(answer)), answer).toEqual({ outcome: "none" });
    }
  });

  it("does not read a word that merely starts with none as None", () => {
    expect(() => validatePlanDeviation(body("- Nonetheless added a column"))).toThrow(/do not link/);
  });

  it("fails an item with no link to the owner's answer", () => {
    expect(() => validatePlanDeviation(body("- Added a `refundReason` column; the owner agreed in chat."))).toThrow(
      /1 ## Plan Deviation item\(s\) do not link the owner's answer \(first: "Added a `refundReason` column/,
    );
  });

  it("passes items that each link the answer, by comment URL or issue number", () => {
    expect(
      validatePlanDeviation(
        body(`- Added a \`refundReason\` column: [owner](${COMMENT_URL})`, "- Took D2 option (b), not (a): #4470"),
      ),
    ).toEqual({ outcome: "listed", count: 2 });
  });

  it("fails when only some items link the answer", () => {
    expect(() => validatePlanDeviation(body(`- Column: ${COMMENT_URL}`, "- Provider call added"))).toThrow(
      /1 ## Plan Deviation item\(s\).*first: "Provider call added"/,
    );
  });

  it("credits a link on an item's continuation line", () => {
    expect(validatePlanDeviation(body("- Added a money path for credits,", `  approved: ${COMMENT_URL}`))).toEqual({
      outcome: "listed",
      count: 1,
    });
  });

  it("does not take a non-reference as a link", () => {
    for (const fake of [
      "- Column added (see a#12)",
      "- Column added &#123;",
      "- Column added, https://example.com/issues/12",
      `- Column added, https://github.com/${REPO}/blob/main/x.md`,
      // Another repository's issue is not this project's owner answering.
      "- Column added, https://github.com/prisma/prisma/issues/123",
      "- Column added, https://github.com/example-owner/example-repo-fork/issues/12",
      // Link text `#12` is not a bare reference; the target is another repository.
      "- Column added, [#12](https://github.com/prisma/prisma/issues/12)",
    ]) {
      expect(() => validatePlanDeviation(body(fake)), fake).toThrow(/do not link/);
    }
  });

  it("accepts this repository's issue, PR and discussion URLs, and any bare #n", () => {
    for (const shape of [
      `- Column: https://github.com/${REPO}/issues/12`,
      `- Column: https://github.com/${REPO}/pull/12#discussion_r1`,
      `- Column: https://github.com/${REPO}/discussions/12`,
      `- Column: https://github.com/${REPO.toUpperCase()}/issues/12`,
      "- Column: #4470",
      `- Column: [#12](${COMMENT_URL})`,
      // A bare #n is TRUSTED, not resolved (documented in the gate's header):
      // the gate proves a reference was given, a reviewer reads it.
      "- Skipped step #2 of the plan",
    ]) {
      expect(validatePlanDeviation(body(shape)), shape).toEqual({ outcome: "listed", count: 1 });
    }
  });

  it("accepts only #n when the repository is unknown", () => {
    expect(ownerAnswerLink(null).test(COMMENT_URL.replace("#issuecomment-1234567890", ""))).toBe(false);
    expect(ownerAnswerLink(null).test("see #12")).toBe(true);
  });

  it("names the repository from GITHUB_REPOSITORY, else a GitHub origin URL", () => {
    expect(thisRepository({ GITHUB_REPOSITORY: "a/b" })).toBe("a/b");
    expect(thisRepository({}, () => "git@github.com:acme/lodge.git")).toBe("acme/lodge");
    expect(thisRepository({}, () => "https://github.com/acme/lodge")).toBe("acme/lodge");
    expect(thisRepository({}, () => "https://origin.cursor.com/acme/lodge")).toBeNull();
    expect(thisRepository({}, () => { throw new Error("no remote"); })).toBeNull();
  });

  it("keeps a sub-bullet indented under an item as part of that item", () => {
    expect(
      validatePlanDeviation(
        body("- Added a column, owner agreed #4463", "  - it is nullable so old code still reads it"),
      ),
    ).toEqual({ outcome: "listed", count: 1 });
    expect(validatePlanDeviation(body("1. Added a column: #4463", "   - nullable"))).toEqual({
      outcome: "listed",
      count: 1,
    });
  });

  it("still splits sibling items, and a sibling without a link fails", () => {
    expect(() => validatePlanDeviation(body("- Added a column: #4463", " - Added a provider call"))).toThrow(
      /first: "Added a provider call"/,
    );
  });

  it("ignores prose before the first item", () => {
    expect(
      validatePlanDeviation(body("One deviation, agreed with the owner:", "", `- Added a column (${COMMENT_URL})`)),
    ).toEqual({ outcome: "listed", count: 1 });
  });

  it("reads prose as the answer when there is no list", () => {
    expect(validatePlanDeviation(body("None — built to the plan."))).toEqual({ outcome: "none" });
    expect(() => validatePlanDeviation(body("Added a column without asking."))).toThrow(/do not link/);
    expect(() => validatePlanDeviation(body("None, except I added a column"))).toThrow(/do not link/);
  });

  it("keeps a tab-indented sub-bullet inside the item", () => {
    expect(validatePlanDeviation(body("-\tAdded a column #4", "\t- still that column"))).toEqual({
      outcome: "listed",
      count: 1,
    });
  });

  it("does not credit the last item with a later unindented paragraph", () => {
    expect(() => validatePlanDeviation(body("- Kept the plan: #1", "- Changed a column", "", "Both agreed: #12"))).toThrow(
      /first: "Changed a column"/,
    );
    expect(validatePlanDeviation(body("- Changed a column", "", "  owner agreed #12"))).toEqual({
      outcome: "listed",
      count: 1,
    });
  });

  it("skips a thematic break instead of reading it as an item", () => {
    expect(
      validatePlanDeviation(body("- Kept the plan: #1", "* * *", "- Changed a column: #2")),
    ).toEqual({ outcome: "listed", count: 2 });
  });

  it("fails None alongside listed items", () => {
    expect(() => validatePlanDeviation(body("- None", `- Column: ${COMMENT_URL}`))).toThrow(/says `None` and also lists/);
  });

  it("ignores the heading and answers inside HTML comments and code fences", () => {
    const quoted = ["```md", PLAN_DEVIATION_HEADING, "- None", "```", "<!-- ## Plan Deviation\n- None -->", ""].join("\n");
    expect(() => validatePlanDeviation(quoted)).toThrow(/must include/);
    // A longer closing fence still closes. If it did not, the strip would run
    // to the end and the real section below would disappear.
    const longerClose = ["```", PLAN_DEVIATION_HEADING, "- None", "````", PLAN_DEVIATION_HEADING, "", "- Added a column", ""].join("\n");
    expect(() => validatePlanDeviation(longerClose)).toThrow(/do not link/);
  });

  it("does not let a #n inside the template comment satisfy a prose answer", () => {
    const template = readFileSync(join(repoRoot, ".github", "pull_request_template.md"), "utf8");
    const filled = template.replace(/(## Plan Deviation\r?\n)[\s\S]*?\n-\r?\n/, "$1\nAdded a column without asking.\n");
    expect(filled).not.toBe(template);
    expect(() => validatePlanDeviation(filled)).toThrow(/do not link/);
  });

  it("stops the section at the next heading, so a later section's link does not count", () => {
    expect(() =>
      validatePlanDeviation(
        [PLAN_DEVIATION_HEADING, "", "- Added a column", "", "## Linked Issue", "", "- Closes #4463", ""].join("\n"),
      ),
    ).toThrow(/do not link/);
  });

  it("reads a CRLF body", () => {
    expect(validatePlanDeviation(body("- None").replace(/\n/g, "\r\n"))).toEqual({ outcome: "none" });
  });

  it("splits items at top-level bullets and numbered items only", () => {
    expect(planDeviationItems("- a\n  more\n1. b\n    - nested\n")).toEqual(["a\n  more", "b\n    - nested"]);
    expect(planDeviationItems("intro\n- a\n  - child\n- b\n")).toEqual(["a\n  - child", "b"]);
  });
});

describe("planDeviationVerdict: the rollout switch", () => {
  it("enforces the section and keeps the template, workflow and contributor guidance in sync", () => {
    expect(PLAN_DEVIATION_ENFORCED).toBe(true);
    expect(planDeviationVerdict("no section").status).toBe("fail");
    const warningSentences = [
      [".github/pull_request_template.md", "`verify` warns on a missing, empty or unlinked section"],
      [".github/workflows/ci.yml", "WARNING ONLY until `PLAN_DEVIATION_ENFORCED`"],
      ["CONTRIBUTING.md", "Two PR-body checks warn rather than fail"],
    ];
    for (const [path, sentence] of warningSentences) {
      const text = readFileSync(join(repoRoot, path), "utf8").replace(/\s+/g, " ");
      expect([path, text.includes(sentence)]).toEqual([path, !PLAN_DEVIATION_ENFORCED]);
    }
  });

  it("exempts only known, nonempty dependency-only diffs, independent of body", () => {
    for (const changedFiles of [
      ["package.json"], ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"],
      ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"],
    ]) {
      expect(planDeviationVerdict("", { changedFiles })).toMatchObject({ status: "pass", outcome: "dependency-only" });
    }
    for (const changedFiles of [
      null, [], ["README.md"], ["package.json", "docs/note.md"],
      ["package.json", "src/lib/thing.ts"], ["fixtures/package.json"], ["package-lock.json"],
    ]) {
      expect(planDeviationVerdict("", { changedFiles })).toMatchObject({ status: "fail" });
    }
  });

  it("gives the CI entrypoint the pull request's base and head for its exemption", () => {
    const workflow = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    const step = workflow.split("- name: Validate PR plan deviation")[1].split("\n      - name:")[0];
    expect(step).toContain("PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}");
    expect(step).toContain("PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}");
  });

  it("warns while not enforced and fails once enforced, on the same body", () => {
    const unlinked = body("- Added a column");
    expect(planDeviationVerdict(unlinked, { enforced: false, repository: REPO })).toMatchObject({ status: "warn" });
    expect(planDeviationVerdict(unlinked, { enforced: true, repository: REPO })).toMatchObject({ status: "fail" });
    expect(planDeviationVerdict(unlinked, { enforced: true, repository: REPO }).message).toMatch(/do not link/);
  });

  it("passes a good body in either state", () => {
    for (const enforced of [false, true]) {
      expect(planDeviationVerdict(body("- None"), { enforced })).toMatchObject({ status: "pass", outcome: "none" });
    }
  });
});

describe("the CI entrypoint", () => {
  let dir;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const run = (text, diffEnv = {}, cwd) => {
    dir = mkdtempSync(join(tmpdir(), "plan-deviation-"));
    const file = join(dir, "pr-body.md");
    writeFileSync(file, text);
    const env = { ...process.env, PR_BODY_FILE: file };
    for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "PR_NUMBER", "GITHUB_REPOSITORY", "PR_BODY", "PR_BASE_SHA", "PR_HEAD_SHA", "PR_HEAD_REF"]) delete env[key];
    return spawnSync(process.execPath, [gate], { encoding: "utf8", env: { ...env, ...diffEnv }, cwd });
  };

  it.each(["## Summary\n\n- a thing\n", body(""), body("- Added a column")])(
    "fails a missing, empty or unlinked section: %s",
    (text) => {
      const result = run(text);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PR plan deviation check failed:");
      expect(result.stdout).not.toContain("::warning");
    },
  );

  it("does not exempt an unreadable diff even when the body is valid", () => {
    const result = run(body("- None"), { PR_BASE_SHA: "not-a-ref", PR_HEAD_SHA: "HEAD" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("PR plan deviation check failed:");
  });

  it("uses the real diff, including both ends of a rename, regardless of author", () => {
    // The same body must pass for manifests alone, then fail when a file is
    // renamed from outside the allowance into package.json. --name-only would
    // hide that old path and incorrectly grant the exemption.
    const root = mkdtempSync(join(tmpdir(), "plan-diff-"));
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    try {
      git("init", "--quiet");
      git("config", "user.email", "gate-test@example.invalid");
      git("config", "user.name", "Gate Test");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(root, "seed.txt"), "seed\n");
      git("add", "-A");
      git("commit", "--quiet", "-m", "seed");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      git("add", "-A");
      git("commit", "--quiet", "-m", "dependencies");
      const env = { PR_BASE_SHA: base, PR_HEAD_SHA: "HEAD" };
      for (const actor of ["dependabot[bot]", "human-contributor"]) {
        let result = run("", { ...env, GITHUB_ACTOR: actor }, root);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("only dependency manifests and the lockfile changed");
        rmSync(dir, { recursive: true, force: true });
        git("mv", "seed.txt", "package.json");
        git("commit", "--quiet", "-m", "rename source to manifest");
        result = run("", { ...env, GITHUB_ACTOR: actor }, root);
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain("must include ## Plan Deviation");
        rmSync(dir, { recursive: true, force: true });
        // Restore the fixture with a new commit, without rewriting history.
        git("mv", "package.json", "seed.txt");
        git("commit", "--quiet", "-m", "restore fixture");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes a body that answers None", () => {
    const result = run(body("- None"));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PR plan deviation check passed");
    expect(result.stdout).not.toContain("::warning");
  });
});

/**
 * #5308: the section may come from the pull request's notes file,
 * `pr-notes/<branch>.md`, read at its head commit. The description wins when it
 * has the section (owner decision D2), and the file's section is judged by the
 * same rules.
 */
describe("the notes-file fallback (#5308)", () => {
  const notes = (text, path = "pr-notes/lane--x.md") => ({ path, text });

  it("judges the description alone when there is no notes file", () => {
    expect(planDeviationVerdict(body("- None"), { repository: REPO })).toMatchObject({
      status: "pass",
      source: "description",
    });
  });

  it("passes a description without the section when the notes file answers it", () => {
    const verdict = planDeviationVerdict("## Summary\n\n- a thing\n", { repository: REPO, notes: notes(body("- None")) });
    expect(verdict).toMatchObject({ status: "pass", outcome: "none", source: "pr-notes/lane--x.md" });
    expect(verdict.message).toContain("(section read from pr-notes/lane--x.md)");
  });

  it("lets the description win even when its section is wrong and the file's is right", () => {
    const verdict = planDeviationVerdict(body("- Added a column"), { repository: REPO, notes: notes(body("- None")) });
    expect(verdict).toMatchObject({ status: "fail", source: "description" });
    expect(verdict.message).toMatch(/do not link/);
    expect(verdict.message).not.toContain("pr-notes");
  });

  it("reads the notes file only when the description lacks the section", () => {
    const unreadable = () => {
      throw new Error("PR notes file pr-notes/x.md could not be read");
    };
    expect(planDeviationVerdict(body("- None"), { repository: REPO, notes: unreadable })).toMatchObject({
      status: "pass",
      source: "description",
    });
    expect(() => planDeviationVerdict("no section", { repository: REPO, notes: unreadable })).toThrow(/could not be read/);
  });

  it("fails with today's message when neither text has the section", () => {
    const description = "## Summary\n\n- a thing\n";
    const verdict = planDeviationVerdict(description, { repository: REPO, notes: notes("# Notes\n\nnothing here\n") });
    expect(verdict).toMatchObject({ status: "fail", source: "none" });
    expect(verdict.message).toBe(planDeviationVerdict(description, { repository: REPO }).message);
  });

  it("appends the misnamed-file hint only to a section found nowhere", () => {
    const notesHint = " Found pr-notes/alp-1.md; this branch's file is pr-notes/lane--x.md.";
    const missing = planDeviationVerdict("no section", { repository: REPO, notesHint });
    expect(missing).toMatchObject({ status: "fail", source: "none" });
    expect(missing.message).toBe(`${planDeviationVerdict("no section", { repository: REPO }).message}${notesHint}`);
    expect(planDeviationVerdict(body("- Added a column"), { repository: REPO, notesHint }).message).not.toContain(
      "Found pr-notes",
    );
    expect(planDeviationVerdict(body("- None"), { repository: REPO, notesHint })).toMatchObject({ status: "pass" });
  });

  it("fails a notes path the release step cannot retire, whatever the description says", () => {
    for (const path of ["pr-notes/sub/x.md", "pr-notes/x.txt"]) {
      const verdict = planDeviationVerdict(body("- None"), { repository: REPO, changes: [{ status: "A", path }] });
      expect(verdict.status).toBe("fail");
      expect(verdict.message).toContain(`${path} cannot be a notes file`);
    }
    // Deleting one is the fix, and well-formed names and the README pass.
    for (const change of [
      { status: "D", path: "pr-notes/sub/x.md" },
      { status: "A", path: "pr-notes/lane--x.md" },
      { status: "M", path: "pr-notes/README.md" },
    ]) {
      expect(planDeviationVerdict(body("- None"), { repository: REPO, changes: [change] }).status).toBe("pass");
    }
  });

  it("judges an invalid section in the file exactly as one in the description", () => {
    const section = body("- Added a column");
    const fromDescription = planDeviationVerdict(section, { repository: REPO });
    const fromNotes = planDeviationVerdict("no section", { repository: REPO, notes: notes(section) });
    expect(fromNotes.status).toBe("fail");
    expect(fromNotes.message).toBe(`${fromDescription.message} (section read from pr-notes/lane--x.md)`);
  });
});

describe("readPrNotes (#5308)", () => {
  let root;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  /** A repo with a `main` commit and a branch commit holding `files` ({ path: text | { symlink } }). */
  const repoWith = (files, { baseFiles = {} } = {}) => {
    root = mkdtempSync(join(tmpdir(), "pr-notes-"));
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "--quiet", "--initial-branch", "main");
    git("config", "user.email", "gate-test@example.invalid");
    git("config", "user.name", "Gate Test");
    git("config", "commit.gpgsign", "false");
    const write = (entries) => {
      for (const [path, contents] of Object.entries(entries)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        if (typeof contents === "string") writeFileSync(join(root, path), contents);
        else symlinkSync(contents.symlink, join(root, path));
      }
      git("add", "-A");
    };
    writeFileSync(join(root, "seed.txt"), "seed\n");
    write(baseFiles);
    git("commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD");
    write(files);
    git("commit", "--quiet", "--allow-empty", "-m", "head");
    return { base, head: git("rev-parse", "HEAD"), git };
  };
  const read = (branch, range) => readPrNotes({ branch, ...range, cwd: root, warn: () => {} });

  it("maps / to -- and reads only the head commit, not the working tree", () => {
    const range = repoWith({ "pr-notes/lane--x.md": "committed\n" });
    writeFileSync(join(root, "pr-notes", "lane--x.md"), "edited, not committed\n");
    expect(read("lane/x", range)).toEqual({ path: "pr-notes/lane--x.md", text: "committed\n" });
  });

  it("ignores another branch's notes file", () => {
    const range = repoWith({ "pr-notes/other.md": body("- None") });
    expect(read("mine", range)).toBeNull();
  });

  it("returns null with no branch name or one that cannot be a file name", () => {
    const range = repoWith({ "pr-notes/x.md": "notes\n" });
    for (const branch of [undefined, "", "a b", "a;rm", "README"]) expect(read(branch, range)).toBeNull();
  });

  it("refuses a symlink, so the gate fails closed", () => {
    const range = repoWith({ "target.md": body("- None"), "pr-notes/x.md": { symlink: "../target.md" } });
    expect(() => read("x", range)).toThrow(/must be a regular file/);
  });

  it("does not read a file this pull request left as an earlier one merged it", () => {
    const range = repoWith({}, { baseFiles: { "pr-notes/x.md": body("- None") } });
    const warnings = [];
    expect(readPrNotes({ branch: "x", ...range, cwd: root, warn: (m) => warnings.push(m) })).toBeNull();
    expect(warnings.join("\n")).toMatch(/unchanged from the base branch/);
  });

  it("lets the CI entrypoint pass on the notes file named by PR_HEAD_REF", () => {
    const { base, head } = repoWith({ "pr-notes/lane--x.md": body("- None"), "src/thing.ts": "export {};\n" });
    const bodyFile = join(root, "body.md");
    writeFileSync(bodyFile, "## Summary\n\n- a thing\n");
    const env = { ...process.env, PR_BODY_FILE: bodyFile, PR_BASE_SHA: base, PR_HEAD_SHA: head };
    for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "PR_NUMBER", "GITHUB_REPOSITORY", "PR_BODY", "PR_HEAD_REF"]) delete env[key];
    const gateAt = (ref) =>
      spawnSync(process.execPath, [gate], { encoding: "utf8", cwd: root, env: ref ? { ...env, PR_HEAD_REF: ref } : env });
    const passed = gateAt("lane/x");
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout).toContain("(section read from pr-notes/lane--x.md)");
    // Another branch's name, or none, finds no section: the gate fails as before.
    for (const ref of ["lane/y", undefined]) {
      const failed = gateAt(ref);
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain("must include ## Plan Deviation");
    }
    // A misnamed file is pointed at, never read.
    expect(gateAt("lane/y").stderr).toContain("Found pr-notes/lane--x.md; this branch's file is pr-notes/lane--y.md.");
  });

  // Review of #5710: a symlink under pr-notes/ at another name is never read,
  // but merged it would stop the release step, so the PR fails here instead.
  it("fails the CI entrypoint when another pr-notes/ path is a symlink", () => {
    const { base, head } = repoWith({
      "target.md": "x\n",
      "pr-notes/other.md": { symlink: "../target.md" },
      "src/thing.ts": "export {};\n",
    });
    const bodyFile = join(root, "body.md");
    writeFileSync(bodyFile, body("- None"));
    const env = { ...process.env, PR_BODY_FILE: bodyFile, PR_BASE_SHA: base, PR_HEAD_SHA: head, PR_HEAD_REF: "lane/x" };
    for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "PR_NUMBER", "GITHUB_REPOSITORY", "PR_BODY"]) delete env[key];
    const failed = spawnSync(process.execPath, [gate], { encoding: "utf8", cwd: root, env });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("pr-notes/other.md must be a regular file");
  });

  // #5710 review D: without -z, git prints such a path quoted ("pr-notes/...),
  // which once slipped past both path checks and stopped the release step.
  const runGate = ({ base, head }) => {
    const bodyFile = join(root, "body.md");
    writeFileSync(bodyFile, body("- None"));
    const env = { ...process.env, PR_BODY_FILE: bodyFile, PR_BASE_SHA: base, PR_HEAD_SHA: head, PR_HEAD_REF: "lane/x" };
    for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "PR_NUMBER", "GITHUB_REPOSITORY", "PR_BODY"]) delete env[key];
    return spawnSync(process.execPath, [gate], { encoding: "utf8", cwd: root, env });
  };

  it.each([
    ['a double quote', 'pr-notes/a"b.md', '"pr-notes/a\\"b.md"'],
    ["a tab", "pr-notes/a\tb.md", '"pr-notes/a\\tb.md"'],
  ])("fails the CI entrypoint when a pr-notes/ path has %s in its name", (_label, path, printed) => {
    const failed = runGate(repoWith({ [path]: "x\n", "src/thing.ts": "export {};\n" }));
    expect(failed.status, failed.stdout).toBe(1);
    expect(failed.stderr).toContain(`${printed} (as git prints it) has a quote, backslash, tab or other control character`);
  });

  it("passes the CI entrypoint for a pull request that deletes such paths", () => {
    const paths = ['pr-notes/a"b.md', "pr-notes/a\tb.md"];
    const { base, git } = repoWith({}, { baseFiles: Object.fromEntries(paths.map((path) => [path, "x\n"])) });
    git("rm", "--quiet", "--", ...paths);
    git("commit", "--quiet", "-m", "delete");
    const passed = runGate({ base, head: git("rev-parse", "HEAD") });
    expect(passed.status, passed.stderr).toBe(0);
  });

  it("names quoted pr-notes/ paths the pull request writes, and only those", () => {
    const changes = [
      { status: "A", path: '"pr-notes/a\\"b.md"' },
      { status: "D", path: '"pr-notes/c\\tb.md"' },
      { status: "A", path: '"src/a\\"b.ts"' },
      { status: "A", path: "pr-notes/ok.md" },
    ];
    expect(quotedPrNotesPaths(changes)).toEqual(['"pr-notes/a\\"b.md"']);
    expect(quotedPrNotesPaths(changes.slice(1))).toEqual([]);
  });

  it("gets the branch name from the workflow's env, never interpolated into a script", () => {
    const workflow = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    for (const name of ["Validate PR plan deviation", "Validate PR concurrency declaration"]) {
      const step = workflow.split(`- name: ${name}`)[1].split("\n      - name:")[0];
      expect([name, step.includes("PR_HEAD_REF: ${{ github.event.pull_request.head.ref }}")]).toEqual([name, true]);
    }
    // The branch name is the author's text: every use in the workflow is an
    // `env:` value, so none can reach a shell line, `run: |` blocks included.
    const uses = workflow.split("\n").filter((line) => line.includes("head.ref"));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/^\s+PR_HEAD_REF: \$\{\{ github\.event\.pull_request\.head\.ref \}\}$/);
  });

  it("throws on a git failure rather than reading nothing", () => {
    const range = repoWith({ "pr-notes/x.md": "notes\n" });
    expect(() => read("x", { ...range, head: "0".repeat(40) })).toThrow(/could not be read/);
  });
});

describe("pr-notes path helpers (#5710 review)", () => {
  it("hints at a written notes file other than the branch's own, and ignores deletions and the README", () => {
    const changes = [
      { status: "A", path: "pr-notes/alp-842.md" },
      { status: "D", path: "pr-notes/old.md" },
      { status: "M", path: "pr-notes/README.md" },
      { status: "A", path: "src/thing.ts" },
    ];
    expect(misnamedPrNotesHint({ changes, branch: "task/club/alp-842" })).toBe(
      " Found pr-notes/alp-842.md; this branch's file is pr-notes/task--club--alp-842.md.",
    );
    expect(misnamedPrNotesHint({ changes, branch: "alp-842" })).toBe("");
    expect(misnamedPrNotesHint({ changes, branch: undefined })).toBe(
      " Found pr-notes/alp-842.md; this branch's name (unknown) cannot have a notes file.",
    );
    expect(misnamedPrNotesHint({ changes: null, branch: "x" })).toBe("");
  });

  it("accepts exactly the paths the release compiler retires", () => {
    for (const path of ["pr-notes/x.md", "pr-notes/a--b.md", "pr-notes/README.md"]) expect(isRetirablePrNotesPath(path)).toBe(true);
    for (const path of ["pr-notes/a/b.md", "pr-notes/x.txt", "pr-notes/CON.md", "pr-notes/x.md."]) {
      expect(isRetirablePrNotesPath(path)).toBe(false);
    }
    expect(unretirablePrNotesPaths([{ status: "A", path: "pr-notes/a/b.md" }, { status: "D", path: "pr-notes/c/d.md" }])).toEqual([
      "pr-notes/a/b.md",
    ]);
  });

  it("names written pr-notes/ paths that are not a regular file at the head, and only those", () => {
    const entries = {
      "pr-notes/link.md": { mode: "120000", type: "blob" },
      "pr-notes/ok.md": { mode: "100644", type: "blob" },
      "pr-notes/dir.md": { mode: "040000", type: "tree" },
    };
    const entryAt = (path) => entries[path] ?? null;
    const changes = [
      { status: "A", path: "pr-notes/link.md" },
      { status: "M", path: "pr-notes/ok.md" },
      { status: "A", path: "pr-notes/dir.md" },
      { status: "A", path: "pr-notes/gone.md" },
      { status: "D", path: "pr-notes/old.md" },
      { status: "A", path: "src/link.ts" },
    ];
    expect(nonRegularPrNotesPaths({ changes, entryAt })).toEqual(["pr-notes/link.md", "pr-notes/dir.md", "pr-notes/gone.md"]);
    const verdict = planDeviationVerdict(body("- None"), { enforced: true, repository: REPO, changes, notesEntryAt: entryAt });
    expect(verdict.status).toBe("fail");
    expect(verdict.message).toMatch(/^pr-notes\/link\.md, pr-notes\/dir\.md, pr-notes\/gone\.md must be a regular file/);
    expect(
      planDeviationVerdict(body("- None"), { enforced: true, repository: REPO, changes: changes.slice(1, 2), notesEntryAt: entryAt })
        .status,
    ).toBe("pass");
  });
});
