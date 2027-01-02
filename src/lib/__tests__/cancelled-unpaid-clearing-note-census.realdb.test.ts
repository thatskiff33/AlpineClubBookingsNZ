/**
 * #5950 (`INV-MONEY-037`), on a real PostgreSQL: a bank-transfer booking that was
 * invoiced, then cancelled before anybody paid. Xero's clearing credit note is
 * copied onto the payment as a refund, though no money moved.
 *
 *  1. The booking money check has nothing to say about it, and the back-post's
 *     dry run has nothing to post. No stored row changes.
 *  2. The same booking with any sign of money, a figure a cent out, or a note
 *     the records do not prove, is still a `NO_LINES` gap.
 *  3. An edit that lowered the price first changes nothing. One that raised it
 *     leaves the refunded figure short of the note, so the booking stays listed.
 *  4. A booking part paid before the cancel is never read as unpaid.
 *
 * REAL: the invoice, the cancel, both workers, the payment's and the note's
 * inbound sync, the census and the back-post. FAKED: Xero (`XeroFake`).
 * Ordinary Vitest runs skip the file. It owns its `race-1470-` rows.
 */
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PRICE = 30_000;
type Tx = Prisma.TransactionClient;

(RUN ? describe : describe.skip)("the money check on a booking cancelled before anybody paid - real PostgreSQL (#5950)", { timeout: 90_000 }, () => {
  const h = unansweredCreatesHarness("race-1470", process.env.CONCURRENCY_RACE_DATABASE_URL ?? "");

  /** A $300.00 bank-transfer booking, confirmed, with its invoice in Xero. */
  async function invoiced(): Promise<string> {
    await h.internetBankingBooking(PRICE);
    await h.prisma.booking.update({ where: { id: h.BOOKING }, data: { status: "CONFIRMED" } });
    await h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null });
    await h.runWorkers();
    return h.fake.snapshot().invoices[0]!.invoiceID;
  }

  /** The member's cancel, the clearing note it queues, and then Xero's own word on that note. */
  async function cancelledAndCleared(): Promise<string> {
    const { cancelBooking } = await import("@/lib/booking-cancel");
    expect(await cancelBooking(h.BOOKING, h.OFFICER, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).toMatchObject({ status: 200 });
    // The cancel starts the worker on the note and does not wait for it: this does.
    await vi.waitFor(async () => expect(await h.prisma.xeroSyncOperation.count({ where: { ...h.ours(), status: { in: ["PENDING", "RUNNING"] } } })).toBe(0), { timeout: 20_000 });
    const notes = h.fake.snapshot().creditNotes;
    const noteId = notes.at(-1)!.creditNoteID;
    const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
    await reconcileXeroCreditNote(noteId);
    return noteId;
  }

  const payment = () => h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT } });

  /** What the check says of the booking once `change` is made, in a transaction that is then rolled back. */
  async function coverageAfter(change: (tx: Tx) => Promise<unknown>): Promise<string[]> {
    const { evaluateWithJournal, readBookingLedgerCensusRow } = await import("@/lib/booking-ledger-projection-census-store");
    class Undo extends Error {}
    let coverage: string[] | null = null;
    await h.prisma.$transaction(async (tx) => {
      await change(tx);
      coverage = evaluateWithJournal((await readBookingLedgerCensusRow(tx, h.BOOKING))!).coverage;
      throw new Undo();
    }).catch((error: unknown) => { if (!(error instanceof Undo)) throw error; });
    expect(coverage).not.toBeNull();
    return coverage!;
  }

  it("says nothing of it, posts nothing for it, and changes no row; any sign of money still raises the gap", async () => {
    await invoiced();
    // The row a bank transfer waits on, as the live case held it: asked for, never received.
    await h.prisma.paymentTransaction.create({ data: { id: `${h.PAYMENT}-row`, paymentId: h.PAYMENT, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: PRICE, status: "PENDING" } });
    const noteId = await cancelledAndCleared();
    // The fault's own shape: $300.00 shown as refunded, with nothing captured, refunded or credited.
    expect(await payment()).toMatchObject({ status: "REFUNDED", amountCents: PRICE, refundedAmountCents: PRICE });
    expect(await h.prisma.bookingLedgerLine.count({ where: { bookingId: h.BOOKING } })).toBe(0);

    const stored = async () => JSON.stringify([
      await h.prisma.booking.findUnique({ where: { id: h.BOOKING } }), await payment(),
      await h.prisma.paymentTransaction.findMany({ where: { paymentId: h.PAYMENT } }),
      await h.prisma.xeroObjectLink.findMany({ where: { localId: { in: [h.BOOKING, h.PAYMENT] } }, orderBy: { id: "asc" } }),
      await h.prisma.xeroSyncOperation.findMany({ where: h.ours(), orderBy: { id: "asc" } }),
    ]);
    const before = await stored();
    const { censusBookingLedgerProjection } = await import("@/lib/booking-ledger-projection-census-store");
    expect(JSON.stringify(await censusBookingLedgerProjection(h.prisma))).not.toContain(h.BOOKING);
    const { runBookingLedgerBackPost } = await import("@/lib/booking-ledger-back-post");
    const dryRun = await runBookingLedgerBackPost({ client: h.prisma, apply: false, bookingIds: [h.BOOKING] });
    expect(dryRun.outcomes).toEqual([expect.objectContaining({ bookingId: h.BOOKING, kind: "NOTHING_TO_POST" })]);
    expect(await stored()).toBe(before);

    // CONTROL: the harness below sees the same clean answer when nothing is changed.
    expect(await coverageAfter(async () => undefined)).toEqual([]);
    const paid = (data: Prisma.PaymentUncheckedUpdateInput) => (tx: Tx) => tx.payment.update({ where: { id: h.PAYMENT }, data });
    const row = (data: Prisma.PaymentTransactionUncheckedUpdateInput) => (tx: Tx) => tx.paymentTransaction.update({ where: { id: `${h.PAYMENT}-row` }, data });
    const note = { localModel: "Booking", localId: h.BOOKING, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId };
    const link = { localModel: "Payment", localId: h.PAYMENT, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "race-1470-refund-note", role: "REFUND_CREDIT_NOTE" };
    const payload = async (tx: Tx, change: Record<string, unknown>) => {
      const operation = await tx.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), xeroObjectId: noteId, entityType: "CREDIT_NOTE" } });
      await tx.xeroSyncOperation.update({ where: { id: operation.id }, data: { requestPayload: { ...(operation.requestPayload as Prisma.JsonObject), ...change } as Prisma.InputJsonObject } });
    };
    const signs: Record<string, (tx: Tx) => Promise<unknown>> = {
      "the payment was captured": row({ status: "SUCCEEDED" }),
      "part of it was captured": row({ status: "SUCCEEDED", amountCents: 10_000 }),
      "a refund is recorded": (tx) => tx.paymentRefund.create({ data: { paymentId: h.PAYMENT, stripeRefundId: "re_race1470", amountCents: PRICE, currency: "nzd" } }),
      "an officer marked it paid": paid({ manuallyMarkedPaidAt: new Date() }),
      "a cent more was refunded": paid({ refundedAmountCents: PRICE + 1 }),
      "a cent less was refunded": paid({ refundedAmountCents: PRICE - 1 }),
      "the booking was not cancelled": (tx) => tx.booking.update({ where: { id: h.BOOKING }, data: { status: "PENDING" } }),
      "the note was voided in Xero": (tx) => tx.xeroObjectLink.updateMany({ where: note, data: { metadata: { status: "VOIDED" } } }),
      "the note's link is no longer live": (tx) => tx.xeroObjectLink.updateMany({ where: note, data: { active: false } }),
      "the note cleared only an unpaid rest": (tx) => payload(tx, { clearsUnpaidBalance: true }),
      "the note never recorded why it was raised": (tx) => payload(tx, { clearsUnpaidInvoice: false }),
      "the payment has a refund note as well": (tx) => tx.xeroObjectLink.create({ data: link }),
    };
    const said: Record<string, string[]> = {};
    for (const [sign, change] of Object.entries(signs)) said[sign] = await coverageAfter(change);
    expect(said).toEqual(Object.fromEntries(Object.keys(signs).map((sign) => [sign, ["NO_LINES"]])));
    // A credit row is a gap of its own beside it.
    expect(await coverageAfter((tx) => tx.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: 5_000, type: "CANCELLATION_REFUND", description: "Refunded", sourceBookingId: h.BOOKING } })))
      .toEqual(expect.arrayContaining(["NO_LINES", "UNPOSTED_CREDIT"]));
    expect(await stored()).toBe(before);
  });

  it("says nothing of one whose price was lowered before the cancel: the payment still asks for the first price", async () => {
    await invoiced();
    await h.priceChanges(25_000);
    await cancelledAndCleared();
    expect(await payment()).toMatchObject({ status: "PARTIALLY_REFUNDED", amountCents: PRICE, refundedAmountCents: 25_000 });
    expect(await coverageAfter(async () => undefined)).toEqual([]);
  });

  it("still lists one whose price was raised before the cancel: the refunded figure stops at the first price, short of the note", async () => {
    await invoiced();
    await h.priceChanges(35_000);
    await cancelledAndCleared();
    expect(await payment()).toMatchObject({ amountCents: PRICE, refundedAmountCents: PRICE });
    expect(h.noteCents().at(-1)).toBe(35_000);
    expect(await coverageAfter(async () => undefined)).toEqual(["NO_LINES"]);
  });

  it("a booking part paid in Xero before the cancel is never read as unpaid", async () => {
    const invoiceId = await invoiced();
    h.fake.payInvoice("race-1470-part", invoiceId, 10_000);
    await cancelledAndCleared();
    const { readUnpaidInvoiceClearedCents } = await import("@/lib/invoice-clearing-note-evidence");
    expect(await readUnpaidInvoiceClearedCents(h.prisma, [{ bookingId: h.BOOKING, paymentId: h.PAYMENT }])).toEqual(new Map());
    // The $100.00 is a receipt of its own; the note cleared the other $200.00.
    expect(await h.prisma.paymentTransaction.findMany({ where: { paymentId: h.PAYMENT }, select: { status: true, amountCents: true } })).toEqual([{ status: expect.stringMatching(/SUCCEEDED|REFUNDED/), amountCents: 10_000 }]);
    expect(h.noteCents()).toEqual([20_000]);
    // With the lines its receipt posted taken away, as history holds it, the gap is raised.
    const bare = await coverageAfter(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.bookingLedgerLine.deleteMany({ where: { bookingId: h.BOOKING } });
    });
    expect(bare).toContain("NO_LINES");
  });
});
