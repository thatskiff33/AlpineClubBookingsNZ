import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { PRE_PUSH_REMINDER, changedSourceFiles, defaultStateDir, roleFromArgv, runHook } from "./dispatch.mjs";
import { REPOSITORY_SLUG } from "../lib/repository.mjs";
import { BASH_RULES, FORBIDDEN_EFFORT, IMPLEMENTOR_ROLE, PERMISSION_DENY_RULES, findViolation } from "./rules.mjs";
import { isUnreadable, isUnreadableScript, MAX_DEPTH, simpleCommands, UNREADABLE_TEXT } from "./shell-commands.mjs";

const ROOT = process.cwd();
const DISPATCH = path.join(ROOT, "scripts/agent-hooks/dispatch.mjs");

const bash = (command, extra = {}) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...extra });
const ruleFor = (command, extra = {}, role = null) => findViolation(bash(command, extra), role)?.id ?? null;

describe("the Bash rules, for the main session and orchestrators", () => {
  const blocked = [
    ["git push --force", "force-push"],
    ["git push -f origin x", "force-push"],
    ["git push origin +x", "force-push"],
    ["git push origin +HEAD:refs/heads/x", "force-push"],
    ["git push --force-with-lease origin x", "force-push"],
    ["git push --force-with-lease=x:abc origin x", "force-push"],
    ["git push -uf origin x", "force-push"],
    ["git push --mirror", "force-push"],
    ["git -C ../wt push -f", "force-push"],
    ["cd x && git push -f", "force-push"],
    ["git status; git push --force", "force-push"],
    ["true || git push -f", "force-push"],
    ["env GIT_TRACE=1 git push -f", "force-push"],
    ["GIT_TRACE=1 git push -f", "force-push"],
    ["timeout 30 git push --force", "force-push"],
    ["nohup git push -f", "force-push"],
    ["command git push -f", "force-push"],
    ["exec git push -f", "force-push"],
    ["time npx x", "download-runner"],
    ["sudo -u me git push -f", "force-push"],
    ["xargs -n1 git push -f", "force-push"],
    ["/usr/bin/git push -f", "force-push"],
    ["bash -c 'git push -f'", "force-push"],
    ["echo \"$(git push -f)\"", "force-push"],
    ["echo `git push -f`", "force-push"],
    ["(cd x && git push -f)", "force-push"],
    ["if true; then git push -f; fi", "force-push"],
    ["git push -f 2>&1 | tail", "force-push"],
    ["gh pr merge 1 --squash", "squash-or-rebase-merge"],
    ["gh pr merge 1 -s", "squash-or-rebase-merge"],
    ["gh pr merge 1 --rebase --auto", "squash-or-rebase-merge"],
    ["gh pr merge 1 -r", "squash-or-rebase-merge"],
    ["gh pr merge 1 -ds", "squash-or-rebase-merge"],
    [`gh api -X PUT repos/${REPOSITORY_SLUG}/pulls/1/merge -f merge_method=squash`, "squash-or-rebase-merge"],
    ["gh api -X PUT /repos/{owner}/{repo}/pulls/12/merge --field merge_method=rebase", "squash-or-rebase-merge"],
    [`gh api repos/${REPOSITORY_SLUG}/pulls/12/merge --raw-field=merge_method=squash -X PUT`, "squash-or-rebase-merge"],
    [`gh api repos/${REPOSITORY_SLUG}/pulls/12/merge -Fmerge_method=squash`, "squash-or-rebase-merge"],
    ["gh pr merge 1 --squash=true", "squash-or-rebase-merge"],
    ["gh pr merge 1 --rebase=1", "squash-or-rebase-merge"],
    ["gh pr merge 1 -b body --squash", "squash-or-rebase-merge"],
    ["gh pr merge 1 -bx -s", "squash-or-rebase-merge"],
    ["gh pr merge 1 -sb body", "squash-or-rebase-merge"],
    ["gh api -X PATCH repos/o/r/git/refs/heads/x -f sha=abc -F force=true", "force-push"],
    ["gh api repos/o/r/git/refs/heads/x -X PATCH -f force=true -f sha=abc", "force-push"],
    ["echo $'a\\'b' && npx x", "download-runner"],
    ["cat <<EOF\nhello $(npx y)\nEOF", "download-runner"],
    ["cat <<-EOF\n\t`pnpm dlx z`\n\tEOF", "download-runner"],
    ["npx tsx a.ts", "download-runner"],
    ["npx -y some-package@1.0.0", "download-runner"],
    ["pnpm dlx x", "download-runner"],
    ["pnpm --dir x dlx y", "download-runner"],
    ["pnpx x", "download-runner"],
    ["npm exec x", "download-runner"],
    ["yarn dlx x", "download-runner"],
    ["cd a && npx prisma generate", "download-runner"],
    ["pnpm exec prisma format", "prisma-format"],
    ["pnpm prisma format", "prisma-format"],
    ["prisma format --schema prisma/schema.prisma", "prisma-format"],
    ["./node_modules/.bin/prisma format", "prisma-format"],
    ["gh issue view 1", "gh-issue-view"],
    ["gh issue view 1 --comments", "gh-issue-view"],
    ["gh issue view 1 --json body", "gh-issue-view"],
    ["gh issue view 1 --json title,body", "gh-issue-view"],
    ["gh issue view 1 --json=comments,state", "gh-issue-view"],
    ["gh issue view 1 --json state --comments", "gh-issue-view"],
    ["gh issue view 1 --json state -w", "gh-issue-view"],
    ["gh issue view 1 --json", "gh-issue-view"],
    ["git commit -m \"fix $(npx something)\"", "download-runner"],
  ];
  it.each(blocked)("blocks %s", (command, id) => {
    expect(ruleFor(command)).toBe(id);
  });

  const allowed = [
    "gh issue view 1 --json state",
    "gh issue view 1 --json labels,assignees,state --jq .state",
    "gh -R o/r issue view 1 --json=state",
    "git push origin HEAD",
    "git push -u origin fix/4462-agent-rules-as-hooks",
    "git push --follow-tags origin main",
    "git push origin feature-fix",
    "git push origin :old-branch",
    "gh pr merge 1 --merge --match-head-commit abc",
    "gh pr merge 1 --auto --merge",
    "gh pr merge 1 --merge -R owner/repo --delete-branch",
    "pnpm exec tsx a.ts",
    "pnpm exec prisma generate",
    "pnpm run db:generate",
    "pnpm install --frozen-lockfile",
    "gh issue list",
    "gh issue comment 1 --body-file x.md",
    "gh pr view 1",
    "gh api repos/o/r/pulls/1",
    "gh pr merge 1 --merge --body \"never --squash or -s\"",
    "gh pr merge 1 --merge -b -s",
    "gh pr merge 1 --merge -t -r",
    "gh pr merge 1 --merge --subject --rebase",
    "gh pr merge 1 --merge -R -s/repo",
    "gh pr merge 1 --merge --match-head-commit -s",
    "gh pr merge 1 --merge --squash=false",
    "gh pr merge 1 --merge -s=false",
    "gh pr merge 1 -dr=false --merge",
    "gh pr merge 1 --merge -db -s",
    "gh api -X PUT repos/o/r/pulls/1/merge -f commit_title='not merge_method=squash' -f merge_method=merge",
    "gh api repos/o/r/issues/1/comments -f body='use merge_method=squash, never squash'",
    "gh api repos/o/r/issues/1/comments -f body=merge_method=squash",
    "gh api repos/o/r/pulls/1 -f merge_method=squash",
    "gh api repos/o/r/git/refs/heads/x -X PATCH -f sha=abc -F force=false",
    "gh api repos/o/r/issues/1/comments -f body=force=true",
    "git push origin --delete old-branch",
    "git push origin -d old-branch",
    "echo $'it\\'s && npx x'",
    "cat <<'EOF'\nhello $(npx y)\nEOF",
    "cat <<\"EOF\"\nhello `npx y`\nEOF",
    "cat <<\\EOF\nhello $(npx y)\nEOF",
    "cat <<EOF\nplain npx text, git push -f\nEOF",
    // Quoted text that only MENTIONS a banned command is data.
    "git commit -m \"never use npx\"",
    "git commit -m \"x && git push -f; npx y\"",
    "git commit -m 'x && git push -f; npx y'",
    "echo \\; git push -f",
    "git commit -m 'stop git push --force and gh pr merge --squash'",
    "echo \"gh issue view is banned; use pnpm run issue\"",
    "grep -rn \"prisma format\" docs/",
    "rg 'npx' AGENTS.md",
    "git commit -F - <<'EOF'\nnpx is banned\ngit push -f\ngh issue view 1\nEOF",
    "git commit -m \"$(cat <<'EOF'\nfix (thing)) npx\ngit push -f\nEOF\n)\"",
    "cat <<< 'git push -f'",
    "# git push -f\ngit status",
    "command -v npx",
    "",
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });
});

describe("review-round bypasses (#4462)", () => {
  it("ends a $'EOF' or $\"EOF\" here-document where bash does, so later commands are seen", () => {
    expect(ruleFor("cat <<$'EOF'\nx\nEOF\ngit push --force origin main")).toBe("force-push");
    expect(ruleFor('cat <<$"EOF"\nx\nEOF\nnpx y')).toBe("download-runner");
    expect(ruleFor("cat <<$'EOF'\nnpx is data here\nEOF")).toBeNull();
  });
  it("reads past gh's -R/--repo value to the subcommand", () => {
    expect(ruleFor(`gh -R ${REPOSITORY_SLUG} pr merge 1 --squash`)).toBe("squash-or-rebase-merge");
    expect(ruleFor(`gh --repo ${REPOSITORY_SLUG} pr merge 1 --squash`)).toBe("squash-or-rebase-merge");
    expect(ruleFor("gh -R o/r pr merge 1 --merge")).toBeNull();
    expect(ruleFor("gh -R o/r issue view 1")).toBe("gh-issue-view");
  });
});

