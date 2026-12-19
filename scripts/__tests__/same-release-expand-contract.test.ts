import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  bashFixtureEnv,
  bashGateArgs,
} from "../../src/lib/__tests__/helpers/bash-fixture-path";
import { MIGRATION_GATE_TIMEOUT_MS } from "../../src/lib/__tests__/helpers/migration-gate-timeouts";
import { readMainPushRange } from "../lib/main-push-budget";

/**
 * The two checks of `scripts/check-migration-safety-coverage.sh` that read git.
 * Check 4 (#3002): an expand and its own contract may not land in one deploy.
 * Check 6: a migration the change adds must sort after the newest migration
 * already on the base.
 *
 * WHY THESE BUILD THROWAWAY GIT REPOSITORIES. "Added on this branch" is a fact
 * only git holds, so a test that mocked git would assert nothing about the one
 * question this check asks. Each case is a few files in a temp directory with
 * `git init`, a base branch, and commits on top — the shape
 * `scripts/__tests__/file-size-base.test.ts` established for the file-size
 * ratchet, for the same reason.
 *
 * The gate is RUN, not modelled: `bash scripts/check-migration-safety-coverage.sh`
 * against the fixture, with the real validator behind it. A gate that is only
 * modelled is a gate nobody has proved.
 *
 * WINDOWS. These spawn `bash`, which on a stock Windows 11 box is the WSL
 * launcher, so fixture paths and gate variables go through the helpers in
 * `src/lib/__tests__/helpers/bash-fixture-path.ts` (#2886) — an env var put on
 * `spawnSync`'s `env` option is silently NOT forwarded into WSL, which would run
 * the gate against the repository's real ledger while looking like it worked.
 * Measured for this suite: WSL's git reads these throwaway repositories on
 * /mnt/c correctly, though it cannot read a git WORKTREE — which is why the gate
 * skips rather than fails when git cannot see a work tree on a developer machine.
 */

const LEDGER_HEADER =
  "# migration_name\tphase\tprevious_expand_release\told_code_compatible\tlock_impact_plan";

/** The ledger's first data row: everything at or after it is in scope. */
const BASELINE_ROW = "20260507000000_base\texpand\tn/a\tyes\tbaseline row";

const ROOTS: string[] = [];

afterEach(() => {
  for (const root of ROOTS) rmSync(root, { force: true, recursive: true });
  ROOTS.length = 0;
});

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

type Fixture = {
  root: string;
  migrationsDir: string;
  ledgerPath: string;
  addMigration: (name: string, sql?: string) => void;
  addFileToMigration: (name: string, file: string, body: string) => void;
  writeLedger: (rows: string[]) => void;
  commit: (message: string) => string;
  branch: (name: string) => void;
};

/** A throwaway git repository this suite can commit in, removed after the run. */
function newRepository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "acb-samerelease-"));
  ROOTS.push(root);
  git(root, "init", "--quiet", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  // A commit signature would prompt or fail in CI; this suite never signs.
  git(root, "config", "commit.gpgsign", "false");
  // The fixture's own content must not be rewritten on checkout: this repository
  // pins migration SQL to LF (#2399) and a throwaway repo has no .gitattributes.
  git(root, "config", "core.autocrlf", "false");
  return root;
}

/** A git repository shaped like this one: prisma/migrations plus a ledger TSV. */
function newFixture(): Fixture {
  const root = newRepository();

  const migrationsDir = path.join(root, "prisma", "migrations");
  const ledgerPath = path.join(root, "safety.tsv");
  mkdirSync(migrationsDir, { recursive: true });

  const addMigration = (name: string, sql = "SELECT 1;\n") => {
    // Test fixture: joins the fixture's own migrations directory with a
    // test-controlled name; no user input.
    const dir = path.join(migrationsDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "migration.sql"), sql, "utf8");
  };

  const addFileToMigration = (name: string, file: string, body: string) => {
    const dir = path.join(migrationsDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, file), body, "utf8");
  };

  const writeLedger = (rows: string[]) => {
    writeFileSync(ledgerPath, [LEDGER_HEADER, BASELINE_ROW, ...rows].join("\n") + "\n", "utf8");
  };

  const commit = (message: string) => {
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", message);
    return git(root, "rev-parse", "HEAD").trim();
  };

  const branch = (name: string) => {
    git(root, "branch", name);
  };

  writeLedger([]);
  return {
    root,
    migrationsDir,
    ledgerPath,
    addMigration,
    addFileToMigration,
    writeLedger,
    commit,
    branch,
  };
}

/**
 * Run the real gate against a fixture. `base` is passed as `--base`, and
 * `extraArgs` after it (`--main-push`).
 */
function runGate(
  fixture: Pick<Fixture, "migrationsDir" | "ledgerPath">,
  base: string,
  extraArgs: string[] = [],
): { status: number | null; stderr: string } {
  const result = spawnSync(
    "bash",
    bashGateArgs(
      "scripts/check-migration-safety-coverage.sh",
      ["--base", base, ...extraArgs],
      bashFixtureEnv({
        MIGRATIONS_DIR: fixture.migrationsDir,
        MIGRATION_SAFETY_LEDGER: fixture.ledgerPath,
      }),
    ),
    { cwd: process.cwd(), env: process.env, encoding: "utf8" },
  );
  return { status: result.status, stderr: result.stderr ?? "" };
}

/**
 * The contract row shape these cases use, with the expand it names.
 * `old_code_compatible=yes` keeps the other three checks quiet: a `windowed` row
 * with no `rollback.sql` fails the pre-existing ledger-coverage check, which
 * would mask which check actually fired.
 */
function contractRow(
  contract: string,
  expand: string,
  plan = "Probe contract row.",
  oldCodeCompatible = "yes",
): string {
  return `${contract}\tcontract\t${expand}\t${oldCodeCompatible}\t${plan}`;
}

function expandRow(name: string): string {
  return `${name}\texpand\tn/a\tno\tProbe expand row.`;
}

