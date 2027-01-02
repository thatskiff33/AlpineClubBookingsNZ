import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/xero-inbound/amounts", async (actual) => ({
  ...((await actual()) as object),
  buildSyntheticAllocationLinkId: (
    creditNoteId: string,
    invoiceId: string,
    amountCents: number,
  ) => `synthetic:${creditNoteId}:${invoiceId}:${amountCents}`,
}));

/** What the engine's one loader says each lot has free, this booking's own slices taken off. */
const free = vi.hoisted(() => ({ lots: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/xero-applied-credit-lots", () => ({
  loadFreeCreditLots: async (_db: unknown, [memberId]: string[]) => new Map([[memberId, { lots: free.lots }]]),
}));
vi.mock("@/lib/own-money-receipt", () => ({ assertPlannedLotsHaveReceipts: async () => undefined }));
vi.mock("@/lib/admin-grant-credit-note", () => ({ assertMintSlicesWaitForAdminGrantNotes: async () => undefined }));

import { repairLegacyAppliedCreditNoteAllocationsForBooking } from "@/lib/xero-applied-credit-allocation-repair";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const createdAt = new Date("2026-01-01T00:00:00.000Z");
const db = {
  memberCredit: {
    findMany: vi.fn(),
    // #4219: the fit check subtracts credit written down because its note was used outside the app.
    groupBy: vi.fn(),
  },
  memberCreditNoteAllocation: {
    findMany: vi.fn(),
    aggregate: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  // A note the app made: its link to the Payment, and whose booking that is.
  payment: { findFirst: vi.fn() },
  xeroObjectLink: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
  },
  // #5204: the booking's overpayment slices, and the cents a cancel's restore handed back from them.
  memberCreditCashAllocation: { findMany: vi.fn() },
  memberCreditCashReturn: { aggregate: vi.fn() },
};

function ledger(amountCents = -3000) {
  return [{
    memberId: "member-1",
    amountCents,
    xeroCreditNoteId: amountCents < 0 ? "cn-1" : null,
  }];
}

function slice(amountCents = 3000) {
  return {
    id: "slice-1",
    memberCreditId: "lot-1",
    xeroCreditNoteId: "cn-1",
    amountCents,
    createdAt,
  };
}

function activeLink(amountCents = 3000) {
  return {
    id: "link-1",
    metadata: {
      creditNoteId: "cn-1",
      invoiceId: "invoice-1",
      amountCents,
      rowTargetCents: amountCents,
    },
  };
}

