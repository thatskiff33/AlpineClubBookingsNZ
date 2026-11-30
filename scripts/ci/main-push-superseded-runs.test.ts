import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseWorkflowYaml } from "./check-workflow-suite-checkout-depth.mjs";

/*
  INV-OPS-021 (owner decision 29 Nov 2026, superseding #5356's queued-only
  rule of 22 Nov 2026): a newer merge cancels `main`'s running and queued runs
  of these workflows, so `main` runs them only for its newest commit. Every
  ordinary push to `main` lands in ONE group (no commit in it) with
  `cancel-in-progress` true. A release merge, whose head commit message names a
  `release/v` branch ("Merge pull request #N from <owner>/release/vX.Y.Z"),
  gets a group of its own (its commit in it) and never cancels, so a later
  merge cannot stop it and `release:cut` finds its images. Pushes to `epic/**`
  keep a group per commit, apart from `main`'s, and never cancel. Pull-request
  runs keep one group per ref and cancel superseded runs. A manual dispatch
  never cancels. The four workflows carry identical expressions (`INV-SSOT`).

  The check evaluates each top-level `concurrency` block for each event rather
  than pinning its text, so an equivalent rewrite passes and a wrong group
  fails. The evaluator knows only the expression shapes a concurrency block
  needs; anything else throws, so an unreadable block fails instead of passing.
*/

const REPO_ROOT = path.resolve(__dirname, "..", "..");
/** The workflows whose superseded main runs GitHub may drop, and whether each also runs on `epic/**` pushes. */
const WORKFLOWS = [
  { file: "ci.yml", epic: true },
  { file: "e2e.yml", epic: true },
  { file: "money-coverage.yml", epic: false },
  { file: "docs-link-check.yml", epic: false },
];

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
/** The head commit messages GitHub sends for an ordinary merge and a release merge (`release:cut`'s branch names). */
const ORDINARY_MERGE = "Merge pull request #5570 from thatskiff33/task/alp-805\n\nReturn focus to controls disabled while busy";
const RELEASE_MERGE = "Merge pull request #5578 from thatskiff33/release/v0.15.0\n\nRelease v0.15.0";
const LATE_RELEASE_MERGE = "Merge pull request #5600 from thatskiff33/release/v0.15.0-late\n\nRelease v0.15.0 late fragments";

/** The `github` context values a concurrency expression may read. */
type GithubContext = Record<string, string>;
type Token = { kind: "string" | "op" | "name"; value: string };
type ExpressionValue = string | boolean;
type ConcurrencyBlock = Record<string, unknown>;

function pushContext(branch: string, sha: string, message = ORDINARY_MERGE): GithubContext {
  return { event_name: "push", ref: `refs/heads/${branch}`, sha, workflow: "Workflow", "event.head_commit.message": message };
}

// GitHub sends no head_commit outside a push: the expression reads null, which contains() treats as "".
function pullRequestContext(number: number, sha: string): GithubContext {
  return { event_name: "pull_request", ref: `refs/pull/${number}/merge`, sha, workflow: "Workflow", "event.head_commit.message": "" };
}

function dispatchContext(sha: string): GithubContext {
  return { event_name: "workflow_dispatch", ref: "refs/heads/main", sha, workflow: "Workflow", "event.head_commit.message": "" };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /\s*(?:('(?:[^']|'')*')|(&&|\|\||==|!=|!|\(|\)|,)|([A-Za-z_][\w.-]*))/y;
  let index = 0;
  while (index < source.length) {
    if (/^\s*$/.test(source.slice(index))) break;
    pattern.lastIndex = index;
    const match = pattern.exec(source);
    if (!match) throw new Error(`Unsupported expression syntax at "${source.slice(index)}"`);
    if (match[1]) tokens.push({ kind: "string", value: match[1].slice(1, -1).replaceAll("''", "'") });
    else if (match[2]) tokens.push({ kind: "op", value: match[2] });
    else tokens.push({ kind: "name", value: match[3] ?? "" });
    index = pattern.lastIndex;
  }
  return tokens;
}

