/**
 * #5251 (`INV-PAY-126`, `INV-LOCK-002`): the inbound sync writes a
 * modification note's own status under the Payment rows the note is counted
 * on, ids sorted, and decides each total again under them. The race itself is
 * proved on PostgreSQL in `kept-settle-queued-cancel.realdb.test.ts`; this
 * pins the order of the steps and which writes take the rows. #5685: the
 * payment of the booking the note was raised for is one of them, wherever the
 * note is allocated.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  transaction: vi.fn(),
  lock: vi.fn(),
  upsert: vi.fn(),
  paymentsOfNote: vi.fn(),
  anchors: vi.fn(),
  decide: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { xeroObjectLink: { findMany: mocks.findMany }, $transaction: mocks.transaction } }));
vi.mock("@/lib/payment-transactions", () => ({
  lockPaymentForRefundedTotal: mocks.lock,
  PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS: { maxWait: 10_000, timeout: 30_000 },
}));
vi.mock("@/lib/xero-sync", () => ({ upsertXeroObjectLink: mocks.upsert }));
vi.mock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", () => ({
  bankTransferPaymentsOfNoteAllocations: mocks.paymentsOfNote,
  // Under the rows each invoice still names the payment it named.
  bankTransferPaymentIdsOfInvoices: async (ids: string[]) => new Map(ids.map((id) => [id, id.replace("inv-", "pay-")])),
}));
// Whose refund the note is, before and after its links are written, is pinned in shared-note-decision.test.ts.
vi.mock("@/lib/xero-inbound/shared-note-owner", () => ({ readNoteAnchorPaymentIds: mocks.anchors }));
// The one transaction runs for real (`writeUnderNotePaymentRows`); what each payment's links and floor say is faked.
vi.mock("@/lib/xero-inbound/linked-refunded-total", () => ({ decideLinkedRefundedTotalCents: async () => new Map() }));
vi.mock("@/lib/xero-inbound/uncounted-note-excess", () => ({ recordUncountedNoteExcess: vi.fn() }));
vi.mock("@/lib/xero-inbound/xero-refunded-columns", () => ({
  decideXeroRefundedColumns: async (_tx: unknown, { payment }: { payment: { id: string } }) => {
    const { floorAlert, leftUnproven } = await mocks.decide(payment.id);
    return { refundedAmountCents: 0, status: null, floorAlert, unprovenUnrefund: leftUnproven ? "no-payment-records" : null };
  },
}));

import { writeCreditNoteLinks } from "@/lib/xero-inbound/modification-note-status-write";

const NOTE = "cn-voided";
const claims: unknown[] = [];
const TX = {
  payment: {
    findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id, source: "INTERNET_BANKING", refundedAmountCents: 0, status: "SUCCEEDED", updatedAt: new Date(0) }),
    updateMany: async (args: unknown) => {
      claims.push(args);
      return { count: 1 };
    },
  },
};
const noteLink = (status: string, localId = "mod-1") => ({
  localModel: "BookingModification", localId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE, role: "MODIFICATION_CREDIT_NOTE", metadata: { status }, mergeMetadata: true,
});
const refundLink = { localModel: "Payment", localId: "pay-9", xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE, role: "REFUND_CREDIT_NOTE", metadata: { status: "VOIDED" } };
const stored = (status: string | undefined, active = true, localId = "mod-1") => ({ localModel: "BookingModification", localId, active, metadata: status ? { status } : null });
const allocation = (invoiceId: string, paymentId: string | null) => ({ link: {}, invoiceId, paymentId });
const floorAlert = (paymentId: string) => ({ paymentId, bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 0, floorCents: 5_000 });

describe("writeCreditNoteLinks (#5251)", () => {
  let steps: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    steps = [];
    claims.length = 0;
    mocks.anchors.mockResolvedValue([]);
    mocks.transaction.mockImplementation(async (run: (tx: unknown) => Promise<unknown>, options: unknown) => {
      steps.push(`begin ${JSON.stringify(options ?? null)}`);
      try {
        const result = await run(TX);
        steps.push("commit");
        return result;
      } catch (err) {
        steps.push("rollback");
        throw err;
      }
    });
    mocks.lock.mockImplementation(async (_tx: unknown, paymentId: string) => void steps.push(`lock ${paymentId}`));
    mocks.upsert.mockImplementation(async (link: { localId: string }, options?: { store?: unknown }) => void steps.push(`write ${link.localId}${options?.store === TX ? " in tx" : ""}`));
    mocks.decide.mockImplementation(async (paymentId: string) => {
      steps.push(`decide ${paymentId}`);
      return { floorAlert: null, leftUnproven: false };
    });
    mocks.findMany.mockResolvedValue([stored("AUTHORISED")]);
    mocks.paymentsOfNote.mockResolvedValue([allocation("inv-b", "pay-b"), allocation("inv-a", "pay-a"), allocation("inv-none", null)]);
  });

  it("MUTATION (Payment rows first, sorted): a void takes each named payment's row, then writes the status, then decides each total, in one transaction with the Payment-row wait budget", async () => {
    const held: ReturnType<typeof floorAlert>[] = [];
    mocks.decide.mockImplementation(async (paymentId: string) => {
      steps.push(`decide ${paymentId}`);
      return { floorAlert: paymentId === "pay-a" ? floorAlert("pay-a") : null, leftUnproven: false };
    });
    await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], held);
    expect(steps).toEqual([
      'begin {"maxWait":10000,"timeout":30000}', "lock pay-a", "lock pay-b", "write mod-1 in tx", "decide pay-b", "decide pay-a", "commit",
    ]);
    // Decided as a write of the link: the row's `updatedAt` moves, so a lock-free recount that read the old status decides again.
    expect(claims).toEqual(["pay-b", "pay-a"].map((id) => ({ where: expect.objectContaining({ id }), data: { updatedAt: expect.any(Date) } })));
    expect(held).toEqual([floorAlert("pay-a")]);
  });

  it("MUTATION (#3911): a payment a decision left with no proof of capture is handed to the sync's recount, only once the write committed", async () => {
    mocks.decide.mockImplementation(async (paymentId: string) => {
      steps.push(`decide ${paymentId}`);
      return { floorAlert: null, leftUnproven: paymentId === "pay-b" };
    });
    const unproven: string[] = [];
    await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], [], unproven);
    expect(unproven).toEqual(["pay-b"]);

    // A write rolled back for its retry hands over nothing from the attempt that did not commit.
    mocks.paymentsOfNote
      .mockResolvedValueOnce([allocation("inv-b", "pay-b")])
      .mockResolvedValueOnce([allocation("inv-b", "pay-b"), allocation("inv-c", "pay-c")])
      .mockResolvedValue([allocation("inv-b", "pay-b"), allocation("inv-c", "pay-c")]);
    const retried: string[] = [];
    await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], [], retried);
    expect(retried).toEqual(["pay-b"]);
  });

  it("a live reading over a live link changes nothing the total reads: the funnel's own write, no Payment row", async () => {
    await writeCreditNoteLinks(NOTE, [noteLink("PAID")], []);
    expect(steps).toEqual(["write mod-1"]);
    expect(mocks.paymentsOfNote).not.toHaveBeenCalled();
  });

  it.each([
    ["a link stored cancelled", [stored("VOIDED")]],
    ["a link stored off", [stored("AUTHORISED", false)]],
    ["a missing link", []],
  ])("MUTATION (either direction): a live reading over %s takes the rows too", async (_name, rows) => {
    mocks.findMany.mockResolvedValue(rows);
    await writeCreditNoteLinks(NOTE, [noteLink("AUTHORISED")], []);
    expect(steps.slice(1, 4)).toEqual(["lock pay-a", "lock pay-b", "write mod-1 in tx"]);
  });

  it("a write that names no status keeps the stored one, so it changes nothing", async () => {
    mocks.findMany.mockResolvedValue([stored("VOIDED")]);
    await writeCreditNoteLinks(NOTE, [{ ...noteLink("x"), metadata: { total: 1 } }], []);
    expect(steps).toEqual(["write mod-1"]);
  });

  it("the note's other links keep the funnel's own write, and several note links are written in one fixed order", async () => {
    mocks.findMany.mockResolvedValue([stored("AUTHORISED"), stored("AUTHORISED", true, "mod-0")]);
    await writeCreditNoteLinks(NOTE, [noteLink("VOIDED"), refundLink, noteLink("VOIDED", "mod-0")], []);
    expect(steps).toEqual([
      "write pay-9", 'begin {"maxWait":10000,"timeout":30000}', "lock pay-a", "lock pay-b", "write mod-0 in tx", "write mod-1 in tx", "decide pay-b", "decide pay-a", "commit",
    ]);
  });

  it("a note no bank-transfer payment counts still writes its status in one transaction, with no row and no decision", async () => {
    mocks.paymentsOfNote.mockResolvedValue([allocation("inv-none", null)]);
    await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], []);
    expect(steps).toEqual(["begin null", "write mod-1 in tx", "commit"]);
  });

  it("MUTATION (re-read under the rows): an allocation committed after the first read names a payment not held: the write rolls back and runs again with that row", async () => {
    mocks.paymentsOfNote
      .mockResolvedValueOnce([allocation("inv-a", "pay-a")])
      .mockResolvedValueOnce([allocation("inv-a", "pay-a"), allocation("inv-c", "pay-c")])
      .mockResolvedValue([allocation("inv-a", "pay-a"), allocation("inv-c", "pay-c")]);
    await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], []);
    expect(steps).toEqual([
      'begin {"maxWait":10000,"timeout":30000}', "lock pay-a", "rollback",
      'begin {"maxWait":10000,"timeout":30000}', "lock pay-a", "lock pay-c", "write mod-1 in tx", "decide pay-a", "decide pay-c", "commit",
    ]);
    // The second read is on the transaction, so it sees what committed before the rows were taken.
    expect(mocks.paymentsOfNote.mock.calls.map(([, db]) => db === TX)).toEqual([false, true, false, true, true]);
  });

  it("allocations that keep changing fail the event for its retry, with nothing written", async () => {
    let reads = 0;
    mocks.paymentsOfNote.mockImplementation(async (_id: string, db?: unknown) => (db === TX ? [allocation(`inv-${(reads += 1)}`, `pay-${reads}`)] : []));
    await expect(writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], [])).rejects.toThrow(/allocations kept changing/);
    expect(steps.filter((step) => step === "rollback")).toHaveLength(3);
    expect(steps).not.toContain("commit");
  });

  describe("the booking the note was raised for (#5685)", () => {
    const begin = 'begin {"maxWait":10000,"timeout":30000}';

    it("MUTATION: a void takes and decides its payment beside the recipient's, ids sorted, though no allocation names it", async () => {
      mocks.anchors.mockResolvedValue(["pay-own"]);
      mocks.paymentsOfNote.mockResolvedValue([allocation("inv-z", "pay-z"), allocation("inv-a", "pay-a")]);
      await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], []);
      expect(steps).toEqual([begin, "lock pay-a", "lock pay-own", "lock pay-z", "write mod-1 in tx", "decide pay-own", "decide pay-z", "decide pay-a", "commit"]);
    });

    it("MUTATION: with no bank-transfer recipient at all (a card payment's invoice), it is still the payment decided", async () => {
      mocks.anchors.mockResolvedValue(["pay-own"]);
      mocks.paymentsOfNote.mockResolvedValue([allocation("inv-card", null)]);
      await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], []);
      expect(steps).toEqual([begin, "lock pay-own", "write mod-1 in tx", "decide pay-own", "commit"]);
    });

    it("MUTATION: one an allocation names too is locked and decided once, and so is a payment two invoices name", async () => {
      mocks.anchors.mockResolvedValue(["pay-a"]);
      mocks.paymentsOfNote.mockResolvedValue([allocation("inv-b", "pay-b"), allocation("inv-b-older", "pay-b"), allocation("inv-a", "pay-a")]);
      await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], []);
      expect(steps).toEqual([begin, "lock pay-a", "lock pay-b", "write mod-1 in tx", "decide pay-a", "decide pay-b", "commit"]);
    });

    it("MUTATION (a new edit link): the reader is given the links about to be written, so their booking's payment is held from the first attempt", async () => {
      mocks.findMany.mockResolvedValue([]);
      mocks.anchors.mockResolvedValue(["pay-own"]);
      await writeCreditNoteLinks(NOTE, [noteLink("AUTHORISED", "mod-new")], []);
      expect(mocks.anchors.mock.calls.map(([noteId, incoming, db]) => [noteId, incoming.map((link: { localId: string }) => link.localId), db === TX])).toEqual([
        [NOTE, ["mod-new"], false], [NOTE, ["mod-new"], true], [NOTE, ["mod-new"], true],
      ]);
      expect(steps.filter((step) => step === begin)).toHaveLength(1);
      expect(steps).toContain("decide pay-own");
    });

    it("MUTATION (a note leaving its booking): the payment only the links before the write named is decided too", async () => {
      mocks.paymentsOfNote.mockResolvedValue([]);
      mocks.anchors.mockResolvedValueOnce(["pay-left", "pay-joined"]).mockResolvedValueOnce(["pay-left", "pay-joined"]).mockResolvedValue(["pay-joined"]);
      await writeCreditNoteLinks(NOTE, [noteLink("AUTHORISED", "mod-moved")], []);
      expect(steps).toEqual([begin, "lock pay-joined", "lock pay-left", "write mod-moved in tx", "decide pay-joined", "decide pay-left", "commit"]);
    });

    it("MUTATION (an edit link committed in between): a booking first named under the rows rolls the write back and is held next time", async () => {
      mocks.paymentsOfNote.mockResolvedValue([allocation("inv-b", "pay-b")]);
      mocks.anchors.mockResolvedValueOnce([]).mockResolvedValue(["pay-a"]);
      await writeCreditNoteLinks(NOTE, [noteLink("VOIDED")], []);
      expect(steps).toEqual([begin, "lock pay-b", "rollback", begin, "lock pay-a", "lock pay-b", "write mod-1 in tx", "decide pay-a", "decide pay-b", "commit"]);
    });

    it("a live reading over a live link never asks whose refund the note is", async () => {
      await writeCreditNoteLinks(NOTE, [noteLink("PAID")], []);
      expect(mocks.anchors).not.toHaveBeenCalled();
    });

    it("MUTATION (the retirement's guard): its payment's row joins the sorted set once, the guard is asked under every row and before any link is written", async () => {
      mocks.anchors.mockResolvedValue(["pay-b"]);
      mocks.paymentsOfNote.mockResolvedValue([allocation("inv-c", "pay-c")]);
      const check = vi.fn(async () => void steps.push("guard"));
      await writeCreditNoteLinks(NOTE, [noteLink("DELETED")], [], undefined, { paymentId: "pay-a", check });
      expect(steps).toEqual([begin, "lock pay-a", "lock pay-b", "lock pay-c", "guard", "write mod-1 in tx", "decide pay-b", "decide pay-c", "commit"]);
      steps = [];
      await writeCreditNoteLinks(NOTE, [noteLink("DELETED")], [], undefined, { paymentId: "pay-b", check });
      expect(steps.slice(0, 4)).toEqual([begin, "lock pay-b", "lock pay-c", "guard"]);
      // A guard that refuses leaves nothing written or decided.
      steps = [];
      check.mockRejectedValueOnce(new Error("retired meanwhile"));
      await expect(writeCreditNoteLinks(NOTE, [noteLink("DELETED")], [], undefined, { paymentId: "pay-b", check })).rejects.toThrow("retired meanwhile");
      expect(steps).toEqual([begin, "lock pay-b", "lock pay-c", "rollback"]);
    });
  });
});
