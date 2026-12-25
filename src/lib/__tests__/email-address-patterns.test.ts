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

const SHORT = 2_500;
const TIMES_LONGER = 8;

/**
 * Whether `read` takes time in proportion to its text's length. Two times from
 * the same machine are compared, so its speed does not matter: a text 8 times as
 * long takes about 8 times as long, or 64 times when the time grows with the
 * square. The quickest of several runs counts, because a busy machine only ever
 * adds time, and the first run of a regular expression is slower than the rest.
 */
function takesTimeInProportion(read: (text: string) => unknown, textOf: (length: number) => string) {
  const quickest = (text: string, enough = 0) => {
    let best = Infinity;
    for (let run = 0; run < 5 && best > enough; run += 1) {
      const started = process.hrtime.bigint();
      read(text);
      best = Math.min(best, realElapsedMs(started));
    }
    return best;
  };
  const most = quickest(textOf(SHORT)) * TIMES_LONGER * 3;
  return quickest(textOf(SHORT * TIMES_LONGER), most) <= most;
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
