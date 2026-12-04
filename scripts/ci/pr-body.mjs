/**
 * Shared PR-body and changed-file plumbing for the pull-request gates in this
 * directory.
 *
 * Both gates run before `pnpm install --frozen-lockfile` in the `verify` job, so this module stays
 * dependency-free and uses only Node built-ins.
 *
 * Extracted from `check-pr-concurrency-declaration.mjs` when the changelog
 * fragment gate (#2452) needed exactly the same behaviour: read the CURRENT PR
 * body so an author who edits it after a failing run can go green on a plain
 * re-run, and fall back to the (possibly stale) event payload when the API is
 * unavailable.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { escapeRegex } from "./escape-regex.mjs";
import { isRegularFileEntry, parseTreeEntry } from "../lib/git-tree-entry.mjs";
import { prNotesPath } from "../lib/pr-notes.mjs";

/**
 * A PR body without the text no gate should read as an answer: HTML comments
 * (the template's own instructions mention `None`, `#<number>` and
 * `large-pr:`) and fenced code blocks (a body explaining a gate may quote its
 * heading or marker). An unclosed comment or fence runs to the end of the body,
 * as it does when GitHub renders it. Used by the plan-deviation and size gates
 * (#4463); the concurrency and changelog gates read the raw body.
 */
/** A fence line: 0–3 spaces, then a run of backticks or of tildes, then the rest of the line. */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Remove fenced blocks. The closing run may be longer than the opener, which
 * CommonMark allows; it must be the same character, and a shorter run does not
 * close. An unclosed fence runs to the end of the body, as GitHub renders it.
 */
function stripFences(text) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const kept = [];
  let open = null;
  for (const line of text.split(/\r?\n/)) {
    const fence = FENCE_LINE.exec(line);
    if (!open) {
      if (fence) open = { char: fence[1][0], length: fence[1].length };
      else kept.push(line);
      continue;
    }
    const closes =
      fence && fence[1][0] === open.char && fence[1].length >= open.length && fence[2].trim() === "";
    if (closes) open = null;
  }
  return kept.join(newline);
}

export function stripNonAnswerText(body) {
  // `-{2}`, not `--`: Semgrep reads a regex opening `<!--` as an HTML-like
  // comment and leaves the rest of the line unparsed (the coverage gate, #2842).
  return stripFences((body ?? "").replace(/<!-{2}[\s\S]*?(?:-{2}>|$)/g, ""));
}

/**
 * The text of a `## Heading` section, or null when the body has no line that
 * is exactly that heading. The heading must fill its own line (surrounding
 * horizontal whitespace allowed) — anchoring to a whole line is what stops a
 * mention of the heading inside prose or a code span from being taken for the
 * section. The section runs to the next line opening with `##` and whitespace
 * — the rule the concurrency gate has always used, kept byte-for-byte so its
 * verdicts did not move when the plan-deviation gate (#4463) began sharing it.
 * A caller that must not read comments or fences passes the body through
 * `stripNonAnswerText` first.
 */
