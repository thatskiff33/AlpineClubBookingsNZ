/**
 * The bookings and the REAL doors of `bank-refund-beside-its-note.realdb.test.ts`
 * (ALP-1230, `INV-PAY-196`): a $400 bank transfer, its edits, the treasurer's
 * close, a note typed into Xero, the note worker, the cancel and the officer's
 * answer. No provider is called: Xero and Stripe are the shared fakes.
 */
import type { PrismaClient } from "@prisma/client";
import { vi } from "vitest";
import { createHistoryBooking, historyNames } from "./booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./club-format-fixture";
import { syncFakeXeroCreditNote } from "./fake-xero-credit-note-sync";
import { memberMoneyTestContext } from "./member-money-fixtures";
import { backendPid, untilBlockedBy } from "./race-lock-waits";
import { raiseQueuedNote } from "./fake-xero-note-worker";

const NIGHT = { priceCents: 10_000, priceSource: "SOLD" as const };

export function heldBankRefundBookings(prefix: string, database: () => PrismaClient) {
  const names = historyNames(prefix);
  let made = 0;

  /** Two guests for two nights at $100, $400 in all, paid by bank transfer onto the booking's own invoice. */
  async function paidBooking() {
    const db = database();
    const id = `${prefix}${++made}`;
    const paymentId = `${id}-payment`;
    const invoiceId = `${id}-inv`;
    await createHistoryBooking(db, names, id, { payment: { amountCents: 40_000, source: "INTERNET_BANKING", xeroInvoiceId: invoiceId }, guests: [[NIGHT, NIGHT], [NIGHT, NIGHT]] });
    await db.booking.update({ where: { id }, data: { status: "PAID" } });
    await db.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED" } });
    await db.paymentTransaction.create({ data: { id: `${id}-txn`, paymentId, kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: 40_000, status: "SUCCEEDED", xeroInvoiceId: invoiceId, reason: "internet_banking_booking_payment" } });
    await db.xeroObjectLink.create({ data: { localModel: "Payment", localId: paymentId, xeroObjectType: "INVOICE", xeroObjectId: invoiceId, role: "PRIMARY_INVOICE", active: true } });
    return bookingDoors({ id, paymentId, invoiceId });
  }

  /** The same booking, confirmed and paid as today's doors do it: its charge and its receipt are in the member money journal. */
  async function journalledBooking() {
    const db = database();
    const booking = await paidBooking();
    const { postBookingConfirmationLedgerLines, readConfirmationBooking } = await import("@/lib/booking-ledger-confirmation-sync");
    const { syncBookingLedgerSettlements } = await import("@/lib/booking-ledger-settlement-sync");
    const { postBookingReceipts } = await import("@/lib/member-money/doors");
    const journal = memberMoneyTestContext();
    await db.$transaction(async (tx) => {
      await postBookingConfirmationLedgerLines(tx, await readConfirmationBooking(tx, booking.id), journal);
      await syncBookingLedgerSettlements({ paymentId: booking.paymentId, store: tx });
      await postBookingReceipts(tx, journal, { paymentId: booking.paymentId, decision: { transactionIds: [`${booking.id}-txn`], collect: true } });
    });
    return booking;
  }

  function bookingDoors({ id, paymentId, invoiceId }: { id: string; paymentId: string; invoiceId: string }) {
    const db = database();
    const noteIdOf = (nth: number) => `${id}-typed-${nth}`;

    /** Xero's reading of one note, applied to the booking's invoice or to none, through the real sync. */
    const syncNote = (noteId: string, cents: number, { voided = false, applied = true }: { voided?: boolean; applied?: boolean } = {}) =>
      syncFakeXeroCreditNote({
        creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, status: voided ? "VOIDED" : "AUTHORISED", total: cents / 100,
        appliedAmount: applied && !voided ? cents / 100 : 0, remainingCredit: applied ? 0 : cents / 100,
        updatedDateUTC: new Date(voided ? "2026-06-30T12:00:00Z" : "2026-06-30T11:00:00Z"),
        allocations: applied && !voided ? [{ invoice: { invoiceID: invoiceId }, amount: cents / 100 }] : [], payments: [],
      });

    const editIds = async () => (await db.bookingModification.findMany({ where: { bookingId: id }, select: { id: true } })).map((edit) => edit.id);

    const oldestOpenTask = async (raisedBy?: "edit" | "cancel") => {
      const { isEditRefundHandBackTask } = await import("@/lib/manual-refund-task-settlement-rules");
      const open = await db.manualRefundTask.findMany({ where: { bookingId: id, status: "OPEN" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      const task = open.find((one) => raisedBy === undefined || isEditRefundHandBackTask(one) === (raisedBy === "edit"));
      if (!task) throw new Error(`No open refund (${raisedBy ?? "any"})`);
      return task;
    };

    return {
      id, paymentId, noteIdOf, syncNote,

      /** A note typed into Xero that names no refund, on record before every refund the app raises, or after them. */
      async typedNote(cents: number, { when = "after", nth = 1, applied = true, read = true }: { when?: "before" | "after"; nth?: number; applied?: boolean; /** False: only its link is committed, and nothing has recounted the payment. */ read?: boolean } = {}) {
        const noteId = noteIdOf(nth);
        await db.xeroObjectLink.create({
          data: {
            localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}`, role: "REFUND_CREDIT_NOTE", active: true,
            // The clock is frozen, so the order is given.
            createdAt: new Date(new Date().getTime() + (when === "before" ? -60_000 : 60_000 * nth)), metadata: { amountCents: cents, status: "AUTHORISED", total: cents / 100 },
          },
        });
        if (read) await syncNote(noteId, cents, { applied });
      },

      /** Takes the second night off both guests ($200), or whatever the cash allows, back by bank transfer or as credit. */
      async cutNight(method: "card" | "credit" = "card") {
        const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
        return modifyBookingDates({ bookingId: id, actor: { id: names.officerId, role: "ADMIN" }, ipAddress: "127.0.0.1", input: { checkIn: "2027-08-01", checkOut: "2027-08-02", settlementMethod: method } } as never) as unknown as Promise<Record<string, unknown>>;
      },

      /** The batch door: takes the second guest off. */
      async removeGuestByBatch(method: "card" | "credit" | undefined) {
        const { modifyBookingBatch } = await import("@/lib/booking-batch-modification-service");
        return modifyBookingBatch({ bookingId: id, actor: { id: names.officerId, role: "ADMIN" }, ipAddress: "127.0.0.1", format: CLUB_FORMAT_TEST, todayAtClub: "2026-07-01", input: { removeGuestIds: [`${id}-g2`], ...(method ? { settlementMethod: method } : {}) } } as never) as unknown as Promise<Record<string, unknown>>;
      },

      /** The guest door: the same change through its own service, in the transaction its route opens. */
      async removeGuestByItsOwnDoor(method: "card" | "credit" | undefined) {
        const { removeBookingGuestInTransaction } = await import("@/lib/booking-guest-removal-service");
        const { dateOnlyInstantOf, requireCalendarDate } = await import("@/lib/club-time");
        const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
        const journal = await resolveBookingMoneyPostingContext();
        return db.$transaction(async (tx) => {
          return removeBookingGuestInTransaction({
            tx, bookingId: id, guestId: `${id}-g2`, actorMemberId: names.officerId, actorRole: "ADMIN", settlementMethod: method,
            today: dateOnlyInstantOf(requireCalendarDate("2026-07-01")), format: CLUB_FORMAT_TEST, journal, yearEndMonth: 3,
          });
        }, { maxWait: 10_000, timeout: 20_000 });
      },

      /** $100 of the $400 was paid from account credit, and only $300 by bank transfer. */
      async partPaidByCredit() {
        await db.memberCredit.createMany({
          data: [
            { memberId: names.memberId, amountCents: 10_000, type: "ADMIN_ADJUSTMENT", description: "opening credit" },
            { memberId: names.memberId, amountCents: -10_000, type: "BOOKING_APPLIED", description: "applied", appliedToBookingId: id },
          ],
        });
        await db.payment.update({ where: { id: paymentId }, data: { amountCents: 30_000, creditAppliedCents: 10_000 } });
        await db.paymentTransaction.update({ where: { id: `${id}-txn` }, data: { amountCents: 30_000 } });
      },

      /** The booking is an organisation's: it has no member account, so its refunds are paid by an officer's task. */
      async ownedByOrganisation() {
        const organisationId = `${prefix}school`;
        await db.organisation.upsert({ where: { id: organisationId }, create: { id: organisationId, name: `${prefix} School`, email: `${organisationId}@example.invalid` }, update: {} });
        await db.booking.update({ where: { id }, data: { memberId: null, organisationId } });
      },

      /** `first` stopped at the Payment row with `lock(1)` taken, and `second` seen queued behind it; then both let go. */
      async overlapping<First, Second>(first: () => Promise<First>, second: () => Promise<Second>): Promise<[First, Second]> {
        let letGo = () => {};
        const released = new Promise<void>((resolve) => { letGo = resolve; });
        let held: (pid: number) => void = () => {};
        const holding = new Promise<number>((resolve) => { held = resolve; });
        const holder = db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;
          held(await backendPid(tx));
          await released;
        }, { maxWait: 10_000, timeout: 60_000 });
        const firstRun = holding.then(first);
        firstRun.catch(() => undefined);
        let secondRun: Promise<Second> | undefined;
        try {
          const waiting = await untilBlockedBy(db, [await holding]);
          secondRun = second();
          secondRun.catch(() => undefined);
          await untilBlockedBy(db, waiting);
        } finally {
          letGo();
          await holder;
        }
        return [await firstRun, await secondRun!];
      },

      /** The treasurer marks the oldest open refund paid, or the oldest an edit or a cancel raised. */
      async payOpenTask(raisedBy?: "edit" | "cancel") {
        const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
        const task = await oldestOpenTask(raisedBy);
        await resolveManualRefundTask({ taskId: task.id, resolution: "completed", note: null, actingMemberId: names.officerId, confirmedAmountCents: null, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);
      },

      /** The officer closes the oldest open refund as already paid another way: in cash, or by a bank transfer. */
      async paidAnotherWay(handedBackInCash: boolean) {
        const { dismissHandBackWithReason } = await import("@/lib/manual-refund-task-dismiss-reason");
        await dismissHandBackWithReason({ taskId: (await oldestOpenTask()).id, reason: "paid-another-way", note: "Paid already", handedBackInCash, actingMemberId: names.officerId }, CLUB_FORMAT_TEST);
      },

      /** The officer closes the oldest open refund, or the oldest an edit or a cancel raised, with one of the four reasons, and what they are told. */
      async dismissOpenTask(reason: "raised-in-error" | "club-keeps", raisedBy?: "edit" | "cancel") {
        const { dismissHandBackWithReason } = await import("@/lib/manual-refund-task-dismiss-reason");
        const task = await oldestOpenTask(raisedBy);
        return (await dismissHandBackWithReason({ taskId: task.id, reason, note: "Checked the bank account", handedBackInCash: null, actingMemberId: names.officerId }, CLUB_FORMAT_TEST)).message;
      },

      /** The officer puts the one dismissed refund back on the list. */
      async reopenDismissedTask() {
        const { reopenManualRefundTask } = await import("@/lib/manual-refund-task-reopen");
        const task = await db.manualRefundTask.findFirstOrThrow({ where: { bookingId: id, status: "DISMISSED" } });
        await reopenManualRefundTask({ taskId: task.id, actingMemberId: names.officerId, note: "Closed by mistake" });
      },

      /** Every note the app has queued for this booking, raised in the fake Xero and read back, in cents. */
      async raiseQueuedNotes(): Promise<number[]> {
        const raised: number[] = [];
        for (;;) {
          const edits = await editIds();
          const row = await db.xeroSyncOperation.findFirst({ where: { status: "PENDING", localId: { in: [paymentId, ...edits] }, entityType: "CREDIT_NOTE" } });
          if (!row) return raised;
          const noteId = `${id}-raised-${row.id}`;
          const [cents] = await raiseQueuedNote(row.id, noteId);
          const after = await db.xeroSyncOperation.findUniqueOrThrow({ where: { id: row.id }, select: { status: true, lastErrorMessage: true } });
          if (cents === undefined || after.status === "PENDING") throw new Error(`The note was not raised: ${after.status} ${after.lastErrorMessage}`);
          raised.push(cents);
          await syncNote(noteId, cents);
        }
      },

      /** The edit's own note will never be raised. */
      failQueuedNotes: async () => db.xeroSyncOperation.updateMany({ where: { status: "PENDING", localModel: "BookingModification", localId: { in: await editIds() } }, data: { status: "FAILED", replayable: false } }),

      async cancel(percent = 100, fixedFeeCents = 0, by = names.memberId) {
        const cancellation = await import("@/lib/cancellation");
        const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: percent, creditRefundPercentage: percent, fixedFeeCents, creditFixedFeeCents: fixedFeeCents }] as never);
        try {
          const { cancelBooking } = await import("@/lib/booking-cancel");
          return await cancelBooking(id, by, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
        } finally {
          policy.mockRestore();
        }
      },

      /** What the member is shown before cancelling, through the real route, at 100%. */
      async cancelPreview() {
        const { raceSession } = await import("./race-session-double");
        const { NextRequest } = await import("next/server");
        const cancellation = await import("@/lib/cancellation");
        const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100, fixedFeeCents: 0, creditFixedFeeCents: 0 }] as never);
        await db.member.update({ where: { id: names.memberId }, data: { canLogin: true } });
        raceSession.current = { user: { id: names.memberId, role: "USER" } } as never;
        try {
          const { GET } = await import("@/app/api/bookings/[id]/cancel-preview/route");
          return (await (await GET(new NextRequest(`http://localhost/api/bookings/${id}/cancel-preview`), { params: Promise.resolve({ id }) })).json()) as Record<string, unknown>;
        } finally {
          policy.mockRestore();
        }
      },

      /** The held request as the officers' page is given it, and what its "Same refund" button would pay. */
      async heldOnThePage() {
        const { raceSession } = await import("./race-session-double");
        const { NextRequest } = await import("next/server");
        const { heldRefundPayableCents } = await import("@/lib/held-refund-request");
        const { GET } = await import("@/app/api/admin/refund-requests/route");
        raceSession.current = { user: { id: names.officerId, role: "ADMIN" } } as never;
        const { data } = (await (await GET(new NextRequest("http://localhost/api/admin/refund-requests?status=PENDING&pageSize=100"))).json()) as { data: Array<{ bookingId: string; requestedAmountCents: number; stripeRefundToAnswer: boolean; booking: { appealCeilingCents: number } }> };
        const { requestedAmountCents: heldCents, stripeRefundToAnswer, booking } = data.find((one) => one.bookingId === id)!;
        return { heldCents, payableCents: heldRefundPayableCents(heldCents, booking.appealCeilingCents), stripeRefundToAnswer };
      },

      /** The officer's answer through the real route. A decline is of the amount the page shows when it is pressed. */
      async answer(body: { status: "APPROVED"; approvedAmountCents: number } | { status: "REJECTED" }, nth = 1) {
        const { raceSession } = await import("./race-session-double");
        const { NextRequest } = await import("next/server");
        const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
        raceSession.current = { user: { id: names.officerId, role: "ADMIN" } } as never;
        const requestId = `held_${id}_${nth}`;
        const heldAmountCents = body.status === "REJECTED" ? (await db.refundRequest.findUniqueOrThrow({ where: { id: requestId }, select: { requestedAmountCents: true } })).requestedAmountCents : undefined;
        const response = await PUT(
          new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ notifyMember: false, heldAmountCents, ...body }) }),
          { params: Promise.resolve({ id: requestId }) },
        );
        return { http: response.status, error: ((await response.json()) as { error?: string }).error };
      },

      /** What the app shows refunded, and what an edit, a cancel and an appeal could still size on. */
      async shown() {
        const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { transactions: true } });
        // Never at the top of this file: it loads the Prisma client, before the suite has named its database.
        const { noReductionAgainstUnpaidAsk } = await import("@/lib/additional-ask-reduction");
        const { refundableCashForModification } = await import("@/lib/booking-modify-settlement-options");
        return {
          refunded: payment.refundedAmountCents, status: payment.status, onRows: payment.transactions.reduce((sum, row) => sum + row.refundedAmountCents, 0),
          leftForAnEdit: await refundableCashForModification(db, payment as never, noReductionAgainstUnpaidAsk(-10_000), { advice: true }),
        };
      },

      /** Everything the member has been given or is promised, in cents: refunds paid, refunds to pay, credit. */
      async given() {
        const tasks = await db.manualRefundTask.findMany({ where: { bookingId: id, status: { in: ["OPEN", "COMPLETED"] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
        const credits = await db.memberCredit.findMany({ where: { sourceBookingId: id, amountCents: { gt: 0 } } });
        return {
          paid: tasks.filter((task) => task.status === "COMPLETED").map((task) => task.amountCents),
          toPay: tasks.filter((task) => task.status === "OPEN").map((task) => task.amountCents),
          credit: credits.map((credit) => credit.amountCents),
        };
      },

      /** The refunds the officer is shown beside the nth held request, or the newest open task that carries the check. */
      async onRecord(nth: number | "task" = 1): Promise<Array<[how: string, cents: number]>> {
        const { readCheckedTasksOnRecord, readHeldRequestNotes } = await import("@/lib/xero-inbound/unproved-note-refund");
        const shownWith = nth === "task"
          ? [...(await readCheckedTasksOnRecord(db, await db.manualRefundTask.findMany({ where: { bookingId: id, status: "OPEN" } }))).values()].at(-1)
          : (await readHeldRequestNotes(db, { bookingId: id, refundRequestId: `held_${id}_${nth}` }))?.onRecord;
        return (shownWith ?? []).map(({ how, cents }) => [how, cents]);
      },

      /** Where the booking's story says the held refund stands. */
      async story() {
        const { readHeldRefundState } = await import("@/lib/xero-inbound/held-refund-answers");
        return readHeldRefundState(db, id);
      },

      /** The booking's member money: what the member's account shows (a credit, negative, is owed to them), what the club earned with its GST, and goodwill. */
      async books() {
        const lines = await db.memberMoneyLine.findMany({ where: { bookingId: id }, select: { account: true, side: true, amountCents: true, grossCents: true } });
        const total = (account: string, credit: 1 | -1) => lines.filter((line) => line.account === account).reduce((sum, line) => sum + (line.side === "CREDIT" ? credit : -credit) * (line.grossCents ?? line.amountCents), 0);
        return { member: total("MEMBER_RECEIVABLE", -1), toPay: total("REFUND_PAYABLE", 1), earned: total("BOOKING_REVENUE", 1), goodwill: total("GOODWILL", -1) };
      },

      /** What the money census says of the booking: the reasons it names for a difference, and anything it can't explain. */
      async census() {
        const { censusBookingLedgerProjection } = await import("@/lib/booking-ledger-projection-census-store");
        const report = await censusBookingLedgerProjection(db);
        return {
          named: Object.entries(report.classes).flatMap(([name, found]) => (found?.instances ?? []).filter((one) => one.bookingId === id).map((one) => `${name}:${one.identity} ${one.cents}`)),
          unexplained: [...report.integrity.findings.filter((one) => one.bookingId === id).map((one) => one.kind), ...report.disagreements.filter((one) => one.bookingId === id).map((one) => `${one.identity} ${one.columnCents}/${one.ledgerCents}`)],
        };
      },

      requests: async () =>
        (await db.refundRequest.findMany({ where: { bookingId: id }, orderBy: { id: "asc" } })).map((request) => ({ id: request.id.replace(id, "B"), status: request.status, cents: request.requestedAmountCents })),
      markers: async () =>
        (await db.bookingEvent.findMany({ where: { bookingId: id, snapshot: { path: ["kind"], equals: "bank_refund_held" } }, orderBy: { id: "asc" } })).map((event) => event.snapshot as { alertSentAt: string | null; refundRequestId: string | null; manualRefundTaskId: string | null; notes: Array<{ creditNoteId: string; cents: number }> }),
    };
  }

  return { names, paidBooking, journalledBooking };
}
