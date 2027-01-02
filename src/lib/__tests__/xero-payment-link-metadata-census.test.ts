import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { balancedBrackets, expressionAt } from "./support/balanced-brackets";
import { blankLiterals } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

// #5749 (`INV-MONEY`, `INV-SSOT`): every writer of a payment link whose amount
// is read (`INVOICE_PAYMENT`, `SUPPLEMENTARY_INVOICE_PAYMENT`) stores it in one
// shape, integer cents under `amountCents`, through one builder, so the one
// reader (`readPaymentLinkAmountCents`) can read every link they store. Before
// this, the first run, its replay and both inbound syncs stored Xero's dollars
// as `amount` while the PARTIAL repair stored `amountCents`, and the
// settled-cash audit, which knew only `amount`, could not read a repaired
// invoice's link. The three inbound syncs, which hold Xero's dollars, call the
// builder that converts them itself (`invoicePaymentLinkMetadataFromXero`), so
// none of them passes an amount at all. The other roles' own outbound writers
// build their metadata by hand, in cents. No writer stores dollars.
//
// Scope and method:
// - `src/`, `scripts/` and `prisma/` (the roots the money lint rule covers),
//   tests excluded: a literal in a test writes no row. No script or seed writes
//   a payment link today; one that starts to fails here until it is classified.
// - A WRITE SITE is the `metadata` of an object literal that also says
//   `xeroObjectType: "PAYMENT"` (a link handed to the link funnel), or of an
//   argument shaped like `createXeroPaymentForInvoice`'s parameters, under that
//   name or a dependency's (it passes `metadata` through to the link it writes). A `metadata` that is a JSON filter
//   (`{ path, equals }`) or a `select` flag is a read and is ignored.
// - The writers #5749 moved onto a builder must call it at every site, and an
//   inbound sync must call the one that takes Xero's payment; no write site
//   anywhere may store a dollar `amount` key; and the full set of write sites
//   is pinned per file, so a new writer is classified in review rather than
//   arriving silently.
//
// What it CANNOT see: metadata assembled elsewhere and handed over as an
// identifier (each such site is pinned by its expression below), a link
// written by raw SQL (there is none; `.sql` migrations are not scanned and none
// writes one), a PAYMENT link whose `xeroObjectType` is
// a variable rather than the literal, or an `update` whose `data` carries the
// metadata while only its `where` names PAYMENT (the one such write,
// `writeActivePaymentLink` in `xero-inbound/deleted-payment-links.ts`, stores
// back the metadata it read with its own markers changed, so it keeps
// whichever shape the link had).

const SOURCE_EXTENSIONS = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST_FILE = /\.(?:test|spec)\.[^./]+$/;
/** The roots scanned, relative to the repository: the same three the money lint rule covers. */
const SCANNED_ROOTS = ["src", "scripts", "prisma"];
/** The builder for a caller holding the app's own integer cents. */
const BUILDER = "invoicePaymentLinkMetadata(";
/** The builder for a caller holding a payment as Xero reported it: it converts Xero's dollars itself. */
const FROM_XERO_BUILDER = "invoicePaymentLinkMetadataFromXero(";
/** `createXeroPaymentForInvoice`'s parameters that mark a call to it, whatever it is called locally. */
const PAYMENT_PARAMS_KEYS = ["invoiceId", "amountCents", "idempotencyKey", "role", "metadata"];

/** The outbound writers of a link whose amount is read, which hold cents: every site in them must call the builder. */
const CENTS_BUILDER_WRITER_FILES = [
  // First run and replay of a booking invoice's card payment.
  "src/lib/xero-primary-invoice-payment-link.ts",
  // The PARTIAL repair (through `createXeroPaymentForInvoice`).
  "src/lib/xero-operation-retry.ts",
  // A supplementary invoice's card payment, which the PARTIAL repair's check reads.
  "src/lib/xero-supplementary-invoices.ts",
];

/**
 * The inbound syncs, which hold Xero's dollars: every site in them must call
 * the builder that takes Xero's payment and converts inside, so a dollar
 * figure is never handed over where cents are wanted (it would store a
 * hundredth of the amount).
 */
const FROM_XERO_BUILDER_WRITER_FILES = [
  // Writes the payments of an invoice it reads.
  "src/lib/xero-inbound/invoice.ts",
  // Also rewrites a payment link of any role.
  "src/lib/xero-inbound/payment.ts",
  // The `REFUND_PAYMENT` links of a credit note it reads.
  "src/lib/xero-inbound/credit-note.ts",
];