describe("same-release expand/contract check (#3002)", () => {
  it(
    "FAILS when a branch adds an expand and its own contract",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The load-bearing case. Since #3002 an epic reaches `main` as one merge,
      // so both of these land in a single deploy and nothing has drained.
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "20990101000000_add_thing"),
      ]);
      fixture.commit("the epic adds both halves");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Same-release expand/contract check FAILED: an expand and its own contract land in one deploy.",
      );
      // Both migrations named, so the reader does not have to go looking.
      expect(result.stderr).toContain("20990102000000_drop_thing");
      expect(result.stderr).toContain("20990101000000_add_thing");
      // And it says what to do, which is what stops a gate being worked around.
      expect(result.stderr).toContain("move the contract half to a release");
      // It is THIS check that failed, not one of the three that came before.
      expect(result.stderr).toContain("Ledger well-formedness check passed");
      expect(result.stderr).toContain("Ledger coverage check passed");
    },
  );

  it(
    "passes when the branch adds only the expand half",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_add_thing");
      fixture.writeLedger([expandRow("20990101000000_add_thing")]);
      fixture.commit("the epic adds the expand half only");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        "Same-release expand/contract check passed for 1 migration(s)",
      );
    },
  );

  it(
    "passes when the contract's named expand is already on the base ref",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The ordinary, correct two-release retirement. The expand shipped and
      // drained in an earlier release; only the contract half is new here.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_add_thing");
      fixture.writeLedger([expandRow("20990101000000_add_thing")]);
      fixture.commit("the expand shipped in an earlier release");
      fixture.branch("base-main");

      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "20990101000000_add_thing"),
      ]);
      fixture.commit("this release contracts it");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Same-release expand/contract check passed");
    },
  );

  it(
    "FAILS rather than passing when the base ref cannot be resolved",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // A gate that cannot read its comparison must not report a green it has
      // not earned — the rule `npm run pr:check` and the file-size ratchet
      // follow. On CI this is the depth-1-checkout case.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "20990101000000_add_thing"),
      ]);
      fixture.commit("everything in one commit");

      const result = runGate(fixture, "origin/no-such-ref");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Same-release expand/contract check FAILED: the base ref origin/no-such-ref does not resolve",
      );
      expect(result.stderr).toContain("must not report a green it has not earned");
      expect(result.stderr).toContain("git fetch origin no-such-ref");
    },
  );

  it(
    "FAILS on a shallow clone rather than narrowing the diff silently",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // A shallow clone does not error on `merge-base`: it hands back HEAD, so
      // the added-migration set comes back empty and the check would pass over a
      // tree holding the very pair it exists to catch. ci.yml records the same
      // trap for the file-size ratchet, where it cost an accepted debt increase.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_add_thing");
      fixture.writeLedger([expandRow("20990101000000_add_thing")]);
      fixture.commit("one commit");

      const cloneRoot = mkdtempSync(path.join(tmpdir(), "acb-samerelease-shallow-"));
      ROOTS.push(cloneRoot);
      const clone = path.join(cloneRoot, "clone");
      execFileSync(
        "git",
        ["clone", "--quiet", "--depth", "1", pathToFileURL(fixture.root).href, clone],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );

      const result = runGate(
        {
          migrationsDir: path.join(clone, "prisma", "migrations"),
          ledgerPath: path.join(clone, "safety.tsv"),
        },
        "HEAD",
      );

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("this is a shallow clone");
      expect(result.stderr).toContain("fetch-depth: 0");
    },
  );

  it(
    "treats an UNCOMMITTED new migration as added, so the pair is caught before the commit",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      // Never committed: exactly what an implementor's working tree looks like
      // mid-change, and the cheapest moment to be told.
      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "20990101000000_add_thing"),
      ]);

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("an expand and its own contract land in one deploy");
    },
  );

  it(
    "does not treat a pre-existing migration that only GAINS a rollback.sql as added",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // Keyed on migration.sql on purpose. A migration that shipped in an
      // earlier release and gains a reverse script here is not new, and reading
      // it as new would fail a correct two-release retirement.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_add_thing");
      fixture.writeLedger([expandRow("20990101000000_add_thing")]);
      fixture.commit("the expand shipped earlier");
      fixture.branch("base-main");

      fixture.addFileToMigration("20990101000000_add_thing", "rollback.sql", "SELECT 1;\n");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "20990101000000_add_thing"),
      ]);
      fixture.commit("contract half, plus a rollback for the old expand");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Same-release expand/contract check passed for 1 migration(s)");
    },
  );

  it(
    "lets an owner-chosen one-release drop through when the LEDGER says so, with a reason",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The escape hatch, and the reason it exists: a gate with no way to say
      // "the owner chose a maintenance window" gets deleted rather than
      // satisfied. It lives in the contract row's own lock_impact_plan so the
      // justification cannot drift away from the row it excuses.
      //
      // THE ROW DECLARES `windowed` AND SHIPS A rollback.sql, and both are now
      // required of an acknowledgement rather than merely described. This case
      // originally declared `yes` and shipped no reverse script, which is what
      // made docs/BLUE_GREEN_MIGRATION_POLICY.md's "is `windowed` by definition,
      // and the pre-existing coverage check then still demands its
      // `rollback.sql`" false — the demand fires on the declaration and nothing
      // required the declaration. The second half of this test is that pair
      // working: take the reverse script away and the coverage check bites.
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.addFileToMigration("20990102000000_drop_thing", "rollback.sql", "SELECT 1;\n");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow(
          "20990102000000_drop_thing",
          "20990101000000_add_thing",
          "SAME-RELEASE EXPAND/CONTRACT ACKNOWLEDGED: owner chose a one-release drop behind an announced window; old app and workers stopped before migrate.",
          "windowed",
        ),
      ]);
      fixture.commit("windowed one-release drop");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        "Same-release expand/contract ACKNOWLEDGED for 20990102000000_drop_thing against 20990101000000_add_thing",
      );
      // Counted in the summary, so an acknowledgement is never silent.
      expect(result.stderr).toContain("(1 acknowledged)");

      rmSync(path.join(fixture.migrationsDir, "20990102000000_drop_thing", "rollback.sql"));
      const withoutRollback = runGate(fixture, "base-main");

      expect(withoutRollback.status, withoutRollback.stderr).not.toBe(0);
      expect(withoutRollback.stderr).toContain("windowed migrations must ship a reverse script");
    },
  );

  it(
    "refuses a bare acknowledgement marker with no reason behind it",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow(
          "20990102000000_drop_thing",
          "20990101000000_add_thing",
          "SAME-RELEASE EXPAND/CONTRACT ACKNOWLEDGED: because",
        ),
      ]);
      fixture.commit("marker with no reason");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("an expand and its own contract land in one deploy");
    },
  );

  it(
    "ignores a contract row whose previous_expand_release is n/a",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // `n/a` names no migration, so there is no pair. The validator already
      // requires a real previous release for a DESTRUCTIVE contract migration;
      // this check must not invent a second, different rule for the rest.
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "n/a"),
      ]);
      fixture.commit("contract row naming nothing");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Same-release expand/contract check passed");
    },
  );

  it(
    "SKIPS, loudly, when the migrations directory is in no git work tree",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // What keeps the pre-existing fixture-based gate tests green: their
      // migration trees live under os.tmpdir() with no repository, so there is
      // no branch to read "added on this branch" from. It says so rather than
      // inventing an answer, and the three checks around it still run.
      const bare = mkdtempSync(path.join(tmpdir(), "acb-samerelease-bare-"));
      ROOTS.push(bare);
      const migrationsDir = path.join(bare, "migrations");
      mkdirSync(path.join(migrationsDir, "20990101000000_add_thing"), { recursive: true });
      writeFileSync(
        path.join(migrationsDir, "20990101000000_add_thing", "migration.sql"),
        "SELECT 1;\n",
        "utf8",
      );
      const ledgerPath = path.join(bare, "safety.tsv");
      writeFileSync(
        ledgerPath,
        [LEDGER_HEADER, BASELINE_ROW, expandRow("20990101000000_add_thing")].join("\n") + "\n",
        "utf8",
      );

      const result = runGate({ migrationsDir, ledgerPath }, "HEAD");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("Same-release expand/contract check SKIPPED");
      // Check 6 reads the same base, so it has nothing to compare either, and it
      // says so itself rather than leaving a reader to infer it.
      expect(result.stderr).toContain("Migration stamp order check SKIPPED");
      expect(result.stderr).toContain("Ledger well-formedness check passed");
      expect(result.stderr).toContain("Migration safety coverage check passed");
    },
  );

  it(
    "FAILS on the all-zero base a ref-CREATING push carries",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The case `.github/workflows/ci.yml`'s `github.event.created == false`
      // guard routes around, asserted here so the gate's half of that contract
      // is proved rather than assumed. An all-zero `before` means the ref did
      // not exist until this push, so there is no "before" to measure against
      // and no pass to report. Epic branches are created routinely since #3002,
      // which is what made this reachable.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "20990101000000_add_thing"),
      ]);
      fixture.commit("the branch-creating push");

      const result = runGate(fixture, "0".repeat(40));

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("the base is the all-zero object id");
      expect(result.stderr).toContain("re-run with --base naming a commit");
    },
  );

  it(
    "FAILS when the expand landed in an EARLIER COMMIT on the same branch",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The epic-wide reach, which was correct by construction and unproven.
      // On an integration branch each child is its own commit, so the expand and
      // its contract are rarely in one commit — they are two children. The check
      // compares against the BASE REF rather than against HEAD^1 precisely so
      // the whole branch counts as one deploy, which since #3002 it is.
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_add_thing");
      fixture.writeLedger([expandRow("20990101000000_add_thing")]);
      fixture.commit("child one: the expand half");

      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow("20990102000000_drop_thing", "20990101000000_add_thing"),
      ]);
      fixture.commit("child two: the contract half, a commit later");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Same-release expand/contract check FAILED: an expand and its own contract land in one deploy.",
      );
      expect(result.stderr).toContain("20990101000000_add_thing  (added on this branch too)");
    },
  );

  it(
    "FAILS a previous_expand_release that names a migration which does not exist",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // Check 5. The contract row names `20990101000000_add_thing`; the
      // directory is `20990101000000_expand_add_thing` — one dropped word in a
      // hand-typed 40-to-60 character name.
      //
      // WHAT THIS TEST IS ACTUALLY FOR: check 4 matches that value against the
      // migrations the branch adds, so a name matching NOTHING matches the added
      // expand either, and check 4 passes over the exact pair it exists to
      // catch. The assertion below that it "passed" is therefore deliberate,
      // not an oversight — it pins the blindness that makes check 5 necessary.
      // Nothing else validated this field: the deploy validator requires only
      // that it be non-empty and not `n/a`.
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_expand_add_thing");
      fixture.addMigration("20990102000000_contract_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_expand_add_thing"),
        contractRow("20990102000000_contract_drop_thing", "20990101000000_add_thing"),
      ]);
      fixture.commit("the epic adds both halves, and the ledger drops a word");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "previous_expand_release check FAILED: a ledger row names a release that does not exist.",
      );
      expect(result.stderr).toContain("previous_expand_release : 20990101000000_add_thing");
      // The near-miss is offered, because the fix is almost always a copy-paste.
      expect(result.stderr).toContain("20990101000000_expand_add_thing");
      // The blindness this exists to cover: check 4 saw nothing to compare.
      expect(result.stderr).toContain("Same-release expand/contract check passed");
    },
  );

  it(
    "FAILS a previous_expand_release that is a strict SUBSTRING of a real migration",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      /*
        THE SIBLING VACUITY, and the reason this case exists rather than a fourth
        source assertion. `list_contains_line` matches a whole LINE, using newline
        padding on both sides. Drop that padding — `case "$2" in *"$1"*` — and it
        becomes a SUBSTRING match, which passes every source assertion in this
        file: the helper is still there, both sites still call it, and there is
        still no pipeline.

        The existing check-5 case cannot see the difference either: its ledger
        names `20990101000000_add_thing` against a directory
        `20990101000000_expand_add_thing`, and that is not a substring of it. So
        this case names a strict PREFIX instead —
        `20990101000000_expand_add` against `20990101000000_expand_add_foo` — which
        is exactly the dropped-word shape check 5 exists to catch, and which a
        substring match would silently accept. In check 4 the same degradation
        answers a false YES, which is the SILENT-pass direction: an expand and its
        own contract in one deploy, reported as a pass.
      */
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_expand_add_foo");
      fixture.addMigration("20990102000000_contract_drop_foo");
      fixture.writeLedger([
        expandRow("20990101000000_expand_add_foo"),
        contractRow(
          "20990102000000_contract_drop_foo",
          // One word short of the real directory name, and a strict prefix of it.
          "20990101000000_expand_add",
        ),
      ]);
      fixture.commit("the ledger drops the last word of the expand's name");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "previous_expand_release check FAILED: a ledger row names a release that does not exist.",
      );
      expect(result.stderr).toContain(
        "previous_expand_release : 20990101000000_expand_add",
      );
      // The near-miss offered is the real directory, so the fix is a copy-paste.
      expect(result.stderr).toContain("20990101000000_expand_add_foo");
      // And check 4 was blind to the pair, which is what check 5 covers for.
      expect(result.stderr).toContain("Same-release expand/contract check passed");
    },
  );

  it(
    "REFUSES an acknowledgement on a row that does not declare itself windowed",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // docs/BLUE_GREEN_MIGRATION_POLICY.md says an acknowledged row "is
      // `windowed` by definition, and the pre-existing coverage check then still
      // demands its `rollback.sql`". That was untrue: the rollback demand fires
      // only on a `windowed` declaration, and nothing required one — so an
      // acknowledged row could declare `yes` (asserting the old colour stays
      // compatible, which the acknowledgement itself contradicts) and ship no
      // reverse script at all.
      const fixture = newFixture();
      fixture.commit("base with no migrations");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_add_thing");
      fixture.addMigration("20990102000000_drop_thing");
      fixture.writeLedger([
        expandRow("20990101000000_add_thing"),
        contractRow(
          "20990102000000_drop_thing",
          "20990101000000_add_thing",
          "SAME-RELEASE EXPAND/CONTRACT ACKNOWLEDGED: owner chose a one-release drop behind an announced window; old app and workers stopped before migrate.",
          "yes",
        ),
      ]);
      fixture.commit("acknowledged, but declared yes and shipping no rollback.sql");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Same-release expand/contract ACKNOWLEDGEMENT REFUSED: only a windowed row may be acknowledged.",
      );
      expect(result.stderr).toContain("old_code_compatible: yes");
      // Not counted as an acknowledgement, so the summary cannot read as a pass.
      expect(result.stderr).not.toContain("(1 acknowledged)");
    },
  );

  it(
    "refuses an unrecognised argument instead of running with the defaults",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const result = spawnSync(
        "bash",
        bashGateArgs("scripts/check-migration-safety-coverage.sh", ["--basse", "main"]),
        { cwd: process.cwd(), env: process.env, encoding: "utf8" },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("unrecognised argument --basse");
    },
  );
});

