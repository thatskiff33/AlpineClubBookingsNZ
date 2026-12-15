#!/usr/bin/env node
/**
 * Failure injection for the server/client boundary (`INV-OPS-013`, #2850).
 *
 * ## What this proves, and why a source scan could not
 *
 * `src/lib/__tests__/client-server-boundary-census.test.ts` walks the import
 * graph with a regular expression and reports any `"use client"` module that
 * reaches server-only code. It is cheap, it runs in the required `verify`
 * check, and it is our own code — which is the whole problem. A source walk and
 * a bundler can disagree, and when they do the source walk is the one that says
 * everything is fine. #2850 asked for the gap to be closed by the bundler
 * itself: plant a client component that transitively reaches a protected server
 * root, run the REAL production build, and require it to refuse — for the
 * boundary reason, not for something incidental.
 *
 * That distinction is not academic here. Dragging `@/lib/auth` into the browser
 * layer also drags Prisma's `pg` driver, which fails to resolve `node:util` and
 * friends, so the seeded build reports dozens of errors, of which most are
 * collateral. A check that only asserted "the build failed" would still pass
 * with Next's server-only rule switched off entirely. So this asserts the
 * SPECIFIC error: Next's server-only message, attributed to EACH protected root
 * itself and pointing at that root's own `import "server-only"` line, with an
 * import trace in the browser layer that names the planted fixture. Remove
 * `import "server-only"` from `src/lib/auth.ts` and the build still fails, on
 * `pg` and on `next/headers` inside `auth.ts` itself — but the server-only
 * block headed at `auth.ts` disappears and this fails.
 *
 * Two roots are planted, not one, and that is the whole point of #2850's second
 * half. `@/lib/prisma` is the module everybody assumes is protected, and until
 * the operator CLIs moved to `--conditions=react-server` it was the one module
 * that could not carry the marker at all. A gate proving only `@/lib/auth`
 * proves the mechanism works while leaving the database client to the source
 * censuses, which is exactly the gap this was asked to close.
 *
 * ## The other half of the proof
 *
 * A gate that always goes red is as useless as one that never does. The clean
 * direction is proved by the `verify` job's own `Build` step, which runs before
 * this one and must be green for the run to reach here at all. That is also why
 * this step runs LAST: it clobbers `.next`, and the two prerender checks that
 * read `.next` have finished by then. Running immediately after a successful
 * build is also what makes it cheap — Turbopack's cache is warm and
 * `--debug-build-paths` narrows the build to the planted route, which measured
 * 3.4s locally against 101s for a cold full build.
 *
 * ## Running it yourself, exactly as CI does
 *
 *   pnpm run build && node scripts/ci/server-only-boundary-selftest.mjs
 *
 * The fixture is written at start and deleted at exit. It is deliberately NOT
 * in `.gitignore`: if a run is killed mid-flight the leftover shows up in
 * `git status`, and the boundary census fails on it too, so it cannot sit there
 * unnoticed.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "../lib/is-main-module.mjs";

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/**
 * The planted route. A real segment, not an underscore-prefixed one: the App
 * Router treats `_name` as a PRIVATE folder and excludes it from routing
 * entirely, so a fixture named that way is never compiled and the build passes
 * — which is exactly the silent green this file exists to prevent. Measured the
 * hard way while writing it.
 */
export const FIXTURE_SEGMENT = "server-only-boundary-selftest";
export const FIXTURE_DIR = path.join("src", "app", FIXTURE_SEGMENT);
export const FIXTURE_PAGE = `./${FIXTURE_DIR.split(path.sep).join("/")}/page.tsx`;
export const FIXTURE_BRIDGE = `./${FIXTURE_DIR.split(path.sep).join("/")}/bridge.ts`;

/**
 * The protected roots the fixture reaches, and BOTH must be reported. Each
 * carries `import "server-only"`; reaching `@/lib/auth` from the browser would
 * ship NextAuth's configuration and `bcrypt` to every visitor, and reaching
 * `@/lib/prisma` would ship the database client and its connection string.
 *
 * `@/lib/prisma` was deliberately absent until #2850's second half, and why is
 * worth keeping: it could not carry the marker while operator CLIs reached it
 * under plain Node, where `server-only` throws at import. They now run with
 * `--conditions=react-server`, under which it resolves to an empty module, so
 * the marker went on. `cli-server-only-reach-census.test.ts` (CT-5, #2869)
 * keeps the CLI half of that bargain.
 */
