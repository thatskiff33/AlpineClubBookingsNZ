import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
 * two copies that are wrong the same way.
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

/** The shell copy, through a helper that only prints what the library returns. */
function shellLists(root: string, baseSha: string): Lists {
  const result = spawnSync(
    "bash",
    bashGateArgs("scripts/__tests__/helpers/print-migration-git-lists.sh", [
      bashFixturePath(root),
      MIGRATIONS_GIT_PREFIX,
      baseSha,
    ]),
    { cwd: process.cwd(), env: process.env, encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`shell copy exited ${result.status}: ${result.stderr}`);
  }
  const lists: Lists = { added: [], base: [] };
  for (const line of result.stdout.split("\n")) {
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
    // A newline must not split one path into two, the second looking like a
    // migration of its own: a path holding a control character is never one.
    name: "name holding a newline",
    posixOnly: true,
    build: (repo) => {
      repo.addFile("20990101000000_old");
      const base = repo.commit("base");
      repo.addFile("20990102000000_a\nprisma/migrations/20990103000000_phantom");
      repo.commit("branch");
      repo.addFile("20990104000000_new\nline");
      return base;
    },
    expected: { added: [], base: ["20990101000000_old"] },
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
