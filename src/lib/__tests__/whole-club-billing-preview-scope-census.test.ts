import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { findRealdbFiles } from "../../../scripts/ci/realdb-files.mjs";
import { scanWholeClubBillingPreview } from "./support/whole-club-billing-preview-scan";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #5667: a realdb suite never reads a whole-club billing preview's exceptions whole.
 *
 * `buildSubscriptionBillingPreview` with no `memberIds` reads every member in
 * the database, and the realdb suites share one. Its `exceptions`, and the
 * confirm's `exceptionCount`, then include whatever members other suites left
 * behind, so an exact list or count passed or failed on which suite ran first.
 * A suite that needs the whole-club run (an age-up is only settled by one)
 * reads the exceptions through `billingExceptionsFor`, for its own members.
 *
 * The census is per file: a realdb file with any build the scan cannot see a
 * member scope on may not name `exceptions` or `exceptionCount` at all. It
 * does not follow values, so a scoped preview in the same file goes through
 * the helper too.
 *
 * Its limits. It sees a direct call in the realdb file only: a whole-club run
 * reached through a route handler or another module's wrapper is outside it.
 * It sees a read only where the field is named: a snapshot or a `toEqual` on
 * the whole preview or confirm result is not one.
 */
const REPO_ROOT = resolve(__dirname, "../../..");
const AGE_UP_SUITE = "src/lib/__tests__/subscription-age-up.realdb.test.ts";

const scan = (text: string) => scanWholeClubBillingPreview("fixture.realdb.test.ts", text);
const build = (argument: string) => `const preview = await billing.buildSubscriptionBillingPreview(${argument});\n`;

describe("a whole-club billing preview's exceptions are read for the suite's own members (#5667)", () => {
  it("no realdb file with a whole-club build reads exceptions or exceptionCount directly", () => {
    const wholeClubFiles: string[] = [];
    const offenders: string[] = [];
    for (const file of findRealdbFiles(REPO_ROOT)) {
      const found = scanWholeClubBillingPreview(file, readFileSync(resolve(REPO_ROOT, file), "utf8"));
      if (found.wholeClubBuilds.length === 0) continue;
      wholeClubFiles.push(file);
      for (const read of found.rawExceptionReads) {
        offenders.push(`${file}:${read} (whole-club build at line ${found.wholeClubBuilds.join(", ")})`);
      }
    }
    // Not vacuous: the suite that needs the whole-club run is seen as one.
    expect(wholeClubFiles).toContain(AGE_UP_SUITE);
    expect(
      offenders,
      "Read the exceptions through billingExceptionsFor (support/whole-club-billing-exceptions.ts), " +
        "and what a confirm left open from the suite's own MembershipBillingException rows.",
    ).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("counts a build as scoped only when its own argument writes memberIds out as a list with something in it", () => {
    expect(scan(build("{ seasonYear, memberIds: [A] }")).wholeClubBuilds).toEqual([]);
    expect(scan(build("{ seasonYear, memberIds: [...MEMBER_IDS, JOINER_ID] }")).wholeClubBuilds).toEqual([]);
    expect(scan("const preview = await buildSubscriptionBillingPreview({ memberIds: [A] });").wholeClubBuilds).toEqual([]);
    expect(scan('const preview = await billing["buildSubscriptionBillingPreview"]({ memberIds: [A] });').wholeClubBuilds).toEqual([]);

    expect(scan(build("{ seasonYear }")).wholeClubBuilds).toEqual([1]);
    expect(scan(build("{ seasonYear, memberIds: undefined }")).wholeClubBuilds).toEqual([1]);
    expect(scan(build("{ seasonYear, memberIds: [] }")).wholeClubBuilds).toEqual([1]);
    expect(scan(build("{ seasonYear, memberIds: null }")).wholeClubBuilds).toEqual([1]);
    expect(scan('const preview = await billing["buildSubscriptionBillingPreview"]({ seasonYear });').wholeClubBuilds).toEqual([1]);
  });

  it("counts what it cannot see as whole-club", () => {
    // A variable could hold undefined or an empty list: a wrapper passing its optional argument through.
    expect(scan(build("{ seasonYear, memberIds: ids }")).wholeClubBuilds).toEqual([1]);
    expect(scan(build("{ seasonYear, memberIds }")).wholeClubBuilds).toEqual([1]);
    expect(scan(build("{ seasonYear, memberIds: all ? undefined : [A] }")).wholeClubBuilds).toEqual([1]);
    expect(scan(build("input")).wholeClubBuilds).toEqual([1]);
    expect(scan(build("{ ...input, memberIds: [A] }")).wholeClubBuilds).toEqual([1]);
    // The builder passed as a value or renamed: its calls no longer carry the name.
    expect(scan("const run = billing.buildSubscriptionBillingPreview;").wholeClubBuilds).toEqual([1]);
    expect(scan("const { buildSubscriptionBillingPreview: run } = billing;").wholeClubBuilds).toEqual([1]);
    expect(scan('import { buildSubscriptionBillingPreview as run } from "@/lib/membership-subscription-billing";').wholeClubBuilds).toEqual([1]);
    expect(scan('vi.spyOn(billing, "buildSubscriptionBillingPreview");').wholeClubBuilds).toEqual([1]);
  });

  it("does not count bringing the builder into the file, a type, a comment or a string as a build", () => {
    const text = [
      'import { buildSubscriptionBillingPreview } from "@/lib/membership-subscription-billing";',
      "const { buildSubscriptionBillingPreview } = await import(\"@/lib/membership-subscription-billing\");",
      "type Preview = Awaited<ReturnType<typeof billing.buildSubscriptionBillingPreview>>;",
      "// buildSubscriptionBillingPreview({ seasonYear })",
      'const title = "buildSubscriptionBillingPreview({ seasonYear })";',
      build("{ seasonYear, memberIds: [A] }"),
    ].join("\n");
    expect(scan(text)).toEqual({ wholeClubBuilds: [], rawExceptionReads: [] });
  });

  it("finds every direct read of exceptions and exceptionCount", () => {
    const text = [
      build("{ seasonYear }"),
      "expect(preview.exceptions).toEqual([]);",
      "expect(confirmed.exceptionCount).toBe(0);",
      'expect(preview["exceptions"]).toHaveLength(0);',
      "const { exceptions } = preview;",
      "const { exceptionCount: count } = confirmed;",
      "expect(confirmed).toEqual({ chargeIds: [], exceptionCount: 0 });",
      'expect(confirmed).toHaveProperty("exceptionCount", 0);',
    ].join("\n");
    expect(scan(text).rawExceptionReads).toEqual([
      "3: exceptions",
      "4: exceptionCount",
      "5: exceptions",
      "6: exceptions",
      "7: exceptionCount",
      "8: exceptionCount",
      "9: exceptionCount",
    ]);
  });

  it("does not count the helper, a local of the same name, a type, a comment or a sentence as a read", () => {
    const text = [
      build("{ seasonYear }"),
      "const exceptions = billingExceptionsFor(preview, ownsMember);",
      "expect(exceptions).toEqual([]);",
      'type Item = Preview["exceptions"][number];',
      "// expect(preview.exceptions).toEqual([]);",
      'it("the exceptions name this suite\'s members only", () => {});',
    ].join("\n");
    expect(scan(text).rawExceptionReads).toEqual([]);
  });

  it("reads nothing in a file that never names the builder", () => {
    expect(scan("expect(result.exceptions).toEqual([]);")).toEqual({ wholeClubBuilds: [], rawExceptionReads: [] });
  });
});
