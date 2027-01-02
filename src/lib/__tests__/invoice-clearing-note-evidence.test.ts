/**
 * #3535: "an invoice-clearing note was already issued" must read both note
 * shapes — the old payment-anchored refund note's field and the booking-anchored
 * clearing note every hold released since #3535 carries.
 */
import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { hasInvoiceClearingNote, readUnpaidInvoiceClearedCents } from "@/lib/invoice-clearing-note-evidence";

function db(link: unknown, operation: unknown) {
  const linkFindFirst = vi.fn().mockResolvedValue(link);
  const operationFindFirst = vi.fn().mockResolvedValue(operation);
  return {
    client: {
      xeroObjectLink: { findFirst: linkFindFirst },
      xeroSyncOperation: { findFirst: operationFindFirst },
    } as unknown as Prisma.TransactionClient,
    linkFindFirst,
    operationFindFirst,
  };
}

describe("hasInvoiceClearingNote (#3535)", () => {
  it("answers yes from the old refund note's field without a query", async () => {
    const fake = db(null, null);
    await expect(
      hasInvoiceClearingNote(fake.client, { bookingId: "b1", xeroRefundCreditNoteId: "cn_old" }),
    ).resolves.toBe(true);
    expect(fake.linkFindFirst).not.toHaveBeenCalled();
  });

  it("answers yes from the booking's active clearing-note link", async () => {
    const fake = db({ id: "link_1" }, null);
    await expect(
      hasInvoiceClearingNote(fake.client, { bookingId: "b1", xeroRefundCreditNoteId: null }),
    ).resolves.toBe(true);
    expect(fake.linkFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          localModel: "Booking",
          localId: "b1",
          role: "MODIFICATION_CREDIT_NOTE",
          active: true,
        }),
      }),
    );
  });

  it("answers yes from a clearing operation in flight or finished, and no when there is none", async () => {
    const queued = db(null, { id: "op_1" });
    await expect(
      hasInvoiceClearingNote(queued.client, { bookingId: "b1", xeroRefundCreditNoteId: null }),
    ).resolves.toBe(true);
    expect(queued.operationFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          localModel: "Booking",
          localId: "b1",
          OR: [
            { status: { in: ["PENDING", "RUNNING", "SUCCEEDED", "PARTIAL"] } },
            { status: "FAILED", manuallyResolvedAt: { not: null } },
          ],
        }),
      }),
    );
    // No queue-type filter: a retry row written before the builder stamped the
    // column carries none, and a running retry must still count.
    expect(queued.operationFindFirst.mock.calls[0]![0].where).not.toHaveProperty("queueType");
    const none = db(null, null);
    await expect(
      hasInvoiceClearingNote(none.client, { bookingId: "b1", xeroRefundCreditNoteId: null }),
    ).resolves.toBe(false);
  });

  it("counts a failed note an officer raised by hand and resolved, and not an unresolved failure (#3635)", async () => {
    // A tiny evaluator of the query's OR, so the test reads what the where
    // clause would match rather than what a stub was told to return.
    type Row = { status: string; manuallyResolvedAt: Date | null };
    const matches = (row: Row, clause: Record<string, unknown>) => {
      const status = clause.status as string | { in: string[] };
      const statusOk =
        typeof status === "string" ? row.status === status : status.in.includes(row.status);
      const resolvedOk =
        !("manuallyResolvedAt" in clause) || row.manuallyResolvedAt !== null;
      return statusOk && resolvedOk;
    };
    const answer = async (row: Row) => {
      const operationFindFirst = vi.fn(async (args: { where: { OR: Record<string, unknown>[] } }) =>
        args.where.OR.some((clause) => matches(row, clause)) ? { id: "op_1" } : null,
      );
      const client = {
        xeroObjectLink: { findFirst: vi.fn().mockResolvedValue(null) },
        xeroSyncOperation: { findFirst: operationFindFirst },
      } as unknown as Prisma.TransactionClient;
      return hasInvoiceClearingNote(client, { bookingId: "b1", xeroRefundCreditNoteId: null });
    };

    await expect(
      answer({ status: "FAILED", manuallyResolvedAt: new Date("2026-06-20T00:00:00.000Z") }),
    ).resolves.toBe(true);
    await expect(answer({ status: "FAILED", manuallyResolvedAt: null })).resolves.toBe(false);
  });
});

