/**
 * The agent rules a machine can check, in one place (#4462).
 *
 * Each rule here is also stated in `AGENTS.md`, which binds every agent whether
 * or not a hook runs (Codex before `/hooks` trust, a session with hooks
 * disabled, a script that runs a command for you). Where they are installed,
 * these mechanisms enforce it:
 *
 * - `.claude/settings.json`: a PreToolUse hook on `Bash` and `Agent` that runs
 *   `dispatch.mjs`, which exits 2 with the rule's reason when a call breaks a
 *   rule, plus `permissions.deny` entries ({@link PERMISSION_DENY_RULES}) as a
 *   native backstop for the shapes a prefix pattern can express;
 * - `.claude/agents/implementor.md`: the same hook with `--role=implementor`,
 *   so an implementor subagent cannot `git push` or run `gh` (the settings hook
 *   also applies those rules when the input's `agent_type` is `implementor`,
 *   which covers `-p` and untrusted runs where frontmatter hooks are skipped);
 * - `.codex/hooks.json`: the same dispatcher for Codex's PreToolUse and Stop.
 *   The implementor rules apply there if Codex sends `agent_type` (its role
 *   file is named `implementor`); that is not verified against a live run.
 *
 * Everything the hook decides is in this module, so the dispatcher, the
 * settings file and the tests read one list (INV-SSOT).
 *
 * Limits: the hook is a speed bump against an agent's mistake, not a sandbox.
 * It reads the command text an agent sends and nothing that text runs later.
 * It does not see:
 * - `curl` or another HTTP client calling the API, or the merge queue's
 *   choice of method;
 * - what a `gh` alias or extension runs: the `gh-alias-or-extension` rule
 *   refuses the ones it can tell from gh's own commands, by name only;
 * - a script file, Makefile or package script whose body holds the command,
 *   `source` and `.` included;
 * - what a command prints or a file holds, when that is run as a script:
 *   `eval "$(…)"`, `sh -c "$(…)"` and `eval "$(< file)"` with nothing
 *   beside the substitution, which the `unreadable-shell-script` rule lets
 *   through because agent setup uses it (`eval "$(fnm env)"`), and a script
 *   `xargs` supplies (`… | xargs sh -c`). The command inside the `$(…)` is
 *   read;
 * - launchers it does not unwrap, such as `flock`, `find -exec`, `watch`,
 *   `su -c`, `trap '…' EXIT`, `echo … | bash`, `bash -s <<< '…'`, a
 *   here-document fed to a shell, and a shell or wrapper pnpm runs by name
 *   without `exec` (`pnpm bash -c '…'`);
 * - what `pnpm exec` runs past an option after `exec` that takes a value
 *   and is not one `PNPM_VALUED_OPTIONS` lists, or is one written inside a
 *   cluster (`pnpm exec --test-pattern x …`, `pnpm exec -rF web …`); before
 *   `exec` any option is read past;
 * - a shell `SHELLS` does not name (`rbash -c '…'`);
 * - `gh issue view` with a repository option between `issue` and `view`
 *   (`gh issue -R o/r view 5`);
 * - an unreadable program word (`$GH pr merge …`, `gh${IFS}pr…`,
 *   `env $OPTIONS gh …`), or an unreadable word that is a shell's `-c`
 *   (`bash $OPTIONS '…'`);
 * - shell text the splitter reads differently from Bash or env: a process
 *   substitution, which ends the command where it stands
 *   (`git push -o <(true) --force`); a `${ … }` or `$'…'` holding a parenthesis or quote inside `$(( … ))`;
 *   a substitution in single quotes in an array subscript
 *   (`a['$(…)']=1`), which Bash runs, or in a variable arithmetic
 *   evaluates; a `{name}` redirection
 *   whose name is an array element (`{a[1]}>file`); and another shell's
 *   options where they differ from Bash's (`zsh --emulate sh -c '…'`). A
 *   wrapper's options are the GNU and Linux ones: a BSD option that takes a
 *   value (`env -P`, `xargs -J`) is read as a switch;
 * - a command line so long that reading it outlasts the hook's timeout
 *   (hundreds of kilobytes of wrappers, one inside the next): a hook that
 *   times out refuses nothing;
 * - of the ways to rewrite a pushed branch: a git alias or configuration that
 *   forces (`-c remote.origin.push=+…`, `GIT_CONFIG_*`), git's plumbing
 *   (`git send-pack`, `git-push` run by its path), `gh repo sync --force`, or
 *   a ref deleted and created again.
 *
 * It does unwrap `bash -c`, `eval`, `pnpm exec` (with its shell mode,
 * `pnpm -c exec`), `function` and `coproc` bodies, and the wrappers
 * `shell-commands.mjs` names (`PLAIN_WRAPPERS` and `WRAPPER_VALUED_OPTIONS`,
 * with `env -S`). The rules in `AGENTS.md` bind
 * either way.
 *
 * Tradeoff: even `gh api repos/{owner}/{repo}/issues/$N/comments` is refused.
 * Quote endpoints with `?` (a glob), and write out the number and SHA instead
 * of `gh pr merge "$PR"` or `--match-head-commit "$(git rev-parse HEAD)"`.
 * A `git push` is written out too: `git push -u origin HEAD`, not
 * `git push origin "$BRANCH"`.
 */
