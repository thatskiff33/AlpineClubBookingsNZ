import { describe, expect, it } from "vitest";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { EMAIL_ADDRESS_VALUE_PATTERNS } from "@/lib/email-address-patterns";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";

/** The address rule in its plainest form, sought from every character: right, but slow. */
const PLAIN_RULE = [
  /[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+/,
  /[^\s@/\\%]+%40[^\s@/\\%]+\.[^\s@/\\%]+/,
];

/** Every text of up to `length` of these pieces: each kind of character the rule tells apart. */
function* everyText(length: number, text = ""): Generator<string> {
  yield text;
  if (length === 0) return;
  for (const piece of ["a", ".", "@", "%40", "%", "/", "\\", " "]) {
    yield* everyText(length - 1, text + piece);
  }
}

const SHORT = 2_000;
const TIMES_LONGER = 8;
const ROUNDS = 25;

/**
 * Whether `read` takes time in proportion to its text's length. A text 8 times
 * as long is timed against 8 readings of the short one on the same machine, so
 * its speed does not matter: the two are about equal, or 8 times apart when the
 * time grows with the square. Both take about as long, so a busy machine
 * interrupts both alike. They take turns, and the quickest of each counts,
 * because an interruption only ever adds time.
 */
function takesTimeInProportion(read: (text: string) => unknown, textOf: (length: number) => string) {
  const elapsed = (text: string, times: number) => {
    const started = process.hrtime.bigint();
    for (let time = 0; time < times; time += 1) read(text);
    return realElapsedMs(started);
  };
  const short = textOf(SHORT);
  const long = textOf(SHORT * TIMES_LONGER);
  // The first run of a regular expression is slower than the rest.
  elapsed(short, TIMES_LONGER);
  let quickestShort = Infinity;
  let quickestLong = Infinity;
  for (let round = 0; round < ROUNDS; round += 1) {
    quickestShort = Math.min(quickestShort, elapsed(short, TIMES_LONGER));
    quickestLong = Math.min(quickestLong, elapsed(long, 1));
    if (quickestLong <= quickestShort * 3) return true;
  }
  return false;
}

const repeated = (part: string) => (length: number) => part.repeat(Math.ceil(length / part.length));

describe("email address patterns", () => {
  it("find the address that the plain rule finds, in every short text", () => {
    const different: string[] = [];
    const found = [0, 0];
    for (const text of everyText(6)) {
      EMAIL_ADDRESS_VALUE_PATTERNS.forEach((pattern, index) => {
        const expected = PLAIN_RULE[index].exec(text);
        const actual = pattern.exec(text);
        if (expected) found[index] += 1;
        if (actual?.index !== expected?.index || actual?.[0] !== expected?.[0]) different.push(text);
      });
    }
    expect(different).toEqual([]);
    expect(Math.min(...found)).toBeGreaterThan(200);
  });

  describe("take time in proportion to the text's length (ALP-1105)", () => {
    const PARTS = ["a", ".", "?token", "%25"];

    it.each(PARTS)("each pattern, on a long run of %j", (part) => {
      for (const pattern of EMAIL_ADDRESS_VALUE_PATTERNS) {
        expect(takesTimeInProportion((text) => pattern.test(text), repeated(part))).toBe(true);
      }
    }, 60_000);

    it.each(PARTS)("the log redactor, on a long run of %j with and without an at sign", (part) => {
      const run = repeated(part);
      for (const [before, after] of [["", ""], ["", "@"], ["", "%40"], ["a@", ""], ["a%40", ""]]) {
        expect(
          takesTimeInProportion(redactSensitiveText, (length) => before + run(length) + after),
        ).toBe(true);
      }
    }, 60_000);
  });
});
