/** The children's rule itself (`INV-HOST-055`): who is a child, who is the adult, and which nights. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { assessAdultSupervision, describeSupervisionNights, type SupervisionGuest } from "@/lib/adult-supervision";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { stripComments } from "./support/strip-comments";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const STAY = { checkIn: day("2026-09-04"), checkOut: day("2026-09-07") };
const [FRI, SAT, SUN] = ["2026-09-04", "2026-09-05", "2026-09-06"] as const;
const person = (ageTier: string, over: Partial<SupervisionGuest> = {}): SupervisionGuest =>
  ({ id: ageTier.toLowerCase(), ageTier, member: null, consentStatus: null, stayStart: null, stayEnd: null, nights: null, ...over });
const uncovered = (...guests: SupervisionGuest[]) =>
  assessAdultSupervision(guests, STAY, "ADMIN_REVIEW_REQUIRED").children.map(({ guestId, nights }) => [guestId, nights]);

describe("assessAdultSupervision", () => {
  it("judges each night: an adult on Friday does not cover Saturday and Sunday", () => {
    expect(uncovered(person("ADULT", { nights: [FRI] }), person("CHILD"))).toEqual([["child", [SAT, SUN]]]);
  });

  it("counts different adults on different nights, a gap in the child's own stay, and never the departure day", () => {
    expect(uncovered(
      person("ADULT", { id: "a", stayStart: day(FRI), stayEnd: day(SAT) }),
      person("ADULT", { id: "b", nights: [{ stayDate: day(SUN) }] }),
      person("CHILD", { nights: [FRI, SUN] }),
    )).toEqual([]);
    expect(uncovered(person("ADULT", { stayStart: day(FRI), stayEnd: day(SUN) }), person("CHILD"))).toEqual([["child", [SUN]]]);
  });

  it.each(["CHILD", "YOUTH", "INFANT"])("a %s needs an adult, whatever their own consent", (tier) => {
    expect(uncovered(person(tier, { consentStatus: "PENDING" }))).toEqual([[tier.toLowerCase(), [FRI, SAT, SUN]]]);
  });

  it("goes by a linked member's own age, not the one on the row", () => {
    const linked = (typed: string, recorded: string) => person(typed, { id: "linked", member: { ageTier: recorded } });
    const all = [FRI, SAT, SUN];
    expect(uncovered(linked("ADULT", "YOUTH"), person("CHILD"))).toEqual([["linked", all], ["child", all]]);
    expect(uncovered(linked("CHILD", "ADULT"), person("CHILD"))).toEqual([]);
    // A member marked NOT_APPLICABLE has no age recorded, so the row's stands either way.
    expect(uncovered(linked("CHILD", "NOT_APPLICABLE"))).toEqual([["linked", all]]);
    expect(uncovered(linked("ADULT", "NOT_APPLICABLE"), person("CHILD"))).toEqual([]);
  });

  it.each([
    [null, true], ["CONFIRMED", true], ["PENDING", false], ["DECLINED", false], ["EXPIRED", false],
  ] as const)("an adult whose consent is %s counts: %s", (consentStatus, counts) => {
    expect(uncovered(person("ADULT", { consentStatus }), person("CHILD")).length).toBe(counts ? 0 : 1);
  });

  it("an organisation is not an adult, and an adult on the other half covers without being judged", () => {
    expect(uncovered(person("NOT_APPLICABLE"), person("CHILD"))).toHaveLength(1);
    expect(uncovered(person("ADULT", { coverOnly: true }), person("CHILD"), person("YOUTH", { coverOnly: true }))).toEqual([]);
    expect(uncovered(person("CHILD", { coverOnly: true }))).toEqual([]);
  });

  it("finds nothing while the rule is off", () => {
    expect(assessAdultSupervision([person("CHILD")], STAY, "DISABLED")).toEqual({ mode: "DISABLED", children: [], nights: [] });
  });
});

it("says a few nights one by one, and many as a count", () => {
  const say = (nights: string[]) => describeSupervisionNights(nights, CLUB_FORMAT_TEST);
  expect(say([FRI])).toMatch(/4 Sept? 2026$/);
  expect(say([FRI, SAT, SUN])).toMatch(/4 Sept? 2026, .*5 Sept? 2026 and .*6 Sept? 2026$/);
  expect(say([FRI, SAT, SUN, "2026-09-07", "2026-09-08"])).toMatch(/^the 5 nights from .*4 Sept? 2026 to .*8 Sept? 2026$/);
  expect(say([FRI, SAT, SUN, "2026-09-07", "2026-09-10"])).toMatch(/^5 nights between /);
});

/**
 * #3770, `INV-HOST-054`: a page may show the rule's answer and never decide it from
 * its own copy of the party, which cannot know the lodge's choice.
 */
it("no page or component runs the rule itself", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? entry.name === "__tests__" ? [] : files(join(dir, entry.name))
        : entry.name.endsWith(".tsx") || entry.name.startsWith("use-") ? [join(dir, entry.name)] : [],
    );
  const scanned = [...files("src/components"), ...files("src/app")];
  expect(scanned.length).toBeGreaterThan(500);
  expect(scanned.filter((file) => stripComments(readFileSync(file, "utf8")).includes("assessAdultSupervision("))).toEqual([]);
}, CENSUS_TIMEOUT_MS);
