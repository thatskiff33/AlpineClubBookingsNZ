import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "./support/strip-comments";
import { escapeRegExp } from "@/lib/escape-regexp";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * Census: a set of nights becomes a stay envelope in ONE place (INV-SSOT,
 * INV-DATE-012, INV-DATE-020).
 *
 * The rule is "the earliest night to the morning after the latest", and it is
 * `deriveStayEnvelopeFromNights` / `deriveStayEnvelopeFromNightKeys` in
 * `stay-envelope-from-nights.ts`. Before #5821 a booking edit wrote a guest's
 * `stayStart`/`stayEnd` from the FIRST and LAST element of an unordered night
 * list, so nights read back as 10, 12, 11 stored the range 10 to 12 and left
 * night 12 outside it with no error. The other copies of the rule were
 * routed at the helper afterwards; each sorted its input, but a copy that
 * forgets to is the same defect again.
 *
 * This census scans the code (comments stripped) of every non-test file under
 * `src/` except the helper's own module for the spellings the copies used:
 *
 *  - `parse-plus-one`: `addDaysDateOnly(parseDateOnly(x), 1)`;
 *  - `set-utc-date-plus-one`: `d.setUTCDate(d.getUTCDate() + 1)`;
 *  - `shift-last-element`: a day shift (`addDaysDateOnly`, `addCalendarDays`,
 *    `addDays`, or a local wrapper: `shiftDateKey`, `shiftDateOnly`,
 *    `shiftDateOnlyKey`, `nightAfter`) applied to a last element (`.at(-1)`,
 *    `[xs.length - 1]`, `.pop()`, `.slice(-1)[0]`), to a variable assigned
 *    (optionally through a property read, `.at(-1)!.stayDate`) or
 *    destructured from one or from a min/max `reduce`, or to
 *    `parseDateOnly` of such a variable through one more variable; or such a
 *    variable's `getTime()` plus one day in milliseconds.
 *
 * The last spelling is a heuristic: it sees the shapes the tree has used, not
 * every possible one, and review stays the backstop.
 *
 * ONE KNOWN EXCEPTION, which this census does not see (a min/max loop):
 * `resolveBookingDateEnvelope` in `booking-create-guests.ts`. It is not a
 * night-set envelope but the UNION of half-open ranges: the requested
 * check-in/check-out, each guest's stay range, and each guest's explicit
 * nights. Feeding the ranges in as their end nights would turn an inverted
 * (invalid) range into a valid-looking one instead of passing it on for the
 * create path to refuse, so it keeps its own loop. A hit that is NOT a
 * night-set envelope goes in {@link ALLOWED} with the reason; an entry that no
 * longer matches fails, so the list cannot go stale. An entry is keyed by file
 * and spelling, not by line: it allows that many hits of that spelling
 * anywhere in the file, so a new copy in an allowed file passes only if it
 * also replaces an allowed hit.
 */

const SRC_ROOT = path.resolve(process.cwd(), "src");
const HELPER_MODULE = "src/lib/stay-envelope-from-nights.ts";

type Spelling = "parse-plus-one" | "set-utc-date-plus-one" | "shift-last-element";

/** One allowed occurrence. A file allowed two of one spelling lists it twice. */
type AllowedHit = { file: string; spelling: Spelling; why: string };

