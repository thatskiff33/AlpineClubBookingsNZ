/**
 * The bookings a create raises no Xero invoice for, fence by fence, and how each
 * closes the claimed operation (#2262, #4299, ALP-1294 `INV-PAY-194`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ external: vi.fn(), organiser: vi.fn(), named: vi.fn(), why: vi.fn(), closeCancelled: vi.fn(), complete: vi.fn() }));
vi.mock("@/lib/booking-external-settlement", () => ({ bookingHasExternalSettlement: m.external, externalSettlementSkipReason: () => "paid by hand" }));
vi.mock("@/lib/group-organiser-paid", () => ({ paidByOrganiserInternetBanking: m.organiser }));
vi.mock("@/lib/xero-cancelled-booking-invoice", () => ({ whyCancelledBookingOwesNoInvoice: m.why, closeInvoiceOfCancelledBooking: m.closeCancelled }));
vi.mock("@/lib/xero-named-invoice", () => ({ readNamedBookingInvoice: m.named }));
vi.mock("@/lib/xero-sync", () => ({ completeXeroSyncOperation: m.complete }));

import { ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL } from "@/lib/organiser-billing";
import { closeInvoiceNotOwed } from "@/lib/xero-booking-invoice-fences";

type Args = Parameters<typeof closeInvoiceNotOwed>;
const claim = { id: "op_1" } as NonNullable<Args[2]>;
const ask = (status: string, withClaim: Args[2] | null = claim) => closeInvoiceNotOwed({ id: "booking_1", status } as Args[0], { id: "pay_1", manuallyMarkedPaidAt: null } as Args[1], withClaim ?? undefined);

beforeEach(() => {
  vi.resetAllMocks();
  m.external.mockReturnValue(false);
  m.organiser.mockReturnValue(false);
  m.named.mockResolvedValue(null);
  m.why.mockResolvedValue(null);
});

describe("closeInvoiceNotOwed", () => {
  it("a live booking owes its invoice, and nothing about a cancellation is read", async () => {
    expect(await ask("PAID")).toBe(false);
    expect(m.named).not.toHaveBeenCalled();
    expect(m.why).not.toHaveBeenCalled();
    expect(m.complete).not.toHaveBeenCalled();
  });

  it.each([
    { name: "one settled another way", arrange: () => m.external.mockReturnValue(true), payload: { skipped: true, reason: "paid by hand" } },
    { name: "a place on the organiser's combined invoice", arrange: () => m.organiser.mockReturnValue(true), payload: expect.objectContaining({ skipped: true, refusal: ORGANISER_COMBINED_INVOICE_PLACE_REFUSAL }) },
  ])("$name closes CANCELLED with its reason, and needs no operation to close", async ({ arrange, payload }) => {
    arrange();
    expect(await ask("PAID")).toBe(true);
    expect(m.complete).toHaveBeenCalledExactlyOnceWith(claim, { status: "CANCELLED", responsePayload: payload });
    expect(await ask("PAID", null)).toBe(true);
    expect(m.complete).toHaveBeenCalledOnce();
  });

  it.each(["cancelled-booking-owes-no-invoice", "cancelled-booking-credit-given-back"])("MUTATION: a cancelled booking that owes none (%s) is closed with that reason", async (refusal) => {
    m.why.mockResolvedValue(refusal);
    expect(await ask("CANCELLED")).toBe(true);
    expect(m.closeCancelled).toHaveBeenCalledExactlyOnceWith("booking_1", refusal, claim);
  });

  it("MUTATION: a cancelled booking that owes one goes on, and one whose invoice is already named is never asked", async () => {
    expect(await ask("CANCELLED")).toBe(false);
    expect(m.why).toHaveBeenCalledOnce();
    m.named.mockResolvedValue({ invoiceId: "inv_1" });
    m.why.mockResolvedValue("cancelled-booking-owes-no-invoice");
    expect(await ask("CANCELLED")).toBe(false);
    expect(m.why).toHaveBeenCalledOnce();
    expect(m.closeCancelled).not.toHaveBeenCalled();
  });
});