describe("repairLegacyAppliedCreditNoteAllocationsForBooking", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.memberCredit.findMany
      .mockResolvedValueOnce(ledger())
      .mockResolvedValueOnce([{ id: "lot-1", amountCents: 5000 }]);
    free.lots = [{ memberCreditId: "lot-1", creditType: "CANCELLATION_REFUND", xeroCreditNoteId: "cn-1", xeroCashCreditId: null, remainingCents: 2000 }];
    db.payment.findFirst.mockResolvedValue(null);
    db.xeroObjectLink.findFirst.mockResolvedValue(null);
    db.memberCredit.groupBy.mockResolvedValue([]);
    db.memberCreditNoteAllocation.findMany.mockResolvedValue([]);
    db.memberCreditNoteAllocation.aggregate.mockResolvedValue({
      _sum: { amountCents: 1000 },
    });
    db.memberCreditNoteAllocation.create.mockResolvedValue({
      id: "slice-1",
      createdAt,
    });
    db.memberCreditNoteAllocation.update.mockImplementation(async ({ data }) => ({
      ...slice(data.amountCents),
    }));
    db.memberCreditNoteAllocation.delete.mockResolvedValue({});
    db.xeroObjectLink.findMany.mockResolvedValue([]);
    db.xeroObjectLink.updateMany.mockResolvedValue({ count: 1 });
    db.xeroObjectLink.upsert.mockResolvedValue({});
    db.memberCreditCashAllocation.findMany.mockResolvedValue([]);
    db.memberCreditCashReturn.aggregate.mockResolvedValue({ _sum: { amountCents: null } });
  });

  it("materializes an inbound-stamped applied row and its provenance link", async () => {
    const created = await repairLegacyAppliedCreditNoteAllocationsForBooking(
      "booking-1",
      "invoice-1",
      db as never,
      CLUB_FORMAT_TEST,
    );

    expect(created).toBe(1);
    expect(db.memberCreditNoteAllocation.create).toHaveBeenCalledWith({
      data: {
        memberCreditId: "lot-1",
        xeroCreditNoteId: "cn-1",
        appliedToBookingId: "booking-1",
        amountCents: 3000,
      },
      select: { id: true, createdAt: true },
    });
    expect(db.xeroObjectLink.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          localId: "slice-1",
          active: true,
          metadata: expect.objectContaining({
            creditNoteId: "cn-1",
            invoiceId: "invoice-1",
            amountCents: 3000,
          }),
        }),
      }),
    );
  });

  it("does not recreate a fully deallocated historical slice", async () => {
    db.memberCredit.findMany.mockReset();
    db.memberCredit.findMany.mockResolvedValueOnce([
      { memberId: "member-1", amountCents: -3000, xeroCreditNoteId: "cn-1" },
      { memberId: "member-1", amountCents: 3000, xeroCreditNoteId: null },
    ]);

    await expect(
      repairLegacyAppliedCreditNoteAllocationsForBooking(
        "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
      ),
    ).resolves.toBe(0);
    expect(db.memberCreditNoteAllocation.create).not.toHaveBeenCalled();
    expect(db.xeroObjectLink.upsert).not.toHaveBeenCalled();
    expect(db.xeroObjectLink.updateMany).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "treats %s allocation-link history as a tombstone when a new unstamped application makes net credit positive",
    async (active) => {
      db.memberCredit.findMany.mockReset();
      db.memberCredit.findMany.mockResolvedValueOnce([
        // Old application was fully deallocated and offset without rewriting
        // either historical row. The new unstamped -1000 is unrelated provider
        // work and must not resurrect the old 3000c note slice.
        { memberId: "member-1", amountCents: -3000, xeroCreditNoteId: "cn-1" },
        { memberId: "member-1", amountCents: 3000, xeroCreditNoteId: null },
        { memberId: "member-1", amountCents: -1000, xeroCreditNoteId: null },
      ]);
      db.xeroObjectLink.findMany.mockResolvedValueOnce([{
        id: active ? "active-history" : "inactive-history",
        active,
        metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1" },
      }]);

      await expect(
        repairLegacyAppliedCreditNoteAllocationsForBooking(
          "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
        ),
      ).rejects.toThrow("allocation-history tombstone(s) prove prior provider handling");
      expect(db.xeroObjectLink.findMany).toHaveBeenCalledWith({
        where: {
          xeroObjectType: "ALLOCATION",
          role: {
            in: [
              "APPLIED_CREDIT_ALLOCATION",
              "APPLIED_CREDIT_REMAINDER_ALLOCATION",
            ],
          },
          metadata: { path: ["invoiceId"], equals: "invoice-1" },
        },
        select: { id: true, active: true, metadata: true },
      });
      expect(db.memberCreditNoteAllocation.create).not.toHaveBeenCalled();
      expect(db.xeroObjectLink.upsert).not.toHaveBeenCalled();
    },
  );

  it("fails closed instead of silently accepting an existing slice mismatch", async () => {
    db.memberCreditNoteAllocation.findMany.mockResolvedValue([slice(2500)]);

    await expect(
      repairLegacyAppliedCreditNoteAllocationsForBooking(
        "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
      ),
    ).rejects.toThrow("total $25.00 but ledger permits $30.00..$30.00");
    expect(db.xeroObjectLink.upsert).not.toHaveBeenCalled();
  });

  it("fails closed when an existing slice has no active provider provenance", async () => {
    db.memberCreditNoteAllocation.findMany.mockResolvedValue([slice(3000)]);

    await expect(
      repairLegacyAppliedCreditNoteAllocationsForBooking(
        "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
      ),
    ).rejects.toThrow("slice slice-1 has no active Xero provenance");
    expect(db.xeroObjectLink.upsert).not.toHaveBeenCalled();
  });

  it("accepts the bounded pre-deallocation mismatch created by a positive clamp offset", async () => {
    db.memberCredit.findMany.mockReset();
    db.memberCredit.findMany.mockResolvedValueOnce([
      { memberId: "member-1", amountCents: -3000, xeroCreditNoteId: "cn-1" },
      { memberId: "member-1", amountCents: 1000, xeroCreditNoteId: null },
    ]);
    db.memberCreditNoteAllocation.findMany.mockResolvedValue([slice(3000)]);
    db.xeroObjectLink.findMany.mockResolvedValue([activeLink(3000)]);

    await expect(
      repairLegacyAppliedCreditNoteAllocationsForBooking(
        "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
      ),
    ).resolves.toBe(0);
  });

  it.each([
    ["decrease", 2000],
    ["increase", 4000],
  ])("reconciles a provider-observed manual %s without rewriting history", async (_label, target) => {
    db.memberCredit.findMany.mockReset();
    db.memberCredit.findMany.mockResolvedValueOnce(ledger()).mockResolvedValue([{ id: "lot-1", memberId: "member-1", xeroCreditNoteId: "cn-1" }]);
    db.memberCreditNoteAllocation.findMany.mockResolvedValue([slice(3000)]);
    db.xeroObjectLink.findMany.mockImplementation(async ({ where }) => (where.localModel === "MemberCreditNoteAllocation" ? [activeLink(3000)] : []));

    await repairLegacyAppliedCreditNoteAllocationsForBooking(
      "booking-1",
      "invoice-1",
      db as never,
      CLUB_FORMAT_TEST,
      { providerTarget: { xeroCreditNoteId: "cn-1", amountCents: target } },
    );

    expect(db.memberCreditNoteAllocation.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { amountCents: target } }),
    );
    expect(db.xeroObjectLink.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["link-1"] } },
      data: { active: false },
    });
    expect(db.xeroObjectLink.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          xeroObjectId: `synthetic:cn-1:invoice-1:${target}:after:link-1`,
          metadata: expect.objectContaining({ rowTargetCents: target }),
        }),
      }),
    );
  });

  // `INV-PAY-198`: the app made one note for the booking, and its one record hangs on the Payment.
  describe("a note the app made from two of the member's credits", () => {
    const lots = [{ id: "lot-1", memberId: "member-1", xeroCreditNoteId: null }, { id: "lot-2", memberId: "member-1", xeroCreditNoteId: null }];
    const two = (first: number, second: number) => [
      { ...slice(first), id: "slice-1", memberCreditId: "lot-1" },
      { ...slice(second), id: "slice-2", memberCreditId: "lot-2", createdAt: new Date(createdAt.getTime() + 60_000) },
    ];
    const anchor = (cents: number, over: Record<string, unknown> = {}) => ({ id: `anchor-${cents}`, localId: "payment-1", metadata: { creditNoteId: "cn-1", invoiceId: "invoice-1", amountCents: cents, ...over } });
    /** The active links: those on the Payment, and those on slices. */
    function links(onPayment: unknown[], onSlices: unknown[] = []) {
      db.xeroObjectLink.findMany.mockImplementation(async ({ where }) => (where.localModel === "Payment" ? onPayment : onSlices));
    }
    const sync = (amountCents: number, otherInvoices: Array<{ invoiceId: string; amountCents: number }> = []) =>
      repairLegacyAppliedCreditNoteAllocationsForBooking("booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST, { providerTarget: { xeroCreditNoteId: "cn-1", amountCents, otherInvoices } });
    const giveBack = () => repairLegacyAppliedCreditNoteAllocationsForBooking("booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST);
    const madeForBooking = (bookingId: string) => {
      db.xeroObjectLink.findFirst.mockResolvedValue({ localId: "payment-1" });
      db.payment.findFirst.mockResolvedValue({ bookingId });
    };

    beforeEach(() => {
      db.memberCredit.findMany.mockReset();
      // The applied rows, then the slices' lots; no row gave this booking's credit back (`OR` asks for one).
      db.memberCredit.findMany.mockImplementation(async ({ where }) => (where.OR ? [] : where.appliedToBookingId ? ledger(-8000) : lots));
      db.memberCreditNoteAllocation.findMany.mockResolvedValue(two(5000, 3000));
      links([anchor(8000)]);
      madeForBooking("booking-1");
    });

    it("unchanged: nothing is written", async () => {
      await expect(sync(8000)).resolves.toBe(0);
      for (const write of [db.memberCreditNoteAllocation.create, db.memberCreditNoteAllocation.update, db.memberCreditNoteAllocation.delete, db.xeroObjectLink.updateMany, db.xeroObjectLink.upsert]) expect(write).not.toHaveBeenCalled();
    });

    it("MUTATION: cut to $40: the newer slice goes, the older is cut, and the ONE record on the Payment is ended and followed", async () => {
      await sync(4000);
      expect(db.memberCreditNoteAllocation.delete).toHaveBeenCalledExactlyOnceWith({ where: { id: "slice-2" } });
      expect(db.memberCreditNoteAllocation.update).toHaveBeenCalledExactlyOnceWith({ where: { id: "slice-1" }, data: { amountCents: 4000 } });
      expect(db.xeroObjectLink.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: { in: ["anchor-8000"] } }, data: { active: false } });
      expect(db.xeroObjectLink.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        create: expect.objectContaining({
          localModel: "Payment", localId: "payment-1", role: "APPLIED_CREDIT_REMAINDER_ALLOCATION", active: true,
          xeroObjectId: "synthetic:cn-1:invoice-1:4000:after:anchor-8000",
          metadata: expect.objectContaining({ rowTargetCents: 4000 }),
        }),
      }));
    });

    it("removed: both slices go and the record is only ended", async () => {
      await sync(0);
      expect(db.memberCreditNoteAllocation.delete).toHaveBeenCalledTimes(2);
      expect(db.xeroObjectLink.updateMany).toHaveBeenCalledTimes(1);
      expect(db.xeroObjectLink.upsert).not.toHaveBeenCalled();
    });

    it("MUTATION: a record that is not the sum of the slices is refused, in the sync and in the app's own give-back", async () => {
      links([anchor(7000)]);
      await expect(sync(8000)).rejects.toThrow("credit note cn-1 has mismatched active Xero provenance");
      db.memberCredit.findMany.mockReset();
      db.memberCredit.findMany.mockResolvedValue(ledger(-8000));
      await expect(giveBack()).rejects.toThrow("credit note cn-1 has mismatched active Xero provenance");
    });

    it("the app's own give-back finds the record on the Payment, and asks no slice for one", async () => {
      db.memberCredit.findMany.mockReset();
      db.memberCredit.findMany.mockResolvedValue(ledger(-8000));
      await expect(giveBack()).resolves.toBe(0);
      expect(db.xeroObjectLink.findMany.mock.calls.map(([args]) => args.where.localModel)).toEqual(["Payment"]);
    });

    it("records on two Payments are refused", async () => {
      links([anchor(8000), { ...anchor(8000), id: "elsewhere", localId: "payment-2" }]);
      await expect(sync(8000)).rejects.toThrow("mismatched active Xero provenance");
    });

    it("MUTATION: with its slices written and no record yet, the app's own allocation is still running: the sync waits", async () => {
      links([]);
      await expect(sync(8000)).rejects.toThrow("has no active Xero provenance");
      expect(db.xeroObjectLink.upsert).not.toHaveBeenCalled();
    });

    it("MUTATION: put back in part after a removal, then raised: the slice kept has its record, and the one the rise makes is recorded beside it", async () => {
      // Removed, and $40 put back: one slice with a link of its own, and no record on the Payment any more.
      db.memberCreditNoteAllocation.findMany.mockResolvedValue([{ ...slice(4000), id: "slice-1", memberCreditId: "lot-1" }]);
      db.memberCreditNoteAllocation.create.mockResolvedValue({ id: "slice-2", createdAt });
      db.xeroObjectLink.findMany.mockImplementation(async ({ where }) => (where.localId === "slice-1" ? [activeLink(4000)] : []));
      free.lots = [
        { memberCreditId: "lot-1", creditType: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, xeroCashCreditId: null, remainingCents: 1000 },
        { memberCreditId: "lot-2", creditType: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, xeroCashCreditId: null, remainingCents: 3000 },
      ];
      await expect(sync(8000)).resolves.toBe(1);
      expect(db.memberCreditNoteAllocation.update).toHaveBeenCalledExactlyOnceWith({ where: { id: "slice-1" }, data: { amountCents: 5000 } });
      expect(db.xeroObjectLink.upsert.mock.calls.map(([args]) => [args.create.localId, args.create.metadata.rowTargetCents])).toEqual([["slice-1", 5000], ["slice-2", 3000]]);
    });

    it("moved in Xero to another of the member's bookings: recorded on that booking's own new slices", async () => {
      madeForBooking("booking-2");
      links([anchor(8000, { invoiceId: "invoice-2" })]);
      free.lots = [{ memberCreditId: "lot-1", creditType: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, xeroCashCreditId: null, remainingCents: 5000 }];
      db.memberCreditNoteAllocation.findMany.mockResolvedValue([]);
      await expect(sync(3000)).resolves.toBe(1);
      expect(db.xeroObjectLink.updateMany).not.toHaveBeenCalled();
      expect(db.xeroObjectLink.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ create: expect.objectContaining({ localModel: "MemberCreditNoteAllocation", localId: "slice-1" }) }));
    });

    it("the same payment's other invoice: its record moves to the one the total is kept on, at the same cents", async () => {
      links([anchor(8000, { invoiceId: "invoice-2" })]);
      await sync(8000, [{ invoiceId: "invoice-2", amountCents: 0 }]);
      expect(db.xeroObjectLink.updateMany).toHaveBeenCalledTimes(1);
      expect(db.xeroObjectLink.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ create: expect.objectContaining({ metadata: expect.objectContaining({ invoiceId: "invoice-1", rowTargetCents: 8000 }) }) }));
    });

    it("MUTATION: part of it on the payment's other invoice: recorded as such, and the app's own give-back is refused before any credit moves, until it is not", async () => {
      await sync(8000, [{ invoiceId: "reversal", amountCents: 3000 }]);
      const { metadata } = db.xeroObjectLink.upsert.mock.calls[0]![0].create;
      expect(metadata).toMatchObject({ invoiceId: "invoice-1", rowTargetCents: 8000, alsoOnInvoiceIds: ["reversal"] });
      links([{ id: "both", localId: "payment-1", metadata }]);
      await expect(giveBack()).rejects.toThrow("Credit note cn-1 pays more than one invoice of this booking");
      // Synced again: nothing to write. Then the same total on one invoice alone.
      db.xeroObjectLink.upsert.mockClear();
      await sync(8000, [{ invoiceId: "reversal", amountCents: 3000 }]);
      expect(db.xeroObjectLink.upsert).not.toHaveBeenCalled();
      await sync(8000);
      expect(db.xeroObjectLink.upsert.mock.calls[0]![0].create.metadata).not.toHaveProperty("alsoOnInvoiceIds");
    });
  });

  describe("a booking with overpayment-backed credit (#5204)", () => {
    const run = () =>
      repairLegacyAppliedCreditNoteAllocationsForBooking("booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST);
    const applied = (amountCents: number, xeroCreditNoteId: string | null) => {
      db.memberCredit.findMany.mockReset();
      db.memberCredit.findMany.mockResolvedValueOnce([{ memberId: "member-1", amountCents, xeroCreditNoteId }]);
    };

    it("owes no note slice when the overpayment covers all of it, held or handed back by a cancel", async () => {
      // Stamped with the document, not a note: before this the repair called its provenance ambiguous.
      applied(-6000, null);
      db.memberCreditCashAllocation.findMany.mockResolvedValue([{ id: "cash-1", heldCents: 2000 }]);
      db.memberCreditCashReturn.aggregate.mockResolvedValue({ _sum: { amountCents: 4000 } });

      await expect(run()).resolves.toBe(0);

      expect(db.memberCreditCashReturn.aggregate).toHaveBeenCalledWith({
        // A give-back's return is left out: its positive applied row already lowered the net.
        where: { cashAllocationId: { in: ["cash-1"] }, restorationCredit: { type: { not: "BOOKING_APPLIED" } } },
        _sum: { amountCents: true },
      });
      expect(db.memberCreditNoteAllocation.create).not.toHaveBeenCalled();
    });

    it("holds the note slices to the share the overpayment does not cover", async () => {
      // 100.00 applied: 60.00 from the overpayment (all handed back by the cancel), 40.00 from a note.
      applied(-10000, "cn-1");
      db.memberCreditNoteAllocation.findMany.mockResolvedValue([slice(4000)]);
      db.xeroObjectLink.findMany.mockResolvedValue([activeLink(4000)]);
      db.memberCreditCashAllocation.findMany.mockResolvedValue([{ id: "cash-1", heldCents: 0 }]);
      db.memberCreditCashReturn.aggregate.mockResolvedValue({ _sum: { amountCents: 6000 } });

      await expect(run()).resolves.toBe(0);

      // A note slice short of that share still fails closed.
      applied(-10000, "cn-1");
      db.memberCreditNoteAllocation.findMany.mockResolvedValue([slice(3000)]);
      await expect(run()).rejects.toThrow("total $30.00 but ledger permits $40.00..$100.00");
    });

    it("never rebuilds a note slice from the row's stamp, which carries the backed cents too", async () => {
      applied(-10000, "cn-1");
      db.memberCreditCashAllocation.findMany.mockResolvedValue([{ id: "cash-1", heldCents: 6000 }]);

      await expect(run()).rejects.toThrow("has $40.00 beyond its overpayment cover and no credit-note slice for it");
      expect(db.memberCreditNoteAllocation.create).not.toHaveBeenCalled();
    });
  });

  it("fails closed when other slices leave too little of the funding lot", async () => {
    db.memberCreditNoteAllocation.aggregate.mockResolvedValue({
      _sum: { amountCents: 3000 },
    });

    await expect(
      repairLegacyAppliedCreditNoteAllocationsForBooking(
        "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
      ),
    ).rejects.toThrow("exceeds remaining funding lot $20.00");
  });

  it("subtracts credit written down because its note was used outside the app from the funding lot (#4219)", async () => {
    // The lot holds 5000 and other slices take 1000, which fits a 3000 target; 2500 written down does not.
    db.memberCredit.groupBy.mockResolvedValue([{ xeroCreditNoteId: "cn-1", _sum: { amountCents: -2500 } }]);

    await expect(
      repairLegacyAppliedCreditNoteAllocationsForBooking(
        "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
      ),
    ).rejects.toThrow("exceeds remaining funding lot $15.00");
    expect(db.memberCredit.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ outsideSpendConvergedAt: { not: null } }) }),
    );
  });

  describe("a provider target for a booking with no applied row (ALP-1408)", () => {
    const target = (creditLedgerMemberId?: string) =>
      repairLegacyAppliedCreditNoteAllocationsForBooking("booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST, {
        providerTarget: { xeroCreditNoteId: "cn-1", amountCents: 3000 },
        ...(creditLedgerMemberId ? { creditLedgerMemberId } : {}),
      });
    beforeEach(() => {
      db.memberCredit.findMany.mockReset();
      db.memberCredit.findMany.mockResolvedValueOnce([]).mockResolvedValue([{ id: "lot-1", amountCents: 5000 }]);
      free.lots = [{ ...free.lots[0], remainingCents: 5000 }];
    });

    it("is refused where the caller names no owner either", async () => {
      await expect(target()).rejects.toThrow("no member ledger row proves ownership");
      expect(db.memberCreditNoteAllocation.create).not.toHaveBeenCalled();
    });

    it("is the locked member's, from the one lot that member holds of the note", async () => {
      await expect(target("member-1")).resolves.toBe(1);
      expect(db.memberCredit.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ memberId: "member-1", xeroCreditNoteId: "cn-1" }) }));
      expect(db.memberCreditNoteAllocation.create).toHaveBeenCalledTimes(1);
    });

    it("refuses a recorded slice of another member's credit", async () => {
      db.memberCreditNoteAllocation.findMany.mockResolvedValue([slice()]);
      await expect(target("member-2")).rejects.toThrow("invalid funding provenance");
      db.memberCredit.findMany.mockResolvedValueOnce([]);
      await expect(target()).rejects.toThrow("no member ledger row proves ownership");
    });

    it("never outranks an applied row: the row says whose credit it is", async () => {
      db.memberCredit.findMany.mockReset();
      db.memberCredit.findMany.mockResolvedValueOnce(ledger()).mockResolvedValue([{ id: "lot-1", amountCents: 5000 }]);
      await target("member-2");
      expect(db.memberCredit.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ memberId: "member-1" }) }));
    });
  });

  it("fails closed when the stamped note has ambiguous positive funding", async () => {
    db.memberCredit.findMany.mockReset();
    db.memberCredit.findMany
      .mockResolvedValueOnce(ledger())
      .mockResolvedValueOnce([
        { id: "lot-1", amountCents: 5000 },
        { id: "lot-2", amountCents: 5000 },
      ]);

    await expect(
      repairLegacyAppliedCreditNoteAllocationsForBooking(
        "booking-1", "invoice-1", db as never, CLUB_FORMAT_TEST,
      ),
    ).rejects.toThrow("expected one positive funding lot, found 2");
  });
});
