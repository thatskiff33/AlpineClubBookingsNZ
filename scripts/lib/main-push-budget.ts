import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git, resolveBaseRef } from "./file-size-base";
import { ALLOWANCE_DIR } from "./file-size-allowances";

type Judge = (root: string, base: string, added?: ReadonlySet<string>) => number;

export function judgeMainPush(root: string, base: string, judge: Judge): number {
  try {
    if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false") {
      throw new Error("a shallow checkout cannot prove the push range; fetch full history");
    }
    const resolved = resolveBaseRef(root, base);
    if (!resolved.ok) throw new Error(resolved.error);
    const history = git(root, ["rev-list", "--reverse", "--first-parent", "--parents", `${base}..HEAD`]).trim();
    const commits = history.split("\n").map(line => line.split(" "));
    if (!history || commits[0]?.[1] !== resolved.sha || resolved.sha !== git(root, ["rev-parse", `${base}^{commit}`]).trim()) {
      throw new Error(`expected ${base} to precede HEAD on main's first-parent history`);
    }
    if (commits.length === 1) return judge(root, base);
    return judgeSnapshots(root, commits, judge);
  } catch (error) {
    process.stderr.write(`Size ratchets: could not judge the main push: ${error instanceof Error ? error.message : error}\n`);
    return 1;
  }
}

function judgeSnapshots(root: string, commits: string[][], judge: Judge): number {
  const scratch = mkdtempSync(path.join(tmpdir(), "main-push-budget-"));
  const tree = path.join(scratch, "tree");
  try {
    git(root, ["worktree", "add", "--detach", "--no-checkout", tree, "HEAD"]);
    try {
      let status = 0;
      for (const [commit, parent] of commits) {
        if (!commit || !parent) throw new Error("missing first parent in push range");
        process.stdout.write(`Checking main commit ${commit} against ${parent}\n`);
        git(tree, ["-c", "core.sparseCheckout=false", "reset", "--hard", commit]);
        const added = git(tree, ["diff", "--name-only", "--diff-filter=A", "-M", "-z", parent, commit, "--", ALLOWANCE_DIR]);
        const result = judge(tree, parent, new Set(added.split("\0")));
        if (result !== 0) process.stderr.write(`Size ratchets failed for main commit ${commit}\n`);
        status = Math.max(status, result);
      }
      return status;
    } finally {
      git(root, ["worktree", "remove", "--force", tree]);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
