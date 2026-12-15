import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  BOUNDARY_MESSAGE,
  BROWSER_LAYER,
  FIXTURE_PAGE,
  MARKED_ROOTS,
  MARKER_STATEMENT,
  PROTECTED_ROOTS,
  SUCCESS_PREFIX,
  carriesBoundaryMessage,
  pointsAtMarker,
  problemsWithSeededBuild,
  splitErrorBlocks,
  stripAnsi,
} from "./server-only-boundary-selftest.mjs";

/**
 * Unit coverage for the ADJUDICATION half of the server/client boundary
 * self-test (#2850). The gate itself plants a fixture and runs a real
 * `next build`, which is far too slow to unit-test; what is pinned here is the
 * part that decides whether the resulting failure counts as proof.
 *
 * That part carries the whole weight of the acceptance criterion. Seeding a
 * client component that reaches `@/lib/auth` also drags Prisma's `pg` driver
 * into the browser layer, so the build fails with a pile of `module-not-found`
 * errors WHETHER OR NOT Next's server-only rule exists. A gate that checked the
 * exit code would therefore be green with the boundary switched off — the exact
 * shape of vacuous pass this repository has been bitten by before (the gitleaks
 * config that replaced the default ruleset with an empty one and passed for
 * months). So the fixtures below are transcribed from real Turbopack output and
 * every one of them removes a single ingredient to prove the adjudicator
 * notices.
 *
 * Since #2850's second half the fixture reaches TWO protected roots, and the
 * cases below check each independently: a marker coming off `@/lib/prisma`
 * while `@/lib/auth` still carries one must fail this gate, because
 * `@/lib/prisma` is the module the whole exercise was about.
 */

/**
 * The seeded build's report under Next 16.5.0, copied from the `Production
 * build` job of #5804 and trimmed to five of its 51 blocks: the `next/headers`
 * error 16.5.0 heads at `auth.ts` with the SAME sentence as the boundary one,
 * each root's own server-only block, one `pg` collateral, and the fixture
 * page's code-generation error, whose heading carries no `:LINE:COL`.
 */