describe("squash and rebase merges are refused only for this repository", () => {
  const SLUG = REPOSITORY_SLUG;
  const OWNER = SLUG.split("/")[0];
  const refused = [
    "gh pr merge 1 --squash",
    `gh pr merge 1 --squash -R ${SLUG}`,
    `gh pr merge 1 -R ${SLUG.toLowerCase()} --squash`,
    `gh pr merge 1 -R ${SLUG.toUpperCase()} --rebase`,
    `gh pr merge 1 --squash -R github.com/${SLUG}`,
    `gh pr merge 1 --squash -R https://github.com/${SLUG}`,
    `gh pr merge 1 --squash -R https://github.com/${SLUG}.git`,
    `gh pr merge 1 --squash -R HTTPS://GitHub.com/${SLUG}/`,
    `gh pr merge 1 --squash --repo=${SLUG}`,
    `gh pr merge 1 --squash --repo ${SLUG}`,
    `gh pr merge 1 -R ${SLUG} --squash`,
    `gh pr merge 1 -sR ${SLUG}`,
    `gh pr merge 1 -sR${SLUG}`,
    `gh pr merge 1 -sR=${SLUG}`,
    `gh pr merge 1 -R${SLUG} -s`,
    `gh -R ${SLUG} pr merge 1 --squash`,
    `gh pr -R ${SLUG} merge 1 --squash`,
    // Every repository named must be another one.
    `gh pr merge 1 --squash -R other/repo -R ${SLUG}`,
    `gh pr merge 1 --squash -R ${SLUG} -R other/repo`,
    // gh prefers a PR URL to -R.
    `gh pr merge https://github.com/${SLUG}/pull/5 --squash -R other/repo`,
    `gh pr merge https://github.com/${SLUG}/pull/5 --squash`,
    // A repository the hook cannot read is refused.
    'gh pr merge 1 --squash -R "$REPO"',
    'gh pr merge 1 --squash -R "$OWNER/AlpineClubBookingsNZ"',
    `gh pr merge 1 --squash -R ${OWNER}/$(echo x)`,
    "gh pr merge 1 --squash -R git@github.com:other/repo.git",
    "gh pr merge 1 --squash -R",
    "gh pr merge 1 --squash --repo=",
    "gh pr merge 1 --squash -R other/..",
    `gh pr merge 1 --squash -R ${SLUG}.`,
    `gh pr merge 1 --squash -R ${SLUG}..`,
    `gh pr merge 1 --squash -R ${SLUG}.git.git`,
    "GH_REPO=other/repo gh pr merge 1 --squash",
    "cd ../other && gh pr merge 1 --squash",
    "gh pr merge 1 -sbfoo.bar",
    `gh pr merge 1 -s=true -R ${SLUG}`,
    `gh api -X PUT repos/${SLUG}/pulls/1/merge -f merge_method=squash`,
    `gh api -X PUT /repos/${SLUG}/pulls/1/merge -f merge_method=squash`,
    `gh api -X PUT /repos/${SLUG.toLowerCase()}/pulls/1/merge -f merge_method=rebase`,
    "gh api -X PUT repositories/123/pulls/1/merge -f merge_method=squash",
    "gh api -X PUT https://api.github.com/repos/other/repo/pulls/1/merge -f merge_method=squash",
    "gh api -X PUT repos/$O/$R/pulls/1/merge -f merge_method=squash",
    // The splitter reads a substitution as empty; the shell does not.
    `gh pr merge 1 --squash -R "${OWNER}/Alpine$(echo ClubBookingsNZ)"`,
    `gh pr merge 1 --squash -R ${OWNER}/A\`echo lpineClubBookingsNZ\``,
    `gh pr merge 1 --squash --repo=${OWNER}/Alp$(echo ineClubBookingsNZ)`,
    `gh api repos/${OWNER}/Alpine$(echo ClubBookingsNZ)/pulls/1/merge -f merge_method=squash`,
    `bash -c $'gh pr merge 1 --squash -R ${OWNER}/A\\x24(echo lpineClubBookingsNZ)'`,
    "echo '-R " + SLUG + "' | xargs gh pr merge 1 --squash -R other/repo",
    `pnpm exec gh pr merge 1 --squash -R "${OWNER}/Alpine$(echo ClubBookingsNZ)"`,
    // A word that expands can add a repository or a PR URL the hook never reads.
    `U=https://github.com/${SLUG}/pull/1; gh pr merge --squash -R other/repo $U`,
    'gh pr merge --squash -R other/repo "$U"',
    'gh pr merge 1 --squash -R other/repo ${F}',
    'bash -c "gh pr merge 1 --squash -R other/repo \\$F"',
    `gh pr merge --squash -R other/repo https:{/,/}/github.com/${SLUG}/pull/1`,
    "gh pr merge --squash -R other/repo https:/?github.com/x/y/pull/1",
    // Quoting hides `xargs` and `$(` from the raw text, not from the splitter.
    `echo https://github.com/${SLUG}/pull/1 | "x"args gh pr merge --squash -R other/repo`,
    "echo u | xar\\gs gh pr merge --squash -R other/repo",
    "echo u | xar''gs -I@ gh pr merge --squash -R other/repo @",
    `bash -c 'gh pr merge 1 --squash -R ${OWNER}/A$'"(echo lpineClubBookingsNZ)"`,
    `eval gh pr merge 1 --squash -R other/repo $(echo https://github.com/${SLUG}/pull/1)`,
    // Bash keeps the words after a process substitution in the same command.
    `gh pr merge 1 --squash -R other/repo -b <(true) -R ${SLUG}`,
    `gh pr merge 1 --squash -R other/repo -F >(cat) --repo ${SLUG}`,
    `gh pr merge 1 --squash -R other/repo -b @(a|b) -R ${SLUG}`,
    // Only bare digits before a redirect name a file descriptor.
    `gh pr merge 5 --squash -R other/repo -b '1'>/dev/null -R ${SLUG}`,
    `gh pr merge 5 --squash -R other/repo -b "1">/dev/null -R ${SLUG}`,
    `gh pr merge 5 --squash -R other/repo -b \\1>/dev/null -R ${SLUG}`,
    // The allowance is for a plain gh call alone.
    "cd ../other && gh pr merge 1 --squash -R other/repo",
    "gh pr merge 1 --squash -R other/repo 2>&1",
    "env gh pr merge 1 --squash -R other/repo",
    "gh pr merge 1 --squash -R other/repo # note",
    "gh pr merge 1 --squash -R other/repo\ngh pr merge 2 --squash -R other/repo",
  ];
  it.each(refused)("refuses %j", (command) => {
    expect(ruleFor(command)).toBe("squash-or-rebase-merge");
  });

  const allowed = [
    "gh pr merge 1 --squash -R other/repo",
    "gh pr merge 1 -R other/repo --squash",
    "gh pr merge 1 --rebase --repo=other/repo",
    "gh pr merge 1 --squash --repo other/repo --delete-branch",
    ' gh pr merge 1 --squash -R other/repo --subject "Release 1.2, from other/repo" ',
    "gh pr merge 1 -sR other/repo",
    "gh pr merge 1 -sRother/repo",
    "gh pr merge 1 -dsR other/repo",
    "gh -R other/repo pr merge 1 --squash",
    "gh pr -R other/repo merge 1 --squash",
    "gh pr merge 1 --squash -R github.com/other/repo",
    "gh pr merge 1 --squash -R https://github.com/other/repo",
    "gh pr merge https://github.com/other/repo/pull/5 --squash",
    `gh pr merge 1 --squash -R ${SLUG}-docs`,
    "gh pr merge 1 --squash -R other/AlpineClubBookingsNZ",
    "gh api -X PUT repos/other/repo/pulls/1/merge -f merge_method=squash",
    "gh api -X PUT /repos/other/repo/pulls/1/merge -f merge_method=rebase",
    `gh pr merge 1 --merge -R ${SLUG}`,
    `gh api -X PUT repos/${SLUG}/pulls/1/merge -f merge_method=merge`,
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });

  it("names the repository package.json names", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const match = pkg.repository.url.match(/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/);
    expect(match?.[1]).toBe(REPOSITORY_SLUG);
  });
});

describe("a merge whose method the hook cannot read is refused", () => {
  const SLUG = REPOSITORY_SLUG;
  const MERGE = `repos/${SLUG}/pulls/1/merge`;
  const refused = [
    // The body comes from a file or stdin, so the method is not in the command.
    `gh api -X PUT ${MERGE} --input body.json`,
    `gh api -X PUT ${MERGE} --input=body.json`,
    `gh api ${MERGE} --input - -X PUT <<'EOF'\n{"merge_method":"squash"}\nEOF`,
    `echo '{"merge_method":"squash"}' | gh api -X PUT ${MERGE} --input -`,
    "gh api -X PUT repos/{owner}/{repo}/pulls/1/merge --input body.json",
    `gh api -X PUT ${MERGE} -F merge_method=@method.txt`,
    `gh api -X PUT ${MERGE} -f merge_method=merge -f merge_method=squash`,
    // The method is in the endpoint's query string.
    `gh api -X PUT '${MERGE}?merge_method=squash'`,
    `gh api -X PUT '${MERGE}?merge_method=rebase'`,
    `gh api -X PUT '${MERGE}?sha=abc&merge_method=squash'`,
    `gh api -X PUT '${MERGE}?merge_method=merge&merge_method=squash'`,
    `gh api -X PUT '${MERGE}?sha=abc;merge_method=squash'`,
    `gh api -X PUT '${MERGE}?merge_method[]=squash'`,
    `gh api -X PUT '${MERGE}?merge%5Fmethod=squash'`,
    `gh api -X PUT '${MERGE}?merge_method=s%71uash'`,
    `gh api -X PUT '${MERGE}/?merge_method=squash#top'`,
    "gh api -X PUT 'repos/{owner}/{repo}/pulls/1/merge?merge_method=squash'",
    // Another repository passes only in the exact form the reason names.
    "gh api -X PUT 'repos/other/repo/pulls/1/merge?merge_method=squash'",
    "gh api -X PUT repos/other/repo/pulls/1/merge/ -f merge_method=squash",
    // Other spellings of the endpoint the server may accept.
    `gh api -X PUT ${MERGE}/ -f merge_method=squash`,
    `gh api -X PUT ${MERGE}// -f merge_method=rebase`,
    `gh api -X PUT '${MERGE}#' -f merge_method=squash`,
    `gh api -X PUT '${MERGE}?' -f merge_method=squash`,
    `gh api -X PUT repos/${SLUG}/Pulls/1/Merge -f merge_method=squash`,
    `gh api -X PUT repos/${SLUG}/pulls/1/merg%65 -f merge_method=squash`,
    `gh api -X PUT repos/${SLUG}/pulls/1/./merge -f merge_method=squash`,
    `gh api -X PUT repos/${SLUG}/pulls/1/files/../merge -f merge_method=squash`,
    `gh api -X PUT repos/${SLUG}//pulls/1/merge -f merge_method=squash`,
    `gh api -X PUT ${MERGE}.json -f merge_method=squash`,
    `gh api -X PUT ${MERGE}.v3+json -f merge_method=squash`,
    // Text after `merge` that a server might strip or read as a separator.
    `gh api -X PUT '${MERGE};merge_method=squash'`,
    `gh api -X PUT '${MERGE} ' -f merge_method=squash`,
    `gh api -X PUT ${MERGE}%20 -f merge_method=squash`,
    `gh api -X PUT ${MERGE}%00 --input body.json`,
    // The pull request's number is a shell variable.
    `gh api -X PUT repos/${SLUG}/pulls/$N/merge -f merge_method=squash`,
    `gh api -X PUT "repos/${SLUG}/pulls/\${N}/merge" --input body.json`,
    "gh api -X PUT repos/other/repo/pulls/$N/merge -f merge_method=squash",
    // With the number a variable, the variable could carry `merge?merge_method=squash`.
    `gh api -X PUT repos/${SLUG}/pulls/$N/merge`,
    // gh's short options cluster, and take `=` before a value.
    `gh api -iX PUT ${MERGE} -f merge_method=squash`,
    `gh api -iX PUT ${MERGE} --input body.json`,
    `gh api -XPUT ${MERGE} -if merge_method=squash`,
    `gh api -X PUT ${MERGE} -f=merge_method=squash`,
    `gh api -X PUT ${MERGE} -iFmerge_method=rebase`,
    `gh api -X PUT -f merge_method=squash -- ${MERGE}`,
    // An option's value before the endpoint is not the endpoint.
    `gh api --hostname github.com -X PUT ${MERGE} -f merge_method=squash`,
    `gh api --header 'Accept: application/vnd.github+json' --method PUT ${MERGE} --input body.json`,
    `gh api --jq .merged -X PUT ${MERGE} -f merge_method=squash`,
    `gh api --template '{{.merged}}' -X PUT ${MERGE} -f merge_method=squash`,
    `gh api --cache 1h -X PUT ${MERGE} -f merge_method=squash`,
    `gh api --preview corsair -X PUT ${MERGE} -f merge_method=squash`,
    `gh api -q .merged -X PUT ${MERGE} -f merge_method=squash`,
    `gh api -t '{{.merged}}' -p corsair -X PUT ${MERGE} -f merge_method=squash`,
  ];
  it.each(refused)("refuses %j", (command) => {
    expect(ruleFor(command)).toBe("squash-or-rebase-merge");
  });

  const allowed = [
    // GitHub's default is a merge commit.
    `gh api -X PUT ${MERGE}`,
    `gh api -X PUT ${MERGE} -f commit_title=Release -f sha=abc`,
    `gh api -X PUT ${MERGE}/ -f merge_method=merge`,
    `gh api -iX PUT ${MERGE} -f merge_method=merge`,
    `gh api -X PUT '${MERGE}?merge_method=merge'`,
    `gh api ${MERGE}`,
    // A value-taking letter ends its cluster: this header's value is not a field.
    `gh api -X PUT ${MERGE} -HFmerge_method=squash`,
    // Another repository, named in a plain call.
    "gh api -X PUT repos/other/repo/pulls/1/merge --input body.json",
    "gh api -X PUT repos/other/repo/pulls/1/merge --input=body.json",
    // Not the merge endpoint.
    `gh api repos/${SLUG}/pulls --input body.json`,
    `gh api -X PUT repos/${SLUG}/pulls/1/update-branch --input body.json`,
    `gh api 'repos/${SLUG}/pulls?state=open&per_page=5'`,
    `gh api 'repos/${SLUG}/issues?labels=merge_method=squash'`,
    `gh api repos/${SLUG}/issues/1/comments -f body='PUT ${MERGE}?merge_method=squash --input x'`,
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });
});

