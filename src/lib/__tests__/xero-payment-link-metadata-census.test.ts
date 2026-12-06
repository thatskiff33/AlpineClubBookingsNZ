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
// invoice's link. The other roles' own writers build their metadata by hand, in
// cents, and one still stores dollars (`DOLLAR_AMOUNT_EXCEPTIONS`).
//
// Scope and method:
// - `src/` only, tests excluded: a literal in a test writes no row.
// - A WRITE SITE is the `metadata` of an object literal that also says
//   `xeroObjectType: "PAYMENT"` (a link handed to the link funnel), or of an
//   argument shaped like `createXeroPaymentForInvoice`'s parameters, under that
//   name or a dependency's (it passes `metadata` through to the link it writes). A `metadata` that is a JSON filter
//   (`{ path, equals }`) or a `select` flag is a read and is ignored.
// - The writers #5749 moved onto the builder must call it at every site; no
//   write site anywhere may store a dollar `amount` key, bar the one pinned
//   below; and the full set of write sites is pinned per file, so a new writer
//   is classified in review rather than arriving silently.
//
// What it CANNOT see: metadata assembled elsewhere and handed over as an
// identifier (each such site is pinned by its expression below), a link
// written by raw SQL (there is none), a PAYMENT link whose `xeroObjectType` is
// a variable rather than the literal, or an `update` whose `data` carries the
// metadata while only its `where` names PAYMENT (the one such write,
// `writeActivePaymentLink` in `xero-inbound/deleted-payment-links.ts`, stores
// back the metadata it read with its own markers changed, so it keeps
// whichever shape the link had).

const SOURCE_EXTENSIONS = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const TEST_FILE = /\.(?:test|spec)\.[^./]+$/;
const BUILDER = "invoicePaymentLinkMetadata(";
/** `createXeroPaymentForInvoice`'s parameters that mark a call to it, whatever it is called locally. */
const PAYMENT_PARAMS_KEYS = ["invoiceId", "amountCents", "idempotencyKey", "role", "metadata"];

/** The writers of a link whose amount is read: every site in them must call the builder. */
const BUILDER_WRITER_FILES = [
  // First run and replay of a booking invoice's card payment.
  "src/lib/xero-primary-invoice-payment-link.ts",
  // The PARTIAL repair (through `createXeroPaymentForInvoice`).
  "src/lib/xero-operation-retry.ts",
  // A supplementary invoice's card payment, which the PARTIAL repair's check reads.
  "src/lib/xero-supplementary-invoices.ts",
  // The inbound syncs: the invoice sync writes the payments of an invoice it
  // reads; the payment sync also rewrites a payment link of any role.
  "src/lib/xero-inbound/invoice.ts",
  "src/lib/xero-inbound/payment.ts",
];

/**
 * Every write site, per file, by the expression it stores: a builder call, a
 * literal by its sorted top-level keys, anything else by its text. A new site,
 * or a changed shape, fails until it is classified here.
 */
const KNOWN_WRITE_SITES: Record<string, string[]> = {
  ...Object.fromEntries(BUILDER_WRITER_FILES.map((file) => [file, [BUILDER]])),
  // Roles neither reader of a link's amount reads, written by hand in cents.
  "src/lib/additional-capture-receipt-send.ts": [
    "receiptLegMetadata(leg, index, input.paymentIntentId)",
    "receiptLegMetadata(leg, index, input.paymentIntentId)",
  ],
  "src/lib/credit-release-xero-payment.ts": ["{ amountCents, invoiceId, paymentIntentId }"],
  "src/lib/xero-card-refund-reversal-invoice.ts": ["{ amountCents, bookingId, closeTaskId, invoiceId }"],
  "src/lib/xero-kept-late-capture-invoice.ts": ["{ amountCents, invoiceId }"],
  "src/lib/xero-refund-note-settlement.ts": ["{ amountCents, creditNoteId, invoiceId }"],
  // The inbound credit-note sync's REFUND_PAYMENT link: see DOLLAR_AMOUNT_EXCEPTIONS.
  "src/lib/xero-inbound/credit-note.ts": ["{ amount, creditNoteId, date, paymentType, status }"],
  // The `where` of a guarded update: a JSON filter matching the stored metadata exactly (see "CANNOT see").
  "src/lib/xero-inbound/deleted-payment-links.ts": ["sameMetadata(metadata)"],
  // `createXeroPaymentForInvoice` passes its caller's metadata through; its callers are the sites above.
  "src/lib/xero-invoice-payments.ts": ["params.metadata"],
};

/**
 * Write sites allowed to store Xero's dollars as `amount`. Only a
 * `REFUND_PAYMENT` link, which neither reader of a link's amount reads; moving
 * it to cents is its own change, a follow-up of #5749. Keep this shrinking.
 */
const DOLLAR_AMOUNT_EXCEPTIONS = ["src/lib/xero-inbound/credit-note.ts"];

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
  if (value.startsWith(BUILDER)) return { shape: BUILDER, storesDollarAmount: false };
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
  const sites = collectSourceFiles(join(root, "src"), []).flatMap((full) => {
    const source = readFileSync(full, "utf8");
    if (!source.includes("metadata")) return [];
    return writeSitesIn(relative(root, full).split("\\").join("/"), source);
  });

  it("finds the write sites it is meant to see", { timeout: CENSUS_TIMEOUT_MS }, () => {
    // A scanner that went blind would pass every check below.
    for (const file of BUILDER_WRITER_FILES) expect(sites.some((site) => site.file === file)).toBe(true);
  });

  it("builds the metadata through the one builder at every site of a writer whose link's amount is read", () => {
    const offenders = sites
      .filter((site) => BUILDER_WRITER_FILES.includes(site.file) && site.shape !== BUILDER)
      .map((site) => `${site.file}:${site.line} stores ${site.shape}`);
    expect(offenders).toEqual([]);
  });

  it("stores no dollar `amount` the reader would have to convert, bar the pinned exception", () => {
    const offenders = sites
      .filter((site) => site.storesDollarAmount && !DOLLAR_AMOUNT_EXCEPTIONS.includes(site.file))
      .map((site) => `${site.file}:${site.line} stores ${site.shape}`);
    expect(offenders).toEqual([]);
  });

  it("knows every payment link metadata write site", () => {
    const found: Record<string, string[]> = {};
    for (const site of sites) (found[site.file] ??= []).push(site.shape);
    expect(found).toEqual(KNOWN_WRITE_SITES);
  });
});
