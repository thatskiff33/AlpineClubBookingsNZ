/**
 * #5466 (`INV-PAY-126`): THE RECOUNT AFTER A WRITER OUTSIDE THE INBOUND SYNC
 * TURNS A PAYMENT'S ROW FOR AN EDIT'S NOTE ON OR OFF.
 *
 * Under the rule in `shared-note-owner.ts` a payment's own row decides only
 * how that note's anchor counts it (by the row, or by its allocations);
 * a row on any other payment counts nothing (D1). So a row turning on or off
 * moves a note onto no other payment. It can still change two figures: the
 * anchor's own, and through it (D2) what a bank-transfer anchor's clamp leaves
 * out for the payments whose invoices carry the note, or how many cents of the
 * note itself a card anchor counts, and so shares. (A row for any other note
 * leaves a card anchor's overflow alone: that reads what it has given back.) And for a note whose
 * edit anchors name no single booking with a payment (no writer makes one; the
 * census of 2 Dec 2026), a row still outranks an allocation.
 *
 * So the writers that turn such a row on or off and do not recount the anchor
 * themselves call this after their commit: the resolve withdrawal, the
 * nightly canonical-link cleanup, and the Stripe refund-note link repair (for
 * each edit note of the repaired payment's booking: a card refund recorded
 * since the last recount may have left the note's cents to its recipients). It recounts the payments the note reaches
 * - its anchor, each payment with a row for it, and the payment each invoice
 * it is allocated to names; the anchor's recount then reaches the payments its
 * other edit notes spill into (`repairRefundedPaymentBusinessState`, pinned in
 * `xero-shared-note-counted-once.realdb.test.ts`).
 *
 * A writer that records money going back on a CARD anchor, or a card refund
 * failing afterwards, calls `recountAfterCardReturn` after its commit: the
 * recipients alone, since what the anchor gave back decides their share
 * (`readCardAnchorHeldCents`) and its own total was just written by Stripe's
 * figures. `docs/CONCURRENCY_AND_LOCKING.md` lists each such writer.
 *
 * Writers that change an anchor's figure without any recount (a refund note
 * recorded or its status written, a link backfill, the booking repair's link
 * writes, an edit of the anchor's price or an extra payment on it) leave the
 * payments it spills into at their figure until the anchor's next recount (the
 * Xero sync of a credit note that names it, or one of the recounts above), as
 * they leave the anchor.
 *
 * Only a note with an active `MODIFICATION_CREDIT_NOTE` link is counted on
 * more than its direct payments, so any other note recounts nothing here. The
 * recount is the inbound one with no note being synced
 * (`repairRefundedPaymentBusinessState`, `creditNoteId: null`): reads outside
 * any transaction, writes through its claim on each payment's row, and one
 * re-run when a concurrent writer wins. No lock, no Xero call.
 */
import { PaymentSource } from "@prisma/client";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { repairRefundedPaymentBusinessState } from "./credit-note-repairs";
import { readEditNoteIdsOfBookings, readPaymentsReachedByNotes } from "./shared-note-owner";

type SharedNoteRecount = { recountedPaymentIds: string[]; unsettledPaymentIds: string[] };

/**
 * Recount every payment an edit's note reaches, less `alreadyRecounted`,
 * which the caller decides itself. Returns what it recounted, and those whose
 * claim was lost twice.
 */
export async function recountPaymentsSharingNote(
  creditNoteId: string,
  options: { alreadyRecounted?: readonly string[]; followSpills?: boolean } = {},
): Promise<SharedNoteRecount> {
  const anchored = await prisma.xeroObjectLink.count({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId, role: MODIFICATION_CREDIT_NOTE_ROLE, active: true },
  });
  if (anchored === 0) return { recountedPaymentIds: [], unsettledPaymentIds: [] };

  const reached = await readPaymentsReachedByNotes([creditNoteId]);
  const skip = new Set(options.alreadyRecounted ?? []);
  const paymentIds = [...new Set([...reached.anchorPaymentIds, ...reached.directPaymentIds, ...reached.recipientPaymentIds])].filter(
    (paymentId) => !skip.has(paymentId),
  );
  if (paymentIds.length === 0) return { recountedPaymentIds: [], unsettledPaymentIds: [] };

  const repair = await repairRefundedPaymentBusinessState({
    creditNoteId: null,
    creditNote: {},
    directPaymentIds: paymentIds,
    modificationRefundAmountsByPaymentId: new Map(),
    ...(options.followSpills === false ? { followSpills: false } : {}),
  });
  return { recountedPaymentIds: paymentIds, unsettledPaymentIds: repair.unsettledPaymentIds ?? [] };
}

