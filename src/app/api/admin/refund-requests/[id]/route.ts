import { NextRequest, NextResponse } from "next/server";
import { parseJsonRequestBody } from "@/lib/api-json";
import { PaymentSource, type Prisma } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { requireAdmin } from "@/lib/session-guards";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { prisma } from "@/lib/prisma";
import { createAuditLog } from "@/lib/audit";
import { getClientIp } from "@/lib/rate-limit-http";
import { isXeroConnected } from "@/lib/xero-token-store";
import { kickQueuedXeroOutboxOperationsIfConnected } from "@/lib/xero-operation-outbox";
import { sendEmail } from "@/lib/email";
import {
  refundRequestApprovedTemplate,
  heldRefundAnsweredTemplate,
  refundRequestDeclinedTemplate,
} from "@/lib/email-templates/refunds";
import {
  composeOptionalEmailLine,
} from "@/lib/email-message-notes";
import logger from "@/lib/logger";
import { raiseRefundRequestHandBack, refundAppealApprovalCeiling } from "@/lib/edit-refund-hand-back";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import {
  lockPaymentForRefundedTotal,
  planStripeRefundAllocation,
  refundPaymentTransactions,
} from "@/lib/payment-transactions";
import { inlineRefundAfterAttempt, type RefundAttempt } from "@/lib/refused-card-refund-retry";
import { NO_CARD_REFUND_OWED, refundRequestCardRefundAnswer, settleRefundRequestCardRefundRow } from "@/lib/refund-request-card-refund";
import { enqueueRefundRequestRefundRecovery } from "@/lib/payment-recovery";
import { buildRefundRequestRefundMetadata, buildRefundRequestRefundStripeKeyPrefix } from "@/lib/payment-recovery-keys";
import { lockBookingRowForOwnerRead, postRefundObligation, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { notesEachCardRefund, queueRefundRequestCardNotes } from "@/lib/card-refund-own-note";
import { CLUB_BOOKINGS_NAME } from "@/config/club-identity";
import { formatStayDate } from "@/lib/club-time";
import { clubFormat } from "@/lib/club-format-server";
import { renderEmailHtml } from "@/lib/email-theme";
import { heldRefundAnsweredSentence, refundRequestApprovedRefundSentence } from "@/lib/booking-modified-email-copy";
import { bankTransferRefundPayee } from "@/lib/group-organiser-paid";
import { GroupCancelInProgressError } from "@/lib/group-cancel-in-progress";
import {
  OrganiserChildRefundRefusedError,
  organiserCardAppealCap,
  reserveOrganiserChildAppealRefund,
} from "@/lib/organiser-child-refund";
import {
  notifyOrganiserOfJoinerAppealRefund,
  runOrganiserChildAppealRefundNow,
} from "@/lib/organiser-child-appeal-refund";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { isHeldRefundRequestId } from "@/lib/held-refund-request";
import { countSecondRefund } from "@/lib/xero-inbound/unproved-note-refund";
import { reviewSchema } from "@/lib/refund-request-review-schema";
import { recountAfterCardReturn } from "@/lib/xero-inbound/shared-note-recount";
import { reviewedRefundRequestInclude } from "@/lib/refund-request-reviewed-include";

/** #3827 (`INV-PAY-118`): thrown inside the approval to roll its claim back. */
class RefundRequestHandBackNotRaisedError extends Error {}

/** ALP-921 (`INV-PAY-130`): the card refund's recovery row could not be written; thrown to roll the claim back. */
class RefundRequestCardRefundNotRecordedError extends Error {
  constructor(readonly writeError: unknown) {
    super("The approved appeal's card refund could not be recorded");
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdmin({
    permission: { area: "finance", level: "edit" },
  });
  if (!guard.ok) return guard.response;
  const session = guard.session;
  const { id } = await params;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;
  const money = await clubFormat();

  const refundRequest = await prisma.refundRequest.findUnique({
    where: { id },
    include: {
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      booking: { include: { payment: true, member: true, organisation: { select: { name: true, email: true } } } },
      member: true,
    },
  });

  if (!refundRequest) {
    return NextResponse.json({ error: "Refund request not found" }, { status: 404 });
  }

  if (refundRequest.status !== "PENDING") {
    return NextResponse.json(
      { error: "This refund request has already been reviewed" },
      { status: 400 }
    );
  }

  const jsonBody = await parseJsonRequestBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = reviewSchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation failed", details: parsed.error.flatten() }, { status: 400 });
  }

  const { status, adminNotes, approvedAmountCents, notifyMember } = parsed.data;
  const booking = refundRequest.booking;
  const payment = booking.payment;
  const held = isHeldRefundRequestId(id); // ALP-1230 (`INV-PAY-195`): the app's own request, never the member's appeal

  /** ALP-1230: the answer on a held refund, in its own email, never the appeal's. */
  const emailHeldRefundAnswer = async ({ stillOwedCents, memberEmail, recipientMemberId }: { stillOwedCents: number | null; memberEmail: string; recipientMemberId: string }) => {
    const heldCents = stillOwedCents ?? refundRequest.requestedAmountCents ?? 0;
    const answerSentence = heldRefundAnsweredSentence(money.cents(heldCents), stillOwedCents === null ? "already_refunded" : "still_owed");
    sendEmail({
      to: memberEmail,
      subject: `Your refund on hold — ${CLUB_BOOKINGS_NAME}`,
      html: await renderEmailHtml(() => heldRefundAnsweredTemplate({
        firstName: refundRequest.member.firstName, answerSentence, stillOwed: stillOwedCents !== null, adminNotes: adminNotes ?? null, checkIn: booking.checkIn, checkOut: booking.checkOut,
      })),
      bookingContext: { bookingId: booking.id, recipient: { kind: "member", memberId: recipientMemberId } },
      templateName: "held-refund-answered",
      templateData: {
        firstName: refundRequest.member.firstName,
        heldRefundAnswer: answerSentence,
        adminNotes: adminNotes ?? "",
        adminNotesLine: composeOptionalEmailLine("Notes", adminNotes),
        checkIn: formatStayDate(booking.checkIn, money.format),
        checkOut: formatStayDate(booking.checkOut, money.format),
      },
    }).catch((err) => logger.error({ err }, "Failed to send the held refund's answer to the member"));
  };

  let cardRefund = NO_CARD_REFUND_OWED; // #4117: what its card refund left unmade, queued or not, and why
  let madeSlices: ReadonlyArray<{ madeRefundId?: string }> = []; // #4312: the refunds its inline attempt made
  if (status === "APPROVED") {
    if (!approvedAmountCents || approvedAmountCents <= 0) {
      return NextResponse.json(
        { error: "Approved amount is required for approval" },
        { status: 400 }
      );
    }

    if (!payment) {
      return NextResponse.json(
        { error: "No payment found for this booking" },
        { status: 400 }
      );
    }

    // B5 (#2262): this booking was settled in cash / by an off-Xero bank
    // transfer, so there is NO Stripe money to refund. Approving here would
    // plan $0, log the drift, tell the member their refund is on its way, and
    // hand nothing back — the exact silent-$0 hazard this feature exists to
    // avoid. Refuse and point at the flow that can actually return the money.
    //
    // #3827 (D-3813-7) does NOT lift this, though an approval can now raise a
    // bank-transfer task and its cap nets the cancellation's own open
    // hand-back (`INV-PAY-118`): once that task is paid it moves
    // `refundedAmountCents`, but a dismissed one (the club decided to keep the
    // money) reads as refundable again, so an appeal here could re-promise
    // money the treasurer already decided on. Kept for the owner to revisit.
    // An appeal exists only on a cancelled booking, so the message must not
    // tell the officer to cancel it.
    // ALP-1230: a held request is not an appeal. Its money was never put on a task, so approving it re-promises nothing.
    if (payment.manuallyMarkedPaidAt && !held) {
      return NextResponse.json(
        {
          error:
            "This booking was paid in cash or by an off-Xero bank transfer, so there is no card payment to refund and this appeal cannot be approved here. Its cancellation already raised a refund task on the payments board for the money the cancellation policy returns; settle any further refund with the treasurer.",
        },
        { status: 409 }
      );
    }

    // #3827 (`INV-PAY-118`): cap at the refundable cash NET of every refund
    // still promised back by bank transfer - an edit's, an earlier approved
    // appeal's (D-3813-7), or a cancellation's own hand-back - and of the
    // account credit already minted from late cash, or an appeal re-promises
    // money the member holds or is being sent (paid 200, an edit to 150 leaves
    // a 50 task OPEN), and (#4124) of card refunds still owed. Read under
    // `lock(1)` and the Payment row; claimed in the same transaction.
    const journal = await resolveBookingMoneyPostingContext(); // #4516 (`INV-LOCK-004`): before the transaction
    // #1792: resolve the member email BEFORE the audit so the notify choice can
    // be recorded honestly. Only stamp notifyMember:false when there was an
    // email to suppress; otherwise there was nothing to opt out of.
    const memberEmail = bookingOwner(booking).member.email || refundRequest.member.email;
    const notifyAuditFields =
      memberEmail && notifyMember === false ? { notifyMember: false } : {};
    // #5877 review M2: the approval's audit row is written in the claim's own
    // transaction, so a crash after the commit - before Stripe is asked, its
    // refund then made by the recovery runner - still leaves the approval on
    // the audit log. What Stripe then made or left unmade is the card refund's
    // recovery row's (or the organiser-card debt's) to record, not this row's.
    const auditApproval = (tx: Prisma.TransactionClient, metadata: Record<string, unknown>) =>
      createAuditLog({
        action: "refund-request.approve",
        memberId: session.user.id,
        targetId: id,
        subjectMemberId: bookingOwner(booking).memberId,
        entityType: "RefundRequest",
        entityId: id,
        category: "payment",
        outcome: "success",
        summary: held ? "Held refund approved" : "Refund appeal approved",
        details: `Approved ${held ? "held refund" : "refund appeal"} for ${money.cents(approvedAmountCents)} on booking ${booking.id}`,
        metadata: { bookingId: booking.id, approvedAmountCents, ...metadata, ...notifyAuditFields },
        ipAddress: getClientIp(req),
      }, tx);
    const notesEachRefund = await notesEachCardRefund(payment); // #4312: the replay notes each refund it makes; read before the row is written
    const capped = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      // #4516 review F1: the booking row next, before the Payment row and the request's claim, as the edit doors
      // order them. Its R05 reads the owner under this row; taken after the claim instead, a member merge (owner
      // move, then the request's member) would hold the row this waits on while waiting on the request it holds.
      await lockBookingRowForOwnerRead(tx, booking.id);
      // #3956 review: a request another approval or decline settled while this
      // one waited for the lock is "already reviewed", never a cap refusal read
      // from money that approval has since spoken for. The claim below stays the
      // authority; this re-read only puts the answer before the cap.
      const current = await tx.refundRequest.findUnique({ where: { id }, select: { status: true, requestedAmountCents: true } });
      if (current?.status !== "PENDING") return { kind: "lost" as const };
      // ALP-1230: paid for exactly what was held, or not at all: a cancel can have added to it since the page was read.
      if (held && current.requestedAmountCents !== approvedAmountCents) return { kind: "heldAmountMoved" as const, heldCents: current.requestedAmountCents ?? 0 };
      // #4124 F2 (`INV-LOCK-002`): the Payment row, BEFORE every read below, so no
      // writer holding it without `lock(1)` (a hand-back's completion, a refund's
      // record, a failed-later debt) lands between them (`RefundAppealHandedBack`).
      await lockPaymentForRefundedTotal(tx, payment.id);
      // #4872: less a live superseded capture's hold-back too (`refundAppealApprovalCeiling`, the reopen's figure).
      const {
        ceilingCents: maxRefundable,
        handedBack,
        payment: lockedPayment,
      } = await refundAppealApprovalCeiling(tx, { id: payment.id, bookingId: booking.id });
      // #3956 (`INV-PAY-123`): a joiner's booking the group organiser paid for
      // by card has no transaction of its own to plan a refund from - the money
      // sits in the organiser's combined payment, so its appeal is refunded out
      // of that payment (#3653, `INV-PAY-114`) and capped at what it can still
      // return. Over that, the approval is refused naming what can still be
      // refunded (owner decision), never clamped.
      const organiserCard = lockedPayment
        ? await organiserCardAppealCap(tx, booking, lockedPayment, handedBack)
        : null;
      if (organiserCard) {
        if (organiserCard.combinedRefundPending) return { kind: "organiserCardCombinedRefundPending" as const };
        if (!organiserCard.settlement || approvedAmountCents > organiserCard.maxRefundableCents) {
          return { kind: "organiserCardShort" as const, maxRefundable: organiserCard.maxRefundableCents };
        }
      } else if (approvedAmountCents > maxRefundable) {
        return { kind: "exceeds" as const, maxRefundable };
      }
      // Claim the request before moving any money. Winning the PENDING ->
      // APPROVED transition is what authorises the refund, so two admins
      // approving the same request concurrently cannot both issue a Stripe
      // refund — the loser gets a 409 and never calls Stripe (issue #818).
      const claim = await tx.refundRequest.updateMany({
        where: { id, status: "PENDING" },
        data: {
          status: "APPROVED",
          adminNotes,
          approvedAmountCents,
          reviewedBy: session.user.id,
          reviewedAt: new Date(),
        },
      });
      if (claim.count !== 1) return { kind: "lost" as const };

      if (organiserCard?.settlement && lockedPayment) {
        // Step 1 of `INV-PAY-114`: the debt, frozen at the approved amount and
        // keyed by this request, in the transaction that claimed it. Stripe is
        // asked after the commit; nothing is called refunded until it answers.
        const debt = await reserveOrganiserChildAppealRefund(tx, {
          settlement: organiserCard.settlement,
          refundRequestId: id,
          childBookingId: booking.id,
          childPayment: lockedPayment,
          amountCents: approvedAmountCents, journal, actorMemberId: session.user.id,
        });
        // #3956: refunded to the group organiser's card through this debt.
        await auditApproval(tx, { bankTransferCents: 0, organiserCardRefundOperationId: debt.id });
        return {
          kind: "claimed" as const,
          refundPlan: [],
          plannedAmountCents: 0,
          bankTransferCents: 0,
          organiserChildDebtId: debt.id as string | null,
        };
      }

      // #1510: freeze the refund allocation the inline attempt will execute and
      // pass the SAME slices to both the inline refund and the durable recovery
      // enqueue below, mirroring the booking-cancellation frozen plan (#1349).
      // For a multi-transaction payment with partial refund progress, deriving a
      // fresh newest-first plan at replay time — over ledger state the completed
      // slices have already moved — would compute different slice amounts, and
      // therefore different `refund_request_<id>_<txn>_<amount>` Stripe
      // idempotency keys, so the replay would mint NEW refunds instead of
      // replaying the originals. Freezing the plan makes the replay re-request
      // byte-identical slices under identical keys, which Stripe answers with the
      // original refunds (the PaymentRefund ledger dedupes on refund id). This
      // also makes the inline path deterministic. Planned here, under the lock,
      // because the part it cannot carry decides the task below.
      const plan = await planStripeRefundAllocation({
        paymentId: payment.id,
        amountCents: approvedAmountCents,
        store: tx,
        heldBackByTransaction: (await readCardPlanHeldBack(tx, payment.id)).byTransaction, // ALP-1024: cash a superseded capture or open card refund holds
      });

      // #3827 (owner decision D-3813-7, `INV-PAY-118`): on a booking paid by
      // internet banking, what no card refund can carry (normally all of it)
      // goes back by bank transfer. ONE officer task, raised here so it is
      // netted from the refundable cash before the lock is released - a second
      // appeal cannot be approved against the same money - and keyed on this
      // request, so it can never be raised twice. Only for that source: a card
      // payment whose ledger plans short of the approved amount is ledger
      // drift, logged after the commit and refunded as far as the plan goes,
      // exactly as before - never turned into a bank transfer nobody chose.
      const bankTransferCents =
        lockedPayment?.source === PaymentSource.INTERNET_BANKING
          ? Math.max(approvedAmountCents - plan.plannedAmountCents, 0)
          : 0;
      if (bankTransferCents > 0) {
        const raised = await raiseRefundRequestHandBack(tx, {
          bookingId: booking.id,
          paymentId: payment.id,
          refundRequestId: id,
          amountCents: bankTransferCents, booking: { ...booking, payment: lockedPayment }, // #3949: names the payee
          journal, actorMemberId: session.user.id,
        });
        // A row already holds this request's key (left by an earlier approval
        // of it), so nobody would be asked to send this money. Refuse rather
        // than promise a transfer with no task behind it; the throw rolls the
        // claim back with it.
        if (raised === 0) throw new RefundRequestHandBackNotRaisedError();
      }
      // ALP-921 (`INV-PAY-130`, `INV-PAY-118`): the card refund's recovery row, frozen plan and all, written
      // with the claim, as the cancellation writes its own: from this commit the refund is owed on the row, so
      // every capped reader (a second approval, a hand-back's reopen) counts it while Stripe has not answered. A
      // row that cannot be written rolls the claim back, so Stripe is never asked for a refund no row records.
      if (plan.plannedAmountCents > 0) {
        try {
          await enqueueRefundRequestRefundRecovery({
            bookingId: booking.id,
            paymentId: payment.id,
            refundRequestId: id,
            amountCents: plan.plannedAmountCents,
            allocationPlan: plan.slices,
            notesEachRefund,
            store: tx,
          });
        } catch (err) {
          throw new RefundRequestCardRefundNotRecordedError(err);
        }
      }
      // #4516 (M4c): the card part's concession and its R05, under the lock(1) and Payment row held above.
      await postRefundObligation(tx, journal, { bookingId: booking.id, scope: "refund-request", id, amountCents: plan.plannedAmountCents,
        origin: "OFFICER", actorMemberId: session.user.id, debtorRead: "booking-row", concession: true });
      // #3827 (D-3813-7): the part raised as a bank-transfer officer task; the card part, owed on its row from here.
      await auditApproval(tx, { bankTransferCents, cardRefundPlannedCents: plan.plannedAmountCents });
      return {
        kind: "claimed" as const,
        refundPlan: plan.slices,
        plannedAmountCents: plan.plannedAmountCents,
        bankTransferCents,
        organiserChildDebtId: null as string | null,
      };
    }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch((err: unknown) => {
      if (err instanceof RefundRequestHandBackNotRaisedError) {
        return { kind: "handBackNotRaised" as const };
      }
      if (err instanceof RefundRequestCardRefundNotRecordedError) {
        const contendedWrite = transactionContendedResponse(err.writeError, "Refund appeal approval claim contended for the lock(1) budget", { context: { refundRequestId: id } });
        if (contendedWrite) return { kind: "contended" as const, response: contendedWrite };
        logger.error({ err: err.writeError, refundRequestId: id }, "Refund appeal not approved: its card refund's recovery row could not be written, so the claim was rolled back");
        return { kind: "cardRefundNotRecorded" as const };
      }
      // Thrown after the claim, so the claim rolls back with it.
      if (err instanceof OrganiserChildRefundRefusedError || err instanceof GroupCancelInProgressError) {
        return { kind: "organiserCardRefused" as const, message: err.message };
      }
      // INV-LOCK-006: the claim is the first write and rolled back whole.
      const contended = transactionContendedResponse(
        err,
        "Refund appeal approval claim contended for the lock(1) budget",
        { context: { refundRequestId: id } },
      );
      if (contended) return { kind: "contended" as const, response: contended };
      throw err;
    });

    if (capped.kind === "contended") return capped.response;

    if (capped.kind === "heldAmountMoved") {
      return NextResponse.json(
        { error: `The amount on hold is ${money.cents(capped.heldCents)}, and it can only be paid in full. Reload the page and answer it again.` },
        { status: 409 }
      );
    }

    if (capped.kind === "exceeds") {
      return NextResponse.json(
        {
          error: `Amount exceeds maximum refundable of ${money.cents(capped.maxRefundable)}`,
        },
        { status: 400 }
      );
    }

    if (capped.kind === "organiserCardCombinedRefundPending") {
      return NextResponse.json(
        {
          error:
            "This booking was paid for by the group organiser's card, and the group cancellation's own refund to that card is still being made or reconciled, so this appeal cannot be approved now. Approve it once that refund is made, or decline it.",
          maxRefundableCents: 0,
        },
        { status: 409 }
      );
    }

    if (capped.kind === "organiserCardShort") {
      // #3956 review: with nothing left there is no smaller amount to approve,
      // so the officer is told to decline rather than to approve "$0.00 or less".
      return NextResponse.json(
        {
          error:
            capped.maxRefundable > 0
              ? `This booking was paid for by the group organiser's card, and that payment can refund at most ${money.cents(capped.maxRefundable)} more for it, so an appeal for ${money.cents(approvedAmountCents)} cannot be approved. Approve ${money.cents(capped.maxRefundable)} or less, or decline the appeal.`
              : "This booking was paid for by the group organiser's card, and that payment has nothing left to refund for it, so this appeal cannot be approved. Decline it.",
          maxRefundableCents: capped.maxRefundable,
        },
        { status: 409 }
      );
    }

    if (capped.kind === "organiserCardRefused") {
      return NextResponse.json({ error: capped.message }, { status: 409 });
    }

    if (capped.kind === "lost") {
      return NextResponse.json(
        { error: "This refund request has already been reviewed" },
        { status: 409 }
      );
    }

    if (capped.kind === "handBackNotRaised") {
      logger.error(
        { refundRequestId: id, paymentId: payment.id },
        "Refund appeal not approved: a bank-transfer task already holds this request's key, so no new task could be raised (#3827)"
      );
      return NextResponse.json(
        {
          error:
            "This appeal already has a bank-transfer refund task from an earlier approval, so it was not approved again. Check the payments board before approving it.",
        },
        { status: 409 }
      );
    }

    if (capped.kind === "cardRefundNotRecorded") {
      return NextResponse.json(
        { error: "The card refund could not be recorded, so this appeal was not approved and nothing was refunded. Try again." },
        { status: 500 }
      );
    }

    const { refundPlan, plannedAmountCents, bankTransferCents, organiserChildDebtId } = capped;
    await recountAfterCardReturn(payment.id, "refund-request-approved"); // #5466: owed from here, whether or not Stripe answers now

    // #3956: the organiser-card refund runs now, outside any transaction; a
    // failure leaves its debt owed for the recovery runner. Its Xero note is
    // the executor's, once Stripe answers - this route queues none.
    const organiserCardRefundMade = organiserChildDebtId
      ? await runOrganiserChildAppealRefundNow(organiserChildDebtId, id, money.format)
      : false;

    if (!organiserChildDebtId && bankTransferCents === 0 && plannedAmountCents < approvedAmountCents) {
      // A card payment whose ledger shows less Stripe-refundable than the
      // approved amount (e.g. a mixed Stripe + Internet Banking payment, whose
      // IB portion is settled by the Xero credit note below, not Stripe):
      // refund what the ledger shows Stripe-refundable, mirroring the
      // booking-cancel drift log (#1349).
      logger.error(
        {
          refundRequestId: id,
          paymentId: payment.id,
          approvedAmountCents,
          plannedAmountCents,
        },
        "Approved refund appeal plan covers less than the approved amount; refunding what the payment ledger shows Stripe-refundable"
      );
    }

    if (!organiserChildDebtId && plannedAmountCents > 0) {
      let attempt: RefundAttempt;
      try {
        attempt = await refundPaymentTransactions({
          format: money.format,
          paymentId: payment.id,
          amountCents: plannedAmountCents,
          allocation: refundPlan,
          // #1507: build the Stripe metadata from the shared helper so the
          // recovery cron's replay (under the same refund_request_<id> key) sends
          // a byte-identical body and Stripe replays the original refund instead
          // of rejecting the reused idempotency key with idempotency_error.
          metadata: buildRefundRequestRefundMetadata(booking.id, id),
          idempotencyKeyPrefix: buildRefundRequestRefundStripeKeyPrefix(id),
          obligation: { scope: "refund-request", id }, // #4516: the R05 the claim posted
        });
      } catch (err) {
        // The approval stands and its row, written with the claim, already
        // records the debt (#1039 item 1; ALP-921): the recovery cron replays
        // the frozen plan under the same refund_request_<id> keys, so a refund
        // that succeeded on Stripe without being recorded is replayed, not
        // repeated.
        logger.error(
          { err, refundRequestId: id },
          "Stripe refund failed for approved appeal - its pre-persisted recovery row replays it"
        );
        attempt = { error: err };
      }
      // #4102, #4117 (`INV-PAY-128`): a slice Stripe refused moves to its next
      // key; one that threw or was never sent keeps its key; a made one is
      // marked. The row is closed only when every slice was made (`INV-PAY-130`).
      const read = inlineRefundAfterAttempt(refundPlan, attempt);
      madeSlices = read.plan;
      await settleRefundRequestCardRefundRow({ bookingId: booking.id, refundRequestId: id, plan: refundPlan, attempt, format: money.format });
      cardRefund = refundRequestCardRefundAnswer(read);
    }

    // Queue the Xero credit note durably and try to kick the worker - for the
    // part refunded through the card only (the whole approval, on a card
    // payment, exactly as before). The bank-transfer part gets NO note here:
    // owner decision D-3813-8 (`INV-PAY-118`) queues that request's own note
    // when the treasurer marks its task paid back, after the money has moved
    // (`enqueueXeroRefundRequestCreditNoteOperation`). Nor does an
    // organiser-card refund (#3956): the executor queues its note with the
    // refund row, once Stripe has answered. #4312 (`INV-ADDPAY-047`): on a bank
    // transfer each refund the attempt made is noted on its own record, and
    // the recovery replay notes those it makes (`queueRefundRequestCardNotes`).
    // #5877 review M2: on a card payment the replay queues the card part's note
    // too, sized by what Stripe has made, so a crash before this line loses no
    // note; the two collide on one row (`replayNotingEachRefund`).
    const cardNoteCents = organiserChildDebtId ? 0 : approvedAmountCents - bankTransferCents;
    try {
      const queuedCreditNote = organiserChildDebtId
        ? { queueOperationId: null }
        : await queueRefundRequestCardNotes({ payment, cardNoteCents, plan: madeSlices, createdByMemberId: session.user.id, notesEachRefund });

      if (queuedCreditNote.queueOperationId && (await isXeroConnected())) {
        void kickQueuedXeroOutboxOperationsIfConnected({ limit: 1 }).catch((xeroErr) => {
          logger.error(
            { err: xeroErr, refundRequestId: id, paymentId: payment.id },
            "Failed to kick Xero refund credit note outbox worker for refund appeal"
          );
        });
      }
    } catch (xeroErr) {
      logger.error(
        { err: xeroErr, refundRequestId: id },
        "Failed to queue Xero credit note for refund appeal"
      );
    }

    // #3369: the owner where there is a member to name, and otherwise the
    // person who ASKED for the refund — who is always a member, because
    // `RefundRequest.memberId` is the requester and stays required. A school's
    // booking therefore still addresses somebody real.
    const recipientMemberId =
      (bookingOwner(booking).member.email
        ? bookingOwner(booking).member.id
        : refundRequest.member.id) ?? refundRequest.member.id;

    // #3956: where the refund goes to the organiser's card, the joiner is told
    // so - made, or on its way while Stripe has not answered.
    const organiserCardRefund = !organiserChildDebtId ? null
      : organiserCardRefundMade ? "organiser_card" : "organiser_card_pending";

    // Email the member unless the admin chose not to notify (#1792).
    if (held) {
      if (memberEmail && notifyMember !== false) await emailHeldRefundAnswer({ stillOwedCents: approvedAmountCents, memberEmail, recipientMemberId });
    } else if (memberEmail && notifyMember !== false) {
      sendEmail({
        to: memberEmail,
        subject: `Refund Appeal Approved — ${CLUB_BOOKINGS_NAME}`,
        html: await renderEmailHtml(() => refundRequestApprovedTemplate({
          firstName: refundRequest.member.firstName,
          amountCents: approvedAmountCents,
          bankTransferCents,
          organiserCardRefund, bankTransferPayee: bankTransferRefundPayee(booking), // #3949
          adminNotes: adminNotes ?? null,
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
        }, money.format)),
        // Member-facing and booking-scoped: the per-booking "No emails"
        // switch withholds it (#2258).
        bookingContext: {
          bookingId: booking.id,
          recipient: { kind: "member", memberId: recipientMemberId },
        },
        templateName: "refund-request-approved",
        templateData: {
          firstName: refundRequest.member.firstName,
          // #2321: {{status}} is gone — the template name carries the
          // outcome, and a flat body could never have branched on it.
          amount: money.cents(approvedAmountCents),
          // #3827 (D-3813-7): the refund promised by bank transfer, or reported
          // to the card - the same sentence the HTML template renders.
          refundSentence: refundRequestApprovedRefundSentence(
            approvedAmountCents,
            bankTransferCents,
            money.cents,
            organiserCardRefund, bankTransferRefundPayee(booking), // #3949: the group organiser, when they paid by internet banking
          ),
          adminNotes: adminNotes ?? "",
          // #2268: pre-composed optional line — the flat body has no
          // conditional syntax, so a resolution with no admin note must not
          // print a bare "Notes:" heading over nothing.
          adminNotesLine: composeOptionalEmailLine("Notes", adminNotes),
          // Lodge nights are CALENDAR DAYS (`@db.Date`), rendered with no zone at all
          // (CT-4, #2870). The zoned instant formatter this replaced projected UTC
          // midnight through the club zone: the identity in New Zealand, and the
          // PREVIOUS DAY for any club behind UTC.
          checkIn: formatStayDate(booking.checkIn, money.format),
          checkOut: formatStayDate(booking.checkOut, money.format),
        },
      }).catch((err) =>
        logger.error({ err }, "Failed to send refund appeal approved email")
      );
    }

    // #3956 (owner decision): the organiser is told too - it is their card the
    // money goes back to. The same notify choice governs both outcome emails.
    if (organiserChildDebtId && booking.parentBookingId && notifyMember !== false) {
      await notifyOrganiserOfJoinerAppealRefund({
        refundRequestId: id,
        organiserBookingId: booking.parentBookingId,
        joinerName: `${bookingOwner(booking).member.firstName} ${bookingOwner(booking).member.lastName}`.trim(),
        joinerEmail: memberEmail,
        amountCents: approvedAmountCents,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        format: money.format,
      });
    }
  } else {
    // REJECTED
    const declineClaim = (db: Prisma.TransactionClient) => db.refundRequest.updateMany({
      where: { id, status: "PENDING" },
      data: {
        status: "REJECTED",
        adminNotes,
        approvedAmountCents: 0,
        reviewedBy: session.user.id,
        reviewedAt: new Date(),
      },
    });
    // ALP-1230 (`INV-PAY-195`): declining a held request says its credit note was a second refund, so its cents go onto the
    // payment with the claim, under the approval's own locks in its order. An appeal's decline moves no money and takes none.
    const rejected = !held || !payment ? await declineClaim(prisma) : await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await lockBookingRowForOwnerRead(tx, booking.id);
      await lockPaymentForRefundedTotal(tx, payment.id);
      const claimed = await declineClaim(tx);
      if (claimed.count === 1) await countSecondRefund(tx, { bookingId: booking.id, refundRequestId: id });
      return claimed;
    }, LOCK1_HOLDER_TRANSACTION_BUDGET).catch((err: unknown) => {
      const contended = transactionContendedResponse(err, "Held refund decline contended for the lock(1) budget", { context: { refundRequestId: id } });
      if (contended) return { contended };
      throw err;
    });
    if ("contended" in rejected) return rejected.contended;

    if (rejected.count !== 1) {
      return NextResponse.json(
        { error: "This refund request has already been reviewed" },
        { status: 409 }
      );
    }

    // #1792: resolve the member email BEFORE the audit so the notify choice can
    // be recorded honestly. Only stamp notifyMember:false when there was an
    // email to suppress; otherwise there was nothing to opt out of.
    const memberEmail = bookingOwner(booking).member.email || refundRequest.member.email;
    // #3369: the owner where there is a member to name, and otherwise the
    // person who ASKED for the refund — who is always a member, because
    // `RefundRequest.memberId` is the requester and stays required. A school's
    // booking therefore still addresses somebody real.
    const recipientMemberId =
      (bookingOwner(booking).member.email
        ? bookingOwner(booking).member.id
        : refundRequest.member.id) ?? refundRequest.member.id;
    const notifyAuditFields =
      memberEmail && notifyMember === false ? { notifyMember: false } : {};

    await createAuditLog({
      action: "refund-request.reject",
      memberId: session.user.id,
      targetId: id,
      subjectMemberId: bookingOwner(booking).memberId,
      entityType: "RefundRequest",
      entityId: id,
      category: "payment",
      outcome: "success",
      summary: held ? "Held refund closed as a second refund" : "Refund appeal rejected",
      details: held ? `Closed the held refund on booking ${booking.id}: its credit note was a second refund` : `Rejected refund appeal for booking ${booking.id}`,
      metadata: {
        bookingId: booking.id,
        adminNotes: adminNotes ?? null,
        ...notifyAuditFields,
      },
      ipAddress: getClientIp(req),
    });

    // Email the member unless the admin chose not to notify (#1792).
    if (held) {
      if (memberEmail && notifyMember !== false) await emailHeldRefundAnswer({ stillOwedCents: null, memberEmail, recipientMemberId });
    } else if (memberEmail && notifyMember !== false) {
      sendEmail({
        to: memberEmail,
        subject: `Refund Appeal Update — ${CLUB_BOOKINGS_NAME}`,
        html: await renderEmailHtml(() => refundRequestDeclinedTemplate({
          firstName: refundRequest.member.firstName,
          adminNotes: adminNotes ?? null,
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
        })),
        // Member-facing and booking-scoped: the per-booking "No emails"
        // switch withholds it (#2258).
        bookingContext: {
          bookingId: booking.id,
          recipient: { kind: "member", memberId: recipientMemberId },
        },
        templateName: "refund-request-declined",
        templateData: {
          firstName: refundRequest.member.firstName,
          // #2321: NO amount is supplied on a decline — there is no refund
          // to state. The token is not in this template's allowed set
          // either, so an override that reaches for {{amount}} is refused
          // at save time rather than rendering an empty figure into
          // "A refund of  will be processed".
          adminNotes: adminNotes ?? "",
          // #2268: pre-composed optional line (see the approved branch).
          adminNotesLine: composeOptionalEmailLine("Notes", adminNotes),
          // Calendar days, no zone — see the approved branch above.
          checkIn: formatStayDate(booking.checkIn, money.format),
          checkOut: formatStayDate(booking.checkOut, money.format),
        },
      }).catch((err) =>
        logger.error({ err }, "Failed to send refund appeal declined email")
      );
    }
  }

  const updated = await prisma.refundRequest.findUnique({
    where: { id },
    include: reviewedRefundRequestInclude,
  });

  return NextResponse.json({ ...updated, ...cardRefund });
}