const REAL_SEEDED_BUILD = `
> Build error occurred
Error: Turbopack build failed with 51 errors:
./src/lib/auth.ts:14:1
Error: You're importing a module that depends on "next/headers" into a React Client Component module. This API is only available in Server Components but one of its parents is marked with "use client", so this module is also a Client Component.
    Learn more: https://nextjs.org/docs/app/building-your-application/rendering
  12 |
  13 | import { cache } from "react";
> 14 | import { headers } from "next/headers";
     | ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  15 | import NextAuth, { CredentialsSignin, type NextAuthConfig } from "next-auth";
  16 | import Credentials from "next-auth/providers/credentials";
  17 | import Google from "next-auth/providers/google";

Ecmascript file had an error

Import traces:
  Server Component:
    ./src/lib/auth.ts
    ./src/lib/image-storage.ts
    ./src/lib/page-content-embeds.ts
    ./src/app/not-found.tsx

  Client Component Browser:
    ./src/lib/auth.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/bridge.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]

  Client Component SSR:
    ./src/lib/auth.ts [Client Component SSR]
    ./src/app/server-only-boundary-selftest/bridge.ts [Client Component SSR]
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component SSR]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]


./src/lib/auth.ts:11:1
Error: You're importing a module that depends on "server-only" into a React Client Component module. This API is only available in Server Components but one of its parents is marked with "use client", so this module is also a Client Component.
    Learn more: https://nextjs.org/docs/app/building-your-application/rendering
   9 |  * why the operator CLIs that reach them run with \`--conditions=react-server\`.
  10 |  */
> 11 | import "server-only";
     | ^^^^^^^^^^^^^^^^^^^^^
  12 |
  13 | import { cache } from "react";
  14 | import { headers } from "next/headers";

Ecmascript file had an error

Import traces:
  Server Component:
    ./src/lib/auth.ts
    ./src/lib/image-storage.ts
    ./src/lib/page-content-embeds.ts
    ./src/app/not-found.tsx

  Client Component Browser:
    ./src/lib/auth.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/bridge.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]

  Client Component SSR:
    ./src/lib/auth.ts [Client Component SSR]
    ./src/app/server-only-boundary-selftest/bridge.ts [Client Component SSR]
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component SSR]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]


./src/lib/prisma.ts:9:1
Error: You're importing a module that depends on "server-only" into a React Client Component module. This API is only available in Server Components but one of its parents is marked with "use client", so this module is also a Client Component.
    Learn more: https://nextjs.org/docs/app/building-your-application/rendering
   7 |  * enforces that pairing; \`docs/invariants/operations.md\` carries the reasoning.
   8 |  */
>  9 | import "server-only";
     | ^^^^^^^^^^^^^^^^^^^^^
  10 |
  11 | import { PrismaClient } from "@prisma/client";
  12 | import { createPrismaPgAdapter } from "@/lib/prisma-adapter";

Ecmascript file had an error

Import traces:
  #1 [Instrumentation]:
    ./src/lib/prisma.ts
    ./src/instrumentation.node.ts
    ./src/instrumentation.ts

  #2 [Middleware]:
    ./src/lib/prisma.ts
    ./src/lib/module-settings.ts
    ./src/proxy.ts

  #3 [Server Component]:
    ./src/lib/prisma.ts
    ./src/lib/club-identity-settings.ts
    ./src/app/layout.tsx

  #4 [Server Component]:
    ./src/lib/prisma.ts
    ./src/lib/image-storage.ts
    ./src/lib/page-content-embeds.ts
    ./src/app/not-found.tsx

  #5 [Client Component Browser]:
    ./src/lib/prisma.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/bridge.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]

  #6 [Client Component SSR]:
    ./src/lib/prisma.ts [Client Component SSR]
    ./src/app/server-only-boundary-selftest/bridge.ts [Client Component SSR]
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component SSR]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]


./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/utils.js:6:20
Error: Module not found: Can't resolve 'util/types'
  4 | const nodeUtils = require('util')
  5 |
> 6 | const { isDate } = require('util/types')
    |                    ^^^^^^^^^^^^^^^^^^^^^
  7 |
  8 | const invalidDateDeprecationNotice = nodeUtils.deprecate(
  9 |   () => {},



Import traces:
  Client Component Browser:
    ./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/utils.js [Client Component Browser]
    ./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/index.js [Client Component Browser]
    ./node_modules/.pnpm/pg@8.23.1/node_modules/pg/esm/index.mjs [Client Component Browser]
    ./node_modules/.pnpm/@prisma+adapter-pg@7.10.1/node_modules/@prisma/adapter-pg/dist/index.mjs [Client Component Browser]
    ./src/lib/prisma-adapter.ts [Client Component Browser]
    ./src/lib/prisma.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/bridge.ts [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]

  externals-tracing:
    ./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/utils.js [externals-tracing]
    ./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/index.js [externals-tracing]
    ./node_modules/.pnpm/pg@8.23.1/node_modules/pg/esm/index.mjs [externals-tracing]
    [externals]/pg [external]
    ./node_modules/.pnpm/@prisma+adapter-pg@7.10.1/node_modules/@prisma/adapter-pg/dist/index.mjs [Middleware]
    ./src/lib/prisma-adapter.ts [Middleware]
    ./src/lib/prisma.ts [Middleware]
    ./src/lib/module-settings.ts [Middleware]
    ./src/proxy.ts [Middleware]

https://nextjs.org/docs/messages/module-not-found


./src/app/server-only-boundary-selftest/page.tsx
Error: Code generation for chunk item errored
An error occurred while generating the chunk item [project]/src/app/server-only-boundary-selftest/page.tsx [app-client] (ecmascript)

Caused by:
- the chunking context (unknown) does not support external modules (request: node:fs)

Debug info:
- An error occurred while generating the chunk item [project]/src/app/server-only-boundary-selftest/page.tsx [app-client] (ecmascript)
- Execution of <MergedEcmascriptModule as EcmascriptChunkPlaceable>::chunk_item_content failed
- Execution of *EcmascriptChunkItemContent::new failed
- Execution of EcmascriptModuleContent::new_merged failed
- the chunking context (unknown) does not support external modules (request: node:fs)

Import traces:
  Client Component Browser:
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component Browser]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]

  Client Component SSR:
    ./src/app/server-only-boundary-selftest/page.tsx [Client Component SSR]
    ./src/app/server-only-boundary-selftest/page.tsx [Server Component]

  Server Component:
    ./src/app/server-only-boundary-selftest/page.tsx
    ./src/lib/image-storage.ts
    ./src/lib/page-content-embeds.ts
    ./src/app/not-found.tsx
`;

