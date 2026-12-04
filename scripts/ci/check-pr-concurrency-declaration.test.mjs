import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import {
  REQUIRED_FIELDS,
  concurrencyConstructsIn,
  gitContentsReader,
  isConcurrencySensitiveChange,
  isConcurrencySensitivePath,
  validateConcurrencyDeclaration,
} from "./check-pr-concurrency-declaration.mjs";
// `selectPrBody` moved to the shared PR-body module when the changelog fragment
// gate (#2452) needed the same live-body behaviour; its contract is unchanged.
// `gitDiffChangedFiles` is the shared diff invocation both gates now use.
import { gitDiffChangedFiles, parseNameStatus, selectPrBody } from "./pr-body.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const gateScript = join(repoRoot, "scripts", "ci", "check-pr-concurrency-declaration.mjs");

/**
 * Run the gate's REAL command-line entrypoint over a throwaway repo, the way the
 * `verify` job runs it. Unit-calling `validateConcurrencyDeclaration` cannot see
 * the entrypoint's own job — turning a git range into the changed-path list —
 * and that is exactly where the rename blindness below lived.
 *
 * The GitHub API inputs are blanked so `fetchLivePrBody` returns null and the
 * gate reads `PR_BODY`; otherwise a run inside Actions would try to fetch a live
 * body for whatever PR happened to be in the environment.
 */
