import { GIT_CALL } from "../../../../scripts/ci/check-workflow-suite-checkout-depth.mjs";
import type { WorkflowJob } from "../../../../scripts/lib/workflow-yaml.mjs";
import { reachedTestFiles } from "./imported-test-files";

export const ONE_COMMIT_CHECKOUT =
  "this job checks out one commit, where a git read of this repository can fail or answer wrongly. Keep git out of what it runs; if a suite must read history, give the job back `fetch-depth: 0` and say why in ci.yml";

/** The repository's own JavaScript and TypeScript scripts that `code` names by path. */
const namedScripts = (code: string) =>
  [...code.matchAll(/["'`]((?:scripts|prisma)\/[\w./-]+\.[cm]?[jt]s)["'`]/g)].map((match) => match[1]!);

/**
 * Why a CI job that runs `files` may not check out one commit; empty when it may.
 *
 * Downloading every branch and all history can take longer than the tests
 * (ALP-1228), so a job that reads none of it takes the default checkout. On that
 * one commit some git reads fail, and others answer from the truncated history
 * without an error, so nothing the job runs may call git: no step, no file on its
 * list, no test file those import, and no script one of them starts. It does not
 * follow a script that a step runs, a shell script, or anything else a suite or a
 * script imports, such as a test helper or application code. `read` returns
 * a repo-relative file's code without its comments, and throws for a file that is
 * not there.
 *
 * `ci:workflowcheck` asks less of each file, that it does not read this
 * repository's history, and does not look at imports or scripts.
 */
export function oneCommitCheckoutProblems(
  job: WorkflowJob,
  files: readonly string[],
  read: (file: string) => string,
): string[] {
  const problems: string[] = [];
  const steps = job.steps ?? [];
  const checkouts = steps.filter((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
  if (checkouts.length !== 1) problems.push(`the job has ${checkouts.length} checkout steps, not one`);
  for (const checkout of checkouts) {
    const depth = (checkout.with as Record<string, string> | undefined)?.["fetch-depth"];
    if (depth !== undefined) problems.push(`the checkout sets \`fetch-depth: ${depth}\``);
  }
  for (const step of steps) {
    if (/\bgit\b/.test(String(step.run ?? ""))) problems.push(`step "${String(step.name)}" runs git`);
  }

  const suites = new Set(files.flatMap((file) => [file, ...reachedTestFiles(file, read)]));
  for (const suite of [...suites].sort()) {
    const code = read(suite);
    if (GIT_CALL.test(code)) problems.push(`${suite} calls git`);
    // A suite that starts no process only mentions a script, or reads its text.
    if (!/["'](?:node:)?child_process["']/.test(code)) continue;
    for (const script of new Set(namedScripts(code))) {
      if (GIT_CALL.test(read(script))) problems.push(`${suite} starts ${script}, which calls git`);
    }
  }
  return problems;
}