export function sectionAfterHeading(body, heading) {
  const match = new RegExp(`^[^\\S\\r\\n]*${escapeRegex(heading)}[^\\S\\r\\n]*\\r?$`, "m").exec(body);
  if (!match) return null;
  const after = body.slice(match.index + match[0].length);
  const next = after.search(/\n##\s+/);
  return next >= 0 ? after.slice(0, next) : after;
}

/**
 * Body-source selection, factored pure so it can be unit tested without network
 * access. A successfully fetched live body (even an empty one, which fails
 * closed) wins; the event-payload body is used only when the fetch was
 * unavailable or failed (fetchedBody === null).
 */
export function selectPrBody({ fetchedBody, eventBody }) {
  if (typeof fetchedBody === "string") {
    return fetchedBody;
  }
  return typeof eventBody === "string" ? eventBody : "";
}

/** `sectionSource`'s answer when the PR description holds the section. */
export const SECTION_FROM_DESCRIPTION = "description";

/** `sectionSource`'s answer when neither the description nor the notes file holds it. */
export const SECTION_MISSING = "none";

/**
 * Which text a gate reads its section from (#5308, owner decision D2,
 * 29 Nov 2026): the PR description when it holds the section, else the pull
 * request's notes file (`readPrNotes`) when that does, else the description
 * again, so a section found nowhere fails exactly as it did before notes
 * existed.
 *
 * `find(text)` is the gate's own section finder and returns `null` for "no
 * such section". The description wins on PRESENCE, not validity: a description
 * whose section is wrong fails even beside a correct notes file, so the last
 * word stays with whoever edits the description on GitHub.
 *
 * `notes` is the notes file (`{ path, text }` or `null`), or a function
 * returning one. A function is called only when the description lacks the
 * section, so a description that answers never depends on the file being
 * readable: an unreadable file fails the gate only when the gate needed it.
 *
 * Returns `{ text, source }`. `source` is `SECTION_FROM_DESCRIPTION`, the
 * notes file's path, or `SECTION_MISSING`. The caller validates `text` with
 * the rule it applies to a description; this only chooses.
 */
export function sectionSource({ description, notes = null, find }) {
  const body = description ?? "";
  if (find(body) !== null) return { text: body, source: SECTION_FROM_DESCRIPTION };
  const file = typeof notes === "function" ? notes() : notes;
  if (file && find(file.text) !== null) return { text: file.text, source: file.path };
  return { text: body, source: SECTION_MISSING };
}

const isNotesSource = (source) =>
  typeof source === "string" && source !== SECTION_FROM_DESCRIPTION && source !== SECTION_MISSING;

/**
 * `message` as a gate prints it: unchanged for a section read from the
 * description or found nowhere, and naming the notes file when the section
 * came from there, so a log never credits the description with an answer it
 * does not hold.
 */
export function withSectionSource(message, source) {
  return isNotesSource(source) ? `${message} (section read from ${source})` : message;
}

/**
 * A `source` in words, for `pnpm run pr:check`'s result lines. A gate that
 * needed no section (a waived or exempt diff) reports no source at all.
 */
export function describeSectionSource(source) {
  if (source === SECTION_FROM_DESCRIPTION) return "from description";
  if (source === SECTION_MISSING) return "missing";
  return isNotesSource(source) ? `from ${source}` : "not required";
}

/**
 * The pull request's notes file, as `{ path, text }`, or `null` when there is
 * none to read (#5308).
 *
 * Three rules keep this from reading anything but the pull request's own
 * reviewed declaration:
 *
 *  - ONE PATH. Only `prNotesPath(branch)` is ever asked for, so a notes file
 *    written for another branch is not looked at.
 *  - THE HEAD COMMIT. The text comes from the git object at `head`, never the
 *    working tree: on a `pull_request` event the checkout is GitHub's merge
 *    commit, and a local tree can hold edits the pull request does not.
 *  - CHANGED BY THIS PULL REQUEST. Merged notes files stay on the base branch
 *    until the next release deletes them, so a later branch that reuses a name
 *    (or `a--b` after `a/b`) starts with an earlier pull request's file. A file
 *    identical to the one at the merge base is that earlier declaration, not
 *    this pull request's; it is not read, and `warn` is told why.
 *
 * `null` means "no notes", and the gate then judges the description alone:
 * no usable branch name, no `base` or `head` to read between, no file at the
 * path, or a file this pull request did not change. Everything else THROWS so
 * the gate fails closed: a symlink or other non-regular entry at the path, and
 * any git failure.
 */
export function readPrNotes({ branch, base, head, cwd, warn = console.warn } = {}) {
  const path = prNotesPath(branch);
  if (!path || !base || !head) return null;
  const git = (args) =>
    execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      ...(cwd ? { cwd } : {}),
    });
  // The tree entry at one commit (`parseTreeEntry`), or null. The
  // commit is peeled explicitly so a value that is not a commit is an error
  // rather than a different tree; `--` and `--literal-pathspecs` keep the path
  // a literal path.
  const entryAt = (commit) => {
    const listed = git(["--literal-pathspecs", "ls-tree", "-z", `${commit}^{commit}`, "--", path]);
    if (listed === "") return null;
    const entry = parseTreeEntry(listed);
    if (entry === null) throw new Error(`git ls-tree printed a malformed entry for ${commit}`);
    return entry;
  };
  try {
    const atHead = entryAt(head);
    if (atHead === null) return null;
    if (!isRegularFileEntry(atHead)) {
      throw new Error("it must be a regular file, not a symlink, directory or submodule");
    }
    const atBase = entryAt(git(["merge-base", base, head]).trim());
    if (atBase?.oid === atHead.oid) {
      warn(
        `${path} is unchanged from the base branch, so it is an earlier pull request's notes and was not read. ` +
          "Rewrite it in this pull request to have it count.",
      );
      return null;
    }
    return { path, text: git(["cat-file", "blob", atHead.oid]) };
  } catch (error) {
    throw new Error(`PR notes file ${path} could not be read at ${head}: ${error.message}`);
  }
}