import { REPOSITORY_SLUG } from "../lib/repository.mjs";
import { isUnreadable, isUnreadableScript, longOptionsNamed, MAX_DEPTH, pnpmSubcommand, simpleCommands, UNREAD } from "./shell-commands.mjs";

/** The `.claude/agents/` role whose push and GitHub access the hook removes. */
export const IMPLEMENTOR_ROLE = "implementor";

/** The effort an `Agent` call may never request; `xhigh` is the ceiling. */
export const FORBIDDEN_EFFORT = "max";

/**
 * Native `permissions.deny` entries for `.claude/settings.json`, which must
 * match this list exactly. Only shapes a prefix pattern expresses without
 * false positives belong here; flag order, short-flag clusters and refspecs are
 * the hook's job.
 */
export const PERMISSION_DENY_RULES = [
  `Agent(effort:${FORBIDDEN_EFFORT})`,
  "Bash(npx *)",
  "Bash(pnpx *)",
  "Bash(pnpm dlx *)",
  "Bash(prisma format *)",
  "Bash(pnpm exec prisma format *)",
  "Bash(git push --force *)",
  "Bash(git push --force-with-lease *)",
  "Bash(git push -f *)",
];

/**
 * git's global options that take the next word as their value. git reads these
 * names in full only. Checked against git 2.47, which no longer has
 * `--super-prefix`: it stays for an older git. `--shallow-file` is in no
 * manual page, but git reads it and its value all the same.
 */
const GIT_GLOBAL_VALUED = new Set([
  ...["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"],
  "--shallow-file",
]);

/** `[subcommand, args]` for a git command, past git's own global options. */
function gitSubcommand(words) {
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) i += GIT_GLOBAL_VALUED.has(words[i]) ? 2 : 1;
  return [words[i], words.slice(i + 1)];
}

/** The words after `gh`, past any leading flag (and the value `-R`/`--repo` takes). */
function ghArgs(words) {
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) i += words[i] === "-R" || words[i] === "--repo" ? 2 : 1;
  return words.slice(i);
}

/** A short-option cluster such as `-uf` or `-4f` (git's `-4` and `-6` are switches too) that holds `letter`. */
function shortCluster(word, letter) {
  return /^-[A-Za-z0-9]+$/.test(word) && word.includes(letter);
}

/**
 * The command pnpm runs on this command's behalf: `pnpm x`,
 * since pnpm runs an installed binary by name. `pnpm run <script>` yields
 * `run <script>`, which no rule matches: a script name says nothing about its
 * body.
 */
function launched(words) {
  if (words[0] !== "pnpm") return [];
  const [sub, rest] = pnpmSubcommand(words);
  if (sub === undefined || sub === "dlx") return [];
  return [[sub, ...rest]];
}

function isPrismaFormat(words) {
  if (words[0] !== "prisma") return false;
  return words.slice(1).find((word) => !word.startsWith("-")) === "format";
}

function isDownloadRunner(words) {
  const [program, first] = words;
  if (program === "npx" || program === "pnpx" || program === "bunx") return true;
  if (program === "pnpm") return pnpmSubcommand(words)[0] === "dlx";
  if (program === "yarn") return first === "dlx";
  if (program === "npm") {
    const sub = words.slice(1).find((word) => !word.startsWith("-"));
    return sub === "exec" || sub === "x";
  }
  return false;
}

function isGitPush(words) {
  return words[0] === "git" && gitSubcommand(words)[0] === "push";
}

/**
 * `[letter, value]` for each option in a short cluster such as `-iX PUT`, read
 * letter by letter as gh does. A letter in `valued` takes the rest of the word
 * (past one `=`), or `next()` (the next word) when it is the last letter, and
 * ends the cluster. Any other letter is a switch: its value is `null`, or the
 * text after `x=`, which also ends the cluster.
 */
function shortOptions(word, valued, next) {
  const options = [];
  for (let j = 1; j < word.length && /[A-Za-z]/.test(word[j]); j += 1) {
    const letter = word[j];
    if (valued.includes(letter)) {
      options.push([letter, j === word.length - 1 ? next() : word.slice(j + 1).replace(/^=/, "")]);
      break;
    }
    if (word[j + 1] === "=") {
      options.push([letter, word.slice(j + 2)]);
      break;
    }
    options.push([letter, null]);
  }
  return options;
}

/** `gh api` long options that take a value, as the next word or after `=`. */
const GH_API_VALUED = new Set(["--method", "--header", "--field", "--raw-field", "--input", "--jq", "--template", "--hostname", "--cache", "--preview"]);
/** The short ones; every other `gh api` short option is a switch. */
const GH_API_VALUED_SHORT = "XHfFqtp";
/** The field options whose value gh sends as a string, whatever it reads as: `-f force=false` sends `"false"`. */
const GH_API_RAW_FIELD_OPTIONS = new Set(["-f", "--raw-field"]);
/** Every field option: the raw ones, and the typed ones (`false` is the JSON boolean, `@file` loads a file). */
const GH_API_FIELD_OPTIONS = new Set([...GH_API_RAW_FIELD_OPTIONS, "-F", "--field"]);