/** What a writer reports for a note whose shared recount did not settle: the operator runs the writer (or the note's sync) again. */
export type SharedNoteRecountProblem = { creditNoteId: string; reason: string };

/**
 * `recountPaymentsSharingNote` after a writer's commit that must not fail on
 * it: a failure, or a claim lost twice, is logged at error and returned as a
 * problem for the writer's own result (`null` when it settled), and the
 * payments' next recount catches up.
 */
export async function recountPaymentsSharingNoteAfterCommit(
  creditNoteId: string,
  context: { writer: string; alreadyRecounted?: readonly string[]; followSpills?: boolean },
): Promise<SharedNoteRecountProblem | null> {
  try {
    const recount = await recountPaymentsSharingNote(creditNoteId, context);
    if (recount.unsettledPaymentIds.length === 0) return null;
    logger.error(
      { creditNoteId, writer: context.writer, paymentIds: recount.unsettledPaymentIds },
      "The recount of the payments an edit's note reaches lost its claim twice after a direct link changed; their next recount catches up (#5466)",
    );
    return { creditNoteId, reason: `the recount of payments ${recount.unsettledPaymentIds.join(", ")} lost its claim twice to a concurrent writer` };
  } catch (error) {
    logger.error(
      { err: error, creditNoteId, writer: context.writer },
      "Could not recount the payments an edit's note reaches after a direct link changed; their next recount catches up (#5466)",
    );
    return { creditNoteId, reason: `the recount failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * `recountPaymentsSharingNoteAfterCommit` for each edit note a booking
 * anchors (`readEditNoteIdsOfBookings`), after a writer's commit that turned
 * that booking's payment's own rows on or off (the Stripe refund-note link
 * repair): the payments each note reaches, that payment among them. Never
 * throws: a problem, a failed read of the notes included, is returned.
 */
export async function recountEditNotesOfBookingAfterCommit(bookingId: string, writer: string, options: { alreadyRecounted?: readonly string[]; followSpills?: boolean } = {}): Promise<SharedNoteRecountProblem[]> {
  let creditNoteIds: string[];
  try {
    creditNoteIds = await readEditNoteIdsOfBookings([bookingId], prisma);
  } catch (error) {
    logger.error({ err: error, bookingId, writer }, "Could not read a booking's edit notes to recount the payments they reach; their next recount catches up (#5466)");
    return [{ creditNoteId: "unknown", reason: `booking ${bookingId}'s edit notes could not be read: ${error instanceof Error ? error.message : String(error)}` }];
  }
  const problems: SharedNoteRecountProblem[] = [];
  for (const creditNoteId of creditNoteIds) {
    const problem = await recountPaymentsSharingNoteAfterCommit(creditNoteId, { writer, ...options });
    if (problem) problems.push(problem);
  }
  return problems;
}

/**
 * After a writer's commit that recorded money going back on a card payment, or
 * a card refund failing later: recount the payments its booking's edit notes
 * reach, never the payment itself. Deciding it here would alert that Xero shows
 * less than Stripe refunded (`CardLedgerFloorAlert`) each time, before the
 * refund's own note exists; so no spill is followed back to it either, and a
 * recipient's own spill never reads one into it. Any other payment source recounts nothing. Runs on
 * a replay too, so a run lost to a crash is made good by the retry; the same
 * stored rows give the same figure. Never throws.
 */
export async function recountAfterCardReturn(paymentId: string | null, writer: string): Promise<void> {
  if (paymentId === null) return;
  let bookingId: string | null;
  try {
    const payment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { bookingId: true, source: true } });
    bookingId = payment?.source === PaymentSource.STRIPE ? payment.bookingId : null;
  } catch (error) {
    logger.error({ err: error, paymentId, writer }, "Could not read a card payment to recount the payments its edit notes reach; their next recount catches up (#5466)");
    return;
  }
  if (bookingId) await recountEditNotesOfBookingAfterCommit(bookingId, writer, { alreadyRecounted: [paymentId], followSpills: false });
}
