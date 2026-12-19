import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  bashFixturePath,
  bashGateArgs,
} from "../../src/lib/__tests__/helpers/bash-fixture-path";
import { MIGRATION_GATE_TIMEOUT_MS } from "../../src/lib/__tests__/helpers/migration-gate-timeouts";
import {
  MIGRATIONS_GIT_PREFIX,
  addedMigrationsSinceBase,
  baseMigrations,
} from "../lib/migration-git-lists";

/**
 * The two copies of "which files are migrations, and which a change adds since
 * a base" must agree (ALP-1000, INV-SSOT):
 *
 * - `scripts/lib/migration-git-lists.sh`, which the PR gate
 *   `scripts/check-migration-safety-coverage.sh` sources for checks 4 and 6;
 * - `scripts/lib/migration-git-lists.ts`, which the epic deploy rehearsal reads.
 *
 * Each fixture is a throwaway git repository. Both copies read it, and each
 * must return the literal lists the fixture expects: agreement alone would pass
 * two copies that are wrong the same way. Where a listing must fail, both must
 * fail, and say the same thing. The one input they answer differently, a folder
 * name that is not UTF-8, has its own case at the foot of this file.
 */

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

interface Repo {
  root: string;
  /** Writes `prisma/migrations/<name>/<file>`. */
  addFile: (name: string, file?: string) => void;
  commit: (message: string) => string;
}

function newRepo(): Repo {
  const root = mkdtempSync(path.join(tmpdir(), "acb-migration-lists-"));
  ROOTS.push(root);
  git(root, "init", "--quiet", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.autocrlf", "false");

  const addFile = (name: string, file = "migration.sql") => {
    // Test fixture: joins the fixture repo's own migrations directory with a
    // test-controlled name; no user input.
    const dir = path.join(root, "prisma", "migrations", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, file), "SELECT 1;\n", "utf8");
  };

  const commit = (message: string) => {
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "--allow-empty", "-m", message);
    return git(root, "rev-parse", "HEAD").trim();
  };

  return { root, addFile, commit };
}

interface Lists {
  added: string[];
  base: string[];
}