/**
 * `{ endpoint, input, path, given }` for a `gh api` call, else `null`: the
 * first positional argument, whether `--input` supplies the request body, the
 * endpoint's path as {@link endpointParts} normalises it, and every
 * `[key, value]` the command gives: its `-f`/`-F`/`--field`/`--raw-field`
 * fields, then the endpoint's query string. A raw field's pair has a third
 * element, `true` ({@link GH_API_RAW_FIELD_OPTIONS}). Options are read as gh
 * reads them (a value after `=`, a short cluster through
 * {@link shortOptions}), so another option's value is never taken for the
 * endpoint or a field.
 */
function ghApiCall(words) {
  const args = ghArgs(words);
  if (args[0] !== "api") return null;
  let endpoint = null;
  let input = false;
  const fields = [];
  for (let i = 1; i < args.length; i += 1) {
    const option = (name, value) => {
      if (name === "--input") input = true;
      else if (GH_API_RAW_FIELD_OPTIONS.has(name)) fields.push([...fieldPair(value), true]);
      else if (GH_API_FIELD_OPTIONS.has(name)) fields.push(fieldPair(value));
    };
    const word = args[i];
    if (!word.startsWith("-") || word === "-") {
      if (endpoint === null) {
        endpoint = word;
        continue;
      }
    } else if (word.startsWith("--")) {
      const name = word.split("=", 1)[0];
      if (GH_API_VALUED.has(name)) option(name, name === word ? (args[(i += 1)] ?? "") : word.slice(name.length + 1));
    } else {
      for (const [letter, value] of shortOptions(word, GH_API_VALUED_SHORT, () => args[(i += 1)] ?? "")) option(`-${letter}`, value);
    }
  }
  const { path, parameters } = endpointParts(endpoint ?? "");
  return { endpoint: endpoint ?? "", input, path, given: [...fields, ...parameters] };
}

/** `[key, value]` for a `key=value` field; the value is empty without an `=`. */
function fieldPair(field) {
  const equals = field.indexOf("=");
  return equals === -1 ? [field, ""] : [field.slice(0, equals), field.slice(equals + 1)];
}