/**
 * A GitHub Actions expression over `github.*`: literals, ==, !=, !, && and ||
 * with their short-circuit values, parentheses, and `contains(text, item)`
 * (case-insensitive, as GitHub's is). No other function is understood.
 */
function evaluateExpression(source: string, github: GithubContext): ExpressionValue {
  const tokens = tokenize(source);
  let position = 0;
  const peekOp = (op: string): boolean => tokens[position]?.kind === "op" && tokens[position]?.value === op;
  const expectOp = (op: string): void => {
    if (!peekOp(op)) throw new Error(`Expected "${op}" in ${source}`);
    position += 1;
  };
  const primary = (): ExpressionValue => {
    const token = tokens[position++];
    if (!token) throw new Error(`Expression ended early: ${source}`);
    if (token.kind === "op" && token.value === "!") return !primary();
    if (token.kind === "op" && token.value === "(") {
      const inner = or();
      expectOp(")");
      return inner;
    }
    if (token.kind === "name" && token.value === "contains" && peekOp("(")) {
      position += 1;
      const text = or();
      expectOp(",");
      const item = or();
      expectOp(")");
      return String(text).toLowerCase().includes(String(item).toLowerCase());
    }
    if (token.kind === "string") return token.value;
    if (token.kind === "name" && token.value === "true") return true;
    if (token.kind === "name" && token.value === "false") return false;
    if (token.kind === "name" && token.value.startsWith("github.")) {
      const key = token.value.slice("github.".length);
      if (!(key in github)) throw new Error(`The census has no value for ${token.value}`);
      return github[key] as string;
    }
    throw new Error(`Unsupported token "${token.value}" in ${source}`);
  };
  const equality = (): ExpressionValue => {
    const left = primary();
    for (const op of ["==", "!="]) {
      if (peekOp(op)) {
        position += 1;
        const same = String(left).toLowerCase() === String(primary()).toLowerCase();
        return op === "==" ? same : !same;
      }
    }
    return left;
  };
  const and = (): ExpressionValue => {
    let value = equality();
    while (peekOp("&&")) {
      position += 1;
      const right = equality();
      value = value ? right : value;
    }
    return value;
  };
  function or(): ExpressionValue {
    let value = and();
    while (peekOp("||")) {
      position += 1;
      const right = and();
      value = value ? value : right;
    }
    return value;
  }
  const value = or();
  if (position !== tokens.length) throw new Error(`Unparsed tail in ${source}`);
  return value;
}

/** A workflow value with its `${{ … }}` parts evaluated; a value that is one expression keeps its type. */
function evaluateValue(value: unknown, github: GithubContext): ExpressionValue {
  const text = String(value);
  const whole = /^\$\{\{(.*)\}\}$/s.exec(text.trim());
  if (whole?.[1] !== undefined && !whole[1].includes("}}")) return evaluateExpression(whole[1], github);
  return text.replace(/\$\{\{(.*?)\}\}/gs, (_, expression: string) => String(evaluateExpression(expression, github)));
}

function cancels(concurrency: ConcurrencyBlock, github: GithubContext): boolean {
  const value = evaluateValue(concurrency["cancel-in-progress"] ?? "false", github);
  return value === true || value === "true";
}

/**
 * Every way a top-level `concurrency` block breaks INV-OPS-021: two ordinary
 * `main` pushes in different groups, or one that does not cancel a run in
 * progress; a release merge that shares a group with another push or cancels;
 * epic pushes that replace each other or join `main`'s group; a pull request
 * whose newer run cannot cancel its older one; a manual dispatch that cancels.
 * Empty when the block keeps the rule.
 */