/**
 * Check 6: every migration a change ADDS must sort after the newest migration
 * already on the base.
 *
 * Prisma applies migrations in folder-name order and skips the ones a database
 * has already recorded. A new migration stamped earlier than one that has
 * already shipped therefore runs after it on a deployed database and before it
 * on a fresh one. Check 3 catches an equal stamp; nothing caught an earlier one,
 * which is what a stamp reserved before a sibling merged looks like.
 *
 * Every migration here is a bare `SELECT 1;` with no ledger row: that matches no
 * safety regex, so the ledger checks stay quiet and a failure is this check's.
 */
describe("migration stamp order check", () => {
  const STAMP_ORDER_FAILED =
    "Migration stamp order check FAILED: a migration this change adds does not sort after the newest migration already on the base.";

  it(
    "passes when the added migration is stamped after the newest on the base",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.addMigration("20990101000000_older");
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("20990104000000_added_after");
      fixture.commit("a migration stamped after everything on the base");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check passed for 1 migration(s) added since base-main (newest on the base: 20990103000000_newest_on_base).",
      );
    },
  );

  it(
    "FAILS when the added migration sorts between two already on the base",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // Later than the base's OLDEST and earlier than its NEWEST, on purpose: a
      // check that compared against the wrong end of the list would pass this.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_older");
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("20990102000000_stale_stamp");
      fixture.commit("a stamp reserved before the newest one merged");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(STAMP_ORDER_FAILED);
      // Both folders named, so the reader does not have to go looking.
      expect(result.stderr).toContain("added migration    : 20990102000000_stale_stamp");
      expect(result.stderr).toContain("newest on the base : 20990103000000_newest_on_base");
      expect(result.stderr).toContain("compared against   : base-main (merge base ");
      // And the fix, including the two places a rename leaves stale.
      expect(result.stderr).toContain("rename the folder 20990102000000_stale_stamp");
      expect(result.stderr).toContain("later than");
      expect(result.stderr).toContain("docs/BLUE_GREEN_MIGRATION_SAFETY.tsv");
      expect(result.stderr).toContain("test fixture that names it");
      // It is THIS check that failed: the stamp is unique, so check 3 is quiet.
      expect(result.stderr).not.toContain("Timestamp hygiene check FAILED");
    },
  );

  it(
    "leaves a stamp EQUAL to an existing one to the timestamp hygiene check, and does not pass it either",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.addMigration("20990101000000_first");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      // Sorts after `_first` as a folder name. Only the stamp is not later.
      fixture.addMigration("20990101000000_second");
      fixture.commit("two siblings picked the same stamp");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Timestamp hygiene check FAILED: migration timestamp prefix 20990101000000 is used by more than one migration.",
      );
      // Strictly after: an equal stamp is not a pass on the strength of its name.
      expect(result.stderr).toContain(STAMP_ORDER_FAILED);
    },
  );

  it(
    "FAILS a stamp with an extra digit, which is the later stamp and the earlier folder",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // Prisma orders by folder NAME. `209901010000001_…` is a larger stamp than
      // `20990101000000`, yet the folder sorts first: its fifteenth character is
      // a digit, and a digit sorts before the underscore that ends the shorter
      // stamp. No stamp is shared, so the hygiene check cannot see it.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("209901010000001_one_digit_too_many");
      fixture.commit("a mistyped stamp");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(STAMP_ORDER_FAILED);
      expect(result.stderr).toContain("added migration    : 209901010000001_one_digit_too_many");
      expect(result.stderr).not.toContain("Timestamp hygiene check FAILED");
    },
  );

  it(
    "passes over a grandfathered duplicate pair the change does not touch",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // 20260408060000 is one of the historical shared stamps the script
      // grandfathers. Old duplicates on the base are not this change's doing.
      const fixture = newFixture();
      fixture.addMigration("20260408060000_first_of_pair");
      fixture.addMigration("20260408060000_second_of_pair");
      fixture.commit("history from before the gate");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_added_after");
      fixture.commit("a new migration stamped after them");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check passed for 1 migration(s) added since base-main (newest on the base: 20260408060000_second_of_pair).",
      );
    },
  );

  it(
    "FAILS, in its own words, when the base cannot be read",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // No base means no newest migration to compare against. Saying nothing
      // would read as a pass for this check, so it reports the failure itself
      // rather than leaving it to the check that resolved the base.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_older");
      fixture.commit("everything in one commit");

      const result = runGate(fixture, "origin/no-such-ref");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check FAILED: the base could not be read",
      );
      expect(result.stderr).not.toContain("Migration stamp order check passed");
      expect(result.stderr).not.toContain("Migration stamp order check SKIPPED");
    },
  );

  it(
    "FAILS when the base resolves but its files cannot be listed",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The ref and the merge base both resolve from commit objects alone, so
      // the base reads as usable until the check asks for its files. A clone
      // missing that tree must not read as "the base has no migrations", which
      // would pass the stale stamp below.
      const fixture = newFixture();
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("20990102000000_stale_stamp");
      fixture.commit("a stamp reserved before the newest one merged");

      const baseTree = git(fixture.root, "rev-parse", "base-main^{tree}").trim();
      rmSync(path.join(fixture.root, ".git", "objects", baseTree.slice(0, 2), baseTree.slice(2)));

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check FAILED: the base could not be read",
      );
      expect(result.stderr).toContain("git ls-tree failed");
      expect(result.stderr).not.toContain("Migration stamp order check passed");
    },
  );

  // Windows cannot hold a tab in a folder name.
  it.skipIf(process.platform === "win32")(
    "FAILS a migration whose folder name holds a tab, rather than passing it unlisted",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // Skipped, this folder left the change adding nothing: "passed for 0
      // migration(s)", over a stamp earlier than the base's newest.
      const fixture = newFixture();
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("20990102000000_stale\tstamp");
      fixture.commit("a stale stamp behind a tab");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "holds a control character (such as a tab, a carriage return or a newline; shown here as ?): prisma/migrations/20990102000000_stale?stamp/migration.sql",
      );
      expect(result.stderr).toContain(
        "Same-release expand/contract check FAILED: the migration folder names could not be read out of git's listing",
      );
      expect(result.stderr).toContain(
        "Migration stamp order check FAILED: the base could not be read",
      );
      expect(result.stderr).not.toContain("Migration stamp order check passed");
    },
  );

  it(
    "treats an UNCOMMITTED mis-stamped migration as added, so it is caught before the commit",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      // Never committed: the cheapest moment to be told to pick another stamp.
      fixture.addMigration("20990102000000_stale_stamp");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(STAMP_ORDER_FAILED);
      expect(result.stderr).toContain("added migration    : 20990102000000_stale_stamp");
    },
  );

  it(
    "passes when the base holds no migrations at all",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // A real answer, and a different one from a base that could not be read:
      // with nothing on the base there is nothing to sort before.
      const fixture = newFixture();
      fixture.commit("a repository before its first migration");
      fixture.branch("base-main");

      fixture.addMigration("20990101000000_the_first_one");
      fixture.commit("the first migration");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check passed for 1 migration(s) added since base-main (newest on the base: none).",
      );
    },
  );

  it(
    "reads the base's migrations when the migrations directory is the top of the work tree",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // Here git names the migrations directory with an empty prefix, and an
      // empty pathspec is an error to git. Listing the base must not turn that
      // into "the base has no migrations", which would pass the stale stamp.
      const root = newRepository();
      const ledgerPath = path.join(root, "safety.tsv");
      writeFileSync(ledgerPath, [LEDGER_HEADER, BASELINE_ROW].join("\n") + "\n", "utf8");
      const addMigration = (name: string) => {
        mkdirSync(path.join(root, name), { recursive: true });
        writeFileSync(path.join(root, name, "migration.sql"), "SELECT 1;\n", "utf8");
      };

      addMigration("20990103000000_newest_on_base");
      git(root, "add", "-A");
      git(root, "commit", "--quiet", "-m", "what has already shipped");
      git(root, "branch", "base-main");

      addMigration("20990102000000_stale_stamp");
      git(root, "add", "-A");
      git(root, "commit", "--quiet", "-m", "a stamp reserved before the newest one merged");

      const result = runGate({ migrationsDir: root, ledgerPath }, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(STAMP_ORDER_FAILED);
      expect(result.stderr).toContain("added migration    : 20990102000000_stale_stamp");
      expect(result.stderr).toContain("newest on the base : 20990103000000_newest_on_base");
    },
  );

  it(
    "still sees a migration on the base whose folder name git would print in quotes",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // git prints a path holding a non-ASCII byte as a quoted string with octal
      // escapes unless told not to. Read that way, the base's newest migration
      // would not be recognised as a migration at all, the base would look
      // empty, and the stale stamp below would pass.
      const fixture = newFixture();
      fixture.addMigration("20990103000000_caf\u00e9_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("20990102000000_stale_stamp");
      fixture.commit("a stamp reserved before the newest one merged");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(STAMP_ORDER_FAILED);
      expect(result.stderr).toContain("added migration    : 20990102000000_stale_stamp");
      // The stamp only: how a file system spells the accented letter is its own
      // business (macOS decomposes it), and not what this test is about.
      expect(result.stderr).toContain("newest on the base : 20990103000000_caf");
    },
  );

  it(
    "does not fail an epic child stamped earlier than a sibling that already landed",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // Against origin/main an epic child's merge base is the last main commit
      // the epic contains, so every epic migration counts as added. They are
      // compared with the base's newest, never with each other: the epic reaches
      // main as one deploy, so the siblings run in the same order everywhere.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_newest_on_main");
      fixture.commit("main, where the epic branched");
      fixture.branch("base-main");

      fixture.addMigration("20990105000000_sibling_landed_first");
      fixture.commit("epic child one");

      fixture.addMigration("20990103000000_child_with_earlier_reservation");
      fixture.commit("epic child two, stamped before its sibling and after main");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check passed for 2 migration(s) added since base-main (newest on the base: 20990101000000_newest_on_main).",
      );
    },
  );

  it(
    "measures at the merge base: a newer migration on the base branch fails the change once it is merged in",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.addMigration("20990101000000_shipped_before_the_branch");
      fixture.commit("main, where the branch was cut");

      git(fixture.root, "checkout", "--quiet", "-b", "feature");
      fixture.addMigration("20990103000000_feature");
      fixture.commit("the feature's migration, correct when it was stamped");

      git(fixture.root, "checkout", "--quiet", "main");
      fixture.addMigration("20990105000000_sibling_merged_since");
      fixture.commit("a sibling merges a later stamp into main");
      git(fixture.root, "checkout", "--quiet", "feature");

      // Not yet part of what this branch builds on. CI tests a pull request as
      // the merge GitHub built for it, which is the state after the merge below.
      const beforeMerge = runGate(fixture, "main");
      expect(beforeMerge.status, beforeMerge.stderr).toBe(0);
      expect(beforeMerge.stderr).toContain(
        "(newest on the base: 20990101000000_shipped_before_the_branch)",
      );

      git(fixture.root, "merge", "--quiet", "--no-edit", "main");

      const afterMerge = runGate(fixture, "main");
      expect(afterMerge.status, afterMerge.stderr).not.toBe(0);
      expect(afterMerge.stderr).toContain(STAMP_ORDER_FAILED);
      expect(afterMerge.stderr).toContain("added migration    : 20990103000000_feature");
      expect(afterMerge.stderr).toContain(
        "newest on the base : 20990105000000_sibling_merged_since",
      );
    },
  );

  it(
    "FAILS, rather than counting nothing as added, when git cannot compare the checkout with the base",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The base's own files list fine here; only the comparison breaks. An
      // empty answer from a git that exited non-zero would read as "this change
      // adds no migrations" and pass the stale stamp below.
      const fixture = newFixture();
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("20990102000000_stale_stamp");
      fixture.commit("a stamp reserved before the newest one merged");

      // A setting only `git diff` reads, and refuses.
      git(fixture.root, "config", "diff.renameLimit", "not-a-number");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("git diff failed");
      expect(result.stderr).toContain(
        "Migration stamp order check FAILED: the base could not be read",
      );
      expect(result.stderr).not.toContain("Migration stamp order check passed");
      expect(result.stderr).not.toContain("Same-release expand/contract check passed");
    },
  );

  it(
    "FAILS when git cannot list the untracked files",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The untracked files are half of the added set. The base's files still
      // list from the object store; the index is what is unreadable here.
      const fixture = newFixture();
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addMigration("20990102000000_stale_stamp");
      writeFileSync(path.join(fixture.root, ".git", "index"), "not an index", "utf8");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain("git ls-files failed");
      expect(result.stderr).toContain(
        "Migration stamp order check FAILED: the base could not be read",
      );
      expect(result.stderr).not.toContain("Migration stamp order check passed");
    },
  );

  it(
    "FAILS on a shallow clone, in its own words",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // A depth-1 clone hands back HEAD as the merge base, so nothing would
      // count as added. The expand/contract check refuses it; this one must not
      // stay silent beside that refusal.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_only_commit");
      fixture.commit("one commit");

      const cloneRoot = mkdtempSync(path.join(tmpdir(), "acb-samerelease-shallow-"));
      ROOTS.push(cloneRoot);
      const clone = path.join(cloneRoot, "clone");
      execFileSync(
        "git",
        ["clone", "--quiet", "--depth", "1", pathToFileURL(fixture.root).href, clone],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );

      const result = runGate(
        {
          migrationsDir: path.join(clone, "prisma", "migrations"),
          ledgerPath: path.join(clone, "safety.tsv"),
        },
        "HEAD",
      );

      expect(result.status, result.stderr).not.toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check FAILED: the base could not be read",
      );
      expect(result.stderr).not.toContain("Migration stamp order check passed");
    },
  );

  it(
    "counts a renamed folder as added under its new name",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // A re-stamp is a rename, and git would pair the two names off as one
      // rename and report neither as added. The new name is what Prisma sorts.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_older");
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      git(
        fixture.root,
        "mv",
        "prisma/migrations/20990101000000_older",
        "prisma/migrations/20990102000000_older_restamped",
      );
      fixture.commit("re-stamped, and still before the newest");

      const stillEarly = runGate(fixture, "base-main");
      expect(stillEarly.status, stillEarly.stderr).not.toBe(0);
      expect(stillEarly.stderr).toContain(STAMP_ORDER_FAILED);
      expect(stillEarly.stderr).toContain(
        "added migration    : 20990102000000_older_restamped",
      );

      git(
        fixture.root,
        "mv",
        "prisma/migrations/20990102000000_older_restamped",
        "prisma/migrations/20990104000000_older_restamped",
      );
      fixture.commit("re-stamped after the newest");

      const lateEnough = runGate(fixture, "base-main");
      expect(lateEnough.status, lateEnough.stderr).toBe(0);
      expect(lateEnough.stderr).toContain(
        "Migration stamp order check passed for 1 migration(s) added since base-main (newest on the base: 20990103000000_newest_on_base).",
      );
    },
  );

  it(
    "ignores a deleted migration, and still measures against it when it was the base's newest",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      const fixture = newFixture();
      fixture.addMigration("20990101000000_older");
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      rmSync(path.join(fixture.migrationsDir, "20990103000000_newest_on_base"), {
        force: true,
        recursive: true,
      });
      fixture.commit("the change deletes the base's newest migration");

      // Nothing added, so nothing to fail. The newest is read from the base.
      const deletionOnly = runGate(fixture, "base-main");
      expect(deletionOnly.status, deletionOnly.stderr).toBe(0);
      expect(deletionOnly.stderr).toContain(
        "Migration stamp order check passed for 0 migration(s) added since base-main (newest on the base: 20990103000000_newest_on_base).",
      );

      // Deleting it does not make room for an earlier stamp: a deployed
      // database has already recorded the deleted migration.
      fixture.addMigration("20990102000000_stale_stamp");
      fixture.commit("and adds one stamped before it");

      const withEarlierStamp = runGate(fixture, "base-main");
      expect(withEarlierStamp.status, withEarlierStamp.stderr).not.toBe(0);
      expect(withEarlierStamp.stderr).toContain(STAMP_ORDER_FAILED);
      expect(withEarlierStamp.stderr).toContain(
        "newest on the base : 20990103000000_newest_on_base",
      );
    },
  );

  it(
    "ignores migration_lock.toml, added or changed, on the change and on the base",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // A file directly inside the migrations directory is not a migration. As
      // a name it would sort after every timestamp, so read as one it would be
      // the base's newest and nothing could ever be stamped late enough.
      const fixture = newFixture();
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      const lockFile = path.join(fixture.migrationsDir, "migration_lock.toml");
      writeFileSync(lockFile, 'provider = "postgresql"\n', "utf8");
      fixture.commit("the change adds the lock file");

      const lockAdded = runGate(fixture, "base-main");
      expect(lockAdded.status, lockAdded.stderr).toBe(0);
      expect(lockAdded.stderr).toContain(
        "Migration stamp order check passed for 0 migration(s) added since base-main (newest on the base: 20990103000000_newest_on_base).",
      );

      fixture.branch("base-with-lock");
      writeFileSync(lockFile, '# edited\nprovider = "postgresql"\n', "utf8");
      fixture.addMigration("20990104000000_added_after");
      fixture.commit("the change edits the lock file and adds a migration");

      const lockOnBase = runGate(fixture, "base-with-lock");
      expect(lockOnBase.status, lockOnBase.stderr).toBe(0);
      expect(lockOnBase.stderr).toContain(
        "Migration stamp order check passed for 1 migration(s) added since base-with-lock (newest on the base: 20990103000000_newest_on_base).",
      );
    },
  );

  it(
    "does not treat a rollback.sql added to an older migration as an added migration",
    { timeout: MIGRATION_GATE_TIMEOUT_MS },
    () => {
      // The folder is older than the base's newest, and it is not new: only its
      // own migration.sql makes a folder a migration this change adds.
      const fixture = newFixture();
      fixture.addMigration("20990101000000_older");
      fixture.addMigration("20990103000000_newest_on_base");
      fixture.commit("what has already shipped");
      fixture.branch("base-main");

      fixture.addFileToMigration("20990101000000_older", "rollback.sql", "SELECT 1;\n");
      fixture.commit("a reverse script for a migration that already shipped");

      const result = runGate(fixture, "base-main");

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        "Migration stamp order check passed for 0 migration(s) added since base-main (newest on the base: 20990103000000_newest_on_base).",
      );
    },
  );

  describe("--main-push, how a push to main is judged", () => {
    const MAIN_PUSH_FAILED =
      "Migration stamp order check FAILED: the changes main took since the base could not be judged one at a time (--main-push).";
    const JUDGED_TOGETHER = "cannot be told apart as merges and were judged together, as one change.";

    /** A branch cut from `from`, holding one commit that adds `migrations`. */
    const branchAdding = (fixture: Fixture, name: string, from: string, migrations: string[]) => {
      git(fixture.root, "checkout", "--quiet", "-b", name, from);
      for (const migration of migrations) fixture.addMigration(migration);
      fixture.commit(`${name} adds ${migrations.join(" and ")}`);
    };

    /** Merge `name` into main with a merge commit, as the merge button does. */
    const mergeIntoMain = (fixture: Fixture, name: string) => {
      git(fixture.root, "checkout", "--quiet", "main");
      git(fixture.root, "merge", "--quiet", "--no-ff", "--no-edit", name);
      return git(fixture.root, "rev-parse", "HEAD").trim();
    };

    /** main with one migration, tagged as the last commit a run judged. */
    const mainWithOneMigration = (): Fixture => {
      const fixture = newFixture();
      fixture.addMigration("20990101000000_newest_when_last_judged");
      fixture.commit("main, the last commit a run judged");
      fixture.branch("last-judged");
      return fixture;
    };

    it(
      "FAILS two merges judged in one run when the second is stamped before the first",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        // Two pull requests, each green against the main it saw. The second
        // merge cancelled the first one's run, so one run judges both from the
        // commit before them.
        const fixture = mainWithOneMigration();
        branchAdding(fixture, "first-to-merge", "last-judged", ["20990105000000_first_to_merge"]);
        branchAdding(fixture, "second-to-merge", "last-judged", ["20990103000000_second_to_merge"]);
        const firstMerge = mergeIntoMain(fixture, "first-to-merge");
        const secondMerge = mergeIntoMain(fixture, "second-to-merge");

        // Taken together, both sort after the last judged commit's newest: this
        // is the pair the whole-range comparison cannot see.
        const together = runGate(fixture, "last-judged");
        expect(together.status, together.stderr).toBe(0);

        const oneAtATime = runGate(fixture, "last-judged", ["--main-push"]);
        expect(oneAtATime.status, oneAtATime.stderr).not.toBe(0);
        expect(oneAtATime.stderr).toContain(STAMP_ORDER_FAILED);
        expect(oneAtATime.stderr).toContain("added migration    : 20990103000000_second_to_merge");
        expect(oneAtATime.stderr).toContain("newest on the base : 20990105000000_first_to_merge");
        expect(oneAtATime.stderr).toContain(
          `compared against   : ${firstMerge} (main as it stood before ${secondMerge}, which added it)`,
        );
        // The first merge was in order, and is not blamed.
        expect(oneAtATime.stderr).not.toContain("added migration    : 20990105000000_first_to_merge");
        expect(oneAtATime.stderr).not.toContain("Migration stamp order check passed");
      },
    );

    it(
      "passes merges in order, and never compares what one merge brings within itself",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        // The second merge is an epic: two children, the later one stamped
        // before its sibling. It reaches main as one merge and one deploy, so
        // only the commit before the merge is its base.
        const fixture = mainWithOneMigration();
        branchAdding(fixture, "pull-request", "last-judged", ["20990102000000_pull_request"]);
        branchAdding(fixture, "epic", "last-judged", ["20990105000000_epic_child_one"]);
        fixture.addMigration("20990103000000_epic_child_two");
        fixture.commit("epic child two, stamped before its sibling");
        mergeIntoMain(fixture, "pull-request");
        mergeIntoMain(fixture, "epic");

        const result = runGate(fixture, "last-judged", ["--main-push"]);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain(
          "Migration stamp order check passed for 3 migration(s) added since last-judged (newest on the base: 20990101000000_newest_when_last_judged). The 2 change(s) main took since the base were each judged on their own as well.",
        );
      },
    );

    it(
      "says a finding once when the whole range and a single merge both make it",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        const fixture = mainWithOneMigration();
        branchAdding(fixture, "stale", "last-judged", ["20990100000000_before_the_base"]);
        mergeIntoMain(fixture, "stale");

        const result = runGate(fixture, "last-judged", ["--main-push"]);

        expect(result.status, result.stderr).not.toBe(0);
        expect(result.stderr.split(STAMP_ORDER_FAILED)).toHaveLength(2);
      },
    );

    it(
      "takes a run of commits pushed straight to main as one change",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        // git cannot say where one direct push ended and the next began, so the
        // two commits are one change, as the size ratchets take them, and the
        // second one's earlier stamp is not held against the first.
        const fixture = mainWithOneMigration();
        branchAdding(fixture, "pull-request", "last-judged", ["20990102000000_pull_request"]);
        mergeIntoMain(fixture, "pull-request");
        fixture.addMigration("20990107000000_pushed_first");
        fixture.commit("pushed straight to main");
        fixture.addMigration("20990106000000_pushed_second");
        fixture.commit("pushed straight to main, same push");

        const result = runGate(fixture, "last-judged", ["--main-push"]);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain(
          "The 2 change(s) main took since the base were each judged on their own as well.",
        );

        // A merge after the run is a change of its own, and is held against it.
        branchAdding(fixture, "late", "last-judged", ["20990105000000_stamped_before_the_run"]);
        mergeIntoMain(fixture, "late");

        const withTheMerge = runGate(fixture, "last-judged", ["--main-push"]);
        expect(withTheMerge.status, withTheMerge.stderr).not.toBe(0);
        expect(withTheMerge.stderr).toContain(
          "added migration    : 20990105000000_stamped_before_the_run",
        );
        expect(withTheMerge.stderr).toContain("newest on the base : 20990107000000_pushed_first");
      },
    );

    it(
      "judges the range together, and says so, when the base is not on HEAD's first-parent history",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        // A branch that has merged main in, judged from main: main's tip is the
        // merge's second parent, so the commits since it are not a line of
        // merges into main. The size ratchets judge such a range as one change
        // too. The whole-range comparison still runs, and still fails a stale
        // stamp.
        const fixture = mainWithOneMigration();
        branchAdding(fixture, "feature", "last-judged", ["20990107000000_feature"]);
        git(fixture.root, "checkout", "--quiet", "main");
        fixture.addMigration("20990105000000_sibling_merged_since");
        fixture.commit("a sibling merges into main");
        git(fixture.root, "checkout", "--quiet", "feature");
        git(fixture.root, "merge", "--quiet", "--no-edit", "main");

        const result = runGate(fixture, "main", ["--main-push"]);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain(JUDGED_TOGETHER);
        expect(result.stderr).not.toContain("each judged on their own");

        fixture.addMigration("20990104000000_stale_stamp");
        fixture.commit("stamped before the sibling");

        const stale = runGate(fixture, "main", ["--main-push"]);
        expect(stale.status, stale.stderr).not.toBe(0);
        expect(stale.stderr).toContain(STAMP_ORDER_FAILED);
        expect(stale.stderr).toContain("added migration    : 20990104000000_stale_stamp");
      },
    );

    it(
      "splits a range into the same changes the size ratchets do",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        // What one change is, is scripts/lib/main-push-budget.ts's rule. The
        // gate restates it in bash because it runs before dependencies are
        // installed, so the two are run over one history at each stage of it.
        const splitByTheGate = (fixture: Fixture, base: string): number | "together" | null => {
          const { stderr } = runGate(fixture, base, ["--main-push"]);
          if (stderr.includes(JUDGED_TOGETHER)) return "together";
          const counted = /The (\d+) change\(s\) main took since the base/.exec(stderr);
          return counted ? Number(counted[1]) : null;
        };
        const splitByTheRatchets = (fixture: Fixture, base: string): number | "together" | null => {
          const range = readMainPushRange(fixture.root, base);
          if (range.kind === "changes") return range.changes.length;
          if (range.kind === "unreadable") return null;
          return range.note === null ? 1 : "together";
        };

        const fixture = mainWithOneMigration();
        branchAdding(fixture, "first", "last-judged", ["20990102000000_first"]);
        mergeIntoMain(fixture, "first");
        expect(splitByTheGate(fixture, "last-judged")).toBe(1);
        expect(splitByTheRatchets(fixture, "last-judged")).toBe(1);

        fixture.addMigration("20990103000000_pushed_first");
        fixture.commit("pushed straight to main");
        fixture.addMigration("20990104000000_pushed_second");
        fixture.commit("pushed straight to main, same push");
        expect(splitByTheGate(fixture, "last-judged")).toBe(2);
        expect(splitByTheRatchets(fixture, "last-judged")).toBe(2);

        branchAdding(fixture, "second", "last-judged", ["20990105000000_second"]);
        mergeIntoMain(fixture, "second");
        fixture.addMigration("20990106000000_pushed_after");
        fixture.commit("pushed straight to main, after the merge");
        expect(splitByTheGate(fixture, "last-judged")).toBe(4);
        expect(splitByTheRatchets(fixture, "last-judged")).toBe(4);

        // From a base down a side branch that a merge brought in.
        expect(splitByTheGate(fixture, "second")).toBe("together");
        expect(splitByTheRatchets(fixture, "second")).toBe("together");
      },
    );

    it(
      "FAILS when git cannot read what one of the merges added",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        const fixture = mainWithOneMigration();
        branchAdding(fixture, "first-to-merge", "last-judged", ["20990103000000_first_to_merge"]);
        branchAdding(fixture, "second-to-merge", "last-judged", ["20990105000000_second_to_merge"]);
        const firstMerge = mergeIntoMain(fixture, "first-to-merge");
        mergeIntoMain(fixture, "second-to-merge");

        // The first merge's files, gone from this clone. The base and the
        // checkout still compare, so only the one-at-a-time pass needs them.
        const tree = git(fixture.root, "rev-parse", `${firstMerge}^{tree}`).trim();
        rmSync(path.join(fixture.root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

        const result = runGate(fixture, "last-judged", ["--main-push"]);

        expect(result.status, result.stderr).not.toBe(0);
        expect(result.stderr).toContain(MAIN_PUSH_FAILED);
        expect(result.stderr).toContain("git diff failed");
        expect(result.stderr).not.toContain("Migration stamp order check passed");
      },
    );

    // Windows cannot hold a tab in a folder name.
    it.skipIf(process.platform === "win32")(
      "FAILS when the folder names one of the merges added cannot be read",
      { timeout: MIGRATION_GATE_TIMEOUT_MS },
      () => {
        // One merge adds a migration whose name holds a tab and the next
        // deletes it, so the range as a whole adds nothing and only the
        // one-at-a-time pass meets it. Unchecked, that merge's list came back
        // empty and it passed unjudged.
        const fixture = mainWithOneMigration();
        branchAdding(fixture, "adds-it", "last-judged", ["20990100000000_stale\tstamp"]);
        mergeIntoMain(fixture, "adds-it");
        git(fixture.root, "checkout", "--quiet", "-b", "removes-it", "main");
        rmSync(path.join(fixture.migrationsDir, "20990100000000_stale\tstamp"), {
          recursive: true,
        });
        fixture.commit("removes-it deletes the folder");
        mergeIntoMain(fixture, "removes-it");

        const together = runGate(fixture, "last-judged");
        expect(together.status, together.stderr).toBe(0);

        const result = runGate(fixture, "last-judged", ["--main-push"]);

        expect(result.status, result.stderr).not.toBe(0);
        expect(result.stderr).toContain(MAIN_PUSH_FAILED);
        expect(result.stderr).toContain(
          "holds a control character (such as a tab, a carriage return or a newline; shown here as ?): prisma/migrations/20990100000000_stale?stamp/migration.sql",
        );
        expect(result.stderr).toContain("could not be read out of git's listing");
        expect(result.stderr).not.toContain("Migration stamp order check passed");
      },
    );
  });
});