/**
 * The pull request body as the workflow's event payload carried it, for
 * `selectPrBody`'s `eventBody` fallback (#4053).
 *
 * `PR_BODY_FILE` names a file holding the body; `ci.yml` writes it from
 * `$GITHUB_EVENT_PATH` and points the gates at it. The body used to arrive as
 * `PR_BODY: ${{ github.event.pull_request.body }}`, an environment variable, and
 * Linux caps any one environment string at 128 KiB (`MAX_ARG_STRLEN`): a longer
 * description meant the runner could not start the step's shell at all
 * ("Argument list too long"), and `verify` went red with no finding to read.
 * `PR_BODY` stays as the fallback for a caller with a small body and no file
 * (the unit tests, a local run).
 *
 * A named file that cannot be read THROWS rather than falling back to an empty
 * body: the gates fail closed on an empty body anyway, but the message here
 * names the real fault.
 */
export function readEventPrBody(env = process.env) {
  const file = env.PR_BODY_FILE;
  if (file) {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      throw new Error(`PR_BODY_FILE ${file} could not be read: ${error.message}`);
    }
  }
  return env.PR_BODY;
}

/**
 * Fetch the CURRENT PR body from the GitHub API so that an author who edits the
 * body after a failing run can re-run the job and go green. The workflow uses
 * the default `pull_request` event types (no `edited`), so the event payload
 * body can be stale; re-running replays that stale payload. Returns null on any
 * missing input or failure so the caller falls back to the event body (which
 * preserves today's behavior and still fails closed on a missing/empty body).
 *
 * `label` prefixes the warning lines so the log names the gate that is talking.
 */
export async function fetchLivePrBody(label) {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  if (!token || !repo || !prNumber) {
    return null;
  }
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "alpineclub-pr-gate",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) {
      console.warn(
        `${label}: could not fetch live PR body (HTTP ${response.status}); falling back to event payload body.`,
      );
      return null;
    }
    const data = await response.json();
    // GitHub sends `body: null` for an empty PR body; normalize to "" so an
    // empty live body fails closed rather than falling back to the event payload.
    return typeof data.body === "string" ? data.body : "";
  } catch (error) {
    console.warn(
      `${label}: live PR body fetch failed (${error.message}); falling back to event payload body.`,
    );
    return null;
  }
}

/**
 * Run `git diff` over a PR's range and return the raw changed-file listing.
 *
 * `-c core.quotePath=false` is LOAD-BEARING, not tidiness. With git's default
 * `quotePath=true` any path containing a non-ASCII byte is emitted C-quoted —
 * `src/lib/café.ts` arrives as `"src/lib/caf\303\251.ts"`, complete with the
 * leading double quote. Every path pattern in these gates is anchored (`^src/`,
 * `^prisma/`, `^changelog\.d/`), so a quoted path matches NOTHING: the
 * concurrency gate stops seeing a sensitive file and accepts a bare `N/A`, and
 * the changelog gate stops seeing a code change and waves the PR through. Both
 * fail OPEN, silently, on exactly the kind of file whose name nobody inspects.
 * With the flag the bytes are emitted verbatim and the patterns match again.
 *
 * `--name-status` is the ONLY shape offered, and that is deliberate. It used to
 * be opt-in, with `--name-only` as the default, and `--name-only` prints only
 * the DESTINATION of a detected rename: a PR that moves
 * `src/lib/payment-settlement.ts` to `src/lib/ledger.ts` and edits the lock
 * order on the way arrives as one non-sensitive path, so the concurrency gate
 * stops asking for a declaration on money code. `parseNameStatus` expands `R`
 * back into the delete + add pair it is, which puts BOTH endpoints back in front
 * of the sensitive-path test. Status is also what lets the changelog gate tell
 * an added fragment from the ones a release compile deletes. Every caller runs
 * the output through `parseNameStatus`.
 */
export function gitDiffChangedFiles(base, head, { cwd } = {}) {
  return execFileSync(
    "git",
    ["-c", "core.quotePath=false", "diff", "--name-status", `${base}...${head}`],
    { encoding: "utf8", ...(cwd ? { cwd } : {}) },
  );
}

/**
 * Parse `git diff --name-status` output into `[{ status, path }]` records with
 * single-letter statuses (A/M/D/T/...).
 *
 * Status matters to the changelog gate: a PR that *deletes* fragments (the
 * release compile) must not be credited with adding one. A rename is expanded
 * into the delete + add pair it actually is, so a file moved out of `src/`
 * still counts as a source change.
 */
export function parseNameStatus(stdout) {
  const records = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.split("\t");
    const status = fields[0]?.[0] ?? "";
    if (!status) continue;
    if ((status === "R" || status === "C") && fields.length >= 3) {
      if (status === "R") {
        records.push({ status: "D", path: fields[1] });
      }
      records.push({ status: "A", path: fields[2] });
      continue;
    }
    if (fields[1]) {
      records.push({ status, path: fields[1] });
    }
  }
  return records;
}