interface ShellRun {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * The shell copy, through a helper that only prints what the library returns.
 * stdout stays bytes: the shell carries a name byte for byte, UTF-8 or not.
 */
function runShell(root: string, baseSha: string, env: Record<string, string> = {}): ShellRun {
  const result = spawnSync(
    "bash",
    bashGateArgs(
      "scripts/__tests__/helpers/print-migration-git-lists.sh",
      [bashFixturePath(root), MIGRATIONS_GIT_PREFIX, baseSha],
      env,
    ),
    { cwd: process.cwd(), env: process.env },
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr.toString("utf8"),
  };
}

function shellLists(root: string, baseSha: string): Lists {
  const result = runShell(root, baseSha);
  if (result.status !== 0) {
    throw new Error(`shell copy exited ${result.status}: ${result.stderr}`);
  }
  const lists: Lists = { added: [], base: [] };
  for (const line of result.stdout.toString("utf8").split("\n")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    const list = line.slice(0, tab);
    if (list !== "added" && list !== "base") throw new Error(`unexpected line: ${line}`);
    lists[list].push(line.slice(tab + 1));
  }
  return lists;
}

function typeScriptLists(root: string, baseSha: string): Lists {
  return {
    added: addedMigrationsSinceBase(root, baseSha),
    base: baseMigrations(root, baseSha),
  };
}

interface Fixture {
  name: string;
  /** Builds the repository and returns the base commit. */
  build: (repo: Repo) => string;
  expected: Lists;
  /** A name Windows cannot hold as a folder name. */
  posixOnly?: boolean;
}

const FIXTURES: Fixture[] = [
  {
    name: "added: committed out of order, staged and untracked",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      repo.addFile("20990103000000_third");
      repo.addFile("20990102000000_new");
      repo.commit("branch");
      repo.addFile("20990104000000_staged");
      git(repo.root, "add", "-A");
      repo.addFile("20990105000000_untracked");
      return base;
    },
    expected: {
      added: [
        "20990102000000_new",
        "20990103000000_third",
        "20990104000000_staged",
        "20990105000000_untracked",
      ],
      base: ["20990101000000_old"],
    },
  },
  {
    name: "renamed folder: the new name is added",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      repo.addFile("20990102000000_restamp_me");
      const base = repo.commit("base");
      const migrations = path.join(repo.root, "prisma", "migrations");
      renameSync(
        path.join(migrations, "20990102000000_restamp_me"),
        path.join(migrations, "20990105000000_restamped"),
      );
      repo.commit("restamp");
      return base;
    },
    expected: {
      added: ["20990105000000_restamped"],
      base: ["20990101000000_old", "20990102000000_restamp_me"],
    },
  },
  {
    name: "deleted: still in the base, not added",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      repo.addFile("20990102000000_gone");
      const base = repo.commit("base");
      rmSync(path.join(repo.root, "prisma", "migrations", "20990102000000_gone"), {
        recursive: true,
      });
      repo.commit("delete");
      return base;
    },
    expected: {
      added: [],
      base: ["20990101000000_old", "20990102000000_gone"],
    },
  },
  {
    name: "migration_lock.toml only",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      writeFileSync(
        path.join(repo.root, "prisma", "migrations", "migration_lock.toml"),
        'provider = "postgresql"\n',
        "utf8",
      );
      repo.commit("lock file");
      return base;
    },
    expected: { added: [], base: ["20990101000000_old"] },
  },
  {
    name: "rollback.sql only: on an old folder and in a folder holding nothing else",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      repo.addFile("20990101000000_old", "rollback.sql");
      repo.addFile("20990103000000_rollback_only", "rollback.sql");
      repo.commit("rollbacks");
      return base;
    },
    expected: { added: [], base: ["20990101000000_old"] },
  },
  {
    name: "non-ASCII folder name",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      repo.addFile("20990101120000_café_base");
      const base = repo.commit("base");
      repo.addFile("20990102000000_café");
      repo.commit("branch");
      return base;
    },
    expected: {
      added: ["20990102000000_café"],
      base: ["20990101000000_old", "20990101120000_café_base"],
    },
  },
  {
    // git quotes these names in line output even with core.quotepath off.
    name: "name holding a double quote or a backslash",
    posixOnly: true,
    build: (repo) => {
      repo.addFile("20990101000000_old");
      repo.addFile('20990101120000_has"quote_base');
      const base = repo.commit("base");
      repo.addFile('20990102000000_has"quote');
      repo.commit("branch");
      repo.addFile("20990103000000_back\\slash");
      return base;
    },
    expected: {
      added: ['20990102000000_has"quote', "20990103000000_back\\slash"],
      base: ["20990101000000_old", '20990101120000_has"quote_base'],
    },
  },
  {
    name: "name holding a space",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      repo.addFile("20990101120000_has space_base");
      const base = repo.commit("base");
      repo.addFile("20990102000000_has space");
      repo.commit("branch");
      repo.addFile("20990103000000_untracked space");
      return base;
    },
    expected: {
      added: ["20990102000000_has space", "20990103000000_untracked space"],
      base: ["20990101000000_old", "20990101120000_has space_base"],
    },
  },
  {
    // A migration is a folder directly under the migrations directory holding
    // its own migration.sql: one a level further down is not one.
    name: "migration.sql nested a folder deeper",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      repo.addFile(path.join("20990101120000_nested_base", "sub"));
      const base = repo.commit("base");
      repo.addFile(path.join("20990102000000_nested", "sub"));
      repo.commit("branch");
      repo.addFile(path.join("20990103000000_nested_untracked", "sub"));
      return base;
    },
    expected: { added: [], base: ["20990101000000_old"] },
  },
  {
    // The two orders disagree here. By byte, as Prisma and `LC_ALL=C sort`
    // order names, the full-width letter (EF BC A1) comes before the emoji
    // (F0 9F 98 80); by UTF-16 code unit, JavaScript's default sort, the emoji
    // (D83D DE00) comes before the full-width letter (FF21).
    name: "byte order, where it differs from UTF-16 order",
    build: (repo) => {
      repo.addFile("20990101000000_\u{1f600}_base");
      repo.addFile("20990101000000_\uff21_base");
      const base = repo.commit("base");
      repo.addFile("20990102000000_\u{1f600}");
      repo.addFile("20990102000000_\uff21");
      repo.commit("branch");
      return base;
    },
    expected: {
      added: ["20990102000000_\uff21", "20990102000000_\u{1f600}"],
      base: ["20990101000000_\uff21_base", "20990101000000_\u{1f600}_base"],
    },
  },
];