/**
 * The membership test both checks depend on, and the pipeline that broke it.
 *
 * Checks 4 and 5 each ask "is this name one of these names". Both used to ask it
 * as `printf '%s\n' "$list" | grep -Fxq -- "$name"`, and that construct answers
 * WRONGLY — "absent" for a name that is present — whenever the payload does not
 * fit in the pipe's buffer: `grep -q` exits at its first match and closes the
 * pipe, `printf` takes EPIPE and dies with 141, and `set -o pipefail` hands that
 * 141 to the `if`. Measured on `debian:bookworm-slim`, needle on the FIRST line:
 * 38 KB of candidates answers FOUND, 208 KB answers `NOT FOUND (status 141)`.
 * The same 208 KB through `list_contains_line` answers FOUND.
 *
 * It is not reproducible on a Windows developer machine — MSYS pipes do not
 * deliver the signal — which is exactly how it reached CI: the committed tree
 * passed locally and failed there, reporting "no such directory X" while listing
 * X two lines later in its own message. So this is a SOURCE contract rather than
 * a behavioural one: a behavioural case would need a fixture larger than the
 * pipe buffer AND could not discriminate on the platform this is written on.
 *
 * Check 5's direction is a loud false failure. Check 4's is the dangerous one:
 * `is_added_on_this_branch` answering a false "no" makes it `continue` past a
 * real expand/contract pair and print a pass.
 */