const ALLOWED: readonly AllowedHit[] = [
  {
    file: "src/app/(admin)/admin/booking-desk/bed-allocation/page.tsx",
    spelling: "shift-last-element",
    why:
      "the range dialog's default from nights the page has just sorted, kept in calendar-date " +
      "arithmetic on purpose (CT-4, #2870); it stores no range, the server derives that",
  },
  {
    file: "src/app/api/admin/hut-leaders/eligible-members/route.ts",
    spelling: "shift-last-element",
    why: "the suggested range grows one adjacent night at a time and ends ON a night; it builds no envelope",
  },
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

/** The shared day shifts plus the local wrappers around them. */
const ADD_DAYS = String.raw`(?:addDaysDateOnly|addCalendarDays|addDays|shiftDateKey|shiftDateOnlyKey|shiftDateOnly|nightAfter)\(\s*(?:parseDateOnly\(\s*)?`;
const LAST_ELEMENT = String.raw`(?:\.at\(\s*-1\s*\)|\[\s*[\w$.]+\.length\s*-\s*1\s*\]|\.pop\(\s*\)|\.slice\(\s*-1\s*\)\[\s*0\s*\])`;
/** A property read off the last element: `.at(-1)!.stayDate`, `.at(-1)?.stayDate`. */
const PROPERTY_CHAIN = String.raw`(?:!?\??\.[\w$]+)*`;
/** `xs.reduce((a, b) => (a > b ? a : b))`, the min or max of a list. */
const PICKING_REDUCE = String.raw`\.reduce\(\s*\(\s*[\w$]+\s*,\s*[\w$]+\s*\)\s*=>\s*\(?\s*[\w$]+\s*[<>]=?\s*[\w$]+\s*\?\s*[\w$]+\s*:\s*[\w$]+\s*\)?\s*\)`;
/** One day in milliseconds, as a product, a literal or a named constant. */
const DAY_MS = String.raw`(?:24\s*\*\s*60\s*\*\s*60\s*\*\s*1000|86_?400_?000|[A-Z_]*DAY_MS)`;

const PARSE_PLUS_ONE = /addDaysDateOnly\(\s*parseDateOnly\(\s*[^()]*\)\s*,\s*1\s*\)/g;
const SET_UTC_DATE_PLUS_ONE = /\.setUTCDate\(\s*[\w$.]+\.getUTCDate\(\)\s*\+\s*1\s*\)/g;
const SHIFT_LAST_ELEMENT_DIRECT = new RegExp(ADD_DAYS + String.raw`[^(),]*` + LAST_ELEMENT, "g");
/** `const last = xs.at(-1);`, with an optional property read, `!` or `?? fallback`, or a picking reduce. */
const LAST_ELEMENT_ASSIGNMENT = new RegExp(
  String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*[^;=]*?(?:${LAST_ELEMENT}${PROPERTY_CHAIN}|${PICKING_REDUCE})\s*!?\s*(?:\?\?[^;]*)?;`,
  "g",
);
/** `const [first, last] = [xs[0], xs.at(-1)];`: the last name bound to the last element. */
const LAST_ELEMENT_DESTRUCTURING = new RegExp(
  String.raw`(?:const|let|var)\s*\[[^\]=]*?([\w$]+)\s*\]\s*=\s*\[[^;]*?${LAST_ELEMENT}\s*!?\s*\]`,
  "g",
);

/** Variables holding a last element, plus those holding `parseDateOnly` of one. */
function lastElementVariables(code: string): Set<string> {
  const direct = new Set(
    [...code.matchAll(LAST_ELEMENT_ASSIGNMENT), ...code.matchAll(LAST_ELEMENT_DESTRUCTURING)].map(
      (m) => m[1]!,
    ),
  );
  const parsed = [...direct].flatMap((name) =>
    [
      ...code.matchAll(
        new RegExp(
          String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*parseDateOnly\(\s*${escapeRegExp(name)}\s*!?\s*\)`,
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
    const variable = escapeRegExp(name) + String.raw`(?![\w$])`;
    const shifts = [
      new RegExp(ADD_DAYS + variable, "g"),
      new RegExp(String.raw`\b${variable}\.getTime\(\)\s*\+\s*${DAY_MS}`, "g"),
    ];
    for (const shift of shifts) {
      for (const match of code.matchAll(shift)) {
        // A parse-plus-one hit on the same text was already counted.
        if (!/^addDaysDateOnly\(\s*parseDateOnly\(/.test(match[0])) {
          hits.push("shift-last-element");
        }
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
    // The shapes a later copy could take (#5821 review): a non-null assertion,
    // a fallback, destructuring, and a min/max reduce with either shift.
    for (const source of [
      "const last = nightDates.at(-1)!;\nconst end = addDaysDateOnly(last, 1);",
      "const last = nightDates.at(-1) ?? today;\nconst end = addDaysDateOnly(last, 1);",
      "const [first, last] = [sorted[0], sorted.at(-1)];\nreturn addDaysDateOnly(last, 1);",
      "const latest = stayDates.reduce((a, b) => (a > b ? a : b));\nconst to = addDaysDateOnly(latest, 1);",
      "const latest = dates.reduce((a, b) => (a > b ? a : b));\n" +
        "const to = new Date(latest.getTime() + 24 * 60 * 60 * 1000);",
      // A local wrapper around the day shift (#5821 review, ALP-918).
      "const lastNight = allNights.reduce((a, b) => (b > a ? b : a));\nreturn shiftDateKey(lastNight, 1);",
      "const last = stayDates[stayDates.length - 1];\nconst to = nightAfter(last);",
      // A property read off the last element, and the other last-element
      // spellings (ALP-918 review).
      "const lastNight = rows.at(-1)!.stayDate;\nconst end = addDaysDateOnly(lastNight, 1);",
      "const lastNight = rows[rows.length - 1].stayDate;\nconst end = addDaysDateOnly(lastNight, 1);",
      "const lastNight = rows.at(-1)?.stayDate ?? today;\nconst end = addDaysDateOnly(lastNight, 1);",
      "const last = [...stayDates].pop()!;\nconst end = addDaysDateOnly(last, 1);",
      "const last = stayDates.slice(-1)[0];\nconst end = addDaysDateOnly(last, 1);",
      "const end = addDaysDateOnly(stayDates.slice(-1)[0]!, 1);",
    ]) {
      expect(findEnvelopeSpellings(source), source).toEqual(["shift-last-element"]);
    }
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