function concurrencyProblems(
  concurrency: unknown,
  { epic = true, dispatch = false }: { epic?: boolean; dispatch?: boolean } = {},
): string[] {
  if (!concurrency || typeof concurrency !== "object" || typeof (concurrency as ConcurrencyBlock).group !== "string") {
    return ["has no top-level concurrency block with a group"];
  }
  const block = concurrency as ConcurrencyBlock & { group: string };
  const problems: string[] = [];
  const group = (github: GithubContext): string => String(evaluateValue(block.group, github));

  const mainFirst = group(pushContext("main", SHA_A));
  const mainSecond = group(pushContext("main", SHA_B));
  if (mainFirst !== mainSecond) {
    problems.push(`two pushes to main fall in different groups ("${mainFirst}", "${mainSecond}"), so a newer merge cannot cancel the older run`);
  }
  if (mainFirst.includes(SHA_A) || mainSecond.includes(SHA_B)) problems.push(`a push to main has the group "${mainFirst}", which names its commit`);
  if (!cancels(block, pushContext("main", SHA_B))) problems.push("a push to main does not cancel the run in progress in its group");

  // A release merge: its own group, never shared with an ordinary push or another release, never cancelling.
  for (const [label, message] of [
    ["a release merge", RELEASE_MERGE],
    ["a late-fragment release merge", LATE_RELEASE_MERGE],
  ] as const) {
    const release = group(pushContext("main", SHA_A, message));
    // The merge after it, of another commit, is the one that must not reach the release run.
    if (release === mainSecond) problems.push(`${label} and a later ordinary push to main share the group "${release}", so the later merge cancels the release run`);
    if (!release.includes(SHA_A)) problems.push(`${label} has the group "${release}", which does not name its commit`);
    else if (release === group(pushContext("main", SHA_B, message))) problems.push(`two release merges share the group "${release}"`);
    if (cancels(block, pushContext("main", SHA_A, message))) problems.push(`${label} cancels a run in progress in its group`);
  }

  if (epic) {
    const first = group(pushContext("epic/example", SHA_A));
    const second = group(pushContext("epic/example", SHA_B));
    if (first === second) problems.push(`two pushes to epic/example share the group "${first}", so one run replaces the other`);
    if (!first.includes(SHA_A)) problems.push(`a push to epic/example has the group "${first}", which does not name its commit`);
    if (cancels(block, pushContext("epic/example", SHA_B))) problems.push("a push to epic/example cancels a run in progress in its group");
    // An epic branch is usually cut at main's tip, so both push the same commit.
    if (first === mainFirst) problems.push(`a push to main and a push to epic/example of one commit share the group "${mainFirst}"`);
  }

  const older = group(pullRequestContext(7, SHA_A));
  const newer = group(pullRequestContext(7, SHA_B));
  if (older !== newer) problems.push(`a pull request's two runs fall in different groups ("${older}", "${newer}"), so the newer cannot cancel the older`);
  if (older === group(pullRequestContext(8, SHA_A))) {
    problems.push(`two pull requests share the group "${older}"`);
  }
  if (older === mainFirst) problems.push(`a pull request shares main's push group "${mainFirst}"`);
  if (!cancels(block, pullRequestContext(7, SHA_B))) problems.push("a pull request's newer run does not cancel its older one");

  if (dispatch && cancels(block, dispatchContext(SHA_B))) problems.push("a manual dispatch cancels a run in progress in its group");
  return problems;
}

/** The last `${{ … }}` of a group: the part that sorts pushes, pull requests and release merges. */
function groupSuffix(group: string): string {
  const parts = group.match(/\$\{\{.*?\}\}/gs) ?? [];
  return parts.at(-1) ?? "";
}

/** The group shape this repository's CI used before #5356, kept so the census proves it now fails. */
const PER_COMMIT_GROUP = "ci-${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'push' && github.sha || 'shared' }}";
/** #5356's group: every main push in one group, release merges included. */
const QUEUED_ONLY_GROUP = "ci-${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'push' && github.ref != 'refs/heads/main' && github.sha || github.event_name }}";
const PR_ONLY_CANCEL = "${{ github.event_name == 'pull_request' }}";
const NEW_GROUP =
  "ci-${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'push' && (github.ref != 'refs/heads/main' || contains(github.event.head_commit.message, '/release/v')) && github.sha || github.event_name }}";