const REQUIRED_BUILDER = new Map<string, string>([
  ...CENTS_BUILDER_WRITER_FILES.map((file) => [file, BUILDER] as const),
  ...FROM_XERO_BUILDER_WRITER_FILES.map((file) => [file, FROM_XERO_BUILDER] as const),
]);

/**
 * Every write site, per file, by the expression it stores: a builder call, a
 * literal by its sorted top-level keys, anything else by its text. A new site,
 * or a changed shape, fails until it is classified here.
 */
const KNOWN_WRITE_SITES: Record<string, string[]> = {
  ...Object.fromEntries([...REQUIRED_BUILDER].map(([file, builder]) => [file, [builder]])),
  // Roles neither reader of a link's amount reads, written by hand in cents.
  "src/lib/additional-capture-receipt-send.ts": [
    "receiptLegMetadata(leg, index, input.paymentIntentId)",
    "receiptLegMetadata(leg, index, input.paymentIntentId)",
  ],
  // #4380: the cut-over stamp (`notesRefunds`) beside the cents.
  "src/lib/credit-release-xero-payment.ts": ["{ amountCents, invoiceId, notesRefunds, paymentIntentId }"],
  "src/lib/xero-card-refund-reversal-invoice.ts": ["{ amountCents, bookingId, closeTaskId, invoiceId }"],
  "src/lib/xero-kept-late-capture-invoice.ts": ["{ amountCents, invoiceId }"],
  "src/lib/xero-refund-note-settlement.ts": ["{ amountCents, creditNoteId, invoiceId }"],
  // ALP-1394: a joining fee's payment, beside its receipt. Merged, so a fuller read's amount stays; the amount that counts is the receipt's.
  "src/lib/subscription-xero-receipts.ts": ["{ invoiceId }"],
  // The `where` of a guarded update: a JSON filter matching the stored metadata exactly (see "CANNOT see").
  "src/lib/xero-inbound/deleted-payment-links.ts": ["sameMetadata(metadata)"],
  // `createXeroPaymentForInvoice` passes its caller's metadata through; its callers are the sites above.
  "src/lib/xero-invoice-payments.ts": ["params.metadata"],
};