function runGateEntrypoint(root, { body, base, head }) {
  const result = spawnSync(process.execPath, [gateScript], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PR_BODY: body,
      PR_BASE_SHA: base,
      PR_HEAD_SHA: head,
      PR_NUMBER: "",
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
      GITHUB_REPOSITORY: "",
      PR_HEAD_REF: "",
    },
  });
  return { ...result, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/**
 * A throwaway two-commit repo whose second commit adds `relPath`. `core.quotePath`
 * is pinned to git's DEFAULT (true) locally, so the `-c core.quotePath=false` in
 * `gitDiffChangedFiles` — a command-line `-c` beats local config — is the only
 * thing keeping a non-ASCII path from arriving C-quoted. The same fixture exists
 * in `check-pr-changelog-fragment.test.mjs`.
 */
function makeRepoAdding(relPath) {
  const root = mkdtempSync(join(tmpdir(), "quoted-path-gate-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "--quiet");
  git("config", "user.email", "gate-test@example.invalid");
  git("config", "user.name", "Gate Test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.quotePath", "true");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(root, "seed.txt"), "seed\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "seed");
  mkdirSync(join(root, dirname(relPath)), { recursive: true });
  writeFileSync(join(root, relPath), "export const value = 1;\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "add file");
  return root;
}

const heading = "## Concurrency And Lock Impact";
const complete = `${heading}

- Writer class(es), canonical lock key(s), and acquisition order: cancel; global -> lodge
- Immutable pre-lock key source and mutable under-lock re-read: immutable lodgeId; full re-read
- Status-guarded claim and proof that a lost claim runs no side effect: updateMany; count=0 exits
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #1911 uses the same lodge helper; race test passes
- Provider calls inside a transaction (write \`None\`, or justify the bounded exception from \`docs/CONCURRENCY_AND_LOCKING.md\`): None

## Residual Risks
`;

// A body that mirrors the REAL template: all five field bullets present, but
// fields 1-3 are left empty, field 4 carries only a `#number`, and field 5 has
// a value. Before the horizontal-whitespace fix, `\s` in the required-field
// regex consumed the newline after an empty bullet and captured the NEXT bullet
// line as the field value, so this bypassed the gate. It must now throw.
function blankFieldExploit(newline) {
  return [
    heading,
    "",
    "- Writer class(es), canonical lock key(s), and acquisition order:",
    "- Immutable pre-lock key source and mutable under-lock re-read:",
    "- Status-guarded claim and proof that a lost claim runs no side effect:",
    "- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #123",
    "- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None",
    "",
    "## Residual Risks",
    "",
  ].join(newline);
}

describe("PR concurrency declaration gate", () => {
  it("accepts a complete declaration with numbered compatibility evidence", () => {
    expect(() => validateConcurrencyDeclaration(complete)).not.toThrow();
  });

  it("accepts a complete declaration whose bullets use CRLF line endings", () => {
    expect(() => validateConcurrencyDeclaration(complete.replace(/\n/g, "\r\n"))).not.toThrow();
  });

  it("accepts an explicitly checked N/A declaration", () => {
    expect(() =>
      validateConcurrencyDeclaration(`${heading}\n\n- [x] N/A — docs-only change.\n`, [
        "docs/agents/CODEX_WORKFLOW.md",
      ]),
    ).not.toThrow();
  });

  it("rejects N/A when a concurrency-sensitive path changed", () => {
    expect(() =>
      validateConcurrencyDeclaration(`${heading}\n\n- [x] N/A — no impact.\n`, [
        "src/lib/booking-cancel.ts",
      ]),
    ).toThrow(/cannot use N\/A/);
    // The message must NAME the offending files, or an author on a 40-file PR
    // has no way to tell which one made N/A untrue.
    expect(() =>
      validateConcurrencyDeclaration(`${heading}\n\n- [x] N/A — no impact.\n`, [
        "docs/README.md",
        "src/lib/booking-cancel.ts",
      ]),
    ).toThrow(/sensitive paths: src\/lib\/booking-cancel\.ts/);
  });

  it("rejects template placeholders and unnumbered compatibility claims", () => {
    expect(() => validateConcurrencyDeclaration(`${heading}\n\n- Writer class(es), canonical lock key(s), and acquisition order:\n`)).toThrow(
      /no value on its own line/,
    );
    expect(() =>
      validateConcurrencyDeclaration(complete.replace("#1911", "recent work")),
    ).toThrow(/PR number/);
  });

  it("rejects the real-template blank-field bypass (LF) where only field 4 is filled", () => {
    expect(() => validateConcurrencyDeclaration(blankFieldExploit("\n"))).toThrow(
      /no value on its own line/,
    );
  });

  it("rejects the real-template blank-field bypass (CRLF) where only field 4 is filled", () => {
    expect(() => validateConcurrencyDeclaration(blankFieldExploit("\r\n"))).toThrow(
      /no value on its own line/,
    );
  });

  it("finds the real heading even when the body quotes the heading text in prose", () => {
    // A PR body that EXPLAINS this gate will quote its heading. A plain indexOf
    // matches that mention first, so the section starts mid-prose, runs to the
    // next `## `, and every field reports missing while the real declaration
    // sits untouched below. Found by running this gate against its own PR body.
    const quotedFirst = [
      "Verified the error for a reworded heading:",
      "`PR body must include ## Concurrency And Lock Impact`.",
      "",
      "## Some Other Section",
      "",
      "- nothing to declare here",
      "",
      complete,
    ].join("\n");

    expect(() => validateConcurrencyDeclaration(quotedFirst)).not.toThrow();
  });

  it("does not accept a value that sits on the line after the label", () => {
    const nextLineValue = [
      heading,
      "",
      "- Writer class(es), canonical lock key(s), and acquisition order:",
      "  cancel; global -> lodge",
      "- Immutable pre-lock key source and mutable under-lock re-read: x",
      "- Status-guarded claim and proof that a lost claim runs no side effect: x",
      "- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #1",
      "- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None",
      "",
    ].join("\n");
    // The message must SAY SO. A bare "complete this field" sent an author who
    // believed the field was filled round four CI cycles re-guessing the format
    // (#2634, #2640), so the same-line rule is asserted here as part of the
    // contract rather than left as a comment in the matcher.
    expect(() => validateConcurrencyDeclaration(nextLineValue)).toThrow(
      /SAME line as the label/,
    );
    expect(() => validateConcurrencyDeclaration(nextLineValue)).toThrow(
      /pnpm run pr:check/,
    );
  });

  it("rejects a field whose value is only whitespace", () => {
    const whitespaceValue = complete.replace(
      "acquisition order: cancel; global -> lodge",
      "acquisition order:    ",
    );
    expect(() => validateConcurrencyDeclaration(whitespaceValue)).toThrow(
      /no value on its own line/,
    );
  });

  it("lets a test-only change check N/A even though the path name looks sensitive", () => {
    expect(() =>
      validateConcurrencyDeclaration(`${heading}\n\n- [x] N/A — test-only change.\n`, [
        "src/lib/__tests__/booking-cancel-split.test.ts",
      ]),
    ).not.toThrow();
  });

  it("still requires a full declaration when a test accompanies real sensitive source", () => {
    expect(() =>
      validateConcurrencyDeclaration(`${heading}\n\n- [x] N/A — no impact.\n`, [
        "src/lib/__tests__/booking-cancel-split.test.ts",
        "src/lib/booking-cancel.ts",
      ]),
    ).toThrow(/cannot use N\/A/);
  });

  /*
    #2726. The gate used to demand the heading UNCONDITIONALLY and only then
    consult the diff — at which point it accepted a ticked `N/A` for any PR
    touching no sensitive path. So for a non-sensitive PR it already agreed there
    was nothing to declare; it just refused to say so until the author pasted in
    a heading. Every Dependabot PR failed there permanently, because Dependabot
    writes its own body and cannot use `.github/pull_request_template.md`.

    The three tests below pin the whole enforcement boundary. Deleting the
    `diffKnown && sensitiveFiles.length === 0` short-circuit turns the first one
    red; the other two stay green either way, which is the point — they are the
    proof that the short-circuit took no enforcement with it.
  */
  it("waives a missing section for a known diff with no sensitive path (#2726)", () => {
    // A real Dependabot body: a package table, no template headings anywhere.
    const dependabotBody = [
      "Bumps [next](https://github.com/vercel/next.js) from 15.5.0 to 15.5.1.",
      "",
      "| Package | From | To |",
      "| --- | --- | --- |",
      "| next | 15.5.0 | 15.5.1 |",
      "",
    ].join("\n");

    expect(() =>
      validateConcurrencyDeclaration(dependabotBody, [
        "package.json",
        "package-lock.json",
        ".github/workflows/ci.yml",
      ]),
    ).not.toThrow();
  });

  it("still demands the section when a known diff touches a sensitive path (#2726)", () => {
    // The same bodyless PR, now bumping a dependency that also edits a payment
    // writer. This is the case the gate was written for and it must still fail.
    expect(() =>
      validateConcurrencyDeclaration("Bumps stripe from 18.0.0 to 18.1.0.", [
        "package.json",
        "src/lib/payment-settlement.ts",
      ]),
    ).toThrow(/PR body must include ## Concurrency And Lock Impact/);
  });

  it("names the sensitive files when it demands the section (#2726)", () => {
    expect(() =>
      validateConcurrencyDeclaration("no headings here", [
        "src/app/api/webhooks/stripe/route.ts",
        "docs/README.md",
      ]),
    ).toThrow(/src\/app\/api\/webhooks\/stripe\/route\.ts/);
  });

  /*
    Fail closed on an UNKNOWN diff. `changedFiles` omitted means the caller could
    not resolve one (no PR_BASE_SHA/PR_HEAD_SHA, no local merge base) — not that
    the PR changed nothing. Reading unknown as empty would hand the #2726 waiver
    to every PR the moment the diff range went missing, which is a far larger
    hole than the one #2726 closed. Deleting the `diffKnown &&` half of the
    short-circuit turns this red.
  */
  it("still demands the section when the diff is unknown rather than empty (#2726)", () => {
    expect(() => validateConcurrencyDeclaration("no headings here")).toThrow(
      /PR body must include ## Concurrency And Lock Impact/,
    );
    expect(() => validateConcurrencyDeclaration("no headings here", null)).toThrow(
      /PR body must include ## Concurrency And Lock Impact/,
    );
  });

  /*
    The other half of the same contract, and the half that was missing. `N/A` is
    a claim ABOUT the diff — "nothing sensitive changed" — so it can only be
    accepted against a diff that was read. With an unknown diff `sensitiveFiles`
    is empty for want of evidence, and taking `N/A` on trust there let the
    offline runner print "PR body passes both gates" for a body shape agents
    actually write, in the exact state (unfetched `origin/main`) the docstring
    claimed was covered. Deleting the `if (!diffKnown)` guard in the N/A branch
    turns this red.
  */
  it("refuses a ticked N/A when the diff could not be resolved at all", () => {
    const naBody = `${heading}\n\n- [x] N/A — no impact.\n`;
    expect(() => validateConcurrencyDeclaration(naBody, null)).toThrow(
      /cannot use N\/A here: the PR diff could not be resolved/,
    );
    expect(() => validateConcurrencyDeclaration(naBody)).toThrow(/could not be resolved/);
    // A KNOWN-empty diff is a different answer and still passes: the point is
    // that "I looked and found nothing" stays distinguishable from "I could not
    // look", not that N/A gets harder to use.
    expect(() => validateConcurrencyDeclaration(naBody, [])).not.toThrow();
    // And a complete declaration needs no diff evidence at all, so it still
    // passes — an unknown diff must not become an unpassable gate.
    expect(() => validateConcurrencyDeclaration(complete, null)).not.toThrow();
  });

  /*
    A RENAME is the one diff shape that can hide a sensitive file from the gate.
    `git diff --name-only` prints only the DESTINATION of a rename git detects,
    so moving `src/lib/payment-settlement.ts` to `src/lib/ledger.ts` — a path
    holding none of the sensitive keywords — and editing the lock order on the
    way produced a one-file, non-sensitive-looking diff. The gate then WAIVED the
    section entirely for a bodyless PR on money code, while `npm run pr:check`
    over the identical diff failed it, because the offline runner and the
    changelog gate both went through `--name-status`.

    This drives the real entrypoint, not the validator, because the defect is in
    how the entrypoint reads git. Reverting it to `--name-only` (or dropping
    `parseNameStatus`) makes the gate exit 0 here and turns this red.
  */
  it("still sees a sensitive file that a rename moved to an innocuous path", () => {
    const root = mkdtempSync(join(tmpdir(), "renamed-path-gate-"));
    try {
      const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      git("init", "--quiet");
      git("config", "user.email", "gate-test@example.invalid");
      git("config", "user.name", "Gate Test");
      git("config", "commit.gpgsign", "false");
      git("config", "core.autocrlf", "false");
      mkdirSync(join(root, "src", "lib"), { recursive: true });
      // Long enough that git scores the move as a rename rather than a
      // delete + add, which is the case that hides the source path.
      const source = Array.from({ length: 60 }, (_, i) => `export const value${i} = ${i};`).join(
        "\n",
      );
      writeFileSync(join(root, "src", "lib", "payment-settlement.ts"), `${source}\n`);
      git("add", "-A");
      git("commit", "--quiet", "-m", "seed");
      const base = git("rev-parse", "HEAD").trim();

      git("mv", "src/lib/payment-settlement.ts", "src/lib/ledger.ts");
      writeFileSync(join(root, "src", "lib", "ledger.ts"), `${source}\n// lock order changed\n`);
      git("add", "-A");
      git("commit", "--quiet", "-m", "move the settlement writer");
      const head = git("rev-parse", "HEAD").trim();

      // Sanity-check the fixture: git really did record this as a rename, so the
      // test is exercising the blind spot rather than an ordinary delete + add.
      expect(gitDiffChangedFiles(base, head, { cwd: root })).toMatch(/^R\d*\t/m);

      const { status, output } = runGateEntrypoint(root, {
        body: "Bumps a dependency. No template headings anywhere.",
        base,
        head,
      });
      expect(output).toContain("src/lib/payment-settlement.ts");
      expect(output).toContain("PR body must include ## Concurrency And Lock Impact");
      expect(status).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
    The waiver still has to work through the same entrypoint, or the fix above
    would be indistinguishable from simply re-breaking every Dependabot PR.
  */
  it("waives the section end to end for a dependency-only diff (#2726)", () => {
    const root = makeRepoAdding("package.json");
    try {
      const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      const { status, output } = runGateEntrypoint(root, {
        body: "Bumps [next](https://github.com/vercel/next.js) from 15.5.0 to 15.5.1.",
        base: git("rev-parse", "HEAD~1").trim(),
        head: git("rev-parse", "HEAD").trim(),
      });
      expect(output).toContain("no non-test file on a concurrency-sensitive path changed");
      expect(status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
    The sharper half of the same defect as in the changelog gate: git quotes any
    path holding a non-ASCII byte by default, so a booking/payment file named
    `src/lib/booking-café.ts` reaches this gate as `"src/lib/booking-caf\303\251.ts"`.
    `SENSITIVE_PATH` is anchored at `^src/`, so the quoted form matches nothing —
    the gate stops seeing a concurrency-sensitive change and accepts a bare
    `[x] N/A` on a PR that moves money or capacity. Real git, real accented
    filename, real diff.
  */
  it("sees a non-ASCII sensitive path instead of failing open on git's quoting", () => {
    const root = makeRepoAdding("src/lib/booking-café.ts");
    try {
      const changedFiles = parseNameStatus(
        gitDiffChangedFiles("HEAD~1", "HEAD", { cwd: root }),
      ).map((change) => change.path);
      expect(changedFiles).toEqual(["src/lib/booking-café.ts"]);
      expect(() =>
        validateConcurrencyDeclaration(
          `${heading}\n\n- [x] N/A — no impact.\n`,
          changedFiles,
        ),
      ).toThrow(/cannot use N\/A/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("selectPrBody prefers a successfully fetched live body over the event payload", () => {
    expect(selectPrBody({ fetchedBody: "live", eventBody: "stale" })).toBe("live");
    // An empty fetched body still wins (fetch succeeded) so the gate fails closed.
    expect(selectPrBody({ fetchedBody: "", eventBody: "stale" })).toBe("");
  });

  it("selectPrBody falls back to the event body only when the fetch failed", () => {
    expect(selectPrBody({ fetchedBody: null, eventBody: "event" })).toBe("event");
    expect(selectPrBody({ fetchedBody: null, eventBody: undefined })).toBe("");
  });

  it("keeps REQUIRED_FIELDS labels in lockstep with the PR template bullets", () => {
    const template = readFileSync(resolve(repoRoot, ".github/pull_request_template.md"), "utf8");
    for (const field of REQUIRED_FIELDS) {
      expect(template).toContain(`- ${field}:`);
    }
  });
});

/*
  #5038. A name alone used to decide "sensitive", so two lines of message wording
  in `src/lib/booking-message-definitions.ts` demanded five declaration fields
  that all said "nothing changed". The gate now also reads the file: a
  name-matched file is exempt only when its whole text, at the head and at the
  merge base, is synchronous and holds no transaction, write, raw SQL, lock,
  database client or re-export.

  The risk of this change is failing OPEN, so most of what follows pins the
  other direction: every construct still obliges the declaration, and every way
  of not being able to look does too.
*/
describe("PR concurrency declaration gate: content narrowing (#5038)", () => {
  const naBody = `${heading}\n\n- [x] N/A — wording only.\n`;
  const WORDING = [
    'import type { BookingStatus } from "@prisma/client";',
    "",
    "// Shown when a booking is blocked by a clock-in. No lock is taken here.",
    "export const BOOKING_MESSAGES = {",
    '  confirmed: "Your booking is confirmed.",',
    '  cancelled: "Your booking was cancelled and any credit returned.",',
    "} satisfies Partial<Record<BookingStatus, string>>;",
    "",
    "export function bookingMessage(status: BookingStatus): string {",
    '  return BOOKING_MESSAGES[status] ?? "";',
    "}",
    "",
  ].join("\n");
  const FILE = "src/lib/booking-message-definitions.ts";

  /** A `contentsOf` reader over a fixed `{ path: text | [head, base] }` map. */
  const reading = (map) => (file) => {
    if (!(file in map)) throw new Error(`ENOENT: ${file}`);
    return [map[file]].flat();
  };

  it("exempts a wording-only file on a sensitive path, so N/A passes", () => {
    const contentsOf = reading({ [FILE]: WORDING });
    expect(concurrencyConstructsIn(WORDING)).toEqual([]);
    expect(isConcurrencySensitiveChange(FILE, contentsOf)).toBe(false);
    expect(validateConcurrencyDeclaration(naBody, [FILE], { contentsOf })).toEqual({
      outcome: "declared-n-a",
      source: "description",
    });
    // And the #2726 waiver follows the same definition: no section is owed.
    expect(validateConcurrencyDeclaration("no headings here", [FILE], { contentsOf })).toEqual({
      outcome: "no-sensitive-paths",
    });
  });

  /*
    One case per construct. Each fixture is the wording file plus ONE line, so a
    pattern that stops matching turns exactly its own row red. The mutation
    probe for this gate is "make `concurrencyConstructsIn` return []": every row
    here fails under it.
  */
  it.each([
    ["an interactive transaction", "transaction", "export const run = (db) => db.$transaction((inner) => inner);"],
    ["a transaction client type", "transaction", "export type Db = Prisma.TransactionClient;"],
    ["a transaction client parameter", "transaction", "export const read = (tx) => tx.booking.findMany();"],
    ["a suffixed transaction client", "transaction", "export const read = (dbTx) => dbTx.booking.findMany();"],
    ["create", "database write", "export const w = (db) => db.booking.create({ data: {} });"],
    ["createMany", "database write", "export const w = (db) => db.booking.createMany({ data: [] });"],
    ["update", "database write", "export const w = (db) => db.booking.update({ where: {}, data: {} });"],
    ["updateMany", "database write", "export const w = (db) => db.booking.updateMany({ where: {}, data: {} });"],
    ["upsert", "database write", "export const w = (db) => db.booking.upsert({ where: {}, create: {}, update: {} });"],
    ["delete", "database write", "export const w = (db) => db.booking.delete({ where: {} });"],
    ["deleteMany", "database write", "export const w = (db) => db.booking.deleteMany({ where: {} });"],
    ["$executeRaw", "raw SQL", "export const w = (db) => db.$executeRaw`VACUUM`;"],
    ["$executeRawUnsafe", "raw SQL", 'export const w = (db) => db.$executeRawUnsafe("VACUUM");'],
    ["$queryRaw", "raw SQL", "export const r = (db) => db.$queryRaw`VALUES (1)`;"],
    ["$queryRawUnsafe", "raw SQL", 'export const r = (db) => db.$queryRawUnsafe("VALUES (1)");'],
    ["a Prisma.sql fragment", "raw SQL", "export const fragment = Prisma.sql`now()`;"],
    ["a SQL string held for another module to run", "raw SQL", 'export const SEARCH_SQL = `SELECT b."id" FROM public."Booking" b`;'],
    ["an advisory lock", "lock", 'export const KEY = "pg_advisory_xact_lock";'],
    ["a row lock", "lock", 'export const SUFFIX = "FOR UPDATE";'],
    ["a row lock in lower case", "lock", 'export const SUFFIX = "for no key update";'],
    ["SKIP LOCKED", "lock", 'export const SUFFIX = "SKIP LOCKED";'],
    ["the lodge capacity lock helper", "lock helper", "export const hold = (db, id) => acquireLodgeCapacityLock(db, id);"],
    ["a lock-prefixed helper", "lock helper", "export const hold = (db, id) => lockMemberCreditLedger(db, id);"],
    ["a lock-held helper", "lock helper", "export const go = (db) => reconcileBedAllocationsForBookingWithLodgeLockHeld(db);"],
    ["an async function that only calls a writer elsewhere", "asynchronous code", "export async function POST() { return cancelBooking(); }"],
    ["an awaited call", "asynchronous code", "export const POST = route(() => { await cancelBooking(); });"],
    ["a promise chain", "asynchronous code", "export const go = () => cancelBooking().then(() => null);"],
    ["a declared promise", "asynchronous code", "export function go(): Promise<void> { return cancelBooking(); }"],
    ["the database client import", "database client", 'import { prisma } from "@/lib/prisma";'],
    ["a database client passed on", "database client", "export const deps = { prisma };"],
    ["a re-exported module", "re-export", 'export { cancelBooking } from "./booking-cancel";'],
    ["a star re-export", "re-export", 'export * from "./booking-cancel";'],
    ["a multi-line re-export", "re-export", 'export {\n  cancelBooking,\n  refundBooking,\n} from "./booking-cancel";'],
  ])("keeps a file with %s sensitive", (_label, construct, line) => {
    const content = `${WORDING}${line}\n`;
    const contentsOf = reading({ [FILE]: content });
    expect(concurrencyConstructsIn(content)).toContain(construct);
    expect(isConcurrencySensitiveChange(FILE, contentsOf)).toBe(true);
    expect(() => validateConcurrencyDeclaration(naBody, [FILE], { contentsOf })).toThrow(
      /cannot use N\/A for sensitive paths: src\/lib\/booking-message-definitions\.ts/,
    );
    expect(() => validateConcurrencyDeclaration("no headings here", [FILE], { contentsOf })).toThrow(
      /concurrency-sensitive files: src\/lib\/booking-message-definitions\.ts/,
    );
  });

  it("does not take words that merely contain lock, tx or prisma for a construct", () => {
    // Guards the wording file's exemption, not the gate's safety: without it a
    // pattern widened to `/lock/i` would quietly turn the narrowing off.
    const prose = [
      'import { BookingStatus } from "@prisma/client";',
      "export const NOTE = `Blocked by the clock(): unlock the txn context.`;",
      "export const html = multilineBlock(NOTE) + clock(1) + String(BookingStatus.PAID);",
      "",
    ].join("\n");
    expect(concurrencyConstructsIn(prose)).toEqual([]);
  });

  it("reads BOTH sides: a change that removes the lock is still sensitive", () => {
    const base = `${WORDING}export const hold = (db, id) => acquireLodgeCapacityLock(db, id);\n`;
    const contentsOf = reading({ [FILE]: [WORDING, base] });
    expect(isConcurrencySensitiveChange(FILE, contentsOf)).toBe(true);
    expect(() => validateConcurrencyDeclaration(naBody, [FILE], { contentsOf })).toThrow(
      /cannot use N\/A/,
    );
  });

  it("names only the files that still need the declaration", () => {
    const writer = "src/lib/booking-cancel.ts";
    const contentsOf = reading({
      [FILE]: WORDING,
      [writer]: "export const w = (db) => db.booking.update({ where: {}, data: {} });\n",
    });
    let message = "";
    try {
      validateConcurrencyDeclaration(naBody, [FILE, writer, "docs/README.md"], { contentsOf });
    } catch (error) {
      message = error.message;
    }
    expect(message).toContain("sensitive paths: src/lib/booking-cancel.ts.");
    expect(message).not.toContain(FILE);
  });

  it("never lets content exempt the schema or a migration", () => {
    const clean = () => ["-- nothing to see\n"];
    for (const file of ["prisma/schema.prisma", "prisma/migrations/20260101000000_x/migration.sql"]) {
      expect(isConcurrencySensitiveChange(file, clean)).toBe(true);
      expect(() => validateConcurrencyDeclaration(naBody, [file], { contentsOf: clean })).toThrow(
        /cannot use N\/A/,
      );
    }
  });

  it("still ignores test files and paths that never matched by name", () => {
    const throws = () => {
      throw new Error("must not be read");
    };
    expect(isConcurrencySensitiveChange("src/lib/__tests__/booking-cancel.test.ts", throws)).toBe(false);
    expect(isConcurrencySensitiveChange("src/lib/thing.ts", throws)).toBe(false);
    expect(isConcurrencySensitiveChange("docs/README.md", throws)).toBe(false);
  });

  /*
    Fail closed. Each row is a way of NOT having read the file; none may exempt.
  */
  it.each([
    ["no reader at all", undefined],
    ["a reader that is not a function", "src/lib"],
    ["a reader that throws (unreadable, deleted or renamed away)", () => { throw new Error("ENOENT"); }],
    ["a reader that returns no content", () => []],
    ["a reader that returns undefined", () => undefined],
    ["a reader that returns a bare string rather than a list", () => WORDING],
    ["a reader with a non-text side", () => [WORDING, null]],
    ["a reader with a binary side", () => [Buffer.from(WORDING)]],
  ])("treats a name-matched file as sensitive with %s", (_label, contentsOf) => {
    expect(isConcurrencySensitivePath(FILE)).toBe(true);
    expect(isConcurrencySensitiveChange(FILE, contentsOf)).toBe(true);
    expect(() => validateConcurrencyDeclaration(naBody, [FILE], { contentsOf })).toThrow(
      /cannot use N\/A for sensitive paths/,
    );
  });

  it("still refuses N/A on an unresolved diff, whatever the reader says", () => {
    const contentsOf = reading({ [FILE]: WORDING });
    expect(() => validateConcurrencyDeclaration(naBody, null, { contentsOf })).toThrow(
      /the PR diff could not be resolved/,
    );
    expect(() => validateConcurrencyDeclaration("no headings here", null, { contentsOf })).toThrow(
      /PR body must include ## Concurrency And Lock Impact/,
    );
  });

  /*
    The real entrypoint over real git, the way `verify` runs it. Unit-calling the
    validator with a hand-built reader cannot see whether the gate reads the
    HEAD's content, finds the base side, or copes with a path git has dropped.
  */
  describe("through the CI entrypoint", () => {
    let root;
    afterEach(() => {
      if (root) rmSync(root, { recursive: true, force: true });
      root = undefined;
    });

    /** A repo whose base commit holds `baseFiles`; `change(git, root)` makes the head commit. */
    function makeRange(baseFiles, change) {
      root = mkdtempSync(join(tmpdir(), "content-gate-"));
      const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      git("init", "--quiet");
      git("config", "user.email", "gate-test@example.invalid");
      git("config", "user.name", "Gate Test");
      git("config", "commit.gpgsign", "false");
      git("config", "core.autocrlf", "false");
      const write = (relPath, contents) => {
        mkdirSync(join(root, dirname(relPath)), { recursive: true });
        writeFileSync(join(root, relPath), contents);
      };
      write("seed.txt", "seed\n");
      for (const [relPath, contents] of Object.entries(baseFiles)) write(relPath, contents);
      git("add", "-A");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();
      change({ git, write });
      git("add", "-A");
      git("commit", "--quiet", "-m", "head");
      return { base, head: git("rev-parse", "HEAD").trim() };
    }

    const LONG_WORDING = `${WORDING}${Array.from({ length: 60 }, (_, i) => `export const line${i} = "Message ${i}.";`).join("\n")}\n`;

    it("passes N/A for an edited wording-only file", () => {
      const range = makeRange({ [FILE]: WORDING }, ({ write }) =>
        write(FILE, `${WORDING}export const EXTRA = "One more line of wording.";\n`),
      );
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain("the PR body declares N/A and no concurrency-sensitive file changed");
      expect(status).toBe(0);
    });

    it("passes N/A for a new wording-only file under a bracketed route folder", () => {
      // `[id]` is a glob to a pathspec; the base-side lookup must take it literally.
      const file = "src/app/api/bookings/[id]/copy.ts";
      const range = makeRange({ "src/app/api/bookings/1/copy.ts": "export const run = (db) => db.$transaction([]);\n" }, ({ write }) =>
        write(file, WORDING),
      );
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain("declares N/A");
      expect(status).toBe(0);
    });

    it("refuses N/A for an edited file that holds a writer the diff never touched", () => {
      const writer = `${WORDING}export const w = (db) => db.booking.update({ where: {}, data: {} });\n`;
      const range = makeRange({ [FILE]: writer }, ({ write }) =>
        write(FILE, writer.replace("Your booking is confirmed.", "Your booking is now confirmed.")),
      );
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain(`cannot use N/A for sensitive paths: ${FILE}`);
      expect(status).toBe(1);
    });

    it("refuses N/A when the head removed the only lock the base held", () => {
      const range = makeRange(
        { [FILE]: `${WORDING}export const hold = (db, id) => acquireLodgeCapacityLock(db, id);\n` },
        ({ write }) => write(FILE, WORDING),
      );
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain(`cannot use N/A for sensitive paths: ${FILE}`);
      expect(status).toBe(1);
    });

    it("refuses N/A for a deleted name-matched file, even a wording-only one", () => {
      const range = makeRange({ [FILE]: WORDING }, ({ git }) => git("rm", "--quiet", FILE));
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain(`cannot use N/A for sensitive paths: ${FILE}`);
      expect(status).toBe(1);
    });

    it("refuses N/A for a name-matched file renamed away, even a wording-only one", () => {
      const range = makeRange({ [FILE]: LONG_WORDING }, ({ git }) =>
        git("mv", FILE, "src/lib/message-definitions.ts"),
      );
      expect(gitDiffChangedFiles(range.base, range.head, { cwd: root })).toMatch(/^R\d*\t/m);
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain(`cannot use N/A for sensitive paths: ${FILE}`);
      expect(status).toBe(1);
    });

    it("refuses N/A for a synchronous file that forwards to a writer it imports", () => {
      const forwarder = [
        'import { settleBooking } from "./booking-settle";',
        "export function settle(id: string) {",
        "  return settleBooking(id);",
        "}",
        "",
      ].join("\n");
      const range = makeRange(
        {
          "src/lib/booking-settle.ts":
            "export async function settleBooking(id) { await db.booking.update({ where: { id } }); }\n",
          [FILE]: forwarder,
        },
        ({ write }) => write(FILE, `${forwarder}// edited\n`),
      );
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain(`cannot use N/A for sensitive paths: ${FILE}`);
      expect(status).toBe(1);
    });

    it("lets N/A pass for a file whose imports are all clean at the head", () => {
      const user = `import { CLUB_COPY } from "@/lib/club-copy";\n${WORDING}`;
      const range = makeRange(
        { "src/lib/club-copy.ts": 'export const CLUB_COPY = "Kia ora";\n', [FILE]: user },
        ({ write }) => write(FILE, `${user}// edited\n`),
      );
      const { status, output } = runGateEntrypoint(root, { body: naBody, ...range });
      expect(output).toContain("PR concurrency declaration check passed");
      expect(status).toBe(0);
    });

    it("the git reader throws for a path the head lacks and returns both sides otherwise", () => {
      const range = makeRange({ [FILE]: WORDING, "src/lib/booking-old.ts": WORDING }, ({ git, write }) => {
        write(FILE, `${WORDING}// edited\n`);
        write("src/lib/booking-new.ts", WORDING);
        git("rm", "--quiet", "src/lib/booking-old.ts");
      });
      const contentsOf = gitContentsReader({ ...range, cwd: root });
      expect(contentsOf(FILE)).toEqual([`${WORDING}// edited\n`, WORDING]);
      expect(contentsOf("src/lib/booking-new.ts")).toEqual([WORDING]);
      expect(() => contentsOf("src/lib/booking-old.ts")).toThrow();
      expect(() => gitContentsReader({ base: "no-such-ref", head: range.head, cwd: root })(FILE)).toThrow();
    });
  });
});

/*
  #5038 follow-through: a synchronous file can forward to a writer it imports
  (`return settleBooking(id)`) without naming any construct itself. The gate
  follows local runtime imports at the head and exempts only a clean graph.
*/
describe("PR concurrency declaration gate: import graph (#5038)", () => {
  const FILE = "src/lib/booking-message-definitions.ts";
  const naBody = "## Concurrency And Lock Impact\n\n- [x] N/A — wording only.\n";
  const WRITER = "export async function settleBooking(id) { await db.booking.update({ where: { id } }); }\n";
  const CLEAN = 'export const CLUB_COPY = "Kia ora";\n';

  /** A reader over `{ path: text }` whose `atHead` answers `null` for an absent path. */
  const graph = (map) => {
    const reader = (file) => {
      if (!(file in map)) throw new Error(`ENOENT: ${file}`);
      return [map[file]];
    };
    reader.atHead = (file) => (file in map ? map[file] : null);
    return reader;
  };

  it.each([
    ["a named import", 'import { settleBooking } from "./booking-settle";\nexport const go = (id) => settleBooking(id);\n'],
    ["an alias import", 'import { settleBooking } from "@/lib/booking-settle";\nexport const go = (id) => void settleBooking(id);\n'],
    ["a side-effect import", 'import "./booking-settle";\nexport const x = 1;\n'],
    ["a re-export one hop away", 'import { go } from "./relay";\nexport const run = go;\n'],
    ["a comment before the import", '/* x */ import { settleBooking } from "./booking-settle";\nexport const go = settleBooking;\n'],
    ["a semicolon inside the braces", 'import { settleBooking /* ; */ } from "./booking-settle";\nexport const go = settleBooking;\n'],
    ["a default import named type", 'import type from "./booking-settle";\nexport const go = type;\n'],
    ["require()", 'const { settleBooking } = require("./booking-settle");\nexport const go = settleBooking;\n'],
  ])("treats a file reaching a writer through %s as sensitive", (_label, text) => {
    const contentsOf = graph({
      [FILE]: text,
      "src/lib/booking-settle.ts": WRITER,
      "src/lib/relay.ts": 'import { settleBooking } from "./booking-settle";\nexport const go = settleBooking;\n',
    });
    expect(isConcurrencySensitiveChange(FILE, contentsOf)).toBe(true);
    expect(() => validateConcurrencyDeclaration(naBody, [FILE], { contentsOf })).toThrow(
      /cannot use N\/A/,
    );
  });

  it.each([
    ["a provider client handed in", "export function c(s, id) { return s.paymentIntents.cancel(id); }\n"],
    ["a bracketed write", 'export const u = (db) => db.booking["update"]({});\n'],
    ["a network call", 'export const k = () => fetch("/api/x");\n'],
  ])("treats %s as sensitive with no import at all", (_label, text) => {
    expect(concurrencyConstructsIn(text).length).toBeGreaterThan(0);
    expect(isConcurrencySensitiveChange(FILE, graph({ [FILE]: text }))).toBe(true);
  });

  it("exempts a file whose whole local import graph is clean, cycles included", () => {
    const contentsOf = graph({
      [FILE]: 'import { CLUB_COPY } from "@/lib/club-copy";\nimport type { X } from "./booking-settle";\nexport const m = CLUB_COPY;\n',
      "src/lib/club-copy.ts": `import { m } from "./booking-message-definitions";\n${CLEAN}`,
      "src/lib/booking-settle.ts": WRITER,
    });
    expect(isConcurrencySensitiveChange(FILE, contentsOf)).toBe(false);
    expect(validateConcurrencyDeclaration(naBody, [FILE], { contentsOf })).toEqual({ outcome: "declared-n-a", source: "description" });
  });

  it("fails closed on an unresolvable import or a reader that cannot follow imports", () => {
    const text = 'import { gone } from "./nowhere";\nexport const x = gone;\n';
    expect(isConcurrencySensitiveChange(FILE, graph({ [FILE]: text }))).toBe(true);
    const noAtHead = (file) => [file === FILE ? 'import { CLUB_COPY } from "./club-copy";\n' : CLEAN];
    expect(isConcurrencySensitiveChange(FILE, noAtHead)).toBe(true);
    const throwing = graph({ [FILE]: 'import { a } from "./club-copy";\n' });
    throwing.atHead = () => {
      throw new Error("git failed");
    };
    expect(isConcurrencySensitiveChange(FILE, throwing)).toBe(true);
  });

  it("mutation probe: a graph walk that always answers clean fails the forwarding case", () => {
    // Simulates the mutation by handing the gate a reader whose imports all look
    // clean; the real reader on the same source must disagree.
    const forwarder = 'import { settleBooking } from "./booking-settle";\nexport const go = (id) => settleBooking(id);\n';
    const real = graph({ [FILE]: forwarder, "src/lib/booking-settle.ts": WRITER });
    const lying = graph({ [FILE]: forwarder, "src/lib/booking-settle.ts": CLEAN });
    expect(isConcurrencySensitiveChange(FILE, lying)).toBe(false);
    expect(isConcurrencySensitiveChange(FILE, real)).toBe(true);
  });
});

/**
 * #5308: the declaration may come from the pull request's notes file,
 * `pr-notes/<branch>.md`. The description wins when it has the section (owner
 * decision D2), and every rule, the diff-keyed ones included, judges the file's
 * section as it would the description's.
 */
describe("PR concurrency declaration gate: the notes-file fallback (#5308)", () => {
  const SENSITIVE = ["prisma/schema.prisma"];
  const notes = (text) => ({ path: "pr-notes/lane--x.md", text });
  const naDeclaration = `${heading}

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
`;
  const incomplete = `${heading}\n\n- Writer class(es), canonical lock key(s), and acquisition order: cancel\n`;
  const failureOf = (run) => {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("expected the gate to refuse");
  };

  it("judges the description alone when there is no notes file", () => {
    expect(validateConcurrencyDeclaration(complete, SENSITIVE)).toEqual({ outcome: "complete", source: "description" });
  });

  it("passes a description without the section when the notes file completes it", () => {
    expect(validateConcurrencyDeclaration("## Summary\n", SENSITIVE, { notes: notes(complete) })).toEqual({
      outcome: "complete",
      source: "pr-notes/lane--x.md",
    });
  });

  it("lets the description win even when its section is wrong and the file's is right", () => {
    const error = failureOf(() => validateConcurrencyDeclaration(incomplete, SENSITIVE, { notes: notes(complete) }));
    expect(error.source).toBe("description");
    expect(error.message).not.toContain("pr-notes");
  });

  it("reads the notes file only when the description lacks the section", () => {
    const unreadable = () => {
      throw new Error("PR notes file pr-notes/x.md could not be read");
    };
    expect(validateConcurrencyDeclaration(complete, SENSITIVE, { notes: unreadable })).toEqual({
      outcome: "complete",
      source: "description",
    });
    expect(() => validateConcurrencyDeclaration("## Summary\n", SENSITIVE, { notes: unreadable })).toThrow(
      /could not be read/,
    );
  });

  it("fails with today's message when neither text has the section", () => {
    const withNotes = failureOf(() =>
      validateConcurrencyDeclaration("## Summary\n", SENSITIVE, { notes: notes("# Notes\n") }),
    );
    const without = failureOf(() => validateConcurrencyDeclaration("## Summary\n", SENSITIVE));
    expect(withNotes.source).toBe("none");
    expect(withNotes.message).toBe(without.message);
  });

  it("judges an invalid section in the file exactly as one in the description", () => {
    const fromDescription = failureOf(() => validateConcurrencyDeclaration(incomplete, SENSITIVE));
    const fromNotes = failureOf(() =>
      validateConcurrencyDeclaration("## Summary\n", SENSITIVE, { notes: notes(incomplete) }),
    );
    expect(fromNotes.message).toBe(`${fromDescription.message} (section read from pr-notes/lane--x.md)`);
  });

  it("refuses an N/A from the file on a sensitive diff", () => {
    const refused = failureOf(() =>
      validateConcurrencyDeclaration("## Summary\n", SENSITIVE, { notes: notes(naDeclaration) }),
    );
    expect(refused.message).toMatch(/cannot use N\/A for sensitive paths: prisma\/schema\.prisma/);
    expect(refused.source).toBe("pr-notes/lane--x.md");
  });

  // Review of #5710: on a diff the #2726 waiver covers, an unreadable notes
  // path still waives, as on main, but a notes file that HAS the section is
  // validated exactly as the description's would be.
  describe("on a diff that owes no declaration", () => {
    const CLEAN = ["docs/x.md"];

    it("passes a valid section in the notes file, naming the file", () => {
      expect(validateConcurrencyDeclaration("## Summary\n", CLEAN, { notes: notes(naDeclaration) })).toEqual({
        outcome: "declared-n-a",
        source: "pr-notes/lane--x.md",
      });
      expect(validateConcurrencyDeclaration("## Summary\n", CLEAN, { notes: () => notes(complete) })).toEqual({
        outcome: "complete",
        source: "pr-notes/lane--x.md",
      });
    });

    it("fails an invalid section in the notes file with the description's message and the source", () => {
      const fromDescription = failureOf(() => validateConcurrencyDeclaration(incomplete, CLEAN));
      const fromNotes = failureOf(() =>
        validateConcurrencyDeclaration("## Summary\n", CLEAN, { notes: () => notes(incomplete) }),
      );
      expect(fromNotes.message).toBe(`${fromDescription.message} (section read from pr-notes/lane--x.md)`);
      expect(fromNotes.source).toBe("pr-notes/lane--x.md");
    });

    it("waives when the notes path cannot be read, or the file has no section", () => {
      const unreadable = () => {
        throw new Error("PR notes file pr-notes/x.md could not be read");
      };
      expect(validateConcurrencyDeclaration("## Summary\n", CLEAN, { notes: unreadable })).toEqual({
        outcome: "no-sensitive-paths",
      });
      expect(validateConcurrencyDeclaration("## Summary\n", CLEAN, { notes: notes("# Notes\n") })).toEqual({
        outcome: "no-sensitive-paths",
      });
      expect(validateConcurrencyDeclaration("## Summary\n", CLEAN)).toEqual({ outcome: "no-sensitive-paths" });
    });
  });

  it("appends the misnamed-file hint only to a section found nowhere", () => {
    const notesHint = " Found pr-notes/alp-1.md; this branch's file is pr-notes/lane--x.md.";
    const missing = failureOf(() => validateConcurrencyDeclaration("## Summary\n", SENSITIVE, { notesHint }));
    const without = failureOf(() => validateConcurrencyDeclaration("## Summary\n", SENSITIVE));
    expect(missing.message).toBe(`${without.message}${notesHint}`);
    const judged = failureOf(() => validateConcurrencyDeclaration(incomplete, SENSITIVE, { notesHint }));
    expect(judged.message).not.toContain("Found pr-notes");
    expect(validateConcurrencyDeclaration(complete, SENSITIVE, { notesHint })).toEqual({
      outcome: "complete",
      source: "description",
    });
  });

  it("reads the file the CI entrypoint finds at the head commit under PR_HEAD_REF", () => {
    const root = mkdtempSync(join(tmpdir(), "concurrency-notes-"));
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
      mkdirSync(join(root, "prisma"));
      writeFileSync(join(root, "prisma", "schema.prisma"), "model A { id Int @id }\n");
      mkdirSync(join(root, "pr-notes"));
      writeFileSync(join(root, "pr-notes", "lane--x.md"), complete);
      git("add", "-A");
      git("commit", "--quiet", "-m", "work");
      const head = git("rev-parse", "HEAD");
      const env = { ...process.env, PR_BODY: "## Summary\n", PR_BASE_SHA: base, PR_HEAD_SHA: head, PR_NUMBER: "", GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_REPOSITORY: "" };
      const passed = spawnSync(process.execPath, [gateScript], { cwd: root, encoding: "utf8", env: { ...env, PR_HEAD_REF: "lane/x" } });
      expect(passed.status, passed.stderr).toBe(0);
      expect(passed.stdout).toContain("(section read from pr-notes/lane--x.md)");
      const other = spawnSync(process.execPath, [gateScript], { cwd: root, encoding: "utf8", env: { ...env, PR_HEAD_REF: "lane/y" } });
      expect(other.status).toBe(1);
      expect(other.stderr).toContain(`must include ${heading}`);
      expect(other.stderr).toContain("Found pr-notes/lane--x.md; this branch's file is pr-notes/lane--y.md.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