describe("a GraphQL merge is refused unless it reads as a merge commit", () => {
  const mutation = (name, input) => `mutation { ${name}(input: {${input}}) { clientMutationId } }`;
  const query = (text, rest = "") => `gh api graphql -f query='${text}'${rest}`;
  const refused = [
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod: SQUASH')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod: REBASE')),
    query(mutation("enablePullRequestAutoMerge", 'pullRequestId: "PR_x", mergeMethod: SQUASH')),
    query(mutation("enablePullRequestAutoMerge", 'pullRequestId: "PR_x", mergeMethod: REBASE')),
    // Any case or spacing; GraphQL also skips commas and comments.
    query(mutation("mergePullRequest", 'pullRequestId:"PR_x",mergeMethod:squash')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x"\n  mergeMethod\t:\n    REBASE\n')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod:,,SQUASH')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod: # MERGE\n SQUASH')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod # x\n : SQUASH')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod,: SQUASH')),
    query(mutation("mergePullRequest", 'commitHeadline: "mergeMethod: MERGE", pullRequestId: "PR_x", mergeMethod: SQUASH')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod: MERGED')),
    // The method is a GraphQL variable, or the whole input is.
    query("mutation($id: ID!, $m: PullRequestMergeMethod!) { mergePullRequest(input: {pullRequestId: $id, mergeMethod: $m}) { clientMutationId } }", " -f id=PR_x -f m=SQUASH"),
    query("mutation($input: MergePullRequestInput!) { mergePullRequest(input: $input) { clientMutationId } }", " -F 'input[pullRequestId]=PR_x' -F 'input[mergeMethod]=SQUASH'"),
    query("mutation($i: EnablePullRequestAutoMergeInput!) { enablePullRequestAutoMerge(input:\n$i) { clientMutationId } }", " -F 'i[mergeMethod]=REBASE'"),
    query("mutation($i: MergePullRequestInput!) { mergePullRequest(input,: $i) { clientMutationId } }", " -F 'i[mergeMethod]=SQUASH'"),
    // The query is not written out in the command.
    "gh api graphql -F query=@merge.graphql",
    "gh api graphql --field query=@-",
    "gh api graphql --field=query=@merge.graphql -f id=PR_x",
    "gh api graphql --input body.json",
    "gh api graphql --input=-",
    'gh api graphql -f query="$QUERY"',
    "gh api graphql -f query=$QUERY -f id=PR_x",
    'gh api graphql -f query="$(cat merge.graphql)"',
    "gh api graphql -f query=\"$(cat <<'EOF'\nquery { viewer { login } }\nEOF\n)\"",
    "gh api graphql -f query=",
    // Other ways to give the fields, the flags and the endpoint.
    `gh api graphql -f query="mutation { mergePullRequest(input: {pullRequestId: \\"$ID\\", mergeMethod: SQUASH}) { clientMutationId } }"`,
    `gh api graphql -fquery='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    `gh api graphql --raw-field=query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    `gh api -H 'X-Note: graphql' graphql -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    `gh api -i graphql -f query='query { viewer { login } }' -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    `gh api graphql -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}' -f query='query { viewer { login } }'`,
    // The query is in the endpoint's query string.
    "gh api -X POST 'graphql?query=mutation%7BmergePullRequest(input:%7BpullRequestId:%22PR_x%22,mergeMethod:SQUASH%7D)%7BclientMutationId%7D%7D'",
    "gh api -X POST 'graphql?query=@merge.graphql'",
    "gh api -X POST 'graphql?Query=@merge.graphql'",
    `gh api /graphql -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    `gh api graphql/ -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    `gh api https://api.github.com/graphql -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    "gh api GraphQL --input body.json",
    "gh api graphql.json --input body.json",
    `gh api https://api.github.com/graphql.json -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
    "gh api 'graphql;x' --input body.json",
    "gh api https://ghe.example.com/api/v3/../graphql --input body.json",
    `cd ../other && gh api graphql -f query='${mutation("mergePullRequest", "mergeMethod: SQUASH")}'`,
  ];
  it.each(refused)("refuses %j", (command) => {
    expect(ruleFor(command)).toBe("squash-or-rebase-merge");
  });

  const allowed = [
    // GitHub's default for both mutations is a merge commit.
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x"')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod: MERGE')),
    query(mutation("enablePullRequestAutoMerge", 'pullRequestId: "PR_x",\n  mergeMethod : MERGE\n')),
    query(mutation("mergePullRequest", 'pullRequestId: "PR_x", mergeMethod: # the default\n MERGE, commitHeadline: "x"')),
    query("mutation($id: ID!) { mergePullRequest(input: {pullRequestId: $id}) { clientMutationId } }", " -f id=PR_x"),
    query('mutation { enablePullRequestAutoMerge(input: {pullRequestId: "PR_x", mergeMethod: MERGE}) { pullRequest { autoMergeRequest { mergeMethod } } } }'),
    // Queries and mutations that merge nothing.
    query("query { viewer { login } }"),
    query("{ viewer { login } }"),
    query("# who am I\nquery {\n  viewer { login }\n}"),
    query('query($n: Int!) { repository(owner: "o", name: "r") { pullRequest(number: $n) { id mergeable } } }', " -F n=5 --jq .data"),
    query('mutation { resolveReviewThread(input: {threadId: "T_x"}) { thread { id } } }'),
    query("mutation($input: AddCommentInput!) { addComment(input: $input) { clientMutationId } }", " -F 'input[subjectId]=I_x' -F 'input[body]=hello'"),
    query("mutation($id: ID!, $b: String!) { addComment(input: {subjectId: $id, body: $b}) { clientMutationId } }", " -f id=I_x -f b='never mergePullRequest with mergeMethod: SQUASH'"),
    query("fragment F on User { login } query { viewer { ...F } }"),
    "gh api -X POST 'graphql?query=%7Bviewer%7Blogin%7D%7D'",
    // A file as the value of a variable, not as the query.
    query("mutation($id: ID!, $b: String!) { addComment(input: {subjectId: $id, body: $b}) { clientMutationId } }", " -f id=I_x -F b=@comment.md"),
    // Not a GraphQL call.
    "gh api repos/o/r/contents/graphql.md",
    "gh api repos/o/graphql/issues -f query=@notes.txt",
    "gh api -X PATCH repos/o/graphql --input body.json",
    `git commit -m 'never gh api graphql -f query="mutation { mergePullRequest(input: {mergeMethod: SQUASH}) }"'`,
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });

  it("tells a blocked agent how to send a merge the hook can read", () => {
    const { reason } = BASH_RULES.find((rule) => rule.id === "squash-or-rebase-merge");
    for (const named of ["--input", "merge_method", "gh api graphql", "mergeMethod"]) expect(reason).toContain(named);
  });
});

describe("a merge call with words the hook cannot read is refused", () => {
  const SLUG = REPOSITORY_SLUG;
  const MERGE = `repos/${SLUG}/pulls/5/merge`;
  const DEFAULT_MERGE = "mutation { mergePullRequest(input: {pullRequestId: \"PR_x\"}) { clientMutationId } }";
  const refused = [
    // Words after the merge endpoint that the shell fills in.
    `gh api -X PUT ${MERGE} $ARGS`,
    `gh api -X PUT ${MERGE} $(cat flags.txt)`,
    `gh api -X PUT ${MERGE} \`cat flags.txt\``,
    `gh api -X PUT ${MERGE} "\${ARGS[@]}"`,
    `gh api -X PUT ${MERGE} -f$(cat field.txt)`,
    `gh api -X PUT ${MERGE} -f merge_method=$METHOD`,
    `gh api -X PUT ${MERGE} -f merge_method={squash,merge}`,
    "gh pr merge 5 --merge --squas?",
    "gh pr merge 5 --merge --squa[s]h",
    "gh pr merge 5 --merge --squa*",
    "gh pr merge 5 --merge ~/flags",
    `echo "-f merge_method=squash" | xargs gh api -X PUT ${MERGE}`,
    `gh api -X PUT repos/other/repo/pulls/5/merge -f merge_method=merge $ARGS`,
    // An endpoint the hook cannot read.
    "gh api -X PUT $EP -f merge_method=squash",
    'gh api "$EP"',
    "gh api $ARGS",
    "gh api -X PUT repos/$REPO/pulls/5/merge",
    `gh api repos/${SLUG}/issues/$N/comments`,
    "gh api repos/{owner}/{repo}/pulls?state=open",
    'gh pr merge "$PR" --merge',
    'gh pr merge 5 --merge --match-head-commit "$(git rev-parse HEAD)"',
    'gh api graphql -f query="query A{viewer{login}} $(cat m.graphql)" -f operationName=B',
    'gh api graphql -f query="query A{viewer{login}} $M" -f operationName=B',
    'gh api graphql --paginate -f query="query { repository(owner: \\"$OWNER\\", name: \\"r\\") { id } }"',
    "gh api graphql $ARGS",
    `gh api graphql -f query='${DEFAULT_MERGE}' $ARGS`,
    `gh api graphql -f query='query { viewer { login } }' -F owner=$OWNER`,
    `gh api graphql -f query="mutation { mergePullRequest(input: {pullRequestId: \\"$ID\\"}) { clientMutationId } }"`,
    `echo "-f query=@m.graphql" | xargs gh api graphql -f query='${DEFAULT_MERGE}'`,
    // gh pr merge, the same gap.
    "gh pr merge 5 $FLAGS",
    "gh pr merge 5 --merge $FLAGS",
    'gh pr merge 5 --merge "$(cat flags.txt)"',
    "echo --squash | xargs gh pr merge 5",
    "gh pr merge 5 --merge -R other/repo $FLAGS",
    "gh pr merge 5 --{squash,merge}",
    "gh pr $(echo merge) 5 --squash",
    "gh pr $SUB 5",
  ];
  it.each(refused)("refuses %j", (command) => {
    expect(ruleFor(command)).toBe("squash-or-rebase-merge");
  });

  const allowed = [
    // A shell variable away from the merge endpoint changes nothing.
    'gh api repos/o/r/issues/1/comments -f body="$BODY"',
    `gh api repos/${SLUG}/pulls/5 --jq '.merged'`,
    "gh pr view $N",
    "gh pr list --json number --jq '.[].number' | xargs -n1 gh pr view",
    // A GraphQL variable in single quotes is GraphQL, not shell.
    `gh api graphql -f query='mutation($id: ID!) { mergePullRequest(input: {pullRequestId: $id}) { clientMutationId } }' -f id=PR_x`,
    `gh api graphql -f query='query($var: ID!) { node(id: $var) { id } }' -f var=PR_x`,
    "gh api repos/{owner}/{repo}/pulls/5",
    "gh api repos/{owner}/{repo}/branches/{branch}",
    "gh api 'repos/{owner}/{repo}/pulls?state=open'",
    "gh pr merge 5 --merge --subject 'Costs $5'",
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });
});

