/**
 * #5233: the recount every credit-note reading runs after its link writes (`recountAfterCreditNoteReading`), shared by
 * the inbound sync and the operator's retirement of a note Xero cannot find. Which payments it decides again, what the
 * removal is told the reading lists, and which held bank-transfer floor alerts still go out (#4449: only those for a
 * payment the recount did not decide). The allocation writers, the recount itself and the alert sender are faked; the
 * held-alert wrapper and the direct-recount rule run for real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreditNote } from "xero-node";

const h = vi.hoisted(() => ({
  writeCurrent: vi.fn(), retireUnlisted: vi.fn(), mirrors: vi.fn(), repair: vi.fn(), modificationRefunds: vi.fn(), sendAlert: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/club-format-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-format-settings")), getClubFormat: async () => ({ locale: "en-NZ" }),
}));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/retire-unlisted-credit-note-allocations")),
  writeCurrentCreditNoteAllocations: h.writeCurrent, retireUnlistedCreditNoteAllocations: h.retireUnlisted,
}));
vi.mock("@/lib/xero-inbound/credit-note-bank-transfer-floor", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/credit-note-bank-transfer-floor")), sendBankTransferFloorAlert: h.sendAlert,
}));
vi.mock("@/lib/xero-inbound/object-links", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/object-links")), findPaymentIdsWithCancelledRefundNoteMirror: h.mirrors,
}));
vi.mock("@/lib/xero-inbound/credit-note-repairs", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/credit-note-repairs")), repairRefundedPaymentBusinessState: h.repair,
}));
vi.mock("@/lib/xero-inbound/modification-note-refunds", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/modification-note-refunds")), resolveModificationRefundAmountsByPaymentId: h.modificationRefunds,
}));

import { recountAfterCreditNoteReading } from "@/lib/xero-inbound/credit-note-reading-recount";

const NOTE = "note-1";
const alert = (paymentId: string) => ({ paymentId, bookingId: `booking-of-${paymentId}`, creditNoteId: NOTE, creditNoteNumber: "CN-0042", xeroDerivedCents: 5_000, floorCents: 7_500 });

beforeEach(() => {
  vi.clearAllMocks();
  h.writeCurrent.mockResolvedValue(undefined);
  // #5562: the removal also names a card payment its allocations reached, which only the recount decides.
  h.retireUnlisted.mockResolvedValue({ retired: 1, decidedPaymentIds: ["payment-removed"], cardPaymentIds: ["payment-card"], unprovenPaymentIds: [] });
  h.mirrors.mockResolvedValue(["payment-mirror"]);
  h.modificationRefunds.mockResolvedValue(new Map([["payment-modified", 1_500]]));
  h.repair.mockResolvedValue({ matchedPayments: 4, updatedPayments: 2 });
  h.sendAlert.mockResolvedValue(undefined);
});

describe("recountAfterCreditNoteReading (#5233)", () => {
  it("decides again, for a cancelled modification note, its linked payments, those whose mirror a void turned off and those the removal decided or found allocated", async () => {
    const result = await recountAfterCreditNoteReading({
      creditNoteId: NOTE, creditNote: { status: CreditNote.StatusEnum.DELETED, creditNoteNumber: "CN-0042" }, readingMetadata: { status: "DELETED" },
      priorSnapshots: [{ status: "AUTHORISED" }], isModificationNote: true, allocationTargets: [], allocationLinks: [],
      linkedPaymentIds: ["payment-linked"], statusFloorAlerts: [alert("payment-linked"), alert("payment-elsewhere")],
    });

    expect(result).toEqual({
      refundedPaymentRepair: { matchedPayments: 4, updatedPayments: 2 },
      voidedMirrorPaymentIds: ["payment-mirror"],
      recountedPaymentIds: ["payment-linked", "payment-mirror", "payment-removed", "payment-card", "payment-modified"],
    });
    // A cancelled reading lists no invoice, so the removal is told none, and judges against the snapshots stored before.
    expect(h.retireUnlisted.mock.calls[0][0]).toMatchObject({ creditNoteId: NOTE, isModificationNote: true, status: "DELETED", priorSnapshots: [{ status: "AUTHORISED" }], listedInvoiceIds: new Set() });
    expect(h.repair.mock.calls[0][0]).toMatchObject({
      directPaymentIds: ["payment-linked", "payment-mirror", "payment-removed", "payment-card"], modificationRefundAmountsByPaymentId: new Map([["payment-modified", 1_500]]),
    });
    // The held alert for a payment the recount decided is dropped; the other still goes out, once.
    expect(h.sendAlert).toHaveBeenCalledTimes(1);
    expect(h.sendAlert.mock.calls[0][0]).toEqual(alert("payment-elsewhere"));
  });

  it("tells the removal which invoices a live reading lists, reads no voided mirror, and recounts no removed payment directly", async () => {
    h.modificationRefunds.mockResolvedValue(new Map());
    const result = await recountAfterCreditNoteReading({
      creditNoteId: NOTE, creditNote: { status: CreditNote.StatusEnum.AUTHORISED, total: 50 }, readingMetadata: { status: "AUTHORISED" }, priorSnapshots: [],
      isModificationNote: false, allocationTargets: [{ invoiceId: "invoice-1", amountCents: 3_000 }, { invoiceId: "invoice-2", amountCents: 2_000 }],
      allocationLinks: [], linkedPaymentIds: ["payment-linked"], statusFloorAlerts: [],
    });

    expect(h.retireUnlisted.mock.calls[0][0].listedInvoiceIds).toEqual(new Set(["invoice-1", "invoice-2"]));
    expect(h.mirrors).not.toHaveBeenCalled();
    expect(result).toMatchObject({ voidedMirrorPaymentIds: [], recountedPaymentIds: ["payment-linked"] });
    expect(h.repair.mock.calls[0][0].directPaymentIds).toEqual(["payment-linked"]);
    expect(h.sendAlert).not.toHaveBeenCalled();
  });

  it("#3911: still recounts, for a live reading, a removed payment its removal left with no proof of capture, so its status is decided and alerted", async () => {
    h.modificationRefunds.mockResolvedValue(new Map());
    h.retireUnlisted.mockResolvedValue({ retired: 1, decidedPaymentIds: ["payment-removed", "payment-proven"], cardPaymentIds: [], unprovenPaymentIds: ["payment-removed"] });
    await recountAfterCreditNoteReading({
      creditNoteId: NOTE, creditNote: { status: CreditNote.StatusEnum.AUTHORISED, total: 50 }, readingMetadata: { status: "AUTHORISED" }, priorSnapshots: [],
      isModificationNote: true, allocationTargets: [], allocationLinks: [], linkedPaymentIds: ["payment-linked"], statusFloorAlerts: [],
    });
    expect(h.repair.mock.calls[0][0].directPaymentIds).toEqual(["payment-linked", "payment-removed"]);
  });

  it("#3911: and those a status write or an allocation write left with no proof of capture", async () => {
    h.modificationRefunds.mockResolvedValue(new Map());
    h.retireUnlisted.mockResolvedValue({ retired: 0, decidedPaymentIds: [], cardPaymentIds: [], unprovenPaymentIds: [] });
    h.writeCurrent.mockImplementation(async (_links: unknown, input: { unprovenPaymentIds?: string[] }) => void input.unprovenPaymentIds?.push("payment-allocated"));
    await recountAfterCreditNoteReading({
      creditNoteId: NOTE, creditNote: { status: CreditNote.StatusEnum.AUTHORISED, total: 50 }, readingMetadata: { status: "AUTHORISED" }, priorSnapshots: [],
      isModificationNote: true, allocationTargets: [], allocationLinks: [], linkedPaymentIds: [], statusFloorAlerts: [], statusUnprovenPaymentIds: ["payment-status"],
    });
    expect(h.repair.mock.calls[0][0].directPaymentIds).toEqual(["payment-status", "payment-allocated"]);
  });
});
