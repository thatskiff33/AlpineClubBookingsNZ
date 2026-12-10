import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreditNote } from "xero-node";

// #4449 (`INV-ADDPAY-021`), #5466: one floor alert per payment per credit-note reading. The writes and the removal
// hold their alerts; `withHeldFloorAlerts` sends them only for the payments the recount does not decide. An edit
// note's anchor that the recount adds itself is reported through `onRecount`, so the alert a removal held for it is
// dropped and the recount's own alert is the one sent. Against PostgreSQL: `allocation-floor-alert-once` and
// `xero-shared-note-counted-once` (`.realdb.test.ts`).

const mocks = vi.hoisted(() => ({
  held: undefined as undefined | { alerts: unknown[]; recountedPaymentIds: ReadonlySet<string> },
  repair: vi.fn(),
}));

vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", () => ({
  // The held set as the real wrapper keeps it; what it sends afterwards is pinned in its own suite.
  withHeldFloorAlerts: async (run: (held: { alerts: unknown[]; recountedPaymentIds: ReadonlySet<string> }) => Promise<unknown>, alreadyHeld: unknown[] = []) => {
    mocks.held = { alerts: alreadyHeld, recountedPaymentIds: new Set() };
    return run(mocks.held);
  },
  writeCurrentCreditNoteAllocations: async () => undefined,
  // The removal decided the anchor's bank payment under its row and held its floor alert.
  retireUnlistedCreditNoteAllocations: async (input: { heldFloorAlerts: unknown[] }) => {
    input.heldFloorAlerts.push({ paymentId: "pay-a" });
    return { retired: 1, decidedPaymentIds: ["pay-a"], cardPaymentIds: [], unprovenPaymentIds: [] };
  },
  directRecountPaymentIds: (input: { linkedPaymentIds: readonly string[] }) => [...input.linkedPaymentIds],
}));
vi.mock("@/lib/xero-inbound/object-links", () => ({ findPaymentIdsWithCancelledRefundNoteMirror: async () => [] }));
vi.mock("@/lib/xero-inbound/modification-note-refunds", () => ({ resolveModificationRefundAmountsByPaymentId: async () => new Map() }));
vi.mock("@/lib/xero-inbound/credit-note-repairs", () => ({ repairRefundedPaymentBusinessState: mocks.repair }));

import { recountAfterCreditNoteReading } from "@/lib/xero-inbound/credit-note-reading-recount";

const reading = () =>
  recountAfterCreditNoteReading({
    creditNoteId: "cn-1", creditNote: { status: CreditNote.StatusEnum.AUTHORISED }, readingMetadata: {}, priorSnapshots: [], isModificationNote: true,
    allocationTargets: [], allocationLinks: [], linkedPaymentIds: [], statusFloorAlerts: [],
  });

describe("recountAfterCreditNoteReading: one floor alert per payment (#4449, #5466)", () => {
  beforeEach(() => {
    mocks.held = undefined;
    mocks.repair.mockReset();
  });

  it("MUTATION: an anchor the recount reports deciding joins the recounted set, so the removal's held alert for it is not sent", async () => {
    mocks.repair.mockImplementation(async (input: { onRecount?: (ids: readonly string[]) => void }) => {
      input.onRecount?.(["pay-a"]);
      return { matchedPayments: 1, updatedPayments: 0 };
    });
    const result = await reading();
    expect([...mocks.held!.recountedPaymentIds]).toEqual(["pay-a"]);
    expect(result.recountedPaymentIds).toEqual(["pay-a"]);
  });

  it("a recount that decides nothing leaves the removal's alert to be sent", async () => {
    mocks.repair.mockResolvedValue({ matchedPayments: 0, updatedPayments: 0 });
    await reading();
    expect(mocks.held!.alerts).toEqual([{ paymentId: "pay-a" }]);
    expect([...mocks.held!.recountedPaymentIds]).toEqual([]);
  });

  it("a recount that fails before it reports leaves the removal's alert to be sent, and the error is thrown", async () => {
    const failure = new Error("recount failed");
    mocks.repair.mockRejectedValue(failure);
    await expect(reading()).rejects.toBe(failure);
    expect(mocks.held!.alerts).toEqual([{ paymentId: "pay-a" }]);
    expect([...mocks.held!.recountedPaymentIds]).toEqual([]);
  });
});
