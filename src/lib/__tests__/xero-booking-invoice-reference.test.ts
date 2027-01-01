/**
 * ALP-1198 (`INV-SSOT-001`, `INV-INT-058`): the reference on a booking's Xero
 * invoice is written and read by one module. The words are pinned, because they
 * are on invoices already in Xero.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ booking: vi.fn(), groupBooking: vi.fn(), charge: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { booking: { findFirst: m.booking }, groupBooking: { findFirst: m.groupBooking }, membershipSubscriptionCharge: { findMany: m.charge } } }));

import {
  billsAMembershipFee, bookingInvoiceReference, extraInvoiceReference, furtherExtraInvoiceReference, groupInvoiceReference, joiningFeeInvoiceReference, keptLatePaymentInvoiceReference,
  membershipFeeInvoices, namesAnotherBooking, organiserExtraInvoiceReference, refundReversalInvoiceReference,
} from "@/lib/xero-booking-invoice-reference";

const OURS = "clxaaaaa1111";
const OTHER = "clxbbbbb2222";
const FORMS: Array<[string, (id: string) => string, string]> = [
  ["a booking's own invoice", bookingInvoiceReference, "Booking clxbbbbb"],
  ["an extra invoice", (id) => extraInvoiceReference(id, "inv-1"), "Supplementary for booking clxbbbbb (original: inv-1)"],
  ["an extra invoice with no original", (id) => extraInvoiceReference(id, null), "Supplementary for booking clxbbbbb"],
  ["a second ask", (id) => furtherExtraInvoiceReference(id, "inv-1"), "Further supplementary for booking clxbbbbb (original: inv-1)"],
  ["an organiser's extra", (id) => organiserExtraInvoiceReference(id, "inv-1"), "Group place clxbbbbb extra (combined invoice: inv-1)"],
  ["a kept late payment", keptLatePaymentInvoiceReference, "Kept late payment for booking clxbbbbb"],
  ["a failed refund's reversal", (id) => refundReversalInvoiceReference(id, "2026-07-01"), "Failed card refund back in Stripe, booking clxbbbbb, closed 2026-07-01"],
];

beforeEach(() => {
  vi.resetAllMocks();
  const startsWith = (...held: string[]) => async ({ where }: { where: { OR: Array<{ id: { startsWith: string } }> } }) => {
    const id = held.find((one) => where.OR.some((either) => one.startsWith(either.id.startsWith)));
    return id ? { id } : null;
  };
  m.booking.mockImplementation(startsWith(OURS, OTHER));
  m.groupBooking.mockImplementation(startsWith("clxccccc3333"));
});

describe("the reference on a booking's Xero invoice", () => {
  it.each(FORMS)("%s: is written as it always was, and names another booking but not its own", async (_name, write, text) => {
    expect(write(OTHER)).toBe(text);
    expect(await namesAnotherBooking(write(OTHER), OURS)).toBe(true);
    expect(await namesAnotherBooking(write(OURS), OURS)).toBe(false);
  });

  it("a group's combined invoice is never one booking's", async () => {
    expect(groupInvoiceReference("clxccccc3333")).toBe("Group settlement clxccccc");
    expect(await namesAnotherBooking("Group settlement clxccccc", OURS)).toBe(true);
    expect(await namesAnotherBooking("Group settlement clxddddd", OURS)).toBe(false);
  });

  it("an id a person copied in capitals, with their own words after it, still names its booking", async () => {
    expect(await namesAnotherBooking(" booking CLXBBBBB, paid at the lodge", OURS)).toBe(true);
    expect(await namesAnotherBooking("Booking CLXAAAAA", OURS)).toBe(false);
  });

  it.each([undefined, null, "", "Winter stay", "clxbbbbb", "Booking transfer", "Booking clxbbbbb2222", "Rebooking clxbbbbb", "Booking deposit for July"])("%j names no other booking", async (text) => {
    expect(await namesAnotherBooking(text, OURS)).toBe(false);
  });

  it("MUTATION: a joining fee's and a subscription's are never a booking's, and a person's own words are neither", async () => {
    m.charge.mockImplementation(async ({ where: { OR: [ids, references] } }: { where: { OR: [{ xeroInvoiceId: { in: string[] } }, { invoiceReference: { in: string[] } }] } }) =>
      [{ xeroInvoiceId: "ours", invoiceReference: "MEMSUB-ours" }, { xeroInvoiceId: null, invoiceReference: "MEMSUB-unsaved" }].filter((charge) => ids.xeroInvoiceId.in.includes(charge.xeroInvoiceId ?? "") || references.invoiceReference.in.includes(charge.invoiceReference)));
    expect(joiningFeeInvoiceReference("Adult", "clxmember1")).toBe("Entrance fee (Adult) - clxmember1");
    expect(await billsAMembershipFee(joiningFeeInvoiceReference("Adult", "clxmember1"))).toBe(true);
    expect(await billsAMembershipFee("MEMSUB-ours")).toBe(true);
    for (const text of [undefined, null, "", "MEMSUB-of-another-club", "Entrance fee refund", bookingInvoiceReference(OURS)]) expect(await billsAMembershipFee(text), String(text)).toBe(false);
    // ALP-1396: the same rule for whole invoices, by the saved id too.
    const [byId, unsaved, joining, hand] = [{ invoiceID: "ours" }, { invoiceID: "not-saved", reference: "MEMSUB-unsaved" }, { invoiceID: "fee", reference: "Entrance fee (Adult) - clxmember1" }, { invoiceID: "hand", reference: "Family subscription" }];
    expect([...await membershipFeeInvoices([byId, unsaved, joining, hand])]).toEqual([byId, unsaved, joining]);
  });
});