describe("gh aliases and extensions are refused, since the hook cannot see what they run", () => {
  const refused = [
    "gh alias set sq 'pr merge --squash'",
    "gh alias set --shell sq 'gh pr merge --squash \"$1\"'",
    `gh alias set m 'api -X PUT repos/${REPOSITORY_SLUG}/pulls/$1/merge -f merge_method=squash'`,
    "gh alias import aliases.yml",
    "gh alias import - < aliases.yml",
    "gh alias $SUB sq 'pr merge --squash'",
    "gh extension install owner/gh-merge",
    "gh extensions install owner/gh-merge",
    "gh ext install owner/gh-merge",
    "gh extension exec merge",
    "gh ext exec merge 5",
    // A word gh does not know names an alias or an extension.
    "gh sq 5",
    "gh dash",
    "gh $CMD 5",
    "gh -R o/r $CMD",
  ];
  it.each(refused)("refuses %j", (command) => {
    expect(ruleFor(command)).toBe("gh-alias-or-extension");
  });

  const allowed = ["gh", "gh --version", "gh version", "gh help", "gh alias list", "gh alias delete sq", "gh extension list", "gh ext list", "gh auth status", "gh -R o/r issue list", "gh run list", "gh help reference"];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });

  it.each(["copilot", "skill", "licenses", "co", "discussion", "event", "telemetry"])("allows gh 2.107.0 command %s", (command) => {
    expect(ruleFor(`gh ${command} --help`)).toBeNull();
  });

  it("says why", () => {
    const { reason } = BASH_RULES.find((rule) => rule.id === "gh-alias-or-extension");
    expect(reason).toContain("cannot see what an alias or extension runs");
  });
});