/** Text with each `%XX` escape replaced by the character it encodes. */
function percentDecoded(text) {
  return text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * `{ path, parameters }` for a `gh api` endpoint, as a server may read it: the
 * fragment dropped and percent-encoding decoded; the path with its case folded
 * and its empty, `.` and `..` segments resolved, so `Pulls/1/merge/` and
 * `pulls/1/files/../merg%65` both end `pulls/1/merge`; the query string, and
 * any `;` parameters on a path segment (`merge;merge_method=squash`), as
 * `[key, value]` pairs, split at `&` and `;`. This widens which calls a rule
 * guards; it never allows one (the other-repository allowance needs the exact
 * {@link MERGE_ENDPOINT}).
 */
function endpointParts(endpoint) {
  const [, rawPath, rawQuery = ""] = endpoint.match(/^([^?#]*)(?:\?([^#]*))?/s);
  const segments = [];
  const parameters = percentDecoded(rawQuery).split(/[&;]/).map(fieldPair);
  for (const piece of percentDecoded(rawPath).split("/")) {
    const [segment, ...segmentParameters] = piece.split(";");
    parameters.push(...segmentParameters.map(fieldPair));
    const name = segment.toLowerCase();
    if (name === "..") segments.pop();
    else if (name !== "" && name !== ".") segments.push(name);
  }
  return { path: segments.join("/"), parameters };
}

/**
 * A git-refs endpoint, as {@link ghApiCall} gives its path: `git/refs` (create
 * a ref) and everything under it (read, update or delete one). As for
 * {@link MERGE_PATH}, `refs` may be followed by text that cannot continue the
 * name: a format suffix, or a space a server might strip. This only decides
 * which calls the rule guards.
 */
const REFS_PATH = /(?:^|\/)git\/refs(?![a-z0-9_-])/;

/**
 * A `force` parameter, in a field or a query string, that is anything but a
 * readable `false`. Only two forms are one: the typed field `-F force=false`
 * (`--field`), which gh sends as the JSON boolean, and `force=false` in the
 * query string. Everything else that names `force` is refused, whatever its
 * value:
 * - another value (`true`, `1`, `TRUE`, an empty value, the `@file` a `-F`
 *   field loads);
 * - a raw field (`-f force=false`), which sends the string `"false"`;
 * - any other key holding the name, in any case. gh builds the body's keys
 *   from brackets, so `force[]=false` and `[force]=false` send a top-level
 *   `[false]`, and `x[force]=false` a nested `force`.
 */
function isForceNotFalse([key, value, raw = false]) {
  if (!key.toLowerCase().includes("force")) return false;
  return key !== "force" || raw || value !== "false";
}

/**
 * A `gh api` call on a git-refs endpoint that forces the update, or may: the
 * command itself must show that it does not. The method is not read, since
 * every ref call can be written with fields alone: a header can override the
 * method, and a server may take `POST` for `PATCH`.
 *
 * So is a `gh api graphql` call whose query names a mutation that moves a
 * branch ({@link GRAPHQL_BRANCH_UPDATE_MUTATION}), whatever its arguments: a
 * variable or an alias can carry `force: true` or `updateMethod: REBASE`,
 * and `git push` and `gh pr update-branch <n>` do the same work where the
 * hook can read it. A query that is not written out in the command is refused
 * already, by {@link isUnclearedGraphqlCall}.
 */
function isForcedRefUpdate(words) {
  const call = words[0] === "gh" ? ghApiCall(words) : null;
  if (call === null) return false;
  if (GRAPHQL_PATH.test(call.path)) return graphqlQueries(call).some((text) => GRAPHQL_BRANCH_UPDATE_MUTATION.test(text));
  if (!REFS_PATH.test(call.path)) return false;
  // A body from `--input`, or any word the shell fills in, may carry `"force": true`.
  return call.input || words.some(isUnreadable) || call.given.some(isForceNotFalse);
}

/**
 * A `gh pr update-branch` that rebases, or may: `--rebase` rewrites the pull
 * request's pushed branch. Without it gh merges the base branch in, which is
 * allowed.
 */
function isRebasingBranchUpdate(words) {
  if (words[0] !== "gh") return false;
  const pr = ghPrCommand(words);
  // A word the shell fills in may be `--rebase`.
  return pr?.sub === "update-branch" && (pr.rebase || words.some(isUnreadable));
}

/** The `git push` long options that force. git takes any unique prefix of one: `--force-w`, `--mirr`. */
const GIT_PUSH_FORCE_OPTIONS = ["--force", "--force-with-lease", "--mirror"];

function isForcePush(words) {
  if (isForcedRefUpdate(words) || isRebasingBranchUpdate(words)) return true;
  if (words[0] !== "git") return false;
  const [subcommand = "", args] = gitSubcommand(words);
  // A subcommand the shell fills in may be `push --force`.
  if (isUnreadable(subcommand)) return true;
  if (subcommand !== "push") return false;
  // Any other such word may be a force flag or a `+refspec`.
  if (words.some(isUnreadable)) return true;
  return args.some(
    (word) =>
      longOptionsNamed(word, GIT_PUSH_FORCE_OPTIONS).length > 0 ||
      (!word.startsWith("--") && shortCluster(word, "f")) ||
      (word.startsWith("+") && word.length > 1),
  );
}

/** `gh pr merge` options that take the next word as their value. */
const GH_PR_MERGE_VALUED = new Set(["-b", "--body", "-t", "--subject", "-F", "--body-file", "-A", "--author-email", "-R", "--repo", "--match-head-commit"]);
const GH_PR_MERGE_VALUED_SHORT = "btFAR";

const SEGMENT = "[A-Za-z0-9_.-]+";
/** `owner/repo`, `host/owner/repo` or `http(s)://host/owner/repo`, with optional `.git` suffixes and a trailing `/`. */
const REPOSITORY_NAME = new RegExp(`^(?:https?://${SEGMENT}/|${SEGMENT}/)?(${SEGMENT})/(${SEGMENT})/?$`, "i");
/** A pull request's URL: `http(s)://host/owner/repo/pull/<n>`, with anything after a `/`, `?` or `#`. */
const PULL_REQUEST_URL = new RegExp(`^https?://${SEGMENT}/(${SEGMENT})/(${SEGMENT})/pull/\\d+(?:[/?#].*)?$`, "i");
/** The REST endpoint that merges a pull request. */
const MERGE_ENDPOINT = new RegExp(`^/?repos/(${SEGMENT})/(${SEGMENT})/pulls/\\d+/merge$`);
const THIS_REPOSITORY = REPOSITORY_SLUG.toLowerCase();

/**
 * The lowercased `owner/repo` a word names, or `null` when it names none this
 * hook can read: a shell variable, an SSH remote, a segment ending in `.`
 * (so `.` and `..` too) once every trailing `.git` is stripped.
 */
function repositorySlug(word) {
  const match = word.match(REPOSITORY_NAME) ?? word.match(PULL_REQUEST_URL);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2].replace(/(\.git)+$/i, "");
  if ([owner, repo].some((segment) => segment === "" || segment.endsWith("."))) return null;
  return `${owner}/${repo}`.toLowerCase();
}

/**
 * A Bash call the shell runs exactly as the hook reads it: one `gh` command,
 * with no variable, substitution, escape, glob, brace, tilde, redirect,
 * operator, comment or wrapper (`xargs` appends words the hook never sees).
 * Quotes are safe here: with no `$`, backtick or backslash, quoting only
 * groups words.
 */
const PLAIN_GH_CALL = /^gh [A-Za-z0-9 _.\/:=,'"-]*$/;

/**
 * Whether a squash or rebase may go ahead because the command names only other
 * repositories. Only a plain `gh` call qualifies: the splitter reads shell
 * text as an approximation, so `-R "owner/Alp$(…)"`, `$U` or `-b <(true) -R …`
 * could name this repository while reading as another.
 */
function onlyOtherRepositories(targets, text) {
  if (!PLAIN_GH_CALL.test(text.trim())) return false;
  return targets.length > 0 && targets.every((slug) => slug !== null && slug !== THIS_REPOSITORY);
}

/**
 * `{ sub, squash, rebase, targets }` for `gh … pr <sub> …`, else `null`: the
 * word after `pr` (empty when there is none; it may be one the hook cannot
 * read), and whether `--squash`/`-s` and `--rebase`/`-r` are given as
 * anything but `false`. `gh pr merge` and `gh pr update-branch` are both read
 * here. Reads every word after `gh`, so a flag before `pr` or between `pr`
 * and its subcommand counts. `targets` holds one entry (a slug, or `null`
 * when unreadable) for each place a repository is named: `-R`, `--repo`,
 * `--repo=`, and a PR URL, which gh prefers to `-R`. The options that take a
 * value are `gh pr merge`'s; of those `update-branch` has only `-R`, and gh
 * refuses the rest there.
 */
function ghPrCommand(words) {
  const positionals = [];
  const targets = [];
  let squash = false;
  let rebase = false;
  let flagsEnded = false;
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (flagsEnded || !word.startsWith("-") || word === "-") {
      positionals.push(word);
      if (word.includes("://")) targets.push(repositorySlug(word));
    } else if (word === "--") {
      flagsEnded = true;
    } else if (word === "-R" || word === "--repo") {
      targets.push(repositorySlug(words[(i += 1)] ?? ""));
    } else if (word.startsWith("--repo=")) {
      targets.push(repositorySlug(word.slice("--repo=".length)));
    } else if (GH_PR_MERGE_VALUED.has(word)) {
      i += 1;
    } else if (word.startsWith("--")) {
      // gh takes no shortened option, so a prefix (`--reb`) only refuses a command gh would reject.
      const named = word.toLowerCase().endsWith("=false") ? [] : longOptionsNamed(word, ["--squash", "--rebase"]);
      if (named.includes("--squash")) squash = true;
      if (named.includes("--rebase")) rebase = true;
    } else {
      for (const [letter, value] of shortOptions(word, GH_PR_MERGE_VALUED_SHORT, () => words[(i += 1)] ?? "")) {
        if (letter === "R") targets.push(repositorySlug(value));
        else if (letter === "s" && value?.toLowerCase() !== "false") squash = true;
        else if (letter === "r" && value?.toLowerCase() !== "false") rebase = true;
      }
    }
  }
  if (positionals[0] !== "pr") return null;
  return { sub: positionals[1] ?? "", squash, rebase, targets };
}

/**
 * A `pulls/<n>/merge` endpoint, as {@link endpointParts} gives its path. `<n>`
 * may be anything, a shell variable such as `$N` included, and so may the rest
 * of the last segment after a character that cannot continue the name: a
 * format suffix (`merge.json`), or a space or control character a server might
 * strip. This only decides which calls the rule guards.
 */
const MERGE_PATH = /(?:^|\/)pulls\/[^/]+\/merge(?![a-z0-9_-])[^/]*$/;
/** The GraphQL endpoint, likewise: `graphql`, or a host's `api/graphql`, alone or in a full URL. */
const GRAPHQL_PATH = /^(?:https?:\/[^/]+\/)?(?:api\/)?graphql(?![a-z0-9_-])[^/]*$/;

/**
 * A `merge_method` parameter, in a field or a query string, that is anything
 * but `merge`: `squash` and `rebase`, and a value the hook cannot read, such as
 * the `@file` a `-F` field loads.
 */
function isOtherMergeMethod([key, value]) {
  return key.trim().toLowerCase().startsWith("merge_method") && value !== "merge";
}

/** What GraphQL skips between tokens: whitespace, commas, and `#` comments to the end of the line. */
const GRAPHQL_IGNORED = String.raw`(?:[\s,]|#[^\n\r]*(?=[\n\r]|$))*`;
const GRAPHQL_NAME_END = "(?![A-Za-z0-9_])";
/** Text that starts as a GraphQL document does, which a file reference, a shell variable or an empty word does not. */
const GRAPHQL_DOCUMENT = new RegExp(`^${GRAPHQL_IGNORED}(?:\\{|(?:query|mutation|subscription|fragment)${GRAPHQL_NAME_END})`);
/** The mutations that merge a pull request, now or when its checks pass. */
const GRAPHQL_MERGE_MUTATION = /mergePullRequest|enablePullRequestAutoMerge/i;
/**
 * In a query naming one of them, what stops the hook reading a merge commit:
 * a `mergeMethod:` that is not the literal `MERGE` (`SQUASH`, `REBASE`, a
 * variable), or an `input:` that is not a literal `{…}`, since a variable can
 * carry the method. GitHub's default for both mutations is `MERGE`.
 */
const GRAPHQL_OTHER_MERGE_METHOD = new RegExp(
  `mergeMethod${GRAPHQL_IGNORED}:(?!${GRAPHQL_IGNORED}MERGE${GRAPHQL_NAME_END})` +
    `|(?<![A-Za-z0-9_])input${GRAPHQL_IGNORED}:(?!${GRAPHQL_IGNORED}\\{)`,
  "i",
);

/**
 * The mutations that move a branch: `updateRef` and `updateRefs` can force
 * it, `updatePullRequestBranch` can rebase it. The `force-push` reason names
 * them from this list.
 */
const GRAPHQL_BRANCH_UPDATE_MUTATIONS = ["updateRef", "updateRefs", "updatePullRequestBranch"];
const GRAPHQL_BRANCH_UPDATE_MUTATION = new RegExp(GRAPHQL_BRANCH_UPDATE_MUTATIONS.join("|"), "i");

/** Each `query` a `gh api graphql` call gives, as a field or in the endpoint's query string ({@link ghApiCall}'s `given`). */
function graphqlQueries({ given }) {
  return given.filter(([key]) => key.trim().toLowerCase() === "query").map(([, text]) => text);
}

/**
 * A `gh api graphql` call the hook cannot clear: its query is not written out
 * in the command (`--input`, `-F query=@file`), or it merges a pull request
 * with a method that does not read as `MERGE`. A `query` in the endpoint's
 * query string is read like a `query` field ({@link ghApiCall}'s `given`).
 * GraphQL names a pull request by node ID, so there is no repository to read
 * and no other-repository allowance.
 */
function isUnclearedGraphqlCall(call) {
  if (call.input) return true;
  return graphqlQueries(call).some(
    (text) => !GRAPHQL_DOCUMENT.test(text) || (GRAPHQL_MERGE_MUTATION.test(text) && GRAPHQL_OTHER_MERGE_METHOD.test(text)),
  );
}

/**
 * A merge of a PR in this repository that is, or may be, a squash or rebase:
 * the method must read as a merge commit in the command itself. Another
 * repository's PR may squash, but only when the command names that repository
 * where the hook can read it; a command that names none, or one it cannot
 * read, is taken to target this repository.
 */
function isSquashOrRebaseMerge(words, text) {
  if (words[0] !== "gh") return false;
  const merge = ghPrCommand(words);
  // A word the shell fills in may carry `--squash`, or a later `-R`.
  if (merge && (merge.sub === "merge" || isUnreadable(merge.sub))) {
    return words.some(isUnreadable) || ((merge.squash || merge.rebase) && !onlyOtherRepositories(merge.targets, text));
  }
  const call = ghApiCall(words);
  if (call === null) return false;
  // An endpoint the hook cannot read may be this repository's merge endpoint.
  if (isUnreadable(call.endpoint)) return true;
  if (GRAPHQL_PATH.test(call.path)) return words.some(isUnreadable) || isUnclearedGraphqlCall(call);
  if (!MERGE_PATH.test(call.path)) return false;
  // Any word the shell fills in may carry a field or `--input`.
  if (words.some(isUnreadable)) return true;
  // With no method named, GitHub's default is a merge commit. A body from
  // `--input` could name any.
  if (!call.input && !call.given.some(isOtherMergeMethod)) return false;
  const match = call.endpoint.match(MERGE_ENDPOINT);
  return !onlyOtherRepositories([match ? repositorySlug(`${match[1]}/${match[2]}`) : null], text);
}

/**
 * gh 2.107.0: refresh from `gh --help` on upgrade, including help topics and
 * the default `co` alias for `pr checkout`, not user aliases or extensions.
 */
const GH_COMMANDS = new Set([
  ...["accessibility", "a11y", "agent-task", "alias", "api", "attestation", "auth", "browse", "cache", "codespace", "cs", "completion", "config"],
  ...["extension", "extensions", "ext", "gist", "gpg-key", "help", "issue", "label", "org", "pr", "preview", "project", "release", "repo"],
  ...["ruleset", "rs", "run", "search", "secret", "ssh-key", "status", "variable", "workflow", "version", "credits"],
  ...["co", "copilot", "discussion", "event", "licenses", "skill"],
  ...["actions", "environment", "exit-codes", "formatting", "mintty", "reference", "telemetry"],
]);
/** `gh alias` and `gh extension` subcommands that make a command the hook cannot read. */
const GH_DEFINES = { alias: new Set(["set", "import"]), extension: new Set(["install", "exec"]) };

/**
 * A `gh` call that defines or runs an alias or extension: `gh alias set`,
 * `gh alias import`, `gh extension install` or `exec` under any of its names,
 * a first word that is not one of gh's commands, or one the hook cannot read.
 */
function isGhAliasOrExtension(words) {
  if (words[0] !== "gh") return false;
  const [command, sub = ""] = ghArgs(words);
  if (command === undefined) return false;
  // A word the hook cannot read is never one of gh's commands.
  if (!GH_COMMANDS.has(command)) return true;
  const family = command === "alias" ? "alias" : ["extension", "extensions", "ext"].includes(command) ? "extension" : null;
  return family !== null && (isUnreadable(sub) || GH_DEFINES[family].has(sub));
}

function isGhIssueView(words) {
  if (words[0] !== "gh") return false;
  const args = ghArgs(words);
  if (args[0] !== "issue" || args[1] !== "view") return false;
  return !isGhIssueMetadataRead(args.slice(2));
}

/** Issue text a `--json` field list can name; anything else is metadata. */
const ISSUE_TEXT_FIELDS = new Set(["body", "comments"]);

/**
 * `gh issue view <n> --json state,labels` prints metadata and never the body,
 * so it cannot stand in for reading the thread (#4572). It counts as a metadata
 * read only with a `--json` field list naming no issue text, and without
 * `--comments` or `--web`.
 */
function isGhIssueMetadataRead(rest) {
  let fields = null;
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (word === "--comments" || word === "-c" || word === "--web" || word === "-w") return false;
    if (word === "--json") fields = rest[i + 1] ?? "";
    else if (word.startsWith("--json=")) fields = word.slice("--json=".length);
  }
  if (fields === null) return false;
  const names = fields.split(",").map((name) => name.trim()).filter(Boolean);
  return names.length > 0 && !names.some((name) => ISSUE_TEXT_FIELDS.has(name));
}

/**
 * Bash rules. `implementorOnly` rules apply only to the implementor role.
 * `test` gets one simple command's words and the whole Bash call's text.
 * `reason` is what the agent reads when it is blocked, so it says what to do
 * instead; `source` is where the rule was decided.
 */
export const BASH_RULES = [
  {
    id: "unreadable-shell-script",
    implementorOnly: false,
    test: isUnreadableScript,
    reason:
      "The hook cannot read a script the shell fills in: a shell variable, a `$(…)` or backtick beside other text, a `$'…'` escape, " +
      "`$\"…\"`, a glob, a brace or a leading `~` in what `eval`, a shell's `-c` (`bash -c`, `sh -c`) or `pnpm -c exec` is given, " +
      `nor a line whose substitutions, subshells and scripts sit more than ${MAX_DEPTH} deep inside one another. ` +
      "Write the command out directly, or single-quote the script and pass each value as an argument: " +
      "`bash -c 'ls \"$1\"' _ \"$DIR\"`.",
    source: "AGENTS.md -> Safety",
  },
  {
    id: "unreadable-env-split",
    implementorOnly: false,
    test: ([program, value]) => program === "env" && value === UNREAD,
    reason:
      "The hook cannot read a backslash, backtick, `;`, `&`, `|`, `<`, `>`, `#`, a parenthesis, a shell variable, `$(…)`, a `$'…'` escape " +
      "or white space other than a space, tab or newline " +
      `in the value of \`env -S\` or \`--split-string\`, nor one more than ${MAX_DEPTH} deep inside substitutions, subshells and scripts. ` +
      "Write the command out directly.",
    source: "AGENTS.md -> Safety",
  },
  {
    id: "prisma-format",
    implementorOnly: false,
    test: isPrismaFormat,
    reason: "`prisma format` rewrites the hand-edited schema. Edit `prisma/schema.prisma` by hand.",
    source: "AGENTS.md -> Safety (#1567)",
  },
  {
    id: "download-runner",
    implementorOnly: false,
    test: isDownloadRunner,
    reason:
      "`npx`, `pnpx`, `pnpm dlx` and `npm exec` can download and run an unreviewed package. " +
      "Run an installed tool with `pnpm exec <tool>`; the lane installs dependencies.",
    source: "AGENTS.md -> Safety",
  },
  {
    id: "force-push",
    implementorOnly: false,
    test: isForcePush,
    reason:
      "A pushed branch is never rewritten: no `--force`, `-f`, `--force-with-lease`, `--mirror`, " +
      "`+refspec` or forced ref update. Push a new commit, or merge rather than rebase. " +
      "The hook must be able to read that in the command. A `git push` is written out plainly: no shell variable, " +
      "`$(…)`, backtick, glob, brace, leading `~`, `$'…'` escape, `$\"…\"` or `xargs` in any word (push the checked-out branch with " +
      "`git push -u origin HEAD`, or write the branch name out; `cd` to a worktree first rather than `git -C \"$DIR\"`), and no shortened `--force…` or `--mirror`. " +
      "`gh api` on a `git/refs` endpoint is written out the same way, takes no `--input` " +
      "(give the body as fields: `-f sha=<sha>`, `-f ref=refs/heads/<name>`), " +
      "and no field or query-string parameter whose name holds `force`, except exactly `-F force=false` (or `--field force=false`) " +
      "or `?force=false` in the quoted endpoint: `-f` and `--raw-field` send the string, and a bracketed key such as `force[]` a list, not the boolean. " +
      "`gh pr update-branch <n>` merges the base branch in: it takes no `--rebase`, and the number or branch is written out. " +
      `\`gh api graphql\` names none of the mutations ${GRAPHQL_BRANCH_UPDATE_MUTATIONS.map((name) => `\`${name}\``).join(", ")}: use \`git push\` or \`gh pr update-branch <n>\`.`,
    source: "AGENTS.md -> Safety",
  },
  {
    id: "squash-or-rebase-merge",
    implementorOnly: false,
    test: isSquashOrRebaseMerge,
    reason:
      "A PR in this repository merges with a merge commit: `gh pr merge <n> --merge`, or `--auto --merge`. " +
      "The method must be readable in the command. `gh api` on `pulls/<n>/merge` takes no `--input`, " +
      "and no `merge_method` but `merge` as a field or in the query string. " +
      "A merge call, and any `gh api` endpoint, is written out plainly: no shell variable, `$(…)`, glob, brace, `$'…'` escape or `xargs` " +
      "in any word of `gh pr merge` (use `--body-file`), a `pulls/<n>/merge` call or `gh api graphql` (single-quote the query). " +
      "`gh api graphql` needs its query written out in the command (no `--input`, `query=@file` or shell variable holding it), " +
      "and a `mergePullRequest` or `enablePullRequestAutoMerge` in it needs a literal `input: {…}` whose `mergeMethod` is left out or `MERGE`. " +
      "A squash or rebase is allowed only for another repository named in the command: " +
      "`-R <owner>/<repo>`, a PR URL, or `repos/<owner>/<repo>/pulls/<n>/merge`, " +
      "in a Bash call that is that `gh` command alone, with only letters, digits, spaces, quotes and `_ . / : = , -`.",
    source: "AGENTS.md -> Safety",
  },
  {
    id: "gh-alias-or-extension",
    implementorOnly: false,
    test: isGhAliasOrExtension,
    reason:
      "The hook cannot see what an alias or extension runs, so it could hide a squash merge. " +
      "No `gh alias set`, `gh alias import`, `gh extension install` or `gh extension exec` (or `gh ext …`), " +
      "and no `gh <word>` that is not one of gh's own commands: write the full `gh` command out.",
    source: "AGENTS.md -> Safety",
  },
  {
    id: "gh-issue-view",
    implementorOnly: false,
    test: isGhIssueView,
    reason:
      "Use `pnpm run issue <n>`: it reads the whole thread, where decisions often sit; " +
      "`gh issue view` prints only the body (#2777). A metadata read such as `--json state,labels` is allowed.",
    source: "AGENTS.md -> Pre-authorisation and attributability",
  },
  {
    id: "implementor-push",
    implementorOnly: true,
    test: isGitPush,
    reason: "An implementor commits locally and never pushes; the orchestrator pushes.",
    source: "AGENTS.md -> Orchestration Model -> Implementors",
  },
  {
    id: "implementor-gh",
    implementorOnly: true,
    test: (words) => words[0] === "gh",
    reason: "An implementor never touches GitHub; report back and the orchestrator acts.",
    source: "AGENTS.md -> Orchestration Model -> Implementors",
  },
];