export const PROTECTED_ROOTS = ["./src/lib/auth.ts", "./src/lib/prisma.ts"];

/**
 * The statement, exactly. Every marked module carries this line and nothing
 * looser: eighteen files under `src/` NAME `import "server-only"` inside a
 * docblock explaining the boundary WITHOUT carrying it, so a substring search
 * would count a paragraph about the marker as the marker itself. That count
 * moves whenever somebody writes such a paragraph and nothing asserts it — the
 * anchored match below is the guarantee, not the number.
 */
export const MARKER_STATEMENT = 'import "server-only";';

/**
 * The nine `INV-OPS-013` ROOTS that carry `MARKER_STATEMENT` — the modules a
 * browser bundle must never reach, which is a longer list than the two the
 * fixture plants. NOT every file carrying the marker: 141 files under `src/`
 * do as of #3204, and they are covered because they sit behind these.
 *
 * `PROTECTED_ROOTS` above is what this gate can prove with a build: the fixture
 * imports those two, so those two are the ones Turbopack is made to complain
 * about. That left the other roots pinned by nothing — a reviewer deleted
 * `import "server-only"` from `@/lib/audit`, `@/lib/email`, `@/lib/stripe` and
 * `@/lib/xero` and every boundary suite stayed green, which is the same
 * silent-green shape this whole file exists to prevent.
 *
 * So the list lives here, beside the two the build plants, and
 * `src/lib/__tests__/client-server-boundary-census.test.ts` asserts every entry
 * still carries the statement. Keeping both lists in one file is what stops
 * them drifting: the unit test beside this one requires `PROTECTED_ROOTS` to be
 * a SUBSET of this list, so a root cannot be planted by the build proof and
 * absent from the census at the same time.
 *
 * WHY THE THREE ENVIRONMENT READERS ADDED BY #3204 ARE NOT ALSO PLANTED, which
 * is the question this list invites. What a planted root proves is that NEXT'S
 * RULE IS ON AND DISCRIMINATING — a property of the toolchain, not of any one
 * module, and `@/lib/prisma` was chosen as the second precisely because it was
 * the hard case. Planting seven more would re-prove the same property seven
 * times while widening the surface on which a Turbopack wording or trace-format
 * change reds the REQUIRED `verify` check with nothing actually broken. What
 * planting does buy for a root — noticing that its marker is gone — is bought
 * here instead by the retention assertion, which is mutation-proven and costs
 * no build. So: two planted, ten retained — `club-format-env.ts` (#3563) is
 * the tenth, added on the same reasoning as the three environment readers
 * before it.
 *
 * Adding a root here is the whole cost of marking a new module. Removing one is
 * a deliberate act that has to be argued for in review, because the module it
 * names stops being refused by the production build the moment it happens.
 */
export const MARKED_ROOTS = [
  "./src/lib/audit.ts",
  "./src/lib/auth.ts",
  "./src/lib/club-format-env.ts",
  "./src/lib/club-time-zone-env.ts",
  "./src/lib/email.ts",
  "./src/lib/environment-role-declaration.ts",
  "./src/lib/environment-role.ts",
  "./src/lib/prisma.ts",
  "./src/lib/stripe.ts",
  "./src/lib/xero-api-client.ts",
];

/**
 * Next's own wording: the first sentence of the error, exactly as 16.5.0 prints
 * it. Quoted rather than matched loosely so a version bump that reworded or
 * dropped the rule fails here instead of passing on a fuzzy match, which is
 * what happened at 16.5.0 (#5804). Up to 16.4.6 the sentence ended straight
 * after `"server-only".` and went on about the Pages Router; 16.5.0 builds it
 * from the module's name, so `"next/headers"` gets the same sentence and only
 * the quoted name tells the two apart. That is why the name stays inside the
 * pinned text rather than being matched on its own.
 *
 * 16.5.0 also reports each marker a second time, as `'server-only' cannot be
 * imported from a Client Component module`. One message is enough, and this
 * one is the sentence the version before also began with.
 */
export const BOUNDARY_MESSAGE =
  'You\'re importing a module that depends on "server-only" into a React Client Component module.';

/**
 * The title a block must carry to count: the sentence behind the label Next
 * prints for an error. A warning or an info line with the same sentence is not
 * a refusal.
 */
const BOUNDARY_TITLE = `Error: ${BOUNDARY_MESSAGE}`;

/** The browser layer's label in a Turbopack import trace. */
export const BROWSER_LAYER = "[Client Component Browser]";