/**
 * One block of `REAL_SEEDED_BUILD`, cut out by its heading line.
 *
 * Cut by `splitErrorBlocks` itself, so there is one definition of where a
 * block ends (`INV-SSOT`). This used to carry an end-of-block pattern of its
 * own, because the parser folded the fixture page's code-generation error into
 * the `pg` block and a slice had to stop short of it; the parser now stops
 * there too. Where it stops is pinned separately, by the tests under "output
 * parsing" that spell the expected lines out.
 */
function blockAt(heading) {
  const start = REAL_SEEDED_BUILD.indexOf(`\n${heading}\n`);
  if (start === -1) throw new Error(`no block headed ${heading}`);
  const [block] = splitErrorBlocks(REAL_SEEDED_BUILD.slice(start));
  // A heading the parser rejects would hand back the block AFTER it.
  if (!heading.startsWith(`${block?.file}:${block?.line}:`)) {
    throw new Error(`the parser read no block headed ${heading}`);
  }
  return `\n${heading}\n${block.lines.join("\n")}`;
}

const AUTH_NEXT_HEADERS = blockAt("./src/lib/auth.ts:14:1");
const AUTH_BOUNDARY = blockAt("./src/lib/auth.ts:11:1");
const PRISMA_BOUNDARY = blockAt("./src/lib/prisma.ts:9:1");
const PG_COLLATERAL = blockAt(
  "./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/utils.js:6:20",
);

/**
 * What the same seeded build prints once `import "server-only"` is taken off
 * both roots: still red, and not one of its errors a server-only block headed
 * at either root. This is the string the gate has to reject.
 */
const COLLATERAL_ONLY = `${AUTH_NEXT_HEADERS}${PG_COLLATERAL}`;