describe("migration lists: the shell and TypeScript copies agree", () => {
  for (const fixture of FIXTURES) {
    it.skipIf(fixture.posixOnly === true && process.platform === "win32")(
      fixture.name,
      () => {
        const repo = newRepo();
        const base = fixture.build(repo);

        const shell = shellLists(repo.root, base);
        const typeScript = typeScriptLists(repo.root, base);

        expect(shell, "shell copy").toEqual(fixture.expected);
        expect(typeScript, "TypeScript copy").toEqual(fixture.expected);
      },
      MIGRATION_GATE_TIMEOUT_MS,
    );
  }
});

/**
 * A path holding a control character fails the listing on both sides. Skipping
 * it would report a change that adds a migration as adding none, which every
 * gate reading these lists passes. One fixture per listing git is asked for:
 * what the change committed, what is untracked, and what the base holds.
 */
interface FailingFixture {
  name: string;
  /** Builds the repository and returns the base commit. */
  build: (repo: Repo) => string;
  /** The path as both sides print it, its control characters shown as `?`. */
  shown: string;
}

const CONTROL_CHARACTER_FIXTURES: FailingFixture[] = [
  {
    // A newline must not split one path into two, the second looking like a
    // migration of its own.
    name: "a newline, in a migration the change commits",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      repo.addFile("20990102000000_a\nprisma/migrations/20990103000000_phantom");
      repo.commit("branch");
      return base;
    },
    shown:
      "prisma/migrations/20990102000000_a?prisma/migrations/20990103000000_phantom/migration.sql",
  },
  {
    name: "a tab, in an untracked migration",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      repo.addFile("20990102000000_has\ttab");
      return base;
    },
    shown: "prisma/migrations/20990102000000_has?tab/migration.sql",
  },
  {
    name: "a carriage return, in a migration the base holds",
    build: (repo) => {
      repo.addFile("20990101000000_old");
      repo.addFile("20990101120000_has\rreturn");
      const base = repo.commit("base");
      repo.addFile("20990102000000_new");
      repo.commit("branch");
      return base;
    },
    shown: "prisma/migrations/20990101120000_has?return/migration.sql",
  },
];

describe("migration lists: both copies fail on a path holding a control character", () => {
  for (const fixture of CONTROL_CHARACTER_FIXTURES) {
    // Windows cannot hold these as folder names.
    it.skipIf(process.platform === "win32")(
      fixture.name,
      () => {
        const repo = newRepo();
        const base = fixture.build(repo);
        const message = `holds a control character (a tab, a carriage return or a newline, shown here as ?): ${fixture.shown}`;

        const shell = runShell(repo.root, base);
        expect(shell.status, shell.stderr).not.toBe(0);
        expect(shell.stderr).toContain(message);
        expect(shell.stderr).toContain("read_migration_lists failed: git names");
        expect(shell.stdout.toString("utf8")).toBe("");

        expect(() => typeScriptLists(repo.root, base)).toThrow(message);
      },
      MIGRATION_GATE_TIMEOUT_MS,
    );
  }
});

