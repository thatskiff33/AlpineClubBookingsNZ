import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * Census: a set of nights becomes a stay envelope in ONE place (INV-SSOT,
 * INV-DATE-012, INV-DATE-020).
 *
 * The rule is "the earliest night to the morning after the latest", and it is
 * `deriveStayEnvelopeFromNights` / `deriveStayEnvelopeFromNightKeys` in
 * `booking-guest-stay-ranges.ts`. Before #5821 a booking edit wrote a guest's
 * `stayStart`/`stayEnd` from the FIRST and LAST element of an unordered night
 * list, so nights read back as 10, 12, 11 stored the range 10 to 12 and left
 * night 12 outside it with no error. Eleven further copies of the rule were
 * routed at the helper afterwards; each sorted its input, but a copy that
 * forgets to is the same defect again.
 *
 * This census scans the code (comments stripped) of every non-test file under
 * `src/` except the helper's own module for the spellings the copies used:
 *
 *  - `parse-plus-one`: `addDaysDateOnly(parseDateOnly(x), 1)`;
 *  - `set-utc-date-plus-one`: `d.setUTCDate(d.getUTCDate() + 1)`;
 *  - `shift-last-element`: `addDaysDateOnly`, `addCalendarDays` or `addDays`
 *    applied to a last element (`.at(-1)`, `[xs.length - 1]`), to a variable
 *    assigned from one, or to `parseDateOnly` of such a variable through one
 *    more variable.
 *
 * The last spelling is a heuristic: it sees the shapes the tree has used, not
 * every possible one, and review stays the backstop. A hit that is NOT a
 * night-set envelope goes in {@link ALLOWED} with the reason; an entry that no
 * longer matches fails, so the list cannot go stale.
 */

const SRC_ROOT = path.resolve(process.cwd(), "src");
const HELPER_MODULE = "src/lib/booking-guest-stay-ranges.ts";

type Spelling = "parse-plus-one" | "set-utc-date-plus-one" | "shift-last-element";

/** One allowed occurrence. A file allowed two of one spelling lists it twice. */
type AllowedHit = { file: string; spelling: Spelling; why: string };

const ALLOWED: readonly AllowedHit[] = [
  {
    file: "src/lib/admin-family-group-requests-service.ts",
    spelling: "set-utc-date-plus-one",
    why: "the UTC day after an instant, to bound a same-day timestamp query; no nights involved",
  },
  {
    file: "src/lib/bed-allocation-board-window.ts",
    spelling: "parse-plus-one",
    why: "collapseNightRuns asks whether the next night is adjacent to a run; it builds no envelope",
  },
  {
    file: "src/lib/bed-allocation-range-report.ts",
    spelling: "parse-plus-one",
    why: "the same adjacency test for a night-run label",
  },
  {
    file: "src/lib/xero-booking-repair-load.ts",
    spelling: "parse-plus-one",
    why: "nextDateOnly: the exclusive bound after one validated day, not a night set",
  },
];

const ADD_DAYS = String.raw`(?:addDaysDateOnly|addCalendarDays|addDays)\(\s*(?:parseDateOnly\(\s*)?`;
const LAST_ELEMENT = String.raw`(?:\.at\(\s*-1\s*\)|\[\s*[\w$.]+\.length\s*-\s*1\s*\])`;

const PARSE_PLUS_ONE = /addDaysDateOnly\(\s*parseDateOnly\(\s*[^()]*\)\s*,\s*1\s*\)/g;
const SET_UTC_DATE_PLUS_ONE = /\.setUTCDate\(\s*[\w$.]+\.getUTCDate\(\)\s*\+\s*1\s*\)/g;
const SHIFT_LAST_ELEMENT_DIRECT = new RegExp(ADD_DAYS + String.raw`[^(),]*` + LAST_ELEMENT, "g");
const LAST_ELEMENT_ASSIGNMENT = new RegExp(
  String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*[^;=]*?` + LAST_ELEMENT + String.raw`\s*;`,
  "g",
);

function escapeRegExp(text: string): string {
  return text.replace(/[$]/g, "\\$");
}

/** Variables holding a last element, plus those holding `parseDateOnly` of one. */
function lastElementVariables(code: string): Set<string> {
  const direct = new Set([...code.matchAll(LAST_ELEMENT_ASSIGNMENT)].map((m) => m[1]!));
  const parsed = [...direct].flatMap((name) =>
    [
      ...code.matchAll(
        new RegExp(
          String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*parseDateOnly\(\s*${escapeRegExp(name)}\s*\)`,
          "g",
        ),
      ),
    ].map((m) => m[1]!),
  );
  return new Set([...direct, ...parsed]);
}