describe("launchers that hide a command", () => {
  const blocked = [
    [String.raw`env -S 'gh\_pr\_merge\_5\_--squash'`, "unreadable-env-split"],
    [String.raw`env -S 'gh pr merge 5 --squash\c'`, "unreadable-env-split"],
    [String.raw`env --split-string='echo a\_b'`, "unreadable-env-split"],
    [String.raw`env -iS'echo a\_b'`, "unreadable-env-split"],
    ["env - gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["env -S 'gh pr merge 5 --squash'", "squash-or-rebase-merge"],
    ["env --split-string='gh pr merge 5 --squash'", "squash-or-rebase-merge"],
    ["env --split-string 'git push -f'", "force-push"],
    ["env -iS 'git push -f'", "force-push"],
    ["env -S'git push -f' origin", "force-push"],
    ["env -u X -S 'npx y'", "download-runner"],
    ["env -S 'git push' -f", "force-push"],
    ["setsid git push -f", "force-push"],
    ["setsid -w gh pr merge 1 --squash", "squash-or-rebase-merge"],
    ["ionice -c 3 git push -f", "force-push"],
    ["ionice -c3 -n7 npx x", "download-runner"],
    ["nice -n 5 npx y", "download-runner"],
    ["stdbuf -oL npx y", "download-runner"],
  ];
  it.each(blocked)("blocks %s", (command, id) => {
    expect(ruleFor(command)).toBe(id);
  });

  it.each(["env -S 'git push origin x'", "env -u S git status", "setsid sleep 1"])("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });
});

describe("a command inside shell text the splitter used to lose (ALP-1046)", () => {
  // Each form runs CMD in Bash 5.2. The allowed neighbour shows ordinary work in the same form is not refused.
  const forms = {
    "an env assignment whose name is not a shell name": ["env a-b=1 CMD", "env -i a.b=1 C=2 CMD"],
    // Bash reports "not a valid identifier" and runs the command.
    "an assignment sudo passes whose name is not a shell name": ["sudo a-b=1 CMD", "sudo -u x a-b=1 CMD", "sudo -- a-b=1 CMD"],
    "a subscripted assignment before the command": ["A[0]=1 CMD", "a[x]=1 CMD", "a[$i]=1 CMD", "a[0]+=1 B=2 CMD"],
    "a wrapper or shell after pnpm exec": [
      "pnpm exec env CMD",
      "pnpm exec bash -c 'CMD'",
      "pnpm exec -- CMD",
      "pnpm -C tools exec nohup timeout -s TERM 5 CMD",
      // Whatever value pnpm's own options take before `exec`.
      "pnpm --workspace-concurrency 2 exec CMD",
      "pnpm --use-node-version 20 exec CMD",
      "pnpm --test-pattern x exec CMD",
      "pnpm -rF web exec CMD",
    ],
    "a {name} redirection before the command": ["{fd}>/dev/null CMD", "{log}>>out.txt CMD", "{fd}>&- CMD"],
    "a function body": [
      "function f { CMD; }; f",
      "function f if true; then CMD; fi; f",
      "function f while CMD; do break; done; f",
      "function f\n{ CMD; }; f",
    ],
    "a coprocess": [
      "coproc CMD",
      "coproc NAME { CMD; }",
      "coproc NAME if true; then CMD; fi",
      "coproc NAME while CMD; do break; done",
      "coproc NAME (CMD)",
    ],
    "a substitution inside arithmetic": [
      "echo $(( 1 + $(CMD) ))",
      "echo $(( ((2)) + $(CMD) ))",
      "echo $(( 1 + `CMD` ))",
      'echo "$(( 1 + $(CMD) ))"',
      'echo $(( 1 + "$(CMD)" ))',
      "cat <<EOF\n$(( 1 + $(CMD) ))\nEOF",
      // Arithmetic expands text in single quotes as it does text in double quotes: the substitution runs.
      "echo $(( 1 + '$(CMD)' ))",
      "echo $(( 1 + $'$(CMD)' ))",
      "echo \"$(( 1 + '$(CMD)' ))\"",
      "cat <<EOF\n$(( 1 + '$(CMD)' ))\nEOF",
      // A quote is literal text in arithmetic: it bounds a `))` for matching, and what it holds still runs.
      "echo $(( ' $(CMD) ' ))",
      "echo \"$(( ' $(CMD) ' ))\"",
      "cat <<EOF\n$(( ' $(CMD) ' ))\nEOF",
      "echo $(( ' `CMD` ' ))",
      "a=$(( ' $(CMD) ' ))",
      // The arithmetic command and `$[ … ]` read the same way.
      "(( ' $(CMD) ' ))",
      "(( 1 + $(CMD) ))",
      "(( ' `CMD` ' ))",
      "for (( i = ' $(CMD) '; i < 1; i++ )); do true; done",
      "echo $[ ' $(CMD) ' ]",
      "echo $[ 1 + $(CMD) ]",
      "echo \"$[ ' $(CMD) ' ]\"",
      "cat <<EOF\n$[ ' $(CMD) ' ]\nEOF",
    ],
    // Bash reads `$((` as arithmetic only when it closes with `))`.
    "a subshell in a substitution that opens like arithmetic": [
      "echo $((CMD) )",
      "echo $((CMD); (true))",
      'echo "$((CMD) )"',
      "cat <<EOF\n$((CMD) )\nEOF",
      // A quoted `))` closes nothing.
      "echo $((CMD; echo '))' ) )",
      'echo $((CMD; echo "))" ) )',
      // `((` opens an arithmetic command on the same terms.
      "((CMD) )",
      "((CMD); (true))",
    ],
    "backticks nested in backticks": ["echo `echo \\`CMD\\``", 'echo "`echo \\`CMD\\``"', "cat <<EOF\n`echo \\`CMD\\``\nEOF"],
    "a shell's options around -c": [
      "bash -c -- 'CMD'",
      "bash -c -e 'CMD'",
      "bash -c - 'CMD'",
      // After `--` a word that starts with a dash is the script.
      "bash -c -- '-x; CMD'",
      "bash -o pipefail -c 'CMD'",
      "bash -ooc pipefail errexit 'CMD'",
      "bash -login -c 'CMD'",
      "bash --rcfile /dev/null -c 'CMD'",
      `bash "$OPTIONS" -c 'CMD'`,
      // Bash takes `+c` as it takes `-c`.
      "bash +c 'CMD'",
      "bash -e +xc 'CMD'",
      "eval -- CMD",
    ],
  };
  for (const [name, spellings] of Object.entries(forms)) {
    describe(name, () => {
      for (const spelling of spellings) {
        it.each([
          ["git push -f x", "force-push"],
          ["npx x", "download-runner"],
          ["git status", null],
        ])(`${JSON.stringify(spelling)} running %s`, (command, expected) => {
          expect(ruleFor(spelling.replace("CMD", command))).toBe(expected);
        });
      }
    });
  }

  // Past MAX_DEPTH the splitter stops reading, so the line is refused rather than read in part.
  it.each([
    "( ( ( ( ( ( ( ( ( true ) ) ) ) ) ) ) ) ); CMD",
    `echo ${"$(echo ".repeat(10)}1${")".repeat(10)}; CMD`,
    `echo ${"$(( 1 + ".repeat(10)}1${" ))".repeat(10)}; CMD`,
    `echo ${"$[ 1 + ".repeat(10)}1${" ]".repeat(10)}; CMD`,
    `bash -c '${"eval ".repeat(10)}true'; CMD`,
  ])("refuses a line nested deeper than the splitter reads: %j", (spelling) => {
    for (const command of ["git push -f x", "npx x", "git status"]) {
      expect(ruleFor(spelling.replace("CMD", command))).toBe("unreadable-shell-script");
    }
  });

  it("refuses an env -S value nested deeper than the splitter reads", () => {
    expect(ruleFor(`${"eval ".repeat(8)}env -S true git status`)).toBe("unreadable-env-split");
    expect(ruleFor(`${"eval ".repeat(7)}env -S true git status`)).toBeNull();
  });

  it("reads a line nested as deep as the splitter reads", () => {
    expect(ruleFor("( ( ( ( ( ( ( ( true ) ) ) ) ) ) ) ); git status")).toBeNull();
    expect(ruleFor("( ( ( ( ( ( ( ( true ) ) ) ) ) ) ) ); git push -f x")).toBe("force-push");
    // Bash reads `(((` … `)))` balanced around `((` as arithmetic, which runs nothing.
    expect(ruleFor("(((((((((true))))))))); git push -f x")).toBe("force-push");
    expect(ruleFor("(((((((((true))))))))); git status")).toBeNull();
  });

  it("reads a double quote escaped inside double-quoted backticks as Bash does", () => {
    expect(ruleFor('echo "`git push \\"-f\\" x`"')).toBe("force-push");
    expect(ruleFor('echo "`git push \\"origin\\" x`"')).toBeNull();
  });

  it("never throws, however deep the arithmetic", () => {
    expect(simpleCommands(`echo ${"$((".repeat(50_000)}`)).toEqual(expect.any(Array));
    expect(simpleCommands(`echo ${'$(( "'.repeat(10_000)}`)).toEqual(expect.any(Array));
    expect(simpleCommands(`echo ${"$(( '$(( \"".repeat(10_000)}`)).toEqual(expect.any(Array));
  });

  it("takes {name} for a redirection only where a word starts", () => {
    expect(simpleCommands("{fd}>out echo a")).toEqual([["echo", "a"]]);
    expect(simpleCommands("echo a{fd}>out").flat().some((word) => word.includes("{fd}"))).toBe(true);
  });

  it("takes a name after coproc only before a compound command", () => {
    // `coproc git { push -f x; }` names the coprocess `git` and runs `push`.
    expect(simpleCommands("coproc git { push -f x; }")).toEqual([["push", "-f", "x"]]);
    expect(simpleCommands("coproc git push")).toEqual([["git", "push"]]);
  });

  it.each(["env A=1 git status", "pnpm exec vitest run x", "pnpm exec", "echo $(( 1 + 2 ))", "echo $(( (1 + 2) * (3) ))", "function f { git status; }; f"])(
    "allows %j",
    (command) => expect(ruleFor(command)).toBeNull(),
  );

  it("reads a name inside arithmetic as a variable, not a command", () => {
    expect(ruleFor("echo $((npx + 1))")).toBeNull();
    expect(ruleFor("echo $((npx + 1) )")).toBe("download-runner");
  });

  // pnpm 11 takes its options before or after `exec`; `-c` (`--shell-mode`) has a shell run the words.
  it.each([
    "pnpm -c exec 'CMD'",
    "pnpm exec -c 'CMD'",
    "pnpm exec --shell-mode 'CMD'",
    "pnpm -r exec -c 'CMD'",
    "pnpm -c exec -r 'CMD'",
    "pnpm --shell-mode exec 'true && CMD'",
    "pnpm --shell exec 'CMD'",
    "pnpm -rc exec -- 'CMD'",
    "pnpm -c --filter web exec true '&&' CMD",
  ])(
    "reads the script pnpm's shell mode runs: %j",
    (spelling) => {
      expect(ruleFor(spelling.replace("CMD", "git push -f x"))).toBe("force-push");
      expect(ruleFor(spelling.replace("CMD", "npx x"))).toBe("download-runner");
      expect(ruleFor(spelling.replace("CMD", "git status"))).toBeNull();
    },
  );

  it.each(["pnpm --workspace-concurrency 2 dlx x", "pnpm -rF web dlx x"])("finds pnpm's dlx past its options' values: %j", (command) => {
    expect(ruleFor(command)).toBe("download-runner");
  });

  it("reads a c that is an option's value as that value, not shell mode", () => {
    // `-Fc` filters on `c`: the quoted words are one program name.
    expect(simpleCommands("pnpm -Fc exec 'vitest run'")).toEqual([["vitest run"]]);
    expect(simpleCommands("pnpm -rc exec 'vitest run'")).toEqual([["vitest", "run"]]);
  });

  it("refuses a pnpm shell-mode script the shell fills in", () => {
    expect(ruleFor('pnpm -c exec "$x"')).toBe("unreadable-shell-script");
    // Without shell mode the word is one program name, which no rule reads.
    expect(ruleFor("pnpm -C tools exec 'vitest run'")).toBeNull();
  });

  it("hands a rule the command pnpm exec runs, not pnpm", () => {
    expect(simpleCommands("pnpm exec vitest run x")).toEqual([["vitest", "run", "x"]]);
    expect(simpleCommands("pnpm --filter web -r exec env A=1 tsc -p .")).toEqual([["tsc", "-p", "."]]);
    for (const options of ["--filter web", "-F web", "-Fweb", "--dir web", "-C web", "--resume-from web", "-r --parallel"]) {
      expect(simpleCommands(`pnpm exec ${options} git push -f x`)).toEqual([["git", "push", "-f", "x"]]);
    }
    expect(simpleCommands("pnpm run exec git push")).toEqual([["pnpm", "run", "exec", "git", "push"]]);
  });
});

describe("a script the shell fills in is refused, since the hook cannot read it (ALP-1046)", () => {
  const RUNNERS = ["eval", "bash -c", "sh -c", "bash -lc", "command eval", "pnpm exec bash -c", "timeout 5 sh -ec", "eval --"];

  for (const runner of RUNNERS) {
    it.each(["git push -f x", "npx x"])(`${runner} "$x" is refused when x holds %s`, (command) => {
      expect(ruleFor(`x='${command}'; ${runner} "$x"`)).toBe("unreadable-shell-script");
    });
    it(`${runner} with the script written out is read`, () => {
      expect(ruleFor(`${runner} 'git status'`)).toBeNull();
      expect(ruleFor(`${runner} 'git push -f x'`)).toBe("force-push");
    });
  }

  it.each([
    "eval $x",
    'eval "$@"',
    'eval ls "$DIR"',
    'bash -c "cd $DIR && ls"',
    'bash -c "$x" "git status"',
    'eval "export A=$(pwd)"',
    'eval "$(a)" "$(b)"',
    "eval `a` b",
    "bash -c $'echo a\\nls'",
    "eval ls *",
    "bash -c 'eval \"$1\"' _ 'git push -f x'",
  ])("refuses %j", (command) => expect(ruleFor(command)).toBe("unreadable-shell-script"));

  it("gives the more specific rule's reason when the readable part breaks one", () => {
    expect(ruleFor('bash -c "git push -f $REMOTE"')).toBe("force-push");
    expect(ruleFor('eval "npx $TOOL"')).toBe("download-runner");
    expect(ruleFor('eval git "$SUBCOMMAND"')).toBe("force-push");
  });

  it("lets a script that is one command substitution through, and reads the command inside it", () => {
    // docs/agents/CODEX_WORKFLOW.md has agents run this to select Node.
    expect(ruleFor('eval "$(fnm env)" && fnm use --install-if-missing')).toBeNull();
    expect(ruleFor("eval `ssh-agent -s`")).toBeNull();
    expect(ruleFor('sh -c "$(cat install.sh)"')).toBeNull();
    expect(ruleFor('eval "$(npx x)"')).toBe("download-runner");
    expect(ruleFor('eval "$(fnm env)"; git push -f x')).toBe("force-push");
    // The words xargs appends are marked as one substitution is: a limit the rules header states.
    expect(ruleFor("cat list.txt | xargs sh -c")).toBeNull();
  });

  it.each([
    // The values are arguments to a script written out in single quotes.
    `bash -c 'echo "$1"' _ "$x"`,
    `bash -c 'for f in "$@"; do wc -l "$f"; done' _ "$A" "$B"`,
    // After the script file, `-c` is that script's own option.
    'bash scripts/run.sh -c "$CONFIG"',
    'bash "$SCRIPT" --verbose',
    'sh ./configure -c "$CACHE"',
    "bash -c",
    "eval",
  ])("allows %j", (command) => expect(ruleFor(command)).toBeNull());

  it("reports the script after whatever can be read of it", () => {
    expect(isUnreadableScript(simpleCommands('eval "$x"').at(-1))).toBe(true);
    expect(simpleCommands('bash -c "ls $x"').map(isUnreadableScript)).toEqual([false, true]);
    expect(simpleCommands("eval 'ls x'").some(isUnreadableScript)).toBe(false);
    expect(simpleCommands("bash run.sh -c 'git status'")).toEqual([["bash", "run.sh", "-c", "git status"]]);
  });

  it("tells a blocked agent how to write the script so the hook can read it", () => {
    const violation = findViolation(bash('eval "$x"'));
    expect(violation.reason).toContain("Write the command out directly");
    expect(violation.reason).toContain(`bash -c 'ls "$1"' _ "$DIR"`);
    expect(violation.reason).toContain("`pnpm -c exec`");
  });
});

describe("the reasons that name what the hook cannot read (ALP-1046)", () => {
  it.each(["unreadable-shell-script", "force-push", "squash-or-rebase-merge"])("%s names every unreadable kind of text from one list", (id) => {
    expect(BASH_RULES.find((rule) => rule.id === id).reason).toContain(UNREADABLE_TEXT);
  });

  it.each(["unreadable-shell-script", "unreadable-env-split"])("%s states the depth the splitter reads", (id) => {
    expect(BASH_RULES.find((rule) => rule.id === id).reason).toContain(`more than ${MAX_DEPTH} deep`);
  });
});

describe("a pull request branch update that rebases is refused (ALP-1046)", () => {
  const MUTATION = (body) => `gh api graphql -f 'query=mutation { ${body} { clientMutationId } }'`;

  it.each([
    "gh pr update-branch 5 --rebase",
    "gh pr update-branch --rebase",
    "gh pr update-branch --rebase=true 5",
    "gh pr -R other/repo update-branch 5 --rebase",
    "gh -R other/repo pr update-branch --rebase 5",
    "gh pr update-branch https://github.com/other/repo/pull/5 --rebase",
    // A word the shell fills in may be `--rebase`.
    'gh pr update-branch 5 "$FLAGS"',
    'gh pr update-branch "$PR"',
    "cd wt && gh pr update-branch 5 --rebase",
    MUTATION("updateRef(input: {refId: \"x\", oid: \"y\", force: true})"),
    MUTATION("updateRef(input: $input)"),
    MUTATION("updateRefs(input: {repositoryId: \"x\", refUpdates: []})"),
    MUTATION("updatePullRequestBranch(input: {pullRequestId: \"x\", updateMethod: REBASE})"),
    MUTATION("move: updatePullRequestBranch(input: $input)"),
    "gh api 'graphql?query=mutation{updateRef(input:{refId:\"x\",oid:\"y\",force:true}){clientMutationId}}'",
  ])("refuses %j", (command) => expect(ruleFor(command)).toBe("force-push"));

  it.each([
    "gh pr update-branch 5",
    "gh pr update-branch",
    "gh pr update-branch 5 --rebase=false",
    "gh pr update-branch -R other/repo 5",
    "gh pr view 5 --json headRefName",
    "gh api graphql -f 'query=query { viewer { login } }'",
    "gh api graphql -f 'query=query { repository(owner: \"o\", name: \"r\") { ref(qualifiedName: \"main\") { name } } }'",
    "gh api graphql -f 'query=mutation { createRef(input: {repositoryId: \"x\", name: \"refs/heads/y\", oid: \"z\"}) { clientMutationId } }'",
  ])("allows %j", (command) => expect(ruleFor(command)).toBeNull());

  it("still reads a merge through the same options", () => {
    expect(ruleFor("gh pr merge 5 --rebase")).toBe("squash-or-rebase-merge");
    expect(ruleFor("gh pr merge 5 --squash=false --merge")).toBeNull();
  });

  it("tells a blocked agent the allowed spelling", () => {
    const { reason } = BASH_RULES.find((rule) => rule.id === "force-push");
    for (const named of ["`gh pr update-branch <n>`", "`--rebase`", "`updateRef`", "`updateRefs`", "`updatePullRequestBranch`"]) expect(reason).toContain(named);
  });
});

describe("a forced ref update through gh api is refused in every spelling", () => {
  const REF = "repos/o/r/git/refs/heads/x";
  const refused = [
    // The body comes from a file or stdin, which may carry `"force": true`.
    `gh api -X PATCH ${REF} --input body.json`,
    `gh api -X PATCH ${REF} --input=body.json`,
    `echo '{"sha":"abc","force":true}' | gh api -X PATCH ${REF} --input -`,
    `gh api --method PATCH ${REF} --input - <<'EOF'\n{"sha":"abc","force":true}\nEOF`,
    // Whatever the method reads as: gh sends POST without one, and a header can override it.
    `gh api ${REF} --input body.json`,
    `gh api -X POST -H 'X-HTTP-Method-Override: PATCH' ${REF} --input body.json`,
    "gh api -X POST repos/o/r/git/refs --input body.json",
    // The flag is in the endpoint's query string.
    `gh api -X PATCH '${REF}?force=true' -f sha=abc`,
    `gh api -X PATCH '${REF}?sha=abc&force=1'`,
    `gh api -X PATCH '${REF}?forc%65=true' -f sha=abc`,
    `gh api -X PATCH '${REF}?force=false&force=true' -f sha=abc`,
    `gh api -X PATCH '${REF}?sha=abc;force=true'`,
    `gh api -X PATCH '${REF};force=true' -f sha=abc`,
    `gh api -X PATCH '${REF}?force' -f sha=abc`,
    // A `force` that is anything but a readable `false`.
    `gh api -X PATCH ${REF} -f sha=abc -F force=@force.txt`,
    `gh api -X PATCH ${REF} -f sha=abc -f force=TRUE`,
    `gh api -X PATCH ${REF} -f sha=abc -F force=1`,
    `gh api -X PATCH ${REF} -f sha=abc -F force=`,
    `gh api -X PATCH ${REF} -f sha=abc -F force`,
    `gh api -X PATCH ${REF} -f sha=abc -F force=False`,
    `gh api -X PATCH ${REF} -f sha=abc -F force=$FORCE`,
    `gh api -X PATCH ${REF} -f sha=abc -F force=false -F force=true`,
    `gh api -X PATCH ${REF} -f sha=abc -F force=true -F force=false`,
    `gh api -X PATCH ${REF} -f sha=abc -F 'force[]=true'`,
    // gh sends a top-level `force` for a key that only opens with a bracket: `{"force":[true]}`.
    `gh api -X PATCH ${REF} -f sha=abc -F '[force]=true'`,
    `gh api -X PATCH ${REF} -f sha=abc -F '[][force]=true'`,
    `gh api -X PATCH '${REF}?[force]=true' -f sha=abc`,
    `gh api -X PATCH ${REF} -f sha=abc -F Force=true`,
    `gh api -X PATCH ${REF} -f sha=abc -F ' force=true'`,
    `gh api -X PATCH ${REF} -f sha=abc --field=force=true`,
    `gh api -X PATCH ${REF} -f sha=abc --raw-field force=true`,
    `gh api -iX PATCH ${REF} -fsha=abc -iFforce=true`,
    // A raw field sends the string "false", not a JSON boolean, so it is not a readable `false`.
    "gh api repos/o/r/git/refs/heads/x -X PATCH -f sha=abc -f force=false",
    "gh api repos/o/r/git/refs/heads/x -X PATCH -f sha=abc --raw-field force=false",
    `gh api -X PATCH ${REF} -f sha=abc --raw-field=force=false`,
    `gh api -X PATCH ${REF} -fsha=abc -fforce=false`,
    `gh api -X PATCH ${REF} -f sha=abc -F force=false -f force=false`,
    // Only the key `force` itself reads as the boolean: gh sends `[false]` or a nested object for these.
    `gh api -X PATCH ${REF} -f sha=abc -F "force[]=false"`,
    `gh api -X PATCH ${REF} -f sha=abc -F "x[force]=false"`,
    `gh api -X PATCH ${REF} -f sha=abc -F '[force]=false'`,
    `gh api -X PATCH ${REF} -f sha=abc -F Force=false`,
    `gh api -X PATCH ${REF} -f sha=abc -F ' force=false'`,
    `gh api -X PATCH '${REF}?force[]=false' -f sha=abc`,
    // Other spellings of the path a server may accept.
    "gh api -X PATCH repos/o/r/git//refs/heads/x -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r/Git/Refs/heads/x -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r/git/refs%2Fheads/x -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r/git/refs%2fheads%2Fx -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r/%67it/re%66s/heads/x -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r/git/./refs/heads/x -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r/git/trees/../refs/heads/x -f sha=abc -F force=true",
    `gh api -X PATCH /${REF}/ -f sha=abc -F force=true`,
    `gh api -X PATCH https://api.github.com/${REF} -f sha=abc -F force=true`,
    "gh api -X PATCH repositories/123/git/refs/heads/x -f sha=abc -F force=true",
    "gh api -X PATCH repos/{owner}/{repo}/git/refs/heads/{branch} -f sha=abc -F force=true",
    "gh api -X PATCH repos/o/r/git/refs.json/heads/x --input body.json",
    "gh api -X PATCH 'repos/o/r/git/refs /heads/x' --input body.json",
    // A word the shell fills in may carry `--input` or `force=true`.
    `gh api -X PATCH ${REF} -f sha=abc $ARGS`,
    `gh api -X PATCH ${REF} -f sha="$(git rev-parse HEAD)"`,
    `gh api -X PATCH ${REF} -f sha=abc "\${ARGS[@]}"`,
    `gh api -X PATCH ${REF} -f sha=abc -F{force,x}=true`,
    `echo "-F force=true" | xargs gh api -X PATCH ${REF} -f sha=abc`,
    "gh api -X PATCH repos/o/r/git/refs/heads/$BRANCH -f sha=abc",
    // An option's value before the endpoint is not the endpoint, and wrappers are unwrapped.
    `gh api --hostname github.com -X PATCH ${REF} --input body.json`,
    `gh api --jq .ref -X PATCH ${REF} -f sha=abc -F force=true`,
    `gh -R o/r api -X PATCH ${REF} --input body.json`,
    `pnpm exec gh api -X PATCH ${REF} --input body.json`,
    `cd ../other && env GH_DEBUG=1 gh api -X PATCH ${REF} --input body.json`,
  ];
  it.each(refused)("refuses %j", (command) => {
    expect(ruleFor(command)).toBe("force-push");
  });

  const allowed = [
    // Reading, creating, fast-forwarding and deleting a ref force nothing.
    `gh api ${REF}`,
    `gh api ${REF} --jq .object.sha`,
    "gh api repos/o/r/git/refs/heads",
    "gh api repos/{owner}/{repo}/git/refs/heads/{branch}",
    "gh api repos/o/r/git/refs -f ref=refs/heads/x -f sha=abc",
    `gh api -X PATCH ${REF} -f sha=abc`,
    // A readable `false`: the key `force` itself, in a typed field or the query string.
    `gh api -X PATCH ${REF} -f sha=abc -F force=false`,
    `gh api -X PATCH ${REF} -f sha=abc --field force=false`,
    `gh api -X PATCH ${REF} -f sha=abc --field=force=false`,
    `gh api -X PATCH ${REF} -fsha=abc -Fforce=false`,
    `gh api -X PATCH '${REF}?force=false' -f sha=abc`,
    `gh api -X PATCH '${REF}?force=f%61lse' -f sha=abc -F force=false`,
    `gh api -X DELETE ${REF}`,
    // `force` only inside another field's value, or as another option's value.
    `gh api -X PATCH ${REF} -f sha=abc -f message=force=true`,
    `gh api -X PATCH ${REF} -f sha=abc -HFforce=true`,
    // Not a git-refs endpoint.
    "gh api repos/o/r/git/matching-refs/heads/x",
    "gh api repos/o/r/git/ref/heads/x",
    "gh api repos/o/r/git/commits --input body.json",
    "gh api repos/o/r/contents/git/refs-notes.md",
    "gh api repos/o/r/issues --input body.json",
    "gh api -X PATCH repos/o/r/issues/1 -F force=true",
    `gh api repos/o/r/issues/1/comments -f body='gh api -X PATCH ${REF} --input body.json -F force=true'`,
    `git commit -m 'never gh api -X PATCH ${REF} -F force=true'`,
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });
});

describe("a git push the hook cannot read in full is refused", () => {
  const refused = [
    // A word the shell fills in may be a force flag or a `+refspec`.
    "git push $FLAGS origin x",
    "echo --force | xargs git push origin x",
    'git push origin "$BRANCH"',
    "git push -u origin $(git branch --show-current)",
    "git push origin `git branch --show-current`",
    'git push origin "${REFSPECS[@]}"',
    "git push origin {+,}x",
    "git push origin ?x",
    'git -C "$WORKTREE" push origin x',
    "git -c $CONFIG push origin x",
    "git --attr-source HEAD push -f origin x",
    "git --attr-source HEAD -C wt push --force origin x",
    // Each of git's global options that takes the next word: that word is never the subcommand.
    "git -c user.name=x push -f origin x",
    "git --git-dir .git push --force origin x",
    "git --work-tree . push -f origin x",
    "git --namespace n push -f origin x",
    "git --config-env a=B push -f origin x",
    "git --super-prefix p/ push -f origin x",
    "git --shallow-file /dev/null push -f origin x",
    "git --shallow-file /dev/null -C wt push origin +x",
    'bash -c "git push $FLAGS origin x"',
    "eval git push origin '$REFSPEC'",
    // The subcommand itself may be `push`.
    "git $SUB origin +x",
    "git $(echo push) --force",
    'git -C wt "$@"',
    // git takes any unique prefix of a long option.
    "git push --force-w origin x",
    "git push --force-with-l=x:abc origin x",
    "git push --mirr",
    "git push --m origin",
    "git push --forc origin x",
    // A digit is a switch too (`-4`, `-6`), so it can share a cluster with `-f`.
    "git push -4f origin x",
    "git push -f6 origin x",
    // Bash rewrites `$'…'` escapes and drops the `$` of `$"…"`.
    String.raw`git push $'\x2d\x2dforce' origin x`,
    String.raw`git push --forc$'\145' origin x`,
    String.raw`git push origin $'\x2bx'`,
    String.raw`git push origin $'\053'HEAD:refs/heads/x`,
    'git push $"--force" origin x',
    'git push --for$"ce" origin x',
    String.raw`bash -c $'git push \x2d\x2dforce origin x'`,
  ];
  it.each(refused)("refuses %j", (command) => {
    expect(ruleFor(command)).toBe("force-push");
  });

  const allowed = [
    "git push -u origin HEAD",
    "git push -4 origin x",
    "git push --no-verify --follow-tags origin x",
    "git push --dry-run origin x",
    "git push origin $'x'",
    // A variable outside a push is not this rule's business.
    'git -C "$WORKTREE" status',
    "git log $RANGE",
    'git commit -m "$MESSAGE"',
    'git fetch origin "$BRANCH"',
    "git status && echo $'pushed\\n'",
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });
});