describe("check-migration-safety-coverage membership test", () => {
  const GATE = "scripts/check-migration-safety-coverage.sh";
  const source = readFileSync(
    path.resolve(process.cwd(), GATE),
    "utf8",
  );

  it("really is the gate script, so the assertions below judge something", () => {
    expect(source).toContain(
      "previous_expand_release check FAILED: a ledger row names a release that does not exist.",
    );
    expect(source).toContain("Same-release expand/contract check FAILED");
    expect(source).toContain("set -Eeuo pipefail");
  });

  it("keeps the membership test a WHOLE-LINE match, not a substring one", () => {
    /*
      Dropping the newline padding is invisible to every other assertion here and
      turns the check into a substring match — which accepts the dropped-word name
      check 5 exists to catch, and makes check 4 answer a false YES over a real
      expand/contract pair. The behavioural half is the strict-prefix fixture in
      the suite above; this is the source half, because the padding is the whole
      of the mechanism and it is one character each side.
    */
    const helper = source.slice(
      source.indexOf("list_contains_line() {"),
      source.indexOf("if [ ! -f "),
    );
    expect(helper.length, "the helper body must be bounded").toBeGreaterThan(120);
    // Both sides padded, on the haystack and inside the pattern.
    const padded = [...helper.matchAll(/\$'\\n'/g)];
    expect(
      padded.length,
      "the haystack and the pattern must each be padded on both sides, so a " +
        "needle can only match a complete line",
    ).toBe(4);
    expect(helper).toContain('case "$haystack" in');
    expect(
      helper,
      "an unpadded `case \"$2\" in *\"$1\"*` is a substring match",
    ).not.toMatch(/case\s+"\$2"\s+in/);
  });

  it("resolves membership without a pipeline, from one shared helper", () => {
    expect(source, `${GATE} must define the pipeline-free membership helper`).toMatch(
      /^list_contains_line\(\) \{$/m,
    );
    // Called by BOTH sites: check 4's `is_added_on_this_branch` and check 5's
    // directory lookup. Two, so a fix applied to one site cannot pass this.
    const calls = [...source.matchAll(/^\s*(?:if )?list_contains_line /gm)];
    expect(
      calls.length,
      "both membership sites must go through the helper",
    ).toBeGreaterThanOrEqual(2);
  });

  it("never pipes into a short-circuiting grep again", () => {
    /*
      Comments are stripped first: this file's own explanation of the defect
      spells the defective construct, and a census that matched its own
      documentation would be unfixable.
    */
    const code = source
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    // Anti-vacuity: stripping comments left the executable body intact.
    expect(code).toContain("list_contains_line() {");
    expect(code.length, "the stripped body must still be the script").toBeGreaterThan(
      4000,
    );
    expect(
      code,
      "A pipe into `grep -q` (or any short-circuiting reader) loses the writer's " +
        "exit status to EPIPE under `set -o pipefail`, and answers \"absent\" for a " +
        "line that is present. Use list_contains_line, or read the payload from a " +
        "file rather than a pipe.",
    ).not.toMatch(/\|\s*grep\s+(?:-[A-Za-z]*\s+)*-[A-Za-z]*q/);
  });
});
