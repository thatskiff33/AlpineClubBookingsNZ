import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

/*
  ALP-1272: Sekreton's `kept-change-realdb` job runs only the listed suites a
  change touches, because the whole list passed its 30-minute limit. Each case
  runs the real script in a throwaway repository holding a stub of every listed
  suite. The stub `pnpm` fails `db:generate`, so a run that got past choosing
  its suites stops there with STOPPED, before any PostgreSQL server starts.
*/

const SCRIPT = path.resolve(__dirname, "kept-change-realdb.sh");
const LISTED = [...readFileSync(SCRIPT, "utf8").matchAll(/^ {2}(src\/\S+\.realdb\.test\.ts)$/gm)].map(([, file]) => file!);
const [FIRST, SECOND] = LISTED as [string, string];
const WORK = mkdtempSync(path.join(os.tmpdir(), "kept-change-realdb-"));
const STOPPED = 7;

afterAll(() => rmSync(WORK, { recursive: true, force: true }));

const BIN = path.join(WORK, "bin");
mkdirSync(BIN);
writeFileSync(path.join(BIN, "pnpm"), `#!/bin/sh\necho "pnpm $*"\nexit ${STOPPED}\n`);
chmodSync(path.join(BIN, "pnpm"), 0o755);

let count = 0;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });
}

/** `main` holds every listed suite, the first importing `kept.ts`; HEAD then applies `change`. */
function run(change: (dir: string) => void, { args = [] as string[], dropMain = false } = {}) {
  const dir = path.join(WORK, `repo-${++count}`);
  for (const file of LISTED) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), "export {};\n");
  }
  writeFileSync(path.join(dir, FIRST), 'import { kept } from "@/lib/kept";\nkept;\n');
  writeFileSync(path.join(dir, "src/lib/kept.ts"), "export const kept = 1;\n");
  writeFileSync(path.join(dir, "README.md"), "one\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "checkout", "-q", "-b", "work");
  change(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "change");
  if (dropMain) git(dir, "branch", "-D", "main");
  const env = { ...process.env, PATH: `${BIN}:${process.env.PATH ?? ""}` };
  const result = spawnSync("bash", [SCRIPT, ...args], { cwd: dir, env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout };
}

const edit = (file: string) => (dir: string) => writeFileSync(path.join(dir, file), "export const kept = 2;\n");

describe("kept-change-realdb.sh", () => {
  it("runs a listed suite that imports a changed file", () => {
    const { status, stdout } = run(edit("src/lib/kept.ts"));
    expect(stdout).toContain(`Running the 1 of ${LISTED.length} listed suites`);
    expect(status).toBe(STOPPED);
  });

  it("runs a listed suite that changed itself", () => {
    const { stdout } = run((dir) => {
      edit("src/lib/kept.ts")(dir);
      edit(SECOND)(dir);
    });
    expect(stdout).toContain(`Running the 2 of ${LISTED.length} listed suites`);
  });

  it("starts nothing, and says so, for a change no listed suite touches", () => {
    const { status, stdout } = run(edit("README.md"));
    expect(status).toBe(0);
    expect(stdout).toContain(`SKIPPED kept-change-realdb: none of the ${LISTED.length} listed suites`);
    expect(stdout).not.toContain("pnpm run");
  });

  it("runs the whole list with --all, whatever changed", () => {
    const { status, stdout } = run(edit("README.md"), { args: ["--all"] });
    expect(status).toBe(STOPPED);
    expect(stdout).not.toMatch(/SKIPPED|Running the/);
  });

  it("fails, rather than running nothing, with no main to compare against or an unknown argument", () => {
    const noMain = run(edit("README.md"), { dropMain: true });
    expect(noMain.status).toBe(1);
    expect(noMain.stdout).not.toContain("SKIPPED");
    expect(run(edit("README.md"), { args: ["--al"] }).status).toBe(2);
  });
});