describe("server-only boundary self-test: adjudication", () => {
  it("accepts the real seeded-build output", () => {
    expect(
      problemsWithSeededBuild({ exitCode: 1, output: REAL_SEEDED_BUILD }),
    ).toEqual([]);
  });

  it("rejects a build that passed, however clean the log looks", () => {
    // The only outcome that means the boundary is gone rather than merely
    // reported differently.
    const problems = problemsWithSeededBuild({
      exitCode: 0,
      output: REAL_SEEDED_BUILD,
    });
    expect(problems.join(" ")).toContain("SUCCEEDED");
  });

  it("rejects a red build whose errors are all collateral", () => {
    // The vacuous-pass case: `pg` cannot resolve Node built-ins in a browser
    // bundle and `auth.ts` reads `next/headers`, so the seeded build is red
    // even with Next's server-only rule disabled. An exit-code check would
    // call this proof; it is not.
    const problems = problemsWithSeededBuild({
      exitCode: 1,
      output: COLLATERAL_ONLY,
    });
    expect(problems).toHaveLength(PROTECTED_ROOTS.length);
    expect(problems[0]).toContain("./src/lib/auth.ts");
    expect(problems[0]).toContain("not with the server-only boundary message");
    expect(problems[1]).toContain("./src/lib/prisma.ts");
    expect(problems[1]).toContain("unrelated reason");
  });

  it("rejects a build that proves only ONE of the two roots", () => {
    // The regression this gate exists to catch after #2850's second half: the
    // marker comes off `@/lib/prisma`, `@/lib/auth` still carries one, the
    // build is still red for a genuine boundary reason — and the database
    // client is silently back to being covered by the source censuses alone.
    const output = REAL_SEEDED_BUILD.replace(PRISMA_BOUNDARY, "");
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("./src/lib/prisma.ts");
    expect(problems[0]).toContain("unrelated reason");
  });

  it("does not count the same sentence about another module as the boundary", () => {
    // 16.5.0 builds the sentence from the module's name, so `auth.ts` is
    // reported with it for `next/headers` too. With its marker gone that is
    // the only block left headed at `auth.ts`, and it must not pass.
    const output = REAL_SEEDED_BUILD.replace(AUTH_BOUNDARY, "");
    expect(AUTH_NEXT_HEADERS).toContain(
      "You're importing a module that depends on",
    );
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("./src/lib/auth.ts");
    expect(problems[0]).toContain("not with the server-only boundary message");
  });

  // The gap this closes. `auth.ts` has lost its marker, so the one block still
  // headed at it is the `next/headers` error on line 14. Straight after it the
  // build prints a real server-only error for some OTHER module, whose marker
  // also sits on line 14 and whose heading the parser's pattern rejects. Read
  // as more of the block above, that error hands `auth.ts` the message, a
  // marker frame at its own line and a browser trace naming the fixture, and
  // the gate goes green on a root with no marker.
  function authBoundaryBorrowedFrom(heading) {
    return REAL_SEEDED_BUILD.replace("./src/lib/auth.ts:11:1", heading).replace(
      `> 11 | ${MARKER_STATEMENT}`,
      `> 14 | ${MARKER_STATEMENT}`,
    );
  }

  it.each([
    ["a bare path", "./src/lib/other.ts"],
    ["a path holding a space", "./src/lib/other file.ts:14:1"],
    ["a path holding a colon", "./src/lib/other:file.ts:14:1"],
    ["an indented heading", "    ./src/lib/other.ts:14:1"],
    ["an indented bare path", "    ./src/lib/other.ts"],
    ["a path with no leading ./", "src/lib/other.ts:14:1"],
  ])(
    "does not credit a root with the error after it, headed by %s",
    (_form, heading) => {
      const output = authBoundaryBorrowedFrom(heading);
      const problems = problemsWithSeededBuild({ exitCode: 1, output });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("./src/lib/auth.ts");
      expect(problems[0]).toContain("not with the server-only boundary message");
      // The borrowed error is nobody's: it is not the tail of the block above.
      const blocks = splitErrorBlocks(output);
      expect(blocks.map((block) => block.file)).toEqual([
        "./src/lib/auth.ts",
        "./src/lib/prisma.ts",
        "./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/utils.js",
      ]);
      expect(blocks[0].lines).not.toContain(heading);
      expect(blocks[0].lines.join("\n")).not.toContain(BOUNDARY_MESSAGE);
    },
  );

  it("does not take an unplaced heading for the last entry of the trace above it", () => {
    // No blank line between the two errors, so the indented bare path sits
    // exactly where one more import-trace entry would. The title under it is
    // what gives it away.
    const heading = "    ./src/lib/other.ts";
    const output = authBoundaryBorrowedFrom("./src/lib/auth.ts:11:1").replace(
      /\n+\.\/src\/lib\/auth\.ts:11:1\n/,
      `\n${heading}\n`,
    );
    expect(output).toContain(`[Server Component]\n${heading}\nError: `);
    expect(splitErrorBlocks(output)[0].lines).not.toContain(heading);
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("./src/lib/auth.ts");
    expect(problems[0]).toContain("not with the server-only boundary message");
  });

  it("reads the boundary message from the error's title, not from further down", () => {
    // With no `Error:` title under it, an indented bare path cannot be told
    // from a trace entry, and the lines after it do stay in the block above.
    // The sentence is then just text inside the `next/headers` error.
    const output = authBoundaryBorrowedFrom("./src/lib/auth.ts:11:1").replace(
      "./src/lib/auth.ts:11:1\nError: ",
      "    ./src/lib/other.ts\n",
    );
    const [headersBlock] = splitErrorBlocks(output);
    expect(headersBlock.lines.join("\n")).toContain(BOUNDARY_MESSAGE);
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("./src/lib/auth.ts");
    expect(problems[0]).toContain("not with the server-only boundary message");
  });

  it.each([
    ["a bare path", "./src/lib/other.ts"],
    ["an indented heading", "    ./src/lib/other.ts:11:1"],
    // No title follows these three, so nothing marks them as headings and
    // their lines do stay in the block above. The borrowed frame is then kept
    // from counting by where it sits: below the block's first empty line,
    // which is as far as `pointsAtMarker` reads.
    ["an indented bare path", "    ./src/lib/other.ts"],
    ["a path with no leading ./", "src/lib/other.ts:11:1"],
    ["a line the parser has never seen", "[project]/src/lib/other.ts"],
  ])(
    "does not borrow a marker frame from an untitled diagnostic headed by %s",
    (_form, heading) => {
      // The other half of the same gap. Next reports the boundary at
      // `auth.ts`, but at a line that is not its marker, and a diagnostic with
      // no title follows whose frame shows a marker on that same line.
      const importerFrame = AUTH_BOUNDARY.replace(
        `> 11 | ${MARKER_STATEMENT}`,
        '> 11 | import { cache } from "react";',
      );
      const output = REAL_SEEDED_BUILD.replace(
        AUTH_BOUNDARY,
        `${importerFrame}\n${heading}\n> 11 | ${MARKER_STATEMENT}\n`,
      );
      const problems = problemsWithSeededBuild({ exitCode: 1, output });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("./src/lib/auth.ts");
      expect(problems[0]).toContain("not at its own");
    },
  );

  // `auth.ts` is refused at its marker, but Next's own traces for that error
  // reach it through the SSR layer only. The cases below print a browser trace
  // naming the fixture somewhere else, and none of them may be lent to it.
  const AUTH_BOUNDARY_SSR_ONLY = AUTH_BOUNDARY.replaceAll(
    BROWSER_LAYER,
    "[Client Component SSR]",
  );
  const BROWSER_ENTRIES = [
    `    ./src/lib/auth.ts ${BROWSER_LAYER}`,
    `    ${FIXTURE_PAGE} ${BROWSER_LAYER}`,
  ].join("\n");

  it.each([
    // The first three are headings, so the block ends above them.
    ["a bare path", "./src/lib/other.ts"],
    ["a placed path", "./src/lib/other.ts:3:1"],
    ["an indented heading", "    ./src/lib/other.ts:3:1"],
    // Nothing marks the rest as headings and their lines do stay in the block
    // above. The borrowed trace is then kept out by where the trace is read
    // from: the block's own first import-trace section.
    ["a line the parser has never seen", "[project]/src/lib/other.ts"],
    ["a path in another file system", "[next]/dist/client/other.js"],
    [
      "bare indented trace entries",
      "    ./src/lib/other.ts\n    ./src/lib/another.ts",
    ],
    ["nothing at all", ""],
  ])(
    "does not borrow a browser trace from an untitled diagnostic headed by %s",
    (_form, heading) => {
      const borrowedTrace = [
        heading,
        "Import traces:",
        "  Client Component Browser:",
        BROWSER_ENTRIES,
        "",
        "",
      ].join("\n");
      const output = REAL_SEEDED_BUILD.replace(
        AUTH_BOUNDARY,
        `${AUTH_BOUNDARY_SSR_ONLY}\n${borrowedTrace}`,
      );
      const problems = problemsWithSeededBuild({ exitCode: 1, output });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("./src/lib/auth.ts");
      expect(problems[0]).toContain("not attributable");
    },
  );

  it.each([
    [
      // Next ends each trace with one empty line, so a second one in a row is
      // past the last trace. One empty line would make these the next trace.
      "after the empty lines that end its traces",
      `${AUTH_BOUNDARY_SSR_ONLY}\n${BROWSER_ENTRIES}\n\n`,
    ],
    [
      // Where Next prints a `Module not found` error's documentation link.
      "after a column-zero line under its traces",
      `${AUTH_BOUNDARY_SSR_ONLY.trimEnd()}\n\nhttps://nextjs.org/docs/messages/odd\n\n${BROWSER_ENTRIES}\n\n\n`,
    ],
    [
      "above its import-trace heading",
      AUTH_BOUNDARY_SSR_ONLY.replace(
        "\nImport traces:\n",
        `\n${BROWSER_ENTRIES}\n\nImport traces:\n`,
      ),
    ],
  ])(
    "does not read browser-layer entries printed %s",
    (_place, authBlock) => {
      // No second heading of any kind: just trace-shaped lines inside the
      // block, outside the section Next's printer writes its traces in.
      expect(authBlock).toContain(BROWSER_ENTRIES);
      const output = REAL_SEEDED_BUILD.replace(AUTH_BOUNDARY, authBlock);
      const [, authBoundary] = splitErrorBlocks(output);
      expect(authBoundary.lines).toContain(BROWSER_ENTRIES.split("\n")[0]);
      const problems = problemsWithSeededBuild({ exitCode: 1, output });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("./src/lib/auth.ts");
      expect(problems[0]).toContain("not attributable");
    },
  );

  it("requires the root and the fixture page in one import trace", () => {
    // Each entry is in the block's own trace section, but split across two
    // traces: neither trace shows the fixture page reaching the root.
    const ownTraces = AUTH_BOUNDARY.slice(AUTH_BOUNDARY.indexOf("Import traces:"));
    const splitTraces = [
      "Import traces:",
      "  Client Component Browser:",
      `    ./src/lib/auth.ts ${BROWSER_LAYER}`,
      `    ./src/app/server-only-boundary-selftest/bridge.ts ${BROWSER_LAYER}`,
      "",
      "  Client Component Browser:",
      `    ./src/app/server-only-boundary-selftest/bridge.ts ${BROWSER_LAYER}`,
      `    ${FIXTURE_PAGE} ${BROWSER_LAYER}`,
      `    ${FIXTURE_PAGE} [Server Component]`,
      "",
      "",
    ].join("\n");
    const output = REAL_SEEDED_BUILD.replace(
      AUTH_BOUNDARY,
      AUTH_BOUNDARY.replace(ownTraces, splitTraces),
    );
    expect(output).not.toBe(REAL_SEEDED_BUILD);
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("./src/lib/auth.ts");
    expect(problems[0]).toContain("not attributable");
  });

  it("reads the single trace Next prints under `Import trace:`", () => {
    // One trace is headed in the singular, and its layer label is indented by
    // a single space (`formatIssue` in Next 16.5.0).
    const ownTraces = AUTH_BOUNDARY.slice(AUTH_BOUNDARY.indexOf("Import traces:"));
    const singleTrace = [
      "Import trace:",
      " [Client Component Browser]:",
      BROWSER_ENTRIES,
      `    ${FIXTURE_PAGE} [Server Component]`,
      "",
      "",
    ].join("\n");
    const output = REAL_SEEDED_BUILD.replace(
      AUTH_BOUNDARY,
      AUTH_BOUNDARY.replace(ownTraces, singleTrace),
    );
    expect(output).not.toBe(REAL_SEEDED_BUILD);
    expect(problemsWithSeededBuild({ exitCode: 1, output })).toEqual([]);
  });

  it("rejects a boundary error reported away from the root's own marker", () => {
    // Were Next to head the error at the statement that IMPORTS a marked
    // module, a root with no marker of its own would still be named in a block
    // carrying the message. The code frame must point at the marker line.
    const movedHeading = REAL_SEEDED_BUILD.replace(
      "./src/lib/auth.ts:11:1\n",
      "./src/lib/auth.ts:13:1\n",
    );
    const importerFrame = REAL_SEEDED_BUILD.replace(
      `>  9 | ${MARKER_STATEMENT}`,
      '>  9 | import { cache } from "react";',
    );
    for (const [output, root] of [
      [movedHeading, "./src/lib/auth.ts"],
      [importerFrame, "./src/lib/prisma.ts"],
    ]) {
      const problems = problemsWithSeededBuild({ exitCode: 1, output });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(root);
      expect(problems[0]).toContain("not at its own");
    }
  });

  it("rejects a boundary error that does not name the planted fixture", () => {
    // Some OTHER client module already reached a server-only module. The build
    // is red for the right kind of reason but not because of anything this gate
    // did, so it proves nothing about the seeded violation.
    const output = REAL_SEEDED_BUILD.replaceAll(
      "./src/app/server-only-boundary-selftest/",
      "./src/components/some-other/",
    );
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(PROTECTED_ROOTS.length);
    for (const problem of problems) expect(problem).toContain("not attributable");
  });

  it("rejects a trace that only reaches the root through a server layer", () => {
    // `[Client Component Browser]` is the layer that actually ships. A server
    // component or an instrumentation trace importing a server-only module is
    // correct and must not be mistaken for a violation.
    const output = REAL_SEEDED_BUILD.replaceAll(
      BROWSER_LAYER,
      "[Server Component]",
    );
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(PROTECTED_ROOTS.length);
    for (const problem of problems) expect(problem).toContain("not attributable");
  });

  it("rejects an error attributed to a root without the boundary message", () => {
    const output = REAL_SEEDED_BUILD.replaceAll(
      BOUNDARY_MESSAGE,
      "Something else went wrong.",
    );
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(PROTECTED_ROOTS.length);
    for (const problem of problems)
      expect(problem).toContain("server-only boundary");
  });

  it("rejects the boundary sentence demoted to a warning", () => {
    // The seeded build stays red on its collateral errors whatever Next does
    // with the boundary, so a rule that only warned would otherwise still look
    // like a refusal.
    const output = REAL_SEEDED_BUILD.replaceAll(
      `Error: ${BOUNDARY_MESSAGE}`,
      `Warning: ${BOUNDARY_MESSAGE}`,
    );
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(PROTECTED_ROOTS.length);
    for (const problem of problems)
      expect(problem).toContain("not with the server-only boundary message");
  });

  it("names the protected roots and the fixture it expects", () => {
    // Constants, not incidental strings: if the fixture is renamed and these
    // are not, the gate silently stops matching its own output. `@/lib/prisma`
    // is asserted by name because dropping it back to a one-root gate is the
    // quiet way to undo #2850's second half.
    expect(PROTECTED_ROOTS).toEqual([
      "./src/lib/auth.ts",
      "./src/lib/prisma.ts",
    ]);
    expect(FIXTURE_PAGE).toBe(
      "./src/app/server-only-boundary-selftest/page.tsx",
    );
  });
});

