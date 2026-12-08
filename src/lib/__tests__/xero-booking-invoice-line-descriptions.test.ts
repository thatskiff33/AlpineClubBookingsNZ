import { describe, expect, it, vi } from "vitest";
import type { LineItem } from "xero-node";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { CHANGE_FEE_LINE_DESCRIPTION } from "@/lib/xero-modification-line-items";
import { mergeBookingInvoiceLineItemDescriptions } from "@/lib/xero-booking-invoice-line-descriptions";

const CHECK_IN = new Date("2026-08-03T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-05T00:00:00.000Z");

function line(description: string, unitAmount: number, taxAmount: number, extras: Partial<LineItem> = {}): LineItem {
  return { description, quantity: 1, unitAmount, taxAmount, lineItemID: description, ...extras };
}

describe("mergeBookingInvoiceLineItemDescriptions", () => {
  it("keeps each guest's name on their amount and rewrites the booking dates when the guests are in a different order", () => {
    // Created before document order: Casey is first. The update now wants
    // Jordan first. The name and tier no longer match by position, so Casey's
    // name stays on Casey's amount.
    const existing = [
      line("Casey Ng - (ADULT, Member) - 2 nights - 2026-07-01 - 2026-07-03", 40, 5.22, { lineItemID: "cheap" }),
      line("Jordan Hartley-Smith - (ADULT, Member) - 2 nights - 2026-07-01 - 2026-07-03", 80, 10.44, { lineItemID: "dear" }),
    ];
    const desired = [
      line("Jordan Hartley-Smith - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05", 80, 10.44),
      line("Casey Ng - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05", 40, 5.22),
    ];

    const merged = mergeBookingInvoiceLineItemDescriptions(existing, desired, CHECK_IN, CHECK_OUT, 2);

    expect(merged.map((item) => item.description)).toEqual([
      "Casey Ng - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05",
      "Jordan Hartley-Smith - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05",
    ]);
    expect(merged.map((item) => item.lineItemID)).toEqual(["cheap", "dear"]);
    expect(merged.map((item) => item.unitAmount)).toEqual([40, 80]);
    expect(merged.map((item) => item.taxAmount)).toEqual([5.22, 10.44]);
  });

  it("keeps each guest's name and rewrites the booking dates when the lines are no longer those guests", () => {
    // A longer stay changes both amounts, and the desired lines name different
    // people. The stored names stay. The dates become the booking's, because
    // these lines are not the same guests in the same order.
    const checkOut = new Date("2026-08-06T00:00:00.000Z");
    const existing = [
      line("Casey Ng - (ADULT, Member) - 2 nights - 2026-07-01 - 2026-07-03", 40, 5.22, { lineItemID: "casey" }),
      line("Jordan Hartley-Smith - (ADULT, Member) - 2 nights - 2026-07-01 - 2026-07-03", 80, 10.44, { lineItemID: "jordan" }),
      line(CHANGE_FEE_LINE_DESCRIPTION, 25, 3.26, { lineItemID: "fee" }),
    ];
    const desired = [
      line("Casey Ng-Smith - (ADULT, Member) - 3 nights - 2026-08-03 - 2026-08-06", 60, 7.83),
      line("Jordan Hartley - (ADULT, Member) - 3 nights - 2026-08-03 - 2026-08-06", 120, 15.65),
    ];

    const merged = mergeBookingInvoiceLineItemDescriptions(existing, desired, CHECK_IN, checkOut, 3);

    expect(merged.map((item) => item.description)).toEqual([
      "Casey Ng - (ADULT, Member) - 3 nights - 2026-08-03 - 2026-08-06",
      "Jordan Hartley-Smith - (ADULT, Member) - 3 nights - 2026-08-03 - 2026-08-06",
      CHANGE_FEE_LINE_DESCRIPTION,
    ]);
    expect(merged.map((item) => item.lineItemID)).toEqual(["casey", "jordan", "fee"]);
    expect(merged.map((item) => item.unitAmount)).toEqual([40, 80, 25]);
    expect(merged.map((item) => item.taxAmount)).toEqual([5.22, 10.44, 3.26]);
  });

  it("keeps the stored name and rewrites the booking dates when the guest on the line has changed, and leaves the fee and the promotion", () => {
    // The cents still match. The name does not, so the line is not that guest.
    const existing = [
      line("Jordan - (ADULT, Member) - 1 night - 2026-07-31 - 2026-08-01", 80, 10.43, { lineItemID: "guest" }),
      line(CHANGE_FEE_LINE_DESCRIPTION, 25, 3.26, { lineItemID: "fee" }),
      line("Promo adjustment - SUMMER25", -10, -1.3, { lineItemID: "promo" }),
    ];
    const desired = [line("Jordan Hartley-Smith - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05", 80, 10.43)];

    const merged = mergeBookingInvoiceLineItemDescriptions(existing, desired, CHECK_IN, CHECK_OUT, 2);

    expect(merged[0]).toMatchObject({
      lineItemID: "guest",
      description: "Jordan - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05",
      unitAmount: 80,
      taxAmount: 10.43,
    });
    expect(merged[1]?.description).toBe(CHANGE_FEE_LINE_DESCRIPTION);
    expect(merged[2]?.description).toBe("Promo adjustment - SUMMER25");
  });

  it("gives each run its own dates when the same guest is on two lines and the amount has changed", () => {
    // One guest, two price runs. Moved and lengthened to five nights. Writing
    // the booking's range on both lines would say "5 nights - 2026-08-03 -
    // 2026-08-08" on each, while each line is still quantity 2.
    const checkOut = new Date("2026-08-08T00:00:00.000Z");
    const existing = [
      line("Casey Ng - (ADULT, Member) - 2 nights - 2026-07-03 - 2026-07-05", 40, 5.22, {
        lineItemID: "early",
        quantity: 2,
      }),
      line("Casey Ng - (ADULT, Member) - 2 nights - 2026-07-05 - 2026-07-07", 40, 5.22, {
        lineItemID: "late",
        quantity: 2,
      }),
    ];
    const desired = [
      line("Casey Ng - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05", 50, 6.52, { quantity: 2 }),
      line("Casey Ng - (ADULT, Member) - 3 nights - 2026-08-05 - 2026-08-08", 75, 9.78, { quantity: 3 }),
    ];

    const merged = mergeBookingInvoiceLineItemDescriptions(existing, desired, CHECK_IN, checkOut, 5);

    expect(merged.map((item) => item.description)).toEqual([
      "Casey Ng - (ADULT, Member) - 2 nights - 2026-08-03 - 2026-08-05",
      "Casey Ng - (ADULT, Member) - 3 nights - 2026-08-05 - 2026-08-08",
    ]);
    expect(merged.map((item) => item.lineItemID)).toEqual(["early", "late"]);
    expect(merged.map((item) => item.quantity)).toEqual([2, 2]);
    expect(merged.map((item) => item.unitAmount)).toEqual([40, 40]);
    expect(merged.map((item) => item.taxAmount)).toEqual([5.22, 5.22]);
  });
});
