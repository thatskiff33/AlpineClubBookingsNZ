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
 * Use the same boundaries as the gate; the whole-report tests exercise them
 * independently of these slices.
 */
function blockAt(heading) {
  const start = REAL_SEEDED_BUILD.indexOf(`\n${heading}\n`);
  if (start === -1) throw new Error(`no block headed ${heading}`);
  const [block] = splitErrorBlocks(REAL_SEEDED_BUILD.slice(start));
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

  it.each([
    "./src/lib/other.ts",
    "./src/lib/other file.ts:14:1",
    "./src/lib/other:file.ts:14:1",
    "    ./src/lib/other.ts:14:1",
    "    ./src/lib/other.ts",
  ])("does not credit auth with the boundary error headed %s", (heading) => {
    const output = REAL_SEEDED_BUILD.replace("./src/lib/auth.ts:11:1", heading)
      .replace(`> 11 | ${MARKER_STATEMENT}`, `> 14 | ${MARKER_STATEMENT}`);
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("./src/lib/auth.ts");
  });

  it("stops at a new diagnostic when its heading looks like the last trace entry", () => {
    const output = REAL_SEEDED_BUILD.replace(
      /\n+\.\/src\/lib\/auth\.ts:11:1/,
      "\n    ./src/lib/other.ts",
    ).replace(`> 11 | ${MARKER_STATEMENT}`, `> 14 | ${MARKER_STATEMENT}`);
    expect(splitErrorBlocks(output)[0].lines).not.toContain("    ./src/lib/other.ts");
    const problems = problemsWithSeededBuild({ exitCode: 1, output });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("./src/lib/auth.ts");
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
    const collateral = blocks.at(-1).lines;
    expect(collateral).toContain("https://nextjs.org/docs/messages/module-not-found");
    expect(collateral).not.toContain(FIXTURE_PAGE);
    expect(collateral).not.toContain("Error: Code generation for chunk item errored");
    expect(blocks.map((block) => [block.file, block.line])).toEqual([
      ["./src/lib/auth.ts", 14],
      ["./src/lib/auth.ts", 11],
      ["./src/lib/prisma.ts", 9],
      ["./node_modules/.pnpm/pg@8.23.1/node_modules/pg/lib/utils.js", 6],
    ]);
    expect(blocks.map((block) =>
      block.lines.some((line) => line.includes(BOUNDARY_MESSAGE)),
    )).toEqual([false, true, true, false]);
  });

  it("finds the marker in the code frame only where the frame points at it", () => {
    const blocks = splitErrorBlocks(REAL_SEEDED_BUILD);
    expect(blocks.map(pointsAtMarker)).toEqual([false, true, true, false]);
  });

  it("does not treat a bare path mention as an error heading", () => {
    // Import traces name files too. Only a `path:line:col` line on its own
    // starts a block, or every trace entry would split one.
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