describe("migration lists: a list that cannot be read is never an empty one", () => {
  it(
    "both copies fail when git cannot read the base",
    () => {
      const repo = newRepo();
      repo.addFile("20990101000000_old");
      repo.commit("base");
      repo.addFile("20990102000000_new");
      repo.commit("branch");
      // A well-formed object id this repository does not hold.
      const missing = "1".repeat(40);

      const shell = runShell(repo.root, missing);
      expect(shell.status, shell.stderr).not.toBe(0);
      expect(shell.stderr).toContain("read_migration_lists failed: git ls-tree");
      expect(shell.stdout.toString("utf8")).toBe("");

      expect(() => addedMigrationsSinceBase(repo.root, missing)).toThrow();
      expect(() => baseMigrations(repo.root, missing)).toThrow();
    },
    MIGRATION_GATE_TIMEOUT_MS,
  );

  it.skipIf(process.platform === "win32")(
    "the shell copy fails when tr fails after git succeeded",
    () => {
      const repo = newRepo();
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      repo.addFile("20990102000000_new");
      repo.commit("branch");
      // A `tr` that reads its input and fails, ahead of the real one on PATH.
      const shim = mkdtempSync(path.join(tmpdir(), "acb-migration-lists-shim-"));
      ROOTS.push(shim);
      writeFileSync(path.join(shim, "tr"), "#!/bin/sh\ncat >/dev/null\nexit 7\n", "utf8");
      chmodSync(path.join(shim, "tr"), 0o755);

      const shell = runShell(repo.root, base, {
        PATH: `${shim}${path.delimiter}${process.env.PATH ?? ""}`,
      });

      expect(shell.status, shell.stderr).not.toBe(0);
      expect(shell.stderr).toContain("read_migration_lists failed: git ls-tree");
      expect(shell.stdout.toString("utf8")).toBe("");
    },
    MIGRATION_GATE_TIMEOUT_MS,
  );
});

/**
 * The one input the two copies answer differently, and the reason the suite
 * says so rather than hiding it: a folder name that is not UTF-8. The shell
 * carries it byte for byte. A JavaScript string cannot, so the TypeScript copy
 * stops instead of returning a name (with U+FFFD in it) that names no folder.
 * Linux only: Windows and macOS file systems refuse such a name.
 */
describe("migration lists: a folder name that is not UTF-8", () => {
  it.skipIf(process.platform !== "linux")(
    "the shell copy lists it byte for byte, and the TypeScript copy throws",
    () => {
      const repo = newRepo();
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      // "caf" then a lone 0xE9: Latin-1 for é, and not valid UTF-8.
      const name = Buffer.concat([Buffer.from("20990102000000_caf", "utf8"), Buffer.from([0xe9])]);
      const dir = Buffer.concat([
        Buffer.from(`${path.join(repo.root, "prisma", "migrations")}${path.sep}`, "utf8"),
        name,
      ]);
      mkdirSync(dir);
      writeFileSync(Buffer.concat([dir, Buffer.from("/migration.sql", "utf8")]), "SELECT 1;\n");
      repo.commit("branch");

      const shell = runShell(repo.root, base);
      expect(shell.status, shell.stderr).toBe(0);
      expect(
        shell.stdout.equals(
          Buffer.concat([
            Buffer.from("added\t", "utf8"),
            name,
            Buffer.from("\nbase\t20990101000000_old\n", "utf8"),
          ]),
        ),
        shell.stdout.toString("latin1"),
      ).toBe(true);

      expect(() => addedMigrationsSinceBase(repo.root, base)).toThrow("is not UTF-8");
      expect(() => baseMigrations(repo.root, base)).not.toThrow();
    },
    MIGRATION_GATE_TIMEOUT_MS,
  );
});