/**
 * What this prints when the proof held, and the string the `verify` job greps
 * for. Exported so the two cannot drift: the CI step exists because an exit
 * code alone was not evidence that anything ran, and a grep for a sentence this
 * file no longer prints would put that hole straight back.
 */
export const SUCCESS_PREFIX =
  "ok: the production build refused a client component reaching";

/** Turbopack colours its output; the parsing below wants the plain text. */
export function stripAnsi(text) {
  // `\u001B`, spelled as an escape rather than written as a literal ESC
  // byte: a raw control character in a tracked file fails
  // `pnpm run docs:indexcheck` (#3072) and is invisible in review.
  return text.replace(/\u001B\[[0-9;]*m/g, "");
}

/**
 * The one heading that can attribute a diagnostic to a file:
 * `./path/to/file.ts:LINE:COL`, alone on its line at column zero.
 */
const ATTRIBUTABLE_HEADING = /^(\.\/[^\s:]+):(\d+):(\d+)$/;

/** A path placed at a `:LINE:COL`, however far it is indented. */
const INDENTED_PLACED_PATH = /^\s+\.\/.*:\d+:\d+\s*$/;

/**
 * A diagnostic's title: its severity and message, at column zero on the line
 * directly under its heading. The three labels are the ones Next's printer
 * writes (`formatIssue` in `next/dist/shared/lib/turbopack/utils.js`), and it
 * prints warnings in the same shape as errors, ahead of them.
 */
const TITLE_LINE = /^(?:Error|Warning|Info):/;

/**
 * Could this line be the heading of a diagnostic, whether or not
 * `ATTRIBUTABLE_HEADING` accepts it?
 *
 * - Whatever sits directly above a title line. Next's printer puts a title
 *   straight under every heading, so this is the rule that does not depend on
 *   what the heading looks like. Next 16.5.0 really prints a heading the
 *   pattern rejects: the fixture page's "Code generation for chunk item
 *   errored" is headed by the bare path, with no `:LINE:COL`.
 * - Any column-zero line starting `./`, titled or not. The printer writes one
 *   with no title: an "additional source" inside a diagnostic is a path, with
 *   or without a position, and a code frame under it.
 * - An indented path placed at a `:LINE:COL`. This one is defensive: nothing
 *   in 16.5.0's `formatIssue` writes such a line. It places a path only at
 *   column zero, and an import-trace entry, which is an indented path too,
 *   never carries a position.
 *
 * The last two end a block on a line that may still belong to the diagnostic
 * above: the import traces of one that has an additional source are printed
 * after it, and are credited to nobody. That is the safe side to be wrong on.
 * The gate then fails for want of a trace rather than passing on a borrowed
 * one, and the server-only errors in the 16.5.0 report have no additional
 * source.
 *
 * A diagnostic's own description can do the same, since Next prints it at
 * column zero between the code frame and the traces: a description line
 * starting `./`, or one sitting directly above a line starting `Error:`, ends
 * the block before its traces. If this gate ever reports a root as "not
 * attributable" while the build output shows its trace, look there first. The
 * server-only errors' description is the one line `Ecmascript file had an
 * error`.
 */
function couldHeadADiagnostic(line, nextLine) {
  return (
    (nextLine !== undefined && TITLE_LINE.test(nextLine)) ||
    line.startsWith("./") ||
    INDENTED_PLACED_PATH.test(line)
  );
}

/**
 * Split Turbopack's report into the diagnostics it attributes to a file. Each
 * block is the lines under one `ATTRIBUTABLE_HEADING`: `file` and `line` come
 * from the heading, and `lines[0]` is where the diagnostic's title sits.
 *
 * A block ends at the first line that could head ANOTHER diagnostic, not only
 * at the next heading the pattern accepts. Until that was so, a diagnostic
 * whose heading the pattern rejected was read as more of the block above it.
 * The gate credits a root with what its blocks contain, so a root that had
 * lost its marker could in principle have borrowed the server-only message and
 * a matching code frame from the error printed after one of its remaining
 * blocks. Nothing known printed that, but the parser no longer allows it: a
 * line that could head a diagnostic ends the block, and everything from there
 * to the next heading the pattern accepts is attributed to nobody.
 *
 * That is not every stray line. Text with neither a path-shaped heading nor a
 * title gives the parser nothing to end on, and it stays in the block above.
 * What keeps such text from counting is where each check reads:
 * `carriesBoundaryMessage` reads the title line only, `pointsAtMarker` only
 * the code frame printed with the title, and `importTraces` only the
 * block's own import traces.
 */
export function splitErrorBlocks(output) {
  const lines = stripAnsi(output).split(/\r?\n/);
  const blocks = [];
  // The block being read, or null while skipping a diagnostic that no file
  // can be credited with.
  let current = null;
  for (const [index, line] of lines.entries()) {
    if (!couldHeadADiagnostic(line, lines[index + 1])) {
      current?.lines.push(line);
      continue;
    }
    const heading = ATTRIBUTABLE_HEADING.exec(line);
    current = heading
      ? { file: heading[1], line: Number(heading[2]), lines: [] }
      : null;
    if (current) blocks.push(current);
  }
  return blocks;
}

/**
 * Is the block Next's server-only boundary error? Read from the title alone,
 * and with its `Error:` label: the title is the one line that is certainly
 * about the heading's own file and line, so a sentence quoted further down a
 * block can never count as the reason that block was reported.
 */
export function carriesBoundaryMessage(block) {
  return block.lines[0]?.startsWith(BOUNDARY_TITLE) ?? false;
}

/**
 * Does the block's code frame point at the marker statement itself, on the
 * line its heading names? Turbopack marks the offending line of the frame
 * with a leading `>`, as `> 11 | import "server-only";`.
 *
 * This is what ties the error to THIS root's own marker rather than to
 * something it imports. The heading alone cannot: were Next ever to report the
 * boundary at the importing statement instead of the marker, a root whose
 * marker had been removed would still be named in a block carrying the
 * message, through the marked modules it imports, and the gate would go green
 * on exactly the regression it exists to catch.
 *
 * Only the frame printed with the title counts: the one above the block's
 * first empty line, which is where Next's printer ends it. `splitErrorBlocks`
 * ends a block at every heading it can recognise, but text with neither a
 * path-shaped heading nor a title gives it nothing to recognise, and those
 * lines stay in the block above. A frame down there is not evidence about
 * this block's own file and line.
 *
 * Empty means empty. The printer indents every line of a title after its
 * first, so an empty line inside a title arrives as four spaces and the frame
 * is still below it.
 */
export function pointsAtMarker(block) {
  const firstBlank = block.lines.indexOf("");
  const titleParagraph =
    firstBlank === -1 ? block.lines : block.lines.slice(0, firstBlank);
  return titleParagraph.some((line) => {
    const frame = /^>\s*(\d+)\s*\|\s?(.*)$/.exec(line);
    return (
      frame !== null &&
      Number(frame[1]) === block.line &&
      frame[2].trim() === MARKER_STATEMENT
    );
  });
}

/** The line Next's printer opens a diagnostic's import traces with. */
const IMPORT_TRACE_HEADING = /^Import traces?:$/;

/**
 * The block's own import traces, each a list of its lines trimmed: what Next's
 * printer writes under the block's first `Import trace:` or `Import traces:`
 * line. It writes that line once per diagnostic, at column zero, then every
 * label and entry indented, with one empty line after each trace. So one empty
 * line ends a trace, and the lines after it are the next trace.
 *
 * So the section ends at the first line back at column zero (the
 * documentation link of a `Module not found` error, or a second `Import
 * traces:` line) and at a second empty line in a row. Trace-shaped lines
 * further down the block are not this diagnostic's traces. They are text the
 * parser found no heading for, and a browser-layer entry there says nothing
 * about how THIS error was reached: a root Next reported through the SSR
 * layer alone must not borrow one. A block with no such line has no traces,
 * so a boundary error printed without one fails the gate as unattributed.
 */
function importTraces(block) {
  const heading = block.lines.findIndex((line) =>
    IMPORT_TRACE_HEADING.test(line),
  );
  if (heading === -1) return [];
  const traces = [];
  let current = [];
  let previous;
  for (const line of block.lines.slice(heading + 1)) {
    const backAtColumnZero = line !== "" && !/^\s/.test(line);
    if (backAtColumnZero || (line === "" && previous === "")) break;
    if (line === "") {
      if (current.length > 0) traces.push(current);
      current = [];
    } else {
      current.push(line.trim());
    }
    previous = line;
  }
  if (current.length > 0) traces.push(current);
  return traces;
}

/**
 * Everything that must be true for the seeded build to count as proof. Returns
 * the list of problems, so a failure names all of them at once rather than
 * making the reader re-run for each.
 */
export function problemsWithSeededBuild({ exitCode, output }) {
  const problems = [];
  if (exitCode === 0) {
    problems.push(
      "the production build SUCCEEDED with a client component reaching " +
        `${PROTECTED_ROOTS.join(" and ")}. Next's server-only boundary is not ` +
        "being enforced.",
    );
  }

  const blocks = splitErrorBlocks(output);
  // Every root, not the first one that passes: the point of planting two is
  // that a marker coming off EITHER of them fails this gate.
  for (const root of PROTECTED_ROOTS) {
    const rootBlocks = blocks.filter((block) => block.file === root);
    if (rootBlocks.length === 0) {
      problems.push(
        `no Turbopack error was attributed to ${root}. The build may have ` +
          "failed for an unrelated reason, which is not proof of anything.",
      );
      continue;
    }

    const withMessage = rootBlocks.filter(carriesBoundaryMessage);
    if (withMessage.length === 0) {
      problems.push(
        `${root} was reported, but not with the server-only boundary message. ` +
          `Expected an error whose title begins: ${BOUNDARY_TITLE}`,
      );
      continue;
    }

    const atMarker = withMessage.filter(pointsAtMarker);
    if (atMarker.length === 0) {
      problems.push(
        `${root} was reported with the server-only boundary message, but not ` +
          `at its own \`${MARKER_STATEMENT}\` line, so the error does not show ` +
          "that this root still carries the marker.",
      );
      continue;
    }

    // Root and fixture page in ONE trace: two traces that each name one of
    // them do not show the fixture reaching this root.
    const attributed = atMarker.some((block) =>
      importTraces(block).some(
        (trace) =>
          trace.includes(`${root} ${BROWSER_LAYER}`) &&
          trace.includes(`${FIXTURE_PAGE} ${BROWSER_LAYER}`),
      ),
    );
    if (!attributed) {
      problems.push(
        "the server-only error carries no browser-layer import trace running " +
          `from ${root} back to ${FIXTURE_PAGE}, so the failure is not ` +
          "attributable to the planted violation.",
      );
    }
  }

  return problems;
}

const BRIDGE_SOURCE = `// Planted by scripts/ci/server-only-boundary-selftest.mjs. Delete it.
//
// No "use client" of its own: the transitive shape is the point. The page below
// is the client module, this is an ordinary module it imports, and the server
// root is one hop further on — which is exactly the chain a single-file lint
// rule cannot see.
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const seededBoundaryProbe = \`\${typeof auth}\${typeof prisma}\`;
`;

const PAGE_SOURCE = `// Planted by scripts/ci/server-only-boundary-selftest.mjs. Delete it.
"use client";

import { seededBoundaryProbe } from "./bridge";

export default function SeededServerOnlyBoundaryViolation() {
  return <div>{seededBoundaryProbe}</div>;
}
`;

function plantFixture(root) {
  const directory = path.join(root, FIXTURE_DIR);
  if (existsSync(directory)) {
    throw new Error(
      `${FIXTURE_DIR} already exists. A previous run was interrupted; delete ` +
        "it and try again rather than building against a fixture nobody wrote.",
    );
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "bridge.ts"), BRIDGE_SOURCE, "utf8");
  writeFileSync(path.join(directory, "page.tsx"), PAGE_SOURCE, "utf8");
  return directory;
}

