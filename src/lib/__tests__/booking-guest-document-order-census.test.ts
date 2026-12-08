/**
 * EVERY DOCUMENT READ OF A BOOKING'S GUESTS USES ONE ORDER.
 *
 * `BOOKING_GUESTS_IN_DOCUMENT_ORDER` is `createdAt`, then `id` (#2266 MED-4).
 * `createdAt` alone is not an order: guests written in one transaction tie,
 * and PostgreSQL returns the tie in heap order, which the other real-database
 * suites in a shared shard change. The primary invoice shares the journal's
 * GST across lines in that order, so a different order moves a cent of GST
 * between lines.
 *
 * The readers below are the ones that put guests on a Xero document, and the
 * edit door, the modify quote and the booking page, which already agreed on
 * this order. A new one is added here in the same change that orders it.
 * `pnpm run test:related` cannot see a file this test only reads from disk
 * when that file does not import the order module; the order module is
 * imported below, and a reader that stops importing it fails the text check.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { BOOKING_GUESTS_IN_DOCUMENT_ORDER } from "@/lib/booking-guest-document-order";
import { GROUP_INVOICE_CHILDREN_IN_DOCUMENT_ORDER } from "@/lib/xero-group-settlement-invoice-children";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const GUEST_READERS: ReadonlyArray<readonly [string, string]> = [
  ["src/lib/xero-primary-invoice-read.ts", "the primary invoice create"],
  ["src/lib/xero-booking-invoices.ts", "the primary invoice update"],
  ["src/lib/xero-group-settlement-invoice-lines.ts", "a joiner's lines on the combined invoice"],
  ["src/lib/xero-modification-line-items.ts", "the guest that codes a modification document's promo line"],
  ["src/lib/booking-batch-modification-service.ts", "the edit door (#2266)"],
  ["src/app/api/bookings/[id]/modify-quote/route.ts", "the modify quote, which must match the door"],
  ["src/app/(authenticated)/bookings/[id]/_lib/load-booking-detail.ts", "the booking page and the generated invoice"],
];

const CHILD_READERS: ReadonlyArray<readonly [string, string]> = [
  ["src/lib/xero-group-settlement-invoice-lines.ts", "the combined invoice's lines"],
  ["src/lib/member-money/internal/combined-group-invoice-manifest.ts", "the manifest's fallback when a stored request names no children"],
];

function source(file: string): string {
  return stripComments(readFileSync(resolve(process.cwd(), file), "utf8"));
}

describe("booking guest document order", () => {
  it("is createdAt, then id", () => {
    expect(BOOKING_GUESTS_IN_DOCUMENT_ORDER).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
  });

  it("is what every document read of guests orders by", { timeout: CENSUS_TIMEOUT_MS }, () => {
    for (const [file, why] of GUEST_READERS) {
      expect(source(file), `${file} (${why})`).toContain("orderBy: [...BOOKING_GUESTS_IN_DOCUMENT_ORDER]");
    }
  });

  it("lists a combined invoice's children by id, in both the lines and the manifest fallback", () => {
    expect(GROUP_INVOICE_CHILDREN_IN_DOCUMENT_ORDER).toEqual({ id: "asc" });
    for (const [file, why] of CHILD_READERS) {
      expect(source(file), `${file} (${why})`).toContain("GROUP_INVOICE_CHILDREN_IN_DOCUMENT_ORDER");
    }
  });
});