/** Every occurrence of the rule's spellings in one file's code. */
function findEnvelopeSpellings(code: string): Spelling[] {
  const hits: Spelling[] = [
    ...[...code.matchAll(PARSE_PLUS_ONE)].map((): Spelling => "parse-plus-one"),
    ...[...code.matchAll(SET_UTC_DATE_PLUS_ONE)].map((): Spelling => "set-utc-date-plus-one"),
    ...[...code.matchAll(SHIFT_LAST_ELEMENT_DIRECT)].map((): Spelling => "shift-last-element"),
  ];
  for (const name of lastElementVariables(code)) {
    const shift = new RegExp(ADD_DAYS + escapeRegExp(name) + String.raw`(?![\w$])`, "g");
    for (const match of code.matchAll(shift)) {
      // A parse-plus-one hit on the same text was already counted.
      if (!/^addDaysDateOnly\(\s*parseDateOnly\(/.test(match[0])) {
        hits.push("shift-last-element");
      }
    }
  }
  return hits;
}

function allSourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : allSourceFiles(absolute);
    }
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [absolute]
      : [];
  });
}

function key(file: string, spelling: Spelling): string {
  return `${file} :: ${spelling}`;
}

function countBy(keys: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  return counts;
}

describe("stay-envelope derivation census", () => {
  it("recognises each spelling the inline copies used", () => {
    // The pre-#5821 and pre-routing shapes, verbatim in substance.
    expect(
      findEnvelopeSpellings(
        "const lastNight = guest.nights.at(-1);\n" +
          "const end = addDaysDateOnly(parseDateOnly(lastNight), 1);",
      ),
    ).toEqual(["parse-plus-one"]);
    expect(
      findEnvelopeSpellings(
        "const stayEnd = parseDateOnly(lastNightKey);\n" +
          "stayEnd.setUTCDate(stayEnd.getUTCDate() + 1);",
      ),
    ).toEqual(["set-utc-date-plus-one"]);
    expect(
      findEnvelopeSpellings("const end = addDaysDateOnly(parseDateOnly(keys.at(-1)!), 1);"),
    ).toEqual(["shift-last-element"]);
    expect(
      findEnvelopeSpellings("const end = addCalendarDays(keys[keys.length - 1], 1);"),
    ).toEqual(["shift-last-element"]);
    expect(
      findEnvelopeSpellings(
        "const lastNightKey = allNightKeys.at(-1);\n" +
          "const lastNight = parseDateOnly(lastNightKey);\n" +
          "const end = addDaysDateOnly(lastNight, 1);",
      ),
    ).toEqual(["shift-last-element"]);
  });

  it("does not flag a day shift of something that is not a last element", () => {
    expect(
      findEnvelopeSpellings(
        "const from = addDaysDateOnly(parseDateOnly(key), shiftDays);\n" +
          "const prior = addDaysDateOnly(startDate, -1);",
      ),
    ).toEqual([]);
  });

  it(
    "finds no envelope derived outside the helper except the allowed hits",
    () => {
      const found = allSourceFiles(SRC_ROOT).flatMap((absolute) => {
        const file = path.relative(process.cwd(), absolute).split(path.sep).join("/");
        if (file === HELPER_MODULE) return [];
        const code = stripComments(fs.readFileSync(absolute, "utf8"));
        return findEnvelopeSpellings(code).map((spelling) => key(file, spelling));
      });
      const foundCounts = countBy(found);
      const allowedCounts = countBy(ALLOWED.map((entry) => key(entry.file, entry.spelling)));

      // A new copy of the rule: route it through deriveStayEnvelopeFromNightKeys
      // (or deriveStayEnvelopeFromNights), or, if it is not a night-set
      // envelope, add it to ALLOWED with the reason.
      const unexpected = [...foundCounts].filter(
        ([k, count]) => count > (allowedCounts.get(k) ?? 0),
      );
      // An allowed hit the code no longer contains: delete the entry.
      const stale = [...allowedCounts].filter(
        ([k, count]) => count > (foundCounts.get(k) ?? 0),
      );
      expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] });
    },
    CENSUS_TIMEOUT_MS,
  );
});
