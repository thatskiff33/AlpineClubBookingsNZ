import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { NARRATIVE_STATES } from "@/lib/__tests__/support/expected-narrative-tones";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * The tone a booking narrative state is shown in has one home,
 * `booking-narrative-tone.ts` (`INV-SSOT-001`, `INV-PAY-177`; ALP-1040). The
 * booking page's banner and the public pay link's card each kept their own
 * state -> tone table until they disagreed on `declined`; this refuses the
 * second table coming back, on those surfaces or a new one.
 *
 * Read as text with comments stripped, over every non-test file under `src/`
 * but the home, in the two shapes the removed copies had:
 *
 *  - a KEYED entry: a state name as an object key whose value, on that line or
 *    the next when the value starts there, names a tone
 *    (`declined: "border-danger-6 bg-danger-3 text-danger-11"`,
 *    `bumped: infoClasses`);
 *  - a BRANCH: a state name compared (`===`, `!==`, `case`) with a tone named
 *    on that line or the three after it
 *    (`state === "balance_owing"\n) {\n return "warning";`).
 *
 * A state named in two words or more (`cancelled_pre_payment`) is looked for
 * in every file. One that is an everyday word (`paid`, `declined`, `unknown`)
 * is looked for only in a file that names a narrative: other vocabularies use
 * the same words with tones of their own (a guest-consent step, a share
 * result).
 *
 * WHAT THIS CANNOT SEE: a table keyed only by everyday-word states in a file
 * that never says "narrative"; a tone reached through a name that is not a
 * tone word (`const amber = ...`); a branch whose tone sits more than three
 * lines below its comparison; a table built some other way (an array of
 * pairs, a `Map`). Both surfaces' tests still hold what they draw to the one
 * pin (`booking-status-banners-tone.test.tsx`, `pay-link-tone.test.tsx`).
 */

const REPO = path.resolve(__dirname, "..", "..", "..");
const HOME = "src/lib/booking-narrative-tone.ts";

const ANY_STATE = NARRATIVE_STATES.join("|");
const TWO_WORD_STATES = new Set<string>(NARRATIVE_STATES.filter((state) => state.includes("_")));
// A tone as the surfaces spell one: the bare word as a string, a tone utility
// class, or a constant named for one (`infoClasses`).
const NAMES_A_TONE =
  /["'`](?:success|warning|danger|info)["'`]|\b(?:text|bg|border)-(?:success|warning|danger|info)-\d+|(?:success|warning|danger|info)Classes\b/i;
const KEYED_ENTRY = new RegExp(`["'\`]?\\b(${ANY_STATE})\\b["'\`]?[ \\t]*:(?!:)[ \\t]*([^\\n]*)(?=(\\n[^\\n]*)?)`, "g");
const BRANCH = new RegExp(`(?:[!=]==?|\\bcase)\\s*["'\`](${ANY_STATE})["'\`]|["'\`](${ANY_STATE})["'\`]\\s*[!=]==?`, "g");
const BRANCH_REACH_LINES = 3;

/** Every place `text` gives a narrative state a tone of its own, as `shape state: source`. */
function secondMapsIn(text: string): string[] {
  const namesANarrative = /narrative/i.test(text);
  const looksFor = (state: string) => namesANarrative || TWO_WORD_STATES.has(state);
  const found: string[] = [];
  for (const match of text.matchAll(KEYED_ENTRY)) {
    const [, state, sameLine, nextLine = ""] = match;
    const value = sameLine.trim() === "" ? nextLine : sameLine;
    if (looksFor(state) && NAMES_A_TONE.test(value)) found.push(`keyed ${state}: ${match[0].trim().replace(/\s+/g, " ")}`);
  }
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    for (const match of line.matchAll(BRANCH)) {
      const state = match[1] ?? match[2];
      const reach = lines.slice(index, index + 1 + BRANCH_REACH_LINES).join("\n");
      if (looksFor(state) && NAMES_A_TONE.test(reach)) found.push(`branch ${state}: ${line.trim()}`);
    }
  });
  return found;
}

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") sourceFiles(full, found);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      found.push(path.relative(REPO, full).split(path.sep).join("/"));
    }
  }
  return found;
}
const read = (file: string) => stripComments(fs.readFileSync(path.join(REPO, file), "utf8"));

describe("a booking narrative state's tone has one home (ALP-1040)", () => {
  it("no file but the home gives a narrative state a tone", { timeout: CENSUS_TIMEOUT_MS }, () => {
    const secondMaps = sourceFiles(path.join(REPO, "src"))
      .filter((file) => file !== HOME)
      .flatMap((file) => secondMapsIn(read(file)).map((found) => `${file}: ${found}`));
    expect(
      secondMaps,
      "INV-SSOT-001: read the tone from bookingNarrativeTone (booking-narrative-tone.ts) instead of choosing one here",
    ).toEqual([]);
  });

  // The scan has to find what it guards: the home is the one file with the shape, in every state.
  it("the scan sees the home's own map, one entry per state", () => {
    const seen = secondMapsIn(read(HOME)).map((found) => found.split(":")[0]);
    expect(seen).toEqual(NARRATIVE_STATES.map((state) => `keyed ${state}`));
  });

  it("the scan sees both shapes the removed copies had, and passes a branch that names no tone", () => {
    const bannerCopy = `import type { BookingNarrativeState } from "@/lib/booking-narrative";
const infoClasses = "border-info-6 bg-info-3 text-info-11";
const narrativeBannerClasses: Record<string, string> = {
  declined: "border-danger-6 bg-danger-3 text-danger-11",
  organiser_pays: infoClasses,
  cancelled_pre_payment:
    "border-warning-6 bg-warning-3 text-warning-11",
};`;
    expect(secondMapsIn(bannerCopy).map((found) => found.split(":")[0])).toEqual([
      "keyed declined",
      "keyed organiser_pays",
      "keyed cancelled_pre_payment",
    ]);

    const payLinkCopy = `export function toneForState(state: string) {
  if (state === "cancelled_post_payment" ||
    state === "balance_owing"
  ) {
    return "warning";
  }
  return "info";
}`;
    expect(secondMapsIn(payLinkCopy).map((found) => found.split(":")[0])).toEqual([
      "branch cancelled_post_payment",
      "branch balance_owing",
    ]);

    const rebookButton = `const narrative = context.narrative;
const showRebook = context.state === "bumped" || context.state === "cancelled_pre_payment";`;
    expect(secondMapsIn(rebookButton)).toEqual([]);
  });

  it("an everyday-word state is another vocabulary's word in a file that names no narrative", () => {
    const consentStep = `if (step === "declined") return <p className="text-danger-11">You said no.</p>;`;
    expect(secondMapsIn(consentStep)).toEqual([]);
    expect(secondMapsIn(`const { bookingNarrative } = history;\n${consentStep}`)).toEqual([
      `branch declined: ${consentStep}`,
    ]);
  });
});
