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
    pattern: /dollars\s+and\s+cents/gi,
  },
  {
    name: 'a "$" in brackets, as in "Amount ($)": build the label with amountFieldLabel(name, format)',
    pattern: /\(\s*\$\s*[),]/g,
  },
  {
    name: "names the amount in dollars: say what to type with invalidAmountMessage(format, ...), or name no currency",
    pattern: /\bamounts?\s+in\s+dollars\b|\bdollar\s+amounts?\b|\w\s+\(\s*dollars\s*\)|\bby\s+one\s+dollar\b/gi,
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
];

/**
 * Files allowed a fixed number of hits, each with the reason it is not an
 * amount box's label or refusal. A count, not a blanket pass, so a NEW hit in
 * a listed file still fails.
 */
const WORDING_EXEMPTIONS = new Map<string, { hits: number; reason: string }>([
  [
    "src/app/api/admin/club-format/route.ts",
    {
      hits: 2,
      reason:
        'Describes the currency-code setting itself: "not a symbol ($) and not a name (dollars)" tells an officer what a code is, so the symbol is the subject, not a unit.',
    },
  ],
  [
    "src/lib/other-lodge-fees-sync.ts",
    {
      hits: 2,
      reason:
        'Both write the central server\'s own bound and values as "$" plus a plain number: one is a status notice shared by two routes and the AI app surface, the other is text STORED in the audit log, which #5748 (wording only, nothing stored changes) may not alter.',
    },
  ],
  [
    "src/lib/booking-invoice-pdf.ts",
    {
      hits: 1,
      reason:
        "The total line of a printed invoice, not an amount box: it already takes the code from the club's format, and the helper's contract is a field label or column heading.",
    },
  ],
]);

function wordingHits(source: string): string[] {
  const text = stripComments(source);
  return WORDING_RULES.flatMap((rule) =>
    [...text.matchAll(rule.pattern)].map((match) => {
      const line = text.slice(0, match.index).split("\n").length;
      return `line ${line}: ${rule.name}`;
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
    ];
    for (const source of refused) {
      expect(wordingHits(source), source).toHaveLength(1);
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
        const hits = wordingHits(readFileSync(file, "utf8"));
        const allowed = WORDING_EXEMPTIONS.get(file)?.hits ?? 0;
        if (hits.length === allowed) continue;
        offenders.push(
          `${file}: ${hits.length} hit(s), ${allowed} allowed\n    ${hits.join("\n    ")}`,
        );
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
      for (const [file, { hits, reason }] of WORDING_EXEMPTIONS) {
        expect(files.has(file), `${file} is exempt but is not a production source file`).toBe(true);
        // An exemption that no longer matches anything has outlived its reason.
        expect(wordingHits(readFileSync(file, "utf8")), file).toHaveLength(hits);
        expect(hits, file).toBeGreaterThan(0);
        expect(reason.length, `${file} needs a reason someone can check`).toBeGreaterThan(60);
      }
    },
    CENSUS_TIMEOUT_MS,
  );
});
