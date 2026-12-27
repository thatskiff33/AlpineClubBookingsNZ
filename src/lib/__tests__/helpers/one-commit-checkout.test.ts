import { describe, expect, it } from "vitest";

import { oneCommitCheckoutProblems } from "./one-commit-checkout";

const checkout = { name: "Check out repository", uses: "actions/checkout@abc" };
const job = { steps: [checkout, { name: "Run the suites", run: "pnpm exec vitest run" }] };
const OWN = "src/x/own.realdb.test.ts";
const problems = (code: Record<string, string>, from = job as Parameters<typeof oneCommitCheckoutProblems>[0]) =>
  oneCommitCheckoutProblems(from, [OWN], (file) => code[file]!);

describe("what keeps a job off a one-commit checkout (ALP-1232)", () => {
  it("lets a job through when neither its steps nor its suites call git", () => {
    expect(problems({ [OWN]: 'import { spawnSync } from "node:child_process"; spawnSync("psql", []);' })).toEqual([]);
  });

  it("names a checkout that downloads history, a missing checkout and a step that runs git", () => {
    const code = { [OWN]: "" };
    expect(problems(code, { steps: [{ ...checkout, with: { "fetch-depth": "0" } }] })).toEqual(["the checkout sets `fetch-depth: 0`"]);
    expect(problems(code, { steps: [] })).toEqual(["the job has 0 checkout steps, not one"]);
    expect(problems(code, { steps: [checkout, { name: "Base", run: "git merge-base HEAD origin/main" }] })).toEqual(['step "Base" runs git']);
  });

  it("names a suite that calls git, whether listed or imported", () => {
    expect(problems({ [OWN]: 'execFileSync("git", ["log"]);' })).toEqual([`${OWN} calls git`]);
    expect(problems({ [OWN]: 'import "./deep.realdb.test";', "src/x/deep.realdb.test.ts": 'execSync("git log");' })).toEqual([
      "src/x/deep.realdb.test.ts calls git",
    ]);
  });

  it("names a script that a suite starts and that calls git, but not one the suite only mentions", () => {
    const script = { "prisma/seed.ts": 'execFileSync("git", ["rev-parse", "HEAD"]);' };
    const starts = 'import { execFileSync } from "node:child_process"; execFileSync("pnpm", ["exec", "tsx", "prisma/seed.ts"]);';
    expect(problems({ ...script, [OWN]: starts })).toEqual([`${OWN} starts prisma/seed.ts, which calls git`]);
    expect(problems({ ...script, [OWN]: 'readFileSync("prisma/seed.ts");' })).toEqual([]);
  });
});