function collectSourceFiles(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__") continue;
      collectSourceFiles(full, out);
    } else if (SOURCE_EXTENSIONS.test(entry.name) && !TEST_FILE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** The top-level `key: value` pairs of the object literal `source[open..]`. */
function topLevelProperties(source: string, masked: string, open: number): Map<string, { value: string | null }> {
  const { end } = balancedBrackets(source, open, masked);
  const properties = new Map<string, { value: string | null }>();
  let depth = 0;
  let atKey = true;
  for (let index = open + 1; index < end; index += 1) {
    const char = masked[index]!;
    if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (char === "," && depth === 0) atKey = true;
    if (depth !== 0 || !atKey || !/[A-Za-z_$.]/.test(char)) continue;
    const match = /^(\.\.\.)?([A-Za-z_$][\w$]*)\s*(:)?/.exec(masked.slice(index));
    if (!match) continue;
    atKey = false;
    if (match[1]) {
      index += match[0].length - 1;
      continue;
    }
    if (match[3]) {
      const { text, end: valueEnd } = expressionAt(source, index + match[0].length, masked);
      properties.set(match[2]!, { value: text.trim() });
      index = valueEnd - 1;
    } else {
      properties.set(match[2]!, { value: null });
      index += match[0].length - 1;
    }
  }
  return properties;
}

/** The offset of the `{` opening the object literal holding `at`. */
function enclosingObjectOpen(masked: string, at: number): number {
  let depth = 0;
  for (let index = at; index >= 0; index -= 1) {
    const char = masked[index]!;
    if (")]}".includes(char)) depth += 1;
    else if ("([{".includes(char)) {
      if (depth === 0) return char === "{" ? index : -1;
      depth -= 1;
    }
  }
  return -1;
}

interface WriteSite {
  file: string;
  line: number;
  /** The stored expression: a builder call, or a literal's sorted keys. */
  shape: string;
  /** Whether a literal stores Xero's dollars under `amount`. */
  storesDollarAmount: boolean;
}

function shapeOf(source: string, masked: string, value: string, valueAt: number): Omit<WriteSite, "file" | "line"> {
  for (const builder of [BUILDER, FROM_XERO_BUILDER]) {
    if (value.startsWith(builder)) return { shape: builder, storesDollarAmount: false };
  }
  if (value.startsWith("{")) {
    const keys = [...topLevelProperties(source, masked, valueAt).keys()].sort();
    return { shape: `{ ${keys.join(", ")} }`, storesDollarAmount: keys.includes("amount") };
  }
  return { shape: value.replace(/\s+/g, " "), storesDollarAmount: false };
}

function isRead(value: string | null): boolean {
  if (value === null || value === "true" || value === "false") return value !== null;
  return /^\{\s*(?:path|equals)\s*:/.test(value);
}

function writeSitesIn(file: string, source: string): WriteSite[] {
  const masked = blankLiterals(source);
  const sites: WriteSite[] = [];
  const opens = new Set<number>();
  // `xeroObjectType: "PAYMENT"`: the literal survives masking only as `""`, so match the raw text where the mask keeps the key.
  for (const match of source.matchAll(/\bxeroObjectType\s*:\s*"PAYMENT"/g)) {
    if (!masked.startsWith("xeroObjectType", match.index)) continue;
    const open = enclosingObjectOpen(masked, match.index - 1);
    if (open >= 0) opens.add(open);
  }
  // A payment sent through `createXeroPaymentForInvoice`, by that name or a dependency's: an argument with its parameter shape.
  for (const match of masked.matchAll(/\(\s*\{/g)) {
    const open = match.index + match[0].length - 1;
    const keys = topLevelProperties(source, masked, open);
    if (PAYMENT_PARAMS_KEYS.every((key) => keys.has(key))) opens.add(open);
  }
  for (const open of opens) {
    const metadata = topLevelProperties(source, masked, open).get("metadata");
    if (!metadata || isRead(metadata.value)) continue;
    const value = metadata.value ?? "metadata";
    const keyAt = masked.indexOf("metadata", open);
    const valueAt = masked.indexOf(value[0]!, masked.indexOf(":", keyAt) + 1);
    sites.push({
      file,
      line: source.slice(0, valueAt).split("\n").length,
      ...shapeOf(source, masked, value, valueAt),
    });
  }
  return sites.sort((a, b) => a.line - b.line);
}

describe("#5749 Xero payment link metadata census", () => {
  const root = process.cwd();
  const filesByRoot = new Map(SCANNED_ROOTS.map((scanned) => [scanned, collectSourceFiles(join(root, scanned), [])]));
  const sites = [...filesByRoot.values()].flat().flatMap((full) => {
    const source = readFileSync(full, "utf8");
    if (!source.includes("metadata")) return [];
    return writeSitesIn(relative(root, full).split("\\").join("/"), source);
  });

  it("finds the write sites it is meant to see, and reads every root it scans", { timeout: CENSUS_TIMEOUT_MS }, () => {
    // A scanner that went blind would pass every check below.
    for (const file of REQUIRED_BUILDER.keys()) expect(sites.some((site) => site.file === file)).toBe(true);
    for (const [scanned, files] of filesByRoot) expect(files.length, `source files under ${scanned}/`).toBeGreaterThan(0);
  });

  it("sees a payment link written from a script or a seed, not only from src/", () => {
    // No script or seed writes one today, so the scanner is shown a made-up one under each root.
    const literal = 'await upsert({ xeroObjectType: "PAYMENT", role: "REFUND_PAYMENT", metadata: { creditNoteId, amount: payment.amount } });';
    for (const file of ["scripts/backfill-example.ts", "prisma/seed-example.ts"]) {
      expect(writeSitesIn(file, literal)).toEqual([{ file, line: 1, shape: "{ amount, creditNoteId }", storesDollarAmount: true }]);
    }
  });

  it("builds the metadata through its builder at every site of a writer #5749 moved: Xero's payment for an inbound sync, cents for the rest", () => {
    const offenders = sites
      .filter((site) => REQUIRED_BUILDER.has(site.file) && site.shape !== REQUIRED_BUILDER.get(site.file))
      .map((site) => `${site.file}:${site.line} stores ${site.shape}, not ${REQUIRED_BUILDER.get(site.file)}...)`);
    expect(offenders).toEqual([]);
  });

  it("stores no dollar `amount` the reader would have to convert, anywhere", () => {
    const offenders = sites
      .filter((site) => site.storesDollarAmount)
      .map((site) => `${site.file}:${site.line} stores ${site.shape}`);
    expect(offenders).toEqual([]);
  });

  it("knows every payment link metadata write site", () => {
    const found: Record<string, string[]> = {};
    for (const site of sites) (found[site.file] ??= []).push(site.shape);
    expect(found).toEqual(KNOWN_WRITE_SITES);
  });
});