/** The message an agent sees when a rule blocks its call. */
export function blockMessage(rule) {
  return `Blocked by agent rule "${rule.id}" (${rule.source}): ${rule.reason}`;
}

/** Whether the hook input comes from (or the flag names) the implementor role. */
export function isImplementor(input, role) {
  if (role === IMPLEMENTOR_ROLE) return true;
  const agentType = typeof input?.agent_type === "string" ? input.agent_type : "";
  return agentType === IMPLEMENTOR_ROLE || agentType.endsWith(`:${IMPLEMENTOR_ROLE}`);
}

/** The command text of a Bash call; Codex may send an argument vector. */
function commandText(toolInput) {
  const command = toolInput?.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    return command.map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(" ");
  }
  return "";
}

/**
 * Decide a PreToolUse call. Returns the first rule it breaks, or null.
 * `role` is the dispatcher's `--role` flag, if any.
 */
export function findViolation(input, role = null) {
  const tool = input?.tool_name;
  if (tool === "Agent" || tool === "Task") {
    const effort = input?.tool_input?.effort;
    if (typeof effort === "string" && effort.trim().toLowerCase() === FORBIDDEN_EFFORT) {
      return {
        id: "effort-max",
        reason: `\`xhigh\` is the effort ceiling; launch the agent at \`xhigh\` or lower, never \`${FORBIDDEN_EFFORT}\`.`,
        source: "AGENTS.md -> Model selection",
      };
    }
    return null;
  }
  if (tool !== "Bash") return null;
  const implementor = isImplementor(input, role);
  const rules = BASH_RULES.filter((rule) => implementor || !rule.implementorOnly);
  const text = commandText(input?.tool_input);
  for (const words of simpleCommands(text)) {
    for (const candidate of [words, ...launched(words)]) {
      const rule = rules.find((entry) => entry.test(candidate, text));
      if (rule) return rule;
    }
  }
  return null;
}