describe("a wrapper's options that take a value", () => {
  const blocked = [
    // A short cluster ending in a valued letter takes the next word.
    ["env -iu a gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["env -iC /tmp gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["sudo -Eu root gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["sudo -Eu root git push -f", "force-push"],
    ["timeout -vs KILL 5 git push -f", "force-push"],
    ["timeout -vk 1 5 npx x", "download-runner"],
    ["xargs -0n 1 git push -f", "force-push"],
    ["xargs -rI @ git push -f @", "force-push"],
    ["ionice -tc 3 npx x", "download-runner"],
    // With the value attached, the cluster takes nothing more.
    ["env -iuNAME git push -f", "force-push"],
    ["timeout -vsKILL 5 git push -f", "force-push"],
    ["nice -n5 npx y", "download-runner"],
    // getopt_long takes any unique prefix of a long option.
    ["env --split 'gh pr merge 5 --squash'", "squash-or-rebase-merge"],
    ["env --split-str='gh pr merge 5 --squash'", "squash-or-rebase-merge"],
    ["env --spl='gh pr merge 5 --squash'", "squash-or-rebase-merge"],
    ["env --s 'git push -f'", "force-push"],
    ["env -i --split 'git push' -f", "force-push"],
    ["env --chd /tmp gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["env --unse X gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["env --unset=X --c /tmp npx y", "download-runner"],
    [String.raw`env --split 'gh\_pr\_merge\_5\_--squash'`, "unreadable-env-split"],
    [String.raw`env --spl='echo a\_b'`, "unreadable-env-split"],
    ["timeout --sig KILL 5 git push -f", "force-push"],
    ["timeout --kill 1 5 npx x", "download-runner"],
    ["timeout --signal=KILL 5 npx x", "download-runner"],
    ["nice --adj 5 npx y", "download-runner"],
    ["ionice --classd 7 npx y", "download-runner"],
    // Valued options the list did not name.
    ["env -a name git push -f", "force-push"],
    ["env --argv0 name git push -f", "force-push"],
    ["sudo --user root git push -f", "force-push"],
    ["sudo --us root gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["sudo -R /srv git push -f", "force-push"],
    ["xargs --max-args 1 git push -f", "force-push"],
    ["xargs --max-a 1 npx x", "download-runner"],
    ["xargs --arg-file names.txt npx x", "download-runner"],
    ["stdbuf --output L npx y", "download-runner"],
    ["stdbuf --ou=L npx y", "download-runner"],
    ["stdbuf --input 0 --error 0 npx y", "download-runner"],
    ...["--group", "--host", "--prompt", "--close-from", "--chdir", "--chroot", "--role", "--type", "--other-user", "--command-timeout"].map(
      (option) => [`sudo ${option} value git push -f`, "force-push"],
    ),
    ...["--max-procs", "--delimiter", "--max-chars", "--process-slot-var"].map((option) => [`xargs ${option} value npx y`, "download-runner"]),
    ["exec -a name git push -f", "force-push"],
    ["exec -cla name npx y", "download-runner"],
    // xargs -i and -e take a value only when it is attached: the rest of the word, never the next one.
    ["echo x | xargs -in gh pr merge 5 --squash", "squash-or-rebase-merge"],
    ["echo x | xargs -ea git push -f origin x", "force-push"],
    ["echo x | xargs -rin npx y", "download-runner"],
    ["echo x | xargs -eE npx y", "download-runner"],
    ["echo x | xargs -i npx y", "download-runner"],
    ["command time -o /dev/null git push -f", "force-push"],
    [`/usr/bin/time -vo out gh pr merge 5 --squash`, "squash-or-rebase-merge"],
    ["env time --format %e npx y", "download-runner"],
    ["command time --out=log npx y", "download-runner"],
    ["command time --output log npx y", "download-runner"],
    // An optional value is only ever attached, so the next word is the program.
    ["xargs --max-lines npx y", "download-runner"],
    ["xargs --replace npx y", "download-runner"],
    ["env --ignore-signal npx y", "download-runner"],
  ];
  it.each(blocked)("blocks %s", (command, id) => {
    expect(ruleFor(command)).toBe(id);
  });

  // The word after a valued option is its value, never the program.
  const allowed = [
    "env -iu npx git status",
    "env --uns npx git status",
    "env --chdir=/tmp --unset npx git status",
    "sudo -Eu npx git status",
    "sudo --user npx git status",
    "timeout --sig npx 5 git status",
    "nice --adj 5 git status",
    "xargs --max-args 1 git status",
    "stdbuf --output L git status",
    "exec -a npx git status",
    "command time -f npx git status",
    "time -p git status",
  ];
  it.each(allowed)("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });
});

describe("dollar-quoted words", () => {
  const SLUG = REPOSITORY_SLUG;
  const blocked = [
    // Bash rewrites the escapes in `$'…'`; the hook does not, so the word is unreadable.
    [String.raw`gh pr merge 5 $'\x2d\x2dsquash'`, "squash-or-rebase-merge"],
    [String.raw`gh pr merge 5 --squ$'\141'sh`, "squash-or-rebase-merge"],
    [String.raw`gh pr merge 5 --merge $'\055s'`, "squash-or-rebase-merge"],
    [String.raw`gh api -X PUT repos/${SLUG}/pulls/5/merge -f $'merge\x5fmethod=squash'`, "squash-or-rebase-merge"],
    [String.raw`gh api -X PATCH repos/o/r/git/refs/heads/x -f sha=abc -F $'f\x6frce=true'`, "force-push"],
    [String.raw`bash -c $'gh pr merge 5 \x2d\x2dsquash'`, "squash-or-rebase-merge"],
    // env splits the value itself, and an escape may be the space that ends a word.
    [String.raw`env -S $'gh pr merge 5 \x2d\x2dsquash'`, "unreadable-env-split"],
    [String.raw`env -S $'A=1\x20gh pr merge 5 --squash'`, "unreadable-env-split"],
    [String.raw`env --split $'git\tpush\t-f'`, "unreadable-env-split"],
    ['env -S "$COMMAND"', "unreadable-env-split"],
    ['env -S "git push $FLAGS origin x"', "unreadable-env-split"],
    // env splits on white space alone: an operator is an argument there, and a vertical tab ends a word.
    ["env -S 'gh pr merge 5 -b > --squash'", "unreadable-env-split"],
    ["env -S 'gh pr merge 5 -b ; --squash'", "unreadable-env-split"],
    ["env -S 'git push -o > -f origin x'", "unreadable-env-split"],
    ["env -S 'git push -o | -f origin x'", "unreadable-env-split"],
    ["env -S 'git push -o ( -f origin x'", "unreadable-env-split"],
    ["env -S 'git push -o ) -f origin x'", "unreadable-env-split"],
    ["env -S 'git push -o < -f origin x'", "unreadable-env-split"],
    ["env --split-string='git push -o & -f origin x'", "unreadable-env-split"],
    ["env -S 'gh\vpr\vmerge 5 --squash'", "unreadable-env-split"],
    ["env -S 'git\fpush\f-f'", "unreadable-env-split"],
    ["env -S 'git\rpush\r-f'", "unreadable-env-split"],
    // env's comment runs to the end of the value, Bash's to the end of the line.
    ["env -S 'git #\n-C' push -f origin x", "unreadable-env-split"],
    // A backtick is an argument to env; read as a substitution it would hide `--comments` from the outer command.
    ["env -S 'gh issue view 5 --json state --template ` --comments --jq `'", "unreadable-env-split"],
    // Bash drops the `$` of `$"…"`, so `--squ$"ash"` is `--squash`.
    ['gh pr merge 5 --squ$"ash"', "squash-or-rebase-merge"],
    ['gh pr merge 5 $"--squash"', "squash-or-rebase-merge"],
    // The closing quote is still found past an escaped one.
    [String.raw`echo $'a\'b' && npx x`, "download-runner"],
  ];
  it.each(blocked)("blocks %j", (command, id) => {
    expect(ruleFor(command)).toBe(id);
  });

  it.each([
    "gh pr merge 5 --merge --subject $'Release 5'",
    String.raw`echo $'it\'s && npx x'`,
    String.raw`printf $'a\tb\n' && gh pr view 5`,
  ])("allows %j", (command) => {
    expect(ruleFor(command)).toBeNull();
  });

  it("marks a word unreadable only when bash would rewrite it", () => {
    const [[, escaped, plain, translated, dollar]] = simpleCommands(String.raw`echo x$'\x41'y $'a b' $"c" "cost $"`);
    expect(isUnreadable(escaped)).toBe(true);
    expect(plain).toBe("a b");
    expect(isUnreadable(translated)).toBe(true);
    expect(dollar).toBe("cost $");
  });
});

it("tells an agent blocked for a force push the form the hook can read", () => {
  const { reason } = BASH_RULES.find((rule) => rule.id === "force-push");
  for (const named of ["--input", "`-F force=false`", "`?force=false`", "`--raw-field`", "git/refs", "shell variable", "git push -u origin HEAD"]) expect(reason).toContain(named);
});

describe("the implementor-only rules", () => {
  it("blocks git push and every gh command for the implementor role", () => {
    for (const extra of [{ agent_type: IMPLEMENTOR_ROLE }, { agent_type: `plugin:${IMPLEMENTOR_ROLE}` }]) {
      expect(ruleFor("git push origin HEAD", extra)).toBe("implementor-push");
      expect(ruleFor("cd wt && git push", extra)).toBe("implementor-push");
      expect(ruleFor("gh pr view 1", extra)).toBe("implementor-gh");
      expect(ruleFor("gh issue list", extra)).toBe("implementor-gh");
      expect(ruleFor("git commit -m x && git status", extra)).toBeNull();
      expect(ruleFor("pnpm run lint", extra)).toBeNull();
      expect(ruleFor("node scripts/issue-thread.mjs 1", extra)).toBeNull();
    }
    // The frontmatter hook passes the role on the command line instead.
    expect(ruleFor("git push origin HEAD", {}, IMPLEMENTOR_ROLE)).toBe("implementor-push");
    expect(ruleFor("gh pr view 1", {}, IMPLEMENTOR_ROLE)).toBe("implementor-gh");
  });

  it("leaves git push and gh to orchestrators and other agents", () => {
    for (const extra of [{}, { agent_type: "reviewer" }, { agent_type: "general-purpose" }, { agent_type: "not-implementor-x" }]) {
      expect(ruleFor("git push origin HEAD", extra)).toBeNull();
      expect(ruleFor("gh pr view 1", extra)).toBeNull();
      expect(ruleFor("gh pr merge 1 --auto --merge", extra)).toBeNull();
    }
  });

  it("parses the --role flag", () => {
    expect(roleFromArgv(["--role=implementor"])).toBe(IMPLEMENTOR_ROLE);
    expect(roleFromArgv([])).toBeNull();
  });
});

describe("the Agent effort ceiling", () => {
  const agent = (effort) => ({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "x", effort } });
  it("blocks max and allows xhigh and below", () => {
    expect(findViolation(agent(FORBIDDEN_EFFORT))?.id).toBe("effort-max");
    expect(findViolation(agent(" MAX "))?.id).toBe("effort-max");
    expect(findViolation({ ...agent("max"), tool_name: "Task" })?.id).toBe("effort-max");
    for (const effort of ["xhigh", "high", "medium", "low", undefined]) expect(findViolation(agent(effort))).toBeNull();
  });
  it("ignores tools it does not govern", () => {
    expect(findViolation({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "x" } })).toBeNull();
    expect(findViolation({ hook_event_name: "PreToolUse", tool_name: "Bash" })).toBeNull();
  });
  it("applies the implementor rules to a Codex-shaped payload that names the role", () => {
    const codex = { hook_event_name: "PreToolUse", turn_id: "t1", model: "gpt-6.1-sol", tool_name: "Bash", tool_input: { command: "git push origin HEAD" }, agent_type: IMPLEMENTOR_ROLE };
    expect(findViolation(codex)?.id).toBe("implementor-push");
    expect(findViolation({ ...codex, agent_type: undefined })).toBeNull();
  });

  it("reads a Codex argument vector as a command", () => {
    expect(findViolation(bash(["git", "push", "-f"]))?.id).toBe("force-push");
    expect(findViolation(bash(["bash", "-lc", "cd x && npx y"]))?.id).toBe("download-runner");
    expect(findViolation(bash(["git", "commit", "-m", "never use npx"]))).toBeNull();
  });
});

describe("the shell splitter", () => {
  it("returns each simple command with assignments and wrappers stripped", () => {
    expect(simpleCommands("A=1 env B=2 timeout 5 /usr/bin/git push && echo 'x; y' | tee z > out 2>&1")).toEqual([
      ["git", "push"],
      ["echo", "x; y"],
      ["tee", "z"],
    ]);
    expect(simpleCommands("unterminated 'quote")).toEqual([["unterminated", "quote"]]);
    expect(simpleCommands(undefined)).toEqual([]);
  });

  it("reads a program named like an object property as a program, not a wrapper", () => {
    // Looking the name up as a wrapper threw, and the hook fails open on a throw.
    expect(simpleCommands("toString -x y")).toEqual([["toString", "-x", "y"]]);
    expect(ruleFor("constructor --x; git push -f")).toBe("force-push");
  });
});

describe("the settings files wire every rule to this module", () => {
  const settings = JSON.parse(readFileSync(path.join(ROOT, ".claude/settings.json"), "utf8"));

  it("denies exactly the module's native rules", () => {
    expect(settings.permissions.deny).toEqual(PERMISSION_DENY_RULES);
  });

  it("never denies natively what the hook would allow", () => {
    for (const rule of PERMISSION_DENY_RULES) {
      const [, tool, pattern] = rule.match(/^(\w+)\((.*)\)$/);
      if (tool === "Agent") {
        const [key, value] = pattern.split(":");
        expect(findViolation({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { [key]: value } })).not.toBeNull();
      } else {
        expect(findViolation(bash(pattern.replaceAll("*", "x"))), rule).not.toBeNull();
      }
    }
  });

  it("runs the dispatcher on Bash and Agent calls, failing open, and on Stop", () => {
    const [pre] = settings.hooks.PreToolUse;
    expect(pre.matcher.split("|").sort()).toEqual(["Agent", "Bash"]);
    expect(pre.hooks).toEqual([
      expect.objectContaining({ type: "command", command: "node", args: ["${CLAUDE_PROJECT_DIR}/scripts/agent-hooks/dispatch.mjs"], onFailure: "continue" }),
    ]);
    expect(settings.hooks.Stop[0].hooks[0]).toEqual(
      expect.objectContaining({ type: "command", command: "node", args: ["${CLAUDE_PROJECT_DIR}/scripts/agent-hooks/dispatch.mjs"] }),
    );
  });

  it("gives the implementor role its own hook", () => {
    const frontmatter = readFileSync(path.join(ROOT, ".claude/agents/implementor.md"), "utf8").split("\n---")[0];
    expect(frontmatter).toContain(`name: ${IMPLEMENTOR_ROLE}`);
    expect(frontmatter).toMatch(/matcher: "Bash"/);
    expect(frontmatter).toContain('args: ["${CLAUDE_PROJECT_DIR}/scripts/agent-hooks/dispatch.mjs", "--role=implementor"]');
  });

  it("runs the same dispatcher under Codex", () => {
    const codex = JSON.parse(readFileSync(path.join(ROOT, ".codex/hooks.json"), "utf8"));
    for (const event of ["PreToolUse", "Stop"]) {
      expect(codex.hooks[event][0].hooks[0].command).toContain("scripts/agent-hooks/dispatch.mjs");
    }
    expect(codex.hooks.PreToolUse[0].matcher).toBe("^Bash$");
  });

  it("is not ignored, so it is committed with the repository", () => {
    // `git check-ignore` exits 1 when the path is NOT ignored.
    expect(spawnSync("git", ["check-ignore", "--no-index", "-q", ".claude/settings.json"], { cwd: ROOT }).status).toBe(1);
  }, 10_000);
});

describe("the dispatcher as a process", () => {
  const run = (input, args = [], script = DISPATCH) =>
    spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8", timeout: 20_000 });

  it("exits 2 with the reason on a broken rule and 0 silently otherwise", () => {
    const blocked = run(JSON.stringify(bash("git push --force")));
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toMatch(/^Blocked by agent rule "force-push"/);
    const allowed = run(JSON.stringify(bash("git push origin HEAD")));
    expect([allowed.status, allowed.stdout, allowed.stderr]).toEqual([0, "", ""]);
    expect(run(JSON.stringify(bash("git push origin HEAD")), ["--role=implementor"]).status).toBe(2);
  });

  it("fails open: bad input is a non-blocking error, never a block", () => {
    for (const input of ["not json", "", "null", "[]"]) {
      const result = run(input);
      expect(result.status).not.toBe(2);
      expect([0, 1]).toContain(result.status);
    }
    const garbage = run("not json");
    expect(garbage.status).toBe(1);
    expect(garbage.stderr).toContain("internal error, call allowed");
  });

  it("still enforces when reached through a symlinked checkout directory", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agent-hooks-link-"));
    try {
      // A linked DIRECTORY, so `argv[1]` is not the real path. A junction on
      // Windows, which needs no privilege; elsewhere the type is ignored.
      const linkedDir = path.join(dir, "agent-hooks");
      symlinkSync(path.dirname(DISPATCH), linkedDir, process.platform === "win32" ? "junction" : "dir");
      const link = path.join(linkedDir, path.basename(DISPATCH));
      expect(run(JSON.stringify(bash("npx x")), [], link).status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Skipped on Windows only: creating a FILE symlink there needs a privilege
  // most hosts lack (EPERM), and a junction cannot point at a file (#5407).
  it.skipIf(process.platform === "win32")("still enforces when reached through a symlinked file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agent-hooks-link-"));
    try {
      const link = path.join(dir, "dispatch.mjs");
      symlinkSync(DISPATCH, link);
      expect(run(JSON.stringify(bash("npx x")), [], link).status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the Stop reminder", () => {
  const stop = (extra = {}) => ({ hook_event_name: "Stop", session_id: "s1", cwd: "/x", stop_hook_active: false, ...extra });

  it("sends the lane back once per session and set of src/ files, then lets it stop", () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "agent-hooks-state-"));
    try {
      const listChanges = () => ["src/lib/a.ts"];
      const first = runHook(stop(), { listChanges, stateDir });
      expect(first.exitCode).toBe(0);
      const output = JSON.parse(first.stdout);
      expect(output.decision).toBe("block");
      expect(output.reason).toContain('AGENTS.md -> "Per-issue pipeline" -> "Before pushing"');
      expect(output.systemMessage).toBe(output.reason);
      // The loop guard: the continuation's own Stop, and any later Stop on the same files, is silent.
      expect(runHook(stop({ stop_hook_active: true }), { listChanges, stateDir })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(runHook(stop(), { listChanges, stateDir })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(runHook(stop(), { listChanges: () => ["src/lib/a.ts", "src/lib/b.ts"], stateDir }).stdout).not.toBe("");
      expect(runHook(stop({ session_id: "s2" }), { listChanges, stateDir }).stdout).not.toBe("");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("is silent with no src/ change, while continuing a stop hook, or when git fails", () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "agent-hooks-state-"));
    try {
      const quiet = { exitCode: 0, stdout: "", stderr: "" };
      expect(runHook(stop(), { listChanges: () => [], stateDir })).toEqual(quiet);
      expect(runHook(stop({ stop_hook_active: true }), { listChanges: () => ["src/a.ts"], stateDir })).toEqual(quiet);
      expect(runHook(stop(), { listChanges: () => { throw new Error("no git"); }, stateDir })).toEqual(quiet);
      // An unwritable state directory would re-send the lane on every turn, so it skips the reminder.
      const unwritable = path.join(stateDir, "file");
      writeFileSync(unwritable, "");
      expect(runHook(stop(), { listChanges: () => ["src/a.ts"], stateDir: path.join(unwritable, "sub") })).toEqual(quiet);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("names the AGENTS.md section it points at, so the pointer cannot dangle", () => {
    const agents = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
    expect(agents).toMatch(/^## Per-issue pipeline$/m);
    expect(agents).toContain("- **Before pushing:**");
    expect(PRE_PUSH_REMINDER).toContain('"Per-issue pipeline" -> "Before pushing"');
  });

  it("keeps its state per user", () => {
    expect(defaultStateDir()).toBe(path.join(tmpdir(), `agent-hooks-reminders-${userInfo().uid}`));
  });

  it("lists src/ changes against the merge base with origin/main, including untracked files", () => {
    const repo = mkdtempSync(path.join(tmpdir(), "agent-hooks-repo-"));
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.invalid");
      git("config", "user.name", "t");
      mkdirSync(path.join(repo, "src"));
      writeFileSync(path.join(repo, "src/kept.ts"), "1\n");
      writeFileSync(path.join(repo, "README.md"), "x\n");
      git("add", ".");
      git("commit", "-q", "-m", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      expect(changedSourceFiles(repo)).toEqual([]);
      writeFileSync(path.join(repo, "README.md"), "y\n");
      expect(changedSourceFiles(repo)).toEqual([]);
      writeFileSync(path.join(repo, "src/kept.ts"), "2\n");
      writeFileSync(path.join(repo, "src/new.ts"), "3\n");
      expect(changedSourceFiles(repo)).toEqual(["src/kept.ts", "src/new.ts"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 20_000);
});

it("names a decision or document for every rule", () => {
  for (const rule of BASH_RULES) {
    expect(rule.source, rule.id).toMatch(/^(?:#\d+|AGENTS\.md -> )/);
    expect(rule.reason.length, rule.id).toBeGreaterThan(20);
  }
});
