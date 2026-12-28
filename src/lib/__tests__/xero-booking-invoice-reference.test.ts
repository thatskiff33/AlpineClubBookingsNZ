/**
 * ALP-1198 (`INV-SSOT-001`, `INV-INT-058`): the reference on a booking's Xero
 * invoice is written and read by one module. The words are pinned, because they
 * are on invoices already in Xero.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ booking: vi.fn(), groupBooking: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { booking: { findFirst: m.booking }, groupBooking: { findFirst: m.groupBooking } } }));

import {
  bookingInvoiceReference, extraInvoiceReference, furtherExtraInvoiceReference, groupInvoiceReference, keptLatePaymentInvoiceReference,
  namesAnotherBooking, organiserExtraInvoiceReference, refundReversalInvoiceReference,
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
});