const NEW_CANCEL =
  "${{ github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main' && !contains(github.event.head_commit.message, '/release/v')) }}";
/** The new rule with its release clause dropped from both expressions. */
const MAIN_CANCEL_NO_RELEASE = "${{ github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main') }}";

const releaseGroupProblems = (group: string) => [
  `a release merge and a later ordinary push to main share the group "${group}", so the later merge cancels the release run`,
  `a release merge has the group "${group}", which does not name its commit`,
];
const lateReleaseGroupProblems = (group: string) => [
  `a late-fragment release merge and a later ordinary push to main share the group "${group}", so the later merge cancels the release run`,
  `a late-fragment release merge has the group "${group}", which does not name its commit`,
];

describe("INV-OPS-021: a newer merge cancels main's runs, except a release merge's", () => {
  const parsed = WORKFLOWS.map(({ file, epic }) => ({
    file,
    epic,
    workflow: parseWorkflowYaml(readFileSync(path.join(REPO_ROOT, ".github", "workflows", file), "utf8")),
  }));

  for (const { file, epic, workflow } of parsed) {
    it(`${file} cancels superseded main and pull-request runs, and never a release merge's or an epic push's`, () => {
      // The census is vacuous unless the workflow really runs on these events.
      const on = workflow.on as { push?: { branches?: string[] }; pull_request?: unknown; workflow_dispatch?: unknown };
      expect(on.push?.branches).toContain("main");
      expect(on).toHaveProperty("pull_request");
      expect(on.push?.branches?.includes("epic/**") ?? false, `${file}'s epic/** push trigger`).toBe(epic);
      const dispatch = Object.hasOwn(on, "workflow_dispatch");
      expect(concurrencyProblems(workflow.concurrency, { epic, dispatch }), `${file} breaks INV-OPS-021`).toEqual([]);
    });
  }

  it("states the release test once: every workflow carries the same cancel expression and group suffix (INV-SSOT)", () => {
    const blocks = parsed.map(({ file, workflow }) => {
      const concurrency = workflow.concurrency as { group: string; "cancel-in-progress": string };
      return { file, cancel: String(concurrency["cancel-in-progress"]), suffix: groupSuffix(String(concurrency.group)) };
    });
    const [first] = blocks;
    expect(first?.suffix).toContain("/release/v");
    for (const block of blocks) {
      expect(block.cancel, `${block.file}'s cancel-in-progress differs from ${first?.file}'s`).toBe(first?.cancel);
      expect(block.suffix, `${block.file}'s group suffix differs from ${first?.file}'s`).toBe(first?.suffix);
    }
  });

  it("accepts the new rule and refuses #5356's queued-only rule it replaced", () => {
    expect(concurrencyProblems({ group: NEW_GROUP, "cancel-in-progress": NEW_CANCEL }, { dispatch: true })).toEqual([]);
    const shared = "ci-Workflow-refs/heads/main-push";
    expect(concurrencyProblems({ group: QUEUED_ONLY_GROUP, "cancel-in-progress": PR_ONLY_CANCEL })).toEqual([
      "a push to main does not cancel the run in progress in its group",
      ...releaseGroupProblems(shared),
      ...lateReleaseGroupProblems(shared),
    ]);
  });

  it("refuses the rule with its release clause dropped, which lets a later merge cancel a release run", () => {
    const shared = "ci-Workflow-refs/heads/main-push";
    expect(concurrencyProblems({ group: QUEUED_ONLY_GROUP, "cancel-in-progress": MAIN_CANCEL_NO_RELEASE })).toEqual([
      ...releaseGroupProblems(shared),
      "a release merge cancels a run in progress in its group",
      ...lateReleaseGroupProblems(shared),
      "a late-fragment release merge cancels a run in progress in its group",
    ]);
    // The release group alone is not enough: a release run must not cancel either.
    expect(concurrencyProblems({ group: NEW_GROUP, "cancel-in-progress": MAIN_CANCEL_NO_RELEASE })).toEqual([
      "a release merge cancels a run in progress in its group",
      "a late-fragment release merge cancels a run in progress in its group",
    ]);
  });

  it("refuses the per-commit main group of #4989", () => {
    expect(concurrencyProblems({ group: PER_COMMIT_GROUP, "cancel-in-progress": NEW_CANCEL })).toEqual([
      `two pushes to main fall in different groups ("ci-Workflow-refs/heads/main-${SHA_A}", "ci-Workflow-refs/heads/main-${SHA_B}"), so a newer merge cannot cancel the older run`,
      `a push to main has the group "ci-Workflow-refs/heads/main-${SHA_A}", which names its commit`,
    ]);
  });

  it("refuses a block that cancels everything, release merges and epic pushes included", () => {
    const group = "docs-Workflow-refs/heads/main";
    expect(concurrencyProblems({ group: "docs-${{ github.workflow }}-${{ github.ref }}", "cancel-in-progress": "true" }, { epic: false, dispatch: true })).toEqual([
      ...releaseGroupProblems(group),
      "a release merge cancels a run in progress in its group",
      ...lateReleaseGroupProblems(group),
      "a late-fragment release merge cancels a run in progress in its group",
      "a manual dispatch cancels a run in progress in its group",
    ]);
  });

  it("refuses a group that drops the commit for epic pushes too", () => {
    expect(
      concurrencyProblems({
        group: "ci-${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'push' && contains(github.event.head_commit.message, '/release/v') && github.sha || github.event_name }}",
        "cancel-in-progress": NEW_CANCEL,
      }),
    ).toEqual([
      'two pushes to epic/example share the group "ci-Workflow-refs/heads/epic/example-push", so one run replaces the other',
      'a push to epic/example has the group "ci-Workflow-refs/heads/epic/example-push", which does not name its commit',
    ]);
  });

  it("refuses a group without the ref, which puts every pull request in one group", () => {
    expect(
      concurrencyProblems({
        group: "ci-${{ github.event_name == 'push' && (github.ref != 'refs/heads/main' || contains(github.event.head_commit.message, '/release/v')) && github.sha || github.event_name }}",
        "cancel-in-progress": NEW_CANCEL,
      }),
    ).toEqual(['two pull requests share the group "ci-pull_request"']);
  });

  it("refuses a fix that stops main and pull requests cancelling", () => {
    expect(concurrencyProblems({ group: NEW_GROUP, "cancel-in-progress": "false" })).toEqual([
      "a push to main does not cancel the run in progress in its group",
      "a pull request's newer run does not cancel its older one",
    ]);
  });

  it("evaluates contains() case-insensitively, as GitHub does, and treats a missing head commit as empty", () => {
    expect(evaluateExpression("contains(github.event.head_commit.message, '/RELEASE/V')", pushContext("main", SHA_A, RELEASE_MERGE))).toBe(true);
    expect(evaluateExpression("!contains(github.event.head_commit.message, '/release/v')", pullRequestContext(7, SHA_A))).toBe(true);
  });

  it("refuses an expression it cannot evaluate rather than passing it", () => {
    expect(() => concurrencyProblems({ group: "ci-${{ format('{0}', github.ref) }}" })).toThrow(/Unsupported/);
    expect(() => concurrencyProblems({ group: "ci-${{ github.head_ref }}" })).toThrow(/no value for github.head_ref/);
    expect(() => concurrencyProblems({ group: "ci-${{ (github.ref }}" })).toThrow(/Expected "\)"/);
  });
});