describe("server-only boundary self-test: output parsing", () => {
  it("strips the colour codes Turbopack writes", () => {
    const escape = String.fromCharCode(27);
    const coloured = `${escape}[31m${escape}[1m>${escape}[0m 23 | import`;
    expect(stripAnsi(coloured)).toBe("> 23 | import");
  });

  it("splits on the file:line:col heading Turbopack uses per error", () => {
    const blocks = splitErrorBlocks(REAL_SEEDED_BUILD);
    expect(blocks.map((block) => [block.file, block.line])).toEqual([
      ["./src/lib/auth.ts", 14],
      ["./src/lib/auth.ts", 11],
      ["./src/lib/prisma.ts", 9],
      ["./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/utils.js", 6],
    ]);
    expect(blocks.map(carriesBoundaryMessage)).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("attributes the fixture page's code-generation error to no file", () => {
    // The one heading in the real 16.5.0 report with no `:LINE:COL`. It ends
    // the `pg` block above it and starts none of its own.
    const blocks = splitErrorBlocks(REAL_SEEDED_BUILD);
    expect(blocks.at(-1).lines.filter((line) => line !== "").at(-1)).toBe(
      "https://nextjs.org/docs/messages/module-not-found",
    );
    const attributed = blocks.flatMap((block) => block.lines);
    expect(attributed).not.toContain(FIXTURE_PAGE);
    expect(attributed).not.toContain(
      "Error: Code generation for chunk item errored",
    );
    expect(attributed).not.toContain("Debug info:");
  });

  it.each(["Warning", "Info"])(
    "ends a block above a title of severity %s, whatever its heading",
    (severity) => {
      // Next prints every severity in the same shape as an error, and the
      // heading over this one is nothing the parser knows.
      const [block] = splitErrorBlocks(
        `${AUTH_NEXT_HEADERS}\n[project]/src/lib/other.ts\n${severity}: odd\n> 14 | ${MARKER_STATEMENT}\n`,
      );
      expect(block.lines.at(0)).toContain('depends on "next/headers"');
      expect(block.lines).not.toContain("[project]/src/lib/other.ts");
      expect(block.lines).not.toContain(`${severity}: odd`);
      expect(block.lines).not.toContain(`> 14 | ${MARKER_STATEMENT}`);
    },
  );

  it("finds the marker in the code frame only where the frame points at it", () => {
    const blocks = splitErrorBlocks(REAL_SEEDED_BUILD);
    expect(blocks.map(pointsAtMarker)).toEqual([false, true, true, false]);
  });

  it("reads only the code frame printed with the title", () => {
    // The same pointer line, moved from under the title to the end of the
    // block: where the frame of an unrecognised diagnostic would land. It
    // must not count even when the block has no frame of its own to
    // contradict it.
    const pointer = `> 11 | ${MARKER_STATEMENT}`;
    const [moved] = splitErrorBlocks(
      `${AUTH_BOUNDARY.replace(`${pointer}\n`, "")}${pointer}\n`,
    );
    expect(moved.lines).toContain(pointer);
    expect(pointsAtMarker(moved)).toBe(false);
  });

  it("still reads the frame under a title that holds an empty line", () => {
    // Next indents every line of a title after its first, so an empty one
    // arrives as four spaces. It is not the end of the title's paragraph.
    const [block] = splitErrorBlocks(
      AUTH_BOUNDARY.replace("\n    Learn more:", "\n    \n    Learn more:"),
    );
    expect(block.lines[1]).toBe("    ");
    expect(pointsAtMarker(block)).toBe(true);
  });

  it("keeps indented import-trace entries in the block they belong to", () => {
    // Import traces name files too: one indented path an entry, with or
    // without a layer and never a position. They are not headings, or every
    // trace entry would end the block it is part of.
    const underHeading = [
      "Error: odd",
      "Import traces:",
      "  Server Component:",
      "    ./src/lib/auth.ts",
      "    ./src/lib/prisma.ts",
      "",
      "  Client Component Browser:",
      `    ./src/lib/auth.ts ${BROWSER_LAYER}`,
      `    ${FIXTURE_PAGE} ${BROWSER_LAYER}`,
    ];
    const blocks = splitErrorBlocks(
      ["./src/lib/auth.ts:11:1", ...underHeading].join("\n"),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].lines).toEqual(underHeading);
  });

  it("starts no block at a bare path with no position", () => {
    // Only a `path:line:col` line on its own starts a block.
    expect(splitErrorBlocks("./src/lib/auth.ts\n./src/lib/prisma.ts")).toEqual(
      [],
    );
  });
});

describe("server-only boundary self-test: the two root lists", () => {
  it("plants only roots the census also polices", () => {
    // The lists answer different questions - `PROTECTED_ROOTS` is what the
    // build proof plants, `MARKED_ROOTS` is every module carrying the marker -
    // so they are allowed to differ in size. They are NOT allowed to diverge:
    // a root the build proves but the census has never heard of would lose its
    // marker silently the moment the fixture stopped naming it.
    for (const root of PROTECTED_ROOTS) {
      expect(
        MARKED_ROOTS,
        `${root} is planted by the build proof but is not in MARKED_ROOTS, so ` +
          "nothing asserts it still carries the marker",
      ).toContain(root);
    }
  });

  it("names ten roots, sorted and without duplicates", () => {
    // A non-vacuity floor for the census that consumes this list: a rename that
    // emptied it, or a copy-paste that duplicated an entry into looking full,
    // would otherwise leave that census checking nothing while staying green.
    expect(MARKED_ROOTS).toHaveLength(10);
    expect(new Set(MARKED_ROOTS).size).toBe(MARKED_ROOTS.length);
    expect([...MARKED_ROOTS].sort()).toEqual(MARKED_ROOTS);
    expect(MARKER_STATEMENT).toBe('import "server-only";');
  });
});

describe("server-only boundary self-test: the CI step that runs it", () => {
  it("greps for a line this script really prints", () => {
    // The `verify` step asserts the success line rather than trusting the exit
    // code, because a script that never reached `main()` exited 0 in silence
    // and the required check went green on a proof that had not run. That only
    // works while the two strings agree, and nothing else would notice if they
    // stopped: the gate would simply fail every run, or - if the grep were
    // loosened instead - go back to proving nothing.
    const workflow = readFileSync(
      path.join(process.cwd(), ".github", "workflows", "ci.yml"),
      "utf8",
    );
    expect(workflow).toContain(`grep -qF '${SUCCESS_PREFIX}'`);
    expect(SUCCESS_PREFIX).not.toContain("'");
  });
});
