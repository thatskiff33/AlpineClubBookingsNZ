import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

import { productionSourceFiles } from "./support/static-import-graph";
import { stripComments } from "./support/strip-comments";

/**
 * No amount box names dollars or shows a fixed "$" (#5748; `INV-CONFIG-006`,
 * `INV-SSOT`).
 *
 * A club chooses its currency. About twenty forms each wrote their own
 * "Amount ($)" and "Enter an amount in dollars and cents", so a club charging
 * in euros was told to type dollars. Both sentences now come from
 * `src/lib/amount-field-copy.ts`, built from the club's format, and this
 * census refuses a hand-written copy anywhere in production source.
 *
 * It reads source rather than rendering forms because the defect is a string
 * someone types into a new form, and no test of the existing forms can see a
 * form that does not exist yet. `club-format-kernel.test.ts` already refuses a
 * literal currency CODE or locale; this is its counterpart for the dollar
 * sign and the word.
 */

interface WordingRule {
  /** Shown in the failure, so it says what to do instead. */
  readonly name: string;
  readonly pattern: RegExp;
}

const WORDING_RULES: readonly WordingRule[] = [
  {
    name: 'says "dollars and cents": build the refusal with invalidAmountMessage(format, ...)',
    pattern: /dollars?\s+and\s+cents?/gi,
  },
  {
    name: 'a "$" in brackets, as in "Amount ($)", "($ per night)", "(US$)" or "(in $)": build the label with amountFieldLabel(name, format)',
    pattern: /\(\s*(?:in\s+)?[A-Z]{0,3}\$(?![{$\w])/g,
  },
  {
    name: "names the amount in dollars: say what to type with invalidAmountMessage(format, ...), or name no currency",
    pattern: /\bamounts?\s+in\s+dollars\b|\bdollar\s+amounts?\b|\w\s+\(\s*dollars\s*\)|\bby\s+one\s+dollar\b/gi,
  },
  {
    // The word after a word, in prose: "in dollars", "99.99 dollars". Not an
    // identifier (`const dollars`, `, dollars,`, `(dollars)`), which follows a
    // keyword or punctuation, and not another currency's name.
    name: 'says "dollars": name the club\'s currency through its format, or name none',
    pattern:
      /(?<!\b(?:const|let|var|return|typeof|await|New\s+Zealand)\s+)(?<=\b[a-z0-9]+\s+)dollars?\b(?!\s*[=(:])/gi,
  },
  {
    name: 'a "$" on its own beside a box: name the currency in the label with amountFieldLabel(name, format)',
    pattern: />\s*\$\s*<|\{\s*["'`]\$["'`]\s*\}/g,
  },
  {
    name: 'a "$" glued to a plain number: format the amount with formatCents(cents, format)',
    pattern: /\$\$\{\s*formatCentsPlain\b/g,
  },
  {
    name: "a hand-written currency-code label: build it with amountFieldLabel(name, format)",
    pattern:
      /\(\s*\$?\{\s*(?:\w+\.)*currencyCode\s*\}\s*[,)]|,\s*\$?\{\s*(?:\w+\.)*currencyCode\s*\}\s*\)/g,
  },
  {
    name: 'a hand-written "an NZD amount" refusal: build it with invalidAmountMessage(format, ...)',
    pattern: /\$?\{\s*(?:\w+\.)*currencyCode\s*\}\s+amounts?\b/g,
  },
];

interface WordingExemption {
  /** The whole source line the hit is on, trimmed: the exemption covers that text and nothing else. */
  readonly line: string;
  /** Why it is not an amount box's label or refusal. */
  readonly reason: string;
}

/**
 * The hits allowed, each pinned to the EXACT line it is on, with the reason it
 * is not an amount box's label or refusal. A new hit in a listed file, or the
 * listed line reworded into a new shape, still fails; a listed line that no
 * longer hits fails too, so the list cannot outlive its reasons.
 */
const WORDING_EXEMPTIONS = new Map<string, readonly WordingExemption[]>([
  [
    "src/app/api/admin/club-format/route.ts",
    [
      {
        line: '"ISO 4217 code for the currency the club charges in — not a symbol ($) and " +',
        reason:
          "Describes the currency-code setting itself: it tells an officer what a code is by saying what it is not, so the symbol is the subject, not a unit.",
      },
      {
        line: '"not a name (dollars).";',
        reason:
          "The second half of the same sentence about the currency-code setting: the word names what a code is not, not the unit of an amount.",
      },
    ],
  ],
  [
    "src/lib/other-lodge-fees-sync.ts",
    [
      {
        line: "return value instanceof Date ? formatDateOnly(value) : `$${formatCentsPlain(value)}`;",
        reason:
          "Builds the STORED audit details of a Fees-page fill. #5748 changed wording only and stored audit text must not change shape, so the pre-#5748 \"$1200.00\" form is kept on purpose for every club; it is not an amount box's label or refusal.",
      },
    ],
  ],
  [
    "src/lib/booking-invoice-pdf.ts",
    [
      {
        line: "[`Total (${format.currencyCode})`, p.money(data.totalCents), true],",
        reason:
          "The total line of a printed invoice, not an amount box: it already takes the code from the club's format, and the helper's contract is a field label or column heading.",
      },
    ],
  ],
]);

interface WordingHit {
  readonly line: number;
  readonly text: string;
  readonly rule: string;
}

function wordingHits(source: string): WordingHit[] {
  const text = stripComments(source);
  const lines = text.split("\n");
  return WORDING_RULES.flatMap((rule) =>
    [...text.matchAll(rule.pattern)].map((match) => {
      const line = text.slice(0, match.index).split("\n").length;
      return { line, text: lines[line - 1].trim(), rule: rule.name };
    }),
  );
}

describe("amount field wording census (#5748)", () => {
  it("counts the shapes it claims to, and not their near misses", () => {
    const refused = [
      '<Label htmlFor="amount">Amount ($)</Label>',
      '<TableHead>Card Fixed Fee ($)</TableHead>',
      '<Label>Nightly rate ($, optional)</Label>',
      'setError("Enter a fee in dollars and cents, for example 25.00.")',
      "const message = `Enter ${label} in dollars\n  and cents`;",
      'return "Enter the price override as a dollar amount";',
      '<p>Amounts in dollars, matched against the gross amount</p>',
      'error: "The CSV needs an Amount (dollars) column"',
      'aria-label={`Increase ${fieldName} by one dollar`}',
      '<span className="text-muted-foreground">$</span>',
      '<span>\n  $\n</span>',
      '<span>{"$"}</span>',
      "const shown = `$${formatCentsPlain(cents)}`;",
      "<Label>Amount ({currencyCode})</Label>",
      "<Label>Monthly cap ({format.currencyCode})</Label>",
      "const label = `Total (${format.currencyCode})`;",
      "<Label>Flat rate ({currencyCode}, optional)</Label>",
      "<Label>Maximum value (optional, {currencyCode})</Label>",
      // Widened after review (#5754): the word on its own, the sign in any
      // bracket, the singular, and an amount noun built from the code.
      'setError("Enter the rate in dollars.")',
      'refine(ok, "Rates are 0 to 99999.99 dollars, at most two decimal places")',
      "<Label>Nightly rate ($ per night)</Label>",
      "<Label>Price (US$)</Label>",
      "<Label>Budget (in $)</Label>",
      'setError("Enter a whole dollar and cent amount.")',
      "setError(`Enter a valid ${currencyCode} amount for each fee component.`)",
      "<p>Enter a {format.currencyCode} amount</p>",
    ];
    for (const source of refused) {
      // At least one: a sentence can be wrong in two of the ways above at once.
      expect(wordingHits(source).length, source).toBeGreaterThan(0);
    }

    const allowed = [
      // The helper's own calls and what they are given.
      '<Label htmlFor="amount">{amountFieldLabel("Amount", format)}</Label>',
      'setError(invalidAmountMessage(format, { what: "a fee" }))',
      // Money shown through the club's format.
      "<strong>{formatCents(cents, format)}</strong>",
      "const text = `${formatCents(cents, format)} of ${formatCents(total, format)}`;",
      // A plain number with no symbol is what an amount box holds.
      "const value = formatCentsPlain(cents);",
      // The currency code used as data, not as a hand-written label.
      "readInvoices({ invoiceIds, currencyCode: format.currencyCode })",
      "formatCents(cents, { ...format, currencyCode })",
      "<p>In {currencyCode}, up to {formatCents(max, format)}.</p>",
      // A query placeholder and a template interpolation are not money.
      "const sql = `SELECT * FROM t LIMIT ($${values.length})`;",
      "const html = `<h2>${title}</h2>`;",
      // Another currency's name is a fact about that currency.
      "<p>One New Zealand dollar buys 0.92 of the club's currency.</p>",
      "<p>This club's currency is New Zealand dollars.</p>",
      // An identifier is code, not wording.
      "const dollars = cents / 100;",
      "const parsed = parseDollarsToCents(dollars, format);",
      "}, [clearSaveFailure, dollars, failSave, format]);",
      "return dollars === null ? null : Math.round(dollars * 100);",
      "const total = dollars * 100 + cents;",
      "dollars: (cents) => formatDollarsDisplay(cents, format),",
      // A search keyword in quotes, and a hyphenated compound, are not a unit.
      'keywords: ["currency", "dollars", "nzd"],',
      'summary: "Stranded zero-dollar waitlist confirm returned to the waitlist",',
      // A regex back-reference or SQL placeholder after a bracket is not a sign.
      "const sql = `VALUES ($1, $2)`;",
      // A comment may say what the old wording was.
      '// It used to say "Amount ($)" and "in dollars and cents".\nconst x = 1;',
    ];
    for (const source of allowed) {
      expect(wordingHits(source), source).toEqual([]);
    }
  });

  it(
    "finds no amount label or message that names dollars or shows a fixed dollar sign",
    () => {
      const offenders: string[] = [];
      for (const file of productionSourceFiles()) {
        const exempt = new Set((WORDING_EXEMPTIONS.get(file) ?? []).map((entry) => entry.line));
        for (const hit of wordingHits(readFileSync(file, "utf8"))) {
          if (exempt.has(hit.text)) continue;
          offenders.push(`${file}:${hit.line}: ${hit.rule}\n    ${hit.text}`);
        }
      }

      expect(
        offenders,
        "Take the currency from the club's format (src/lib/amount-field-copy.ts):\n" +
          offenders.join("\n"),
      ).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );

  it(
    "keeps every exemption real and reasoned",
    () => {
      const files = new Set(productionSourceFiles());
      for (const [file, entries] of WORDING_EXEMPTIONS) {
        expect(files.has(file), `${file} is exempt but is not a production source file`).toBe(true);
        expect(entries.length, file).toBeGreaterThan(0);
        const hitLines = new Set(wordingHits(readFileSync(file, "utf8")).map((hit) => hit.text));
        for (const { line, reason } of entries) {
          // An exemption whose line no longer hits has outlived its reason.
          expect(hitLines.has(line), `${file}: no hit on the exempt line ${line}`).toBe(true);
          expect(reason.length, `${file} needs a reason someone can check`).toBeGreaterThan(60);
        }
      }
    },
    CENSUS_TIMEOUT_MS,
  );
});