function runSeededBuild(root) {
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, "node_modules", "next", "dist", "bin", "next"),
      "build",
      "--debug-build-paths",
      `app/${FIXTURE_SEGMENT}/page.tsx`,
    ],
    { cwd: root, encoding: "utf8", env: process.env, maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  return {
    exitCode: result.status ?? 1,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

function main() {
  const directory = plantFixture(REPO_ROOT);
  let build;
  try {
    build = runSeededBuild(REPO_ROOT);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  const problems = problemsWithSeededBuild(build);
  if (problems.length === 0) {
    console.log(
      `${SUCCESS_PREFIX} ` +
        `${PROTECTED_ROOTS.join(" and ")}, and said so for the right reason.`,
    );
    return;
  }

  console.error(
    "FAIL: the seeded server-only violation did not produce the expected " +
      "build failure.\n",
  );
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\n--- build output ---\n");
  console.error(stripAnsi(build.output));
  process.exitCode = 1;
}

// Was this file RUN, rather than imported by the unit test beside it? Compared
// by real path (`is-main-module.mjs`): under a checkout reached through a link
// an unresolved check never runs `main()` and exits 0 having proved nothing,
// and the REQUIRED `verify` check would go green on it. That step also greps
// for the success line, the same hole closed from the other side.
if (isMainModule(import.meta.url)) {
  main();
}