describe("readUnpaidInvoiceClearedCents (#5950): what the stored records prove of a clearing note", () => {
  type Row = Record<string, unknown>;
  const AT = new Date("2026-07-01T00:00:00.000Z");
  const note = (over: Row = {}): Row => ({ localModel: "Booking", localId: "b1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn1", role: "MODIFICATION_CREDIT_NOTE", metadata: { status: "PAID" }, updatedAt: AT, ...over });
  const allocation = (amountCents: number, invoiceId = "inv1"): Row => ({
    localModel: "Booking", localId: "b1", xeroObjectType: "ALLOCATION", xeroObjectId: `${invoiceId}:${amountCents}`, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
    metadata: { creditNoteId: "cn1", invoiceId, amountCents }, updatedAt: AT,
  });
  const raised = (payload: Row = {}, over: Row = {}): Row => ({ localId: "b1", xeroObjectId: "cn1", requestPayload: { refundAmountCents: 30_000, clearsUnpaidInvoice: true, ...payload }, ...over });
  async function proved(links: Row[], operations: Row[]) {
    const client = { xeroObjectLink: { findMany: vi.fn().mockResolvedValue(links) }, xeroSyncOperation: { findMany: vi.fn().mockResolvedValue(operations) } };
    const cents = await readUnpaidInvoiceClearedCents(client as unknown as Prisma.TransactionClient, [{ bookingId: "b1", paymentId: "p1" }, { bookingId: "b2", paymentId: "p2" }]);
    return Object.fromEntries(cents);
  }

  it("proves the note's amount for its own booking alone, over one invoice or several", async () => {
    expect(await proved([note(), allocation(30_000)], [raised()])).toEqual({ b1: 30_000 });
    expect(await proved([note(), allocation(20_000), allocation(10_000, "inv2")], [raised()])).toEqual({ b1: 30_000 });
    // Before Xero's own reading of the note arrives, its link holds no status.
    expect(await proved([note({ metadata: null }), allocation(30_000)], [raised()])).toEqual({ b1: 30_000 });
  });

  it.each<[string, Row[], Row[]]>([
    ["no note", [], []],
    ["a note whose own row is missing", [note(), allocation(30_000)], []],
    ["a note whose row names another note", [note(), allocation(30_000)], [raised({}, { xeroObjectId: "cn9" })]],
    ["a note that never recorded why it was raised", [note(), allocation(30_000)], [raised({ clearsUnpaidInvoice: undefined, refundMethod: "card" })]],
    ["a note for the unpaid rest of a part-paid booking", [note(), allocation(30_000)], [raised({ clearsUnpaidBalance: true })]],
    ["a note scoped to a review task", [note(), allocation(30_000)], [raised({ reviewTaskId: "t1" })]],
    ["two rows that disagree about the note", [note(), allocation(30_000)], [raised(), raised({ clearsUnpaidInvoice: false })]],
    ["a voided note", [note({ metadata: { status: "VOIDED" } }), allocation(30_000)], [raised()]],
    ["a note no longer on any invoice", [note()], [raised()]],
    ["a note on the invoice for a cent less", [note(), allocation(29_999)], [raised()]],
    ["a second live note on the booking", [note(), note({ xeroObjectId: "cn2" }), allocation(30_000)], [raised()]],
    ["a live refund note on the payment", [note(), note({ localModel: "Payment", localId: "p1", xeroObjectId: "cn2", role: "REFUND_CREDIT_NOTE" }), allocation(30_000)], [raised()]],
    ["only a note on the payment", [note({ localModel: "Payment", localId: "p1", role: "REFUND_CREDIT_NOTE" }), allocation(30_000)], [raised()]],
  ])("proves nothing from %s", async (_label, links, operations) => {
    expect(await proved(links, operations)).toEqual({});
  });

  it("reads nothing when no booking is asked about", async () => {
    const findMany = vi.fn();
    expect(await readUnpaidInvoiceClearedCents({ xeroObjectLink: { findMany }, xeroSyncOperation: { findMany } } as unknown as Prisma.TransactionClient, [])).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
  });
});
