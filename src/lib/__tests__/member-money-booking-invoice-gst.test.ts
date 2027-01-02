import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
import { splitTaxInclusiveGross } from "@/lib/member-money";
import { readBookingInvoiceGst } from "@/lib/member-money/internal/booking-invoice-gst";
import type { PostedRevenueLeg } from "@/lib/member-money/internal/components";

/**
 * The GST a "Tax invoice" prints (#5291) is the posted legs' own tax, component
 * by component, and there is none to print unless the document bills exactly
 * what the journal charged.
 */
const BOOKING = "booking-5291";
const STAY = `booking:${BOOKING}:charge`;
const FEE = `booking:${BOOKING}:change-fee:mod-1`;
const TAX_CODE = "GST_INCLUSIVE_1500BP";

const leg = (account: PostedRevenueLeg["account"], chargeIdentity: string, grossCents: number, taxCents: number, extra: Partial<PostedRevenueLeg> = {}): PostedRevenueLeg => ({
  account, chargeIdentity, side: "CREDIT", amountCents: grossCents - taxCents, grossCents, netCents: grossCents - taxCents, taxCents,
  taxCode: TAX_CODE, bookingId: BOOKING, lodgeId: "lodge-1", ...extra,
});

function read(legs: PostedRevenueLeg[], cents: { stayCents: number; feeCents?: number }, charged = true) {
  const findUnique = vi.fn(async () => (charged ? { id: "event-1" } : null));
  const db = { memberMoneyEvent: { findUnique }, memberMoneyLine: { findMany: vi.fn(async () => legs) } };
  return readBookingInvoiceGst(db as never, { bookingId: BOOKING, feeCents: 0, ...cents });
}

describe("readBookingInvoiceGst (#5291)", () => {
  it("adds the stay's and the change fee's recorded tax, where splitting the total again is a cent out", async () => {
    const legs = [leg("BOOKING_REVENUE", STAY, 28_002, 3_652), leg("FEE_REVENUE", FEE, 2_500, 326)];
    expect(await read(legs, { stayCents: 28_002, feeCents: 2_500 })).toEqual({ kind: "GST", gstCents: 3_978 });
    const again = splitTaxInclusiveGross(30_502, { registered: true, rateBasisPoints: 1500, taxCode: TAX_CODE, xeroTaxType: "OUTPUT2" });
    expect(again!.taxCents).toBe(3_979);
  });

  it("nets an edit's correction off, leaving what the live charge carries", async () => {
    const legs = [
      leg("BOOKING_REVENUE", STAY, 30_000, 3_913),
      leg("BOOKING_REVENUE", STAY, 30_000, 3_913, { side: "DEBIT" }),
      leg("BOOKING_REVENUE", STAY, 28_002, 3_652),
    ];
    expect(await read(legs, { stayCents: 28_002 })).toEqual({ kind: "GST", gstCents: 3_652 });
  });

  it("has none to print before the booking's charge is posted", async () => {
    expect(await read([], { stayCents: 30_000 }, false)).toEqual({ kind: "NOT_CHARGED" });
    // Even a free booking: nothing says it was charged.
    expect(await read([], { stayCents: 0 }, false)).toEqual({ kind: "NOT_CHARGED" });
  });

  it("refuses a stay or a fee that is not what the journal charged", async () => {
    const legs = [leg("BOOKING_REVENUE", STAY, 30_000, 3_913)];
    expect(await read(legs, { stayCents: 29_999 })).toEqual({ kind: "DIFFERS" });
    expect(await read(legs, { stayCents: 30_000, feeCents: 2_500 })).toEqual({ kind: "DIFFERS" });
    expect(await read([], { stayCents: 30_000 })).toEqual({ kind: "DIFFERS" });
  });

  it("refuses a charge the journal recorded no tax treatment for, and accepts a zero-rated one", async () => {
    expect(await read([leg("BOOKING_REVENUE", STAY, 30_000, 0, { taxCode: null, netCents: null, taxCents: null, amountCents: 30_000 })], { stayCents: 30_000 })).toEqual({ kind: "DIFFERS" });
    const mixed = [leg("BOOKING_REVENUE", STAY, 30_000, 3_913), leg("FEE_REVENUE", FEE, 2_500, 0, { taxCode: null, taxCents: null, netCents: null })];
    expect(await read(mixed, { stayCents: 30_000, feeCents: 2_500 })).toEqual({ kind: "DIFFERS" });
    expect(await read([leg("BOOKING_REVENUE", STAY, 30_000, 0, { taxCode: "GST_INCLUSIVE_0BP" })], { stayCents: 30_000 })).toEqual({ kind: "GST", gstCents: 0 });
  });
});
