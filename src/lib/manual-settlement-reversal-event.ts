/**
 * Shared, PURE contract for the B5 (#2262) manual mark-paid REVERSAL
 * BookingEvent.
 *
 * Reversing a manual cash settlement is not a cancellation — the booking is
 * still live, it is simply back to being unpaid — but BookingEventType has no
 * neutral member for "the settlement was un-recorded", and a durable,
 * never-pruned history entry is mandatory for a money-state change.
 *
 * So the reversal is recorded as a CANCELLED BookingEvent carrying this
 * discriminator in its `snapshot`, exactly as #2008 did for the duplicate-capture
 * auto-refund, and every consumer that pattern-matches CANCELLED events (today:
 * the shared member/admin narrative, which reads the FIRST CANCELLED event as
 * "when this booking was cancelled") MUST exclude it via
 * `isManualSettlementMarkerEvent`. Without that exclusion a booking that is
 * reversed and LATER genuinely cancelled would show the member the reversal's
 * date as its cancellation date.
 *
 * The narrative also reads this one marker for what it says of the payment: it
 * retires every payment event before it (`isManualSettlementReversalEvent`,
 * ALP-948). So it commits in the reversal's own transaction.
 *
 * This module is intentionally free of the database client and logger so the
 * pure narrative resolver can import the predicate without pulling
 * `@/lib/prisma` into its bundle; its one writer is handed a transaction. It
 * depends only on the `@prisma/client` enum, which the narrative already
 * imports.
 */
import { BookingEventType, type Prisma } from "@prisma/client";
import type { LateCashNoteRefundDoubt, LateCashNoteRefundReason, LateCashTaskCents } from "@/lib/late-cash-after-cancel-note";

/** Snapshot discriminator marking a CANCELLED event as a #2262 manual reversal. */
export const MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND =
  "manual_mark_paid_reversed" as const;

/**
 * Honest, member-neutral copy stored on the event's `reason`. The staff
 * booking timeline renders it (#3638, through `SETTLEMENT_MARKERS`), beside
 * the reversal's `AuditLog` entry
 * (`booking-payment.manual-payment.mark-unpaid`); it never enters the
 * member/guest narrative (see `isManualSettlementMarkerEvent`).
 */
export const MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON =
  "Manually recorded payment reversed — the booking is unpaid again and was not cancelled.";

/** The `reason` on what an officer's mark-paid records: its payment event and its cash receipt row. */
export const MANUAL_MARK_PAID_REASON = "manual_mark_paid" as const;

/** The `reason` on the payment event a paid booking import records. */
export const BOOKING_IMPORT_PAID_REASON = "booking_import" as const;

/** The `reason` on what a deposit settle records (#5008): its payment event and its PRIMARY cash row. */
export const DEPOSIT_SETTLE_RECEIPT_REASON = "deposit_settle" as const;

const HAND_RECORDED_PAYMENT_REASONS: readonly (string | null)[] = [
  MANUAL_MARK_PAID_REASON, BOOKING_IMPORT_PAID_REASON, DEPOSIT_SETTLE_RECEIPT_REASON,
];

/**
 * ALP-948: the payment events of the officer settle. Each settle stamps
 * `Payment.manuallyMarkedPaidAt` and refuses a payment that carries it, and
 * only the reversal clears it. So with the column null every one of these
 * events that names an amount was reversed, marker or not, and with it set all
 * but the last were. (A free import's $0 event has no settle behind it, and is
 * never told.)
 */
export function isHandRecordedPaymentEvent(event: { reason: string | null }): boolean {
  return HAND_RECORDED_PAYMENT_REASONS.includes(event.reason);
}

/** Frozen facts stored on the reversal BookingEvent snapshot. */
export interface ManualSettlementReversalEventSnapshot {
  kind: typeof MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND;
  /** The booking status stored at settle time, before the DRAFT coercion. */
  storedPreviousStatus: string;
  /** The status the booking was actually restored to. */
  restoredStatus: string;
  /**
   * Recovery operations this reversal DELETED (HIGH #1). The rows are gone by
   * design — their full content is preserved on the reversal's AuditLog entry.
   */
  closedRecoveryOperationIds: string[];
  /** Whether a restored CONFIRMED internet-banking hold deadline was cleared. */
  clearedInternetBankingHold: boolean;
  /** The acting admin's free-text note, when one was given. */
  note: string | null;
}

/**
 * Write the reversal's marker, as the last write of the reversal's own
 * transaction (`reverseManualBookingPayment`). Un-swallowed (ALP-948,
 * `INV-PAY-177`): the narrative reads it to retire the payment events before
 * it, so no reversal may stand without one. Dated here explicitly, after the
 * locks, so it follows the payment it reverses.
 */
export async function writeManualSettlementReversalEvent(
  tx: Pick<Prisma.TransactionClient, "bookingEvent">,
  input: {
    bookingId: string;
    actorMemberId: string;
    amountCents: number;
    facts: Omit<ManualSettlementReversalEventSnapshot, "kind">;
  },
): Promise<void> {
  const snapshot: ManualSettlementReversalEventSnapshot = { kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND, ...input.facts };
  await tx.bookingEvent.create({
    data: {
      bookingId: input.bookingId,
      type: BookingEventType.CANCELLED,
      occurredAt: new Date(),
      actorMemberId: input.actorMemberId,
      amountCents: input.amountCents,
      reason: MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    },
  });
}

/**
 * Snapshot discriminator marking a CANCELLED event as the #2262 reciprocal
 * fence firing: an inbound Xero PAID landed on a manually settled booking and
 * the pipeline deliberately wrote nothing. Same reasoning as the reversal — a
 * durable, never-pruned admin marker with no neutral event type to carry it.
 */
export const MANUAL_SETTLEMENT_CONFLICT_EVENT_KIND =
  "manual_settlement_xero_conflict" as const;

export const MANUAL_SETTLEMENT_CONFLICT_EVENT_REASON =
  "Xero reported this booking's invoice paid after a cash settlement was recorded — reconcile by hand. The booking was not cancelled.";

export interface ManualSettlementConflictEventSnapshot {
  kind: typeof MANUAL_SETTLEMENT_CONFLICT_EVENT_KIND;
  invoiceId: string | null;
  invoiceNumber: string | null;
  bookingStatus: string;
}

/**
 * #3638: the same marker shape for a SECOND INSTRUMENT. Xero reports cash on
 * the Internet Banking invoice of a booking a card payment had already
 * settled (the switch-to-Internet-Banking race, or any other path that leaves
 * both open). The inbound path records the bank receipt it was told about and
 * moves no money; this event is the durable admin-only record that the club may
 * now hold the price twice.
 */
export const SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_KIND =
  "second_instrument_xero_conflict" as const;

export const SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_REASON =
  "Xero reported this booking's invoice paid after a card payment had already settled it — the club may hold the price twice; reconcile by hand. The booking was not cancelled.";

export interface SecondInstrumentSettlementConflictEventSnapshot {
  kind: typeof SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_KIND;
  invoiceId: string | null;
  invoiceNumber: string | null;
  bookingStatus: string;
  /**
   * Which conflict this is — decides the alert's wording. See
   * `SecondInstrumentConflictKind` in `xero-inbound/settlement-conflicts.ts`.
   */
  conflictKind: "settled" | "cancelledAfterCard" | "cancelledAfterRefund";
  /** The PaymentSource of the captured PRIMARY row that settled first. */
  settledBySource: string;
  /** Its Stripe PaymentIntent, when it has one. */
  settledByPaymentIntentId: string | null;
  /** That card row's capture and refunded amounts, in integer cents. */
  cardAmountCents: number;
  cardRefundedAmountCents: number;
  /**
   * When the admin alert was confirmed sent (ISO), or null while it is still
   * owed. The marker is written with the bank receipt, the alert after the
   * commit, so null is how a crash in between is re-sent on the next delivery.
   */
  alertSentAt: string | null;
}

export function asSecondInstrumentSettlementConflictSnapshot(
  value: unknown
): SecondInstrumentSettlementConflictEventSnapshot | null {
  if (
    value &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind ===
      SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_KIND
  ) {
    return value as SecondInstrumentSettlementConflictEventSnapshot;
  }
  return null;
}

/**
 * #3979 (`INV-PAY-125`): the inbound settle recorded a booking's bank transfer,
 * but the figure needs a person: it kept the stored amount because the
 * invoice's cash was not this payment's alone, or the cash is not what the
 * booking owes. Written in the settle's own transaction, so the record commits
 * with the receipt; the admin alert follows the commit and is recorded here
 * once sent. Cancels nothing.
 */
export const IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND = "ib_settlement_figure_check" as const;

export const IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON =
  "Xero reported this booking's bank-transfer invoice paid, but the amount the app recorded needs checking: it kept the stored figure, or the cash is not what the booking owes. The booking was not cancelled.";

/**
 * #5561 (`INV-PAY-180`): the same marker's second reason. A credit note counted
 * as refunded on the booking's bank transfer stopped counting, or counts for
 * less, and left the recorded payment above what the booking accounts for. One
 * kind, because it is one alert ("bank transfer amount needs checking") with one
 * sender; its own reason, because the settle's names a paid invoice that did not
 * just happen.
 */
export const IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON =
  "A Xero credit note that was taking money off this booking's bank transfer stopped counting, or counts for less than it did, so the recorded payment is more than the booking accounts for. Check in Xero whether the member paid it, and whether it has already gone back to them. This note cancels nothing.";

/**
 * The reason that replaces it when the sender's recheck finds nothing left
 * above the booking (`recheckUncountedNoteExcess`), or a paid cancel keeps
 * nothing above the price (`recordCancelKeptNoteExcess`): the ask is closed, no
 * email goes, and the staff timeline says why.
 */
export const IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON =
  "A Xero credit note that was taking money off this booking's bank transfer stopped counting, or counted for less, but before the email about it was sent the booking, or its cancellation, dealt with the recorded payment. No email was sent. This note cancels nothing.";

/** Three failed sends, as for organiser hand-back alerts (#4446). */
export const CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED = 3;

interface IbSettlementFigureCheckSnapshotBase {
  kind: typeof IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND;
  /** Failed sends; absent on markers written before #4446. */
  alertUndeliveredCount?: number;
  invoiceId: string | null;
  invoiceNumber: string | null;
  /** The receipt figure recorded, in integer cents. */
  recordedCents: number;
  /** What the booking owes, when the cash disagrees with it; else null. */
  owedCents: number | null;
  hasSupplementaryInvoice: boolean;
  /** When the admin alert was confirmed sent (ISO), or null while it is owed. */
  alertSentAt: string | null;
}

/** The settle's own marker: the cash its invoice collected, and why the stored figure was kept. */
interface IbSettleFigureSnapshot extends IbSettlementFigureCheckSnapshotBase {
  /** Why the stored figure was kept (`CashSettlementRefusal`), or null when it was not. */
  refusal: string | null;
  /** The invoice's cash as Xero reported it, and whether it was read exactly. */
  cashCents: number;
  cashComplete: boolean;
  uncountedNote?: undefined;
}

/** #5561: an uncounted note's marker, which reads no cash and refuses nothing. */
export interface IbUncountedNoteSnapshot extends IbSettlementFigureCheckSnapshotBase {
  refusal: null;
  cashCents: null;
  cashComplete: false;
  /**
   * The note that stopped counting, when one was named; the cents it stopped
   * counting for; how many of them it left above the booking; and, where an
   * alert already emailed may be about some of the same money, the most the two
   * can be about together (a cancel's ask only). `keptAboveCents` is on an ask
   * the paid cancel wrote and on no other: all it kept above the price, which
   * can include money a policy kept on an earlier edit.
   */
  uncountedNote: { creditNoteId: string | null; stoppedCents: number; excessCents: number; withEarlierAlertsCents: number | null; keptAboveCents?: number };
}

export type IbSettlementFigureCheckEventSnapshot = IbSettleFigureSnapshot | IbUncountedNoteSnapshot;

export function asIbSettlementFigureCheckSnapshot(
  value: unknown
): IbSettlementFigureCheckEventSnapshot | null {
  if (
    value &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND
  ) {
    return value as IbSettlementFigureCheckEventSnapshot;
  }
  return null;
}

/**
 * #5289 F (owner decision D4, `INV-ADDPAY-021`): a KEPT bank-transfer settle
 * moved the payment's refunded total and held it at the bank-transfer floor,
 * so the refunds Xero accounts for on it are less than the club recorded.
 * Written in the settle's own transaction, so the alert it owes commits with
 * the total; the alert follows the commit, claimed first (`alertClaimedAt`) so
 * only one sender sends it, and is recorded here once sent. A retried delivery
 * and the inbound cron send one still owed. Cancels nothing.
 */
export const IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND = "ib_kept_settle_floor_alert" as const;

export const IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_REASON =
  "Xero reported this booking's bank-transfer invoice paid, and the refunds Xero accounts for on the payment came to less than the refunds the club recorded, so the recorded refunds were kept. The booking was not cancelled.";

export interface IbKeptSettleFloorAlertEventSnapshot {
  kind: typeof IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND;
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  /** The floor's alert as the keep returned it (`BankTransferFloorAlert`), in integer cents. */
  creditNoteId: string | null;
  creditNoteNumber: string | null;
  xeroDerivedCents: number;
  floorCents: number;
  /** When a sender claimed the alert (ISO), or null; a claim older than the in-flight window is free again. */
  alertClaimedAt: string | null;
  /** When the alert was sent, queued for the email retry cron, or found to go to nobody by the club's delivery rules (ISO); null while it is owed. */
  alertSentAt: string | null;
}

export function asIbKeptSettleFloorAlertSnapshot(value: unknown): IbKeptSettleFloorAlertEventSnapshot | null {
  if (value && typeof value === "object" && (value as { kind?: unknown }).kind === IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND) {
    return value as IbKeptSettleFloorAlertEventSnapshot;
  }
  return null;
}

/**
 * ALP-1131 (`INV-PAY-184`): more bank-transfer money is on a cancelled booking's
 * invoice than the app's receipts hold, and nothing proves how much was there
 * before the cancel. Nothing is owed or credited; the officers are told once
 * for each higher cash total. Written, claimed and recorded sent as the floor alert
 * above is (`owed-marker-alerts.ts`). Cancels nothing.
 */
export const IB_LATE_CASH_UNPROVED_EVENT_KIND = "ib_late_cash_unproved" as const;

export const IB_LATE_CASH_UNPROVED_EVENT_REASON =
  "Xero shows more bank transfer money on this cancelled booking's invoice than the app's receipts hold, and the app can't tell how much was paid before the cancellation, so it raised no refund task and credited nothing. Check the invoice in Xero and the bank statement. This note cancels nothing.";

/**
 * ALP-1136 (`INV-PAY-188`): the same marker's second reason. The cash rests on a
 * refund task an officer closed as "Raised in error", and the payments on the
 * invoice have changed since, or were never recorded. The snapshot's `closedTask`
 * says which it is.
 */
export const IB_LATE_CASH_CLOSED_TASK_EVENT_REASON =
  "Xero shows bank transfer money on this cancelled booking's invoice that rests on a refund task closed as Raised in error, and the payments on the invoice may have changed since. No new refund task was raised for it, because the money may already have been given back. Check the bank statement. This note cancels nothing.";

/**
 * ALP-1245 (`INV-PAY-192`): the same marker's third reason. Part of a later
 * transfer was left off the refund list, because a refund only its Xero credit
 * note records gave it back, or may have. The snapshot's `noteRefund` says which.
 */
export const IB_LATE_CASH_NOTE_REFUND_EVENT_REASON =
  "Xero shows bank transfer money on this cancelled booking's invoice that the app left off the refund list, because a refund recorded only by its Xero credit note may already have given it back. Check the credit note in Xero and the bank statement. This note cancels nothing.";

/** What a notice about such a refund keeps, in integer cents. */
export type LateCashNoteRefundNotice = {
  reason: LateCashNoteRefundReason;
  /** The invoice's cash left off the refund list for this reason, and how much of it an earlier notice asked about. */
  cents: number;
  askedCents: number;
  /** What the same delivery raised a refund task for. */
  raisedCents: number;
  /** An earlier notice may have asked about some of these cents too. Absent when none could have. */
  mayOverlapEarlier?: boolean;
  /** The cancellation's own refund tasks beside it. Absent when there is none. */
  tasks?: LateCashTaskCents;
};

/** What a notice about a task closed as "Raised in error" keeps, in integer cents (`late-cash-closed-tasks.ts`). */
export type LateCashClosedTaskNotice = {
  /** The closed tasks the cash rests on, and what they were raised for in all. */
  taskIds: string[];
  taskCents: number;
  /** The part of the invoice's cash that rests on them: what the officers check. */
  restingCents: number;
  /** The Xero payments the invoice listed, or null when they could not be read. A later report is told only for another. */
  listedIds: string[] | null;
};

export interface IbLateCashUnprovedEventSnapshot {
  kind: typeof IB_LATE_CASH_UNPROVED_EVENT_KIND;
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string | null;
  /** The invoice's cash as Xero reported it in full, and what the bank receipts hold of it, in integer cents. */
  invoiceCashCents: number;
  receiptCents: number;
  /** The highest total an earlier notice named for this invoice, or null on the first. Absent on a marker written before it was kept: read as none. */
  toldOfCents?: number | null;
  /** Receipts the same delivery recorded, left out of `receiptCents`. Absent likewise: read as none. */
  justRecordedCents?: number;
  /** The payment is, or was once, on another invoice too, so its receipts may hold that one's cash. Absent likewise: read as no. */
  otherInvoice?: boolean;
  /** Another booking's payment is on this invoice, so its cash may be that booking's. Absent likewise: read as no. */
  sharedInvoice?: boolean;
  /** The closed task this notice is about, and the cents the same delivery raised a new task for, and whether a payment an earlier notice listed is gone. Null or absent: ALP-1131's notice of cash nothing proves. */
  closedTask?: (LateCashClosedTaskNotice & { raisedCents: number; toldPaymentGone: boolean }) | null;
  /** ALP-1245: the refund only a Xero note records that this notice is about. Null or absent: one of the two above. */
  noteRefund?: LateCashNoteRefundNotice | null;
  /** ALP-1245: on ALP-1131's notice, what refunds only their Xero notes record gave back on this payment. Absent when none. */
  refundedByNoteCents?: number;
  /** ALP-1245: why one of those is not proved, where `noteRefund.reason` does not say so. Absent when all are. */
  noteRefundDoubt?: LateCashNoteRefundDoubt;
  /** As the floor alert's. */
  alertClaimedAt: string | null;
  alertSentAt: string | null;
  /** Sends that reached nobody; at the cap no more are tried and Stuck states shows it. */
  alertUndeliveredCount?: number;
}

export function asIbLateCashUnprovedSnapshot(value: unknown): IbLateCashUnprovedEventSnapshot | null {
  if (value && typeof value === "object" && (value as { kind?: unknown }).kind === IB_LATE_CASH_UNPROVED_EVENT_KIND) {
    return value as IbLateCashUnprovedEventSnapshot;
  }
  return null;
}

/**
 * ALP-1230 (`INV-PAY-194`): a bank transfer refund the app cannot size, because
 * a credit note typed into Xero may be the paperwork for a refund already on
 * record, or a second one. Written in the transaction that held the money, or
 * that raised the officer's task carrying the check; the officers are emailed
 * once, claimed and recorded sent as the notices above are
 * (`owed-marker-alerts.ts`). Cancels nothing.
 */
export const BANK_REFUND_HELD_EVENT_KIND = "bank_refund_held" as const;

export const BANK_REFUND_HELD_EVENT_REASON =
  "A bank transfer refund is on hold. A credit note in Xero may be for a refund already made, or for a second one, and the app can't tell which. Finance answers it on the Refund requests page. This note cancels nothing.";

export const BANK_REFUND_TO_CHECK_EVENT_REASON =
  "A bank transfer refund was put on the refund list with a check to make first. A credit note in Xero may be for a refund already made, or for a second one, and the app can't tell which. This note cancels nothing.";

export interface BankRefundHeldEventSnapshot {
  kind: typeof BANK_REFUND_HELD_EVENT_KIND;
  paymentId: string;
  /** What the officer answers: the held refund request, or the task that carries the check itself. Never both. */
  refundRequestId: string | null;
  manualRefundTaskId: string | null;
  /** The refund in question, in integer cents. */
  cents: number;
  /** A held request: the part an edit of a live booking owes, whose price cut the member's account already shows. */
  fromEditCents: number;
  /** A task: what of it is still owed if a second refund has gone; null for a request, which holds only what is in doubt. */
  owedIfSecondCents: number | null;
  /** The credit notes nobody can place, each with the cents that may be a refund already on record, and what a "second refund" answer here counted. */
  notes: Array<{ creditNoteId: string; creditNoteNumber: string | null; cents: number; recordedAt: string | null; countedCents?: number }>;
  /** When an officer's "second refund" was counted (ISO); null until then, and on any other answer. */
  secondRefundCountedAt: string | null;
  /** When the first refund those notes may be for was raised (ISO). */
  refundRaisedAt: string | null;
  /** As the notices above. */
  alertClaimedAt: string | null;
  alertSentAt: string | null;
  alertUndeliveredCount?: number;
}

export function asBankRefundHeldSnapshot(value: unknown): BankRefundHeldEventSnapshot | null {
  if (value && typeof value === "object" && (value as { kind?: unknown }).kind === BANK_REFUND_HELD_EVENT_KIND) {
    return value as BankRefundHeldEventSnapshot;
  }
  return null;
}

/**
 * #3672 (`INV-PAY-109`): the payer switch. An organiser-pays group's
 * settlement was paid without this joiner on the bill, so the booking now pays
 * for itself. Written inside the switch transaction, so every switched joiner
 * has a durable record; it cancels nothing. `stayStarted` records whether the
 * stay had begun, which is what the treasurer's once-per-group alert is
 * re-driven from until it reaches someone.
 */
export const GROUP_JOINER_PAYS_OWN_EVENT_KIND = "group_joiner_pays_own" as const;

export const GROUP_JOINER_PAYS_OWN_EVENT_REASON =
  "The group organiser had already paid without this joiner on the bill, so this booking now pays for itself. The booking was not cancelled.";

export interface GroupJoinerPaysOwnEventSnapshot {
  kind: typeof GROUP_JOINER_PAYS_OWN_EVENT_KIND;
  groupBookingId: string;
  organiserBookingId: string;
  /** The joiner's status when switched. */
  bookingStatus: string;
  /** Whether the joiner's stay had started (check-in on or before the club's today). */
  stayStarted: boolean;
}

export function asGroupJoinerPaysOwnSnapshot(
  value: unknown
): GroupJoinerPaysOwnEventSnapshot | null {
  if (
    value &&
    typeof value === "object" &&
    (value as { kind?: unknown }).kind === GROUP_JOINER_PAYS_OWN_EVENT_KIND
  ) {
    return value as GroupJoinerPaysOwnEventSnapshot;
  }
  return null;
}

/** What the settlement-figure marker is under any of its reasons (#3979, #5561). */
const IB_SETTLEMENT_FIGURE_CHECK_MARKER = {
  kind: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
  adminTitle: "Bank-transfer amount needs checking",
  tone: "warning",
} as const;

/** What the late-cash marker is under any of its reasons (ALP-1131, ALP-1136, ALP-1245). */
const IB_LATE_CASH_MARKER = {
  kind: IB_LATE_CASH_UNPROVED_EVENT_KIND,
  adminTitle: "Bank-transfer money to check on a cancelled booking",
  tone: "warning",
} as const;

/**
 * THE ONE LIST of admin-only settlement markers (#3638, `INV-SSOT`). Each is a
 * CANCELLED BookingEvent that cancels nothing, so every consumer that
 * pattern-matches CANCELLED events must exclude all of them, and the staff
 * timeline shows them. Every exclusion and the timeline derive from this list:
 * the snapshot `kind` is what `isManualSettlementMarkerEvent` tests, the
 * `reason` is what relation filters that cannot read the snapshot test (the
 * stuck-state crash detector), and the `adminTitle`/`tone` are what the staff
 * timeline renders. Adding a marker is one entry here.
 *
 * A `reason` is matched against stored rows, so rewording one silently stops
 * the DB-level exclusion matching every row written before the change: add
 * the old string as a second entry rather than editing it in place.
 */
export const SETTLEMENT_MARKERS = [
  {
    kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND,
    reason: MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON,
    adminTitle: "Manual payment reversed",
    tone: "warning",
  },
  {
    kind: MANUAL_SETTLEMENT_CONFLICT_EVENT_KIND,
    reason: MANUAL_SETTLEMENT_CONFLICT_EVENT_REASON,
    adminTitle: "Xero payment on a cash-settled booking",
    tone: "danger",
  },
  {
    kind: SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_KIND,
    reason: SECOND_INSTRUMENT_SETTLEMENT_CONFLICT_EVENT_REASON,
    adminTitle: "May have been paid twice (card and Xero)",
    tone: "danger",
  },
  { ...IB_SETTLEMENT_FIGURE_CHECK_MARKER, reason: IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON },
  { ...IB_SETTLEMENT_FIGURE_CHECK_MARKER, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON },
  { ...IB_SETTLEMENT_FIGURE_CHECK_MARKER, reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, adminTitle: "Bank-transfer amount no longer needs checking" },
  {
    kind: IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND,
    reason: IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_REASON,
    adminTitle: "Bank-transfer refunds kept above what Xero shows",
    tone: "warning",
  },
  { ...IB_LATE_CASH_MARKER, reason: IB_LATE_CASH_UNPROVED_EVENT_REASON },
  { ...IB_LATE_CASH_MARKER, reason: IB_LATE_CASH_CLOSED_TASK_EVENT_REASON },
  { ...IB_LATE_CASH_MARKER, reason: IB_LATE_CASH_NOTE_REFUND_EVENT_REASON },
  { kind: BANK_REFUND_HELD_EVENT_KIND, reason: BANK_REFUND_HELD_EVENT_REASON, adminTitle: "Bank transfer refund on hold", tone: "warning" },
  { kind: BANK_REFUND_HELD_EVENT_KIND, reason: BANK_REFUND_TO_CHECK_EVENT_REASON, adminTitle: "Bank transfer refund to check before paying", tone: "warning" },
  {
    kind: GROUP_JOINER_PAYS_OWN_EVENT_KIND,
    reason: GROUP_JOINER_PAYS_OWN_EVENT_REASON,
    adminTitle: "Now pays for their own place (group already paid)",
    tone: "warning",
  },
] as const satisfies readonly {
  kind: string;
  reason: string;
  adminTitle: string;
  tone: "warning" | "danger";
}[];

export type SettlementMarker = (typeof SETTLEMENT_MARKERS)[number];

/** Every marker's constant `reason`, for DB relation filters. */
export const SETTLEMENT_MARKER_EVENT_REASONS: readonly string[] =
  SETTLEMENT_MARKERS.map((marker) => marker.reason);

/**
 * The DB-level twin of `isManualSettlementMarkerEvent`: a `BookingEvent`
 * where-clause that leaves out every settlement marker by its constant
 * `reason`, for a filter that cannot read the snapshot. The OR keeps a
 * NULL-reason event counted; a bare `notIn` would drop NULL rows under SQL
 * three-valued logic. Shared by the stuck-state crash detector and the
 * bump-notice sweep (#5407).
 */
export const NOT_A_SETTLEMENT_MARKER_WHERE = {
  OR: [{ reason: null }, { reason: { notIn: [...SETTLEMENT_MARKER_EVENT_REASONS] } }],
} satisfies Prisma.BookingEventWhereInput;

/** Each kind's first entry; a later entry of the same kind is picked by its reason alone. */
const SETTLEMENT_MARKERS_BY_KIND = new Map<string, SettlementMarker>(
  [...SETTLEMENT_MARKERS].reverse().map((marker) => [marker.kind, marker]),
);

/**
 * The registry entry a durable event is, or null when it is not a settlement
 * marker. The `as*Snapshot` narrowers above are typed views of one
 * marker's snapshot; membership is decided here.
 */
export function settlementMarkerOf(event: {
  type: BookingEventType;
  snapshot: unknown;
  reason?: string | null;
}): SettlementMarker | null {
  if (event.type !== BookingEventType.CANCELLED) return null;
  const kind =
    event.snapshot && typeof event.snapshot === "object"
      ? (event.snapshot as { kind?: unknown }).kind
      : undefined;
  if (typeof kind !== "string") return null;
  return (
    SETTLEMENT_MARKERS.find((marker) => marker.kind === kind && marker.reason === event.reason) ??
    SETTLEMENT_MARKERS_BY_KIND.get(kind) ??
    null
  );
}

/**
 * A settlement marker as the STAFF booking timeline shows it (#3638). Pure, so
 * the page's data loader can map its events without a query of its own.
 */
export interface SettlementMarkerTimelineEntry {
  id: string;
  occurredAt: Date;
  amountCents: number | null;
  title: string;
  detail: string;
  tone: SettlementMarker["tone"];
}

/**
 * Every settlement marker among a booking's events, for the staff timeline.
 * The detail is the reason stored on the event row (self-describing history),
 * with the Xero invoice number when the marker carries one. Callers gate this
 * on staff access: the markers name money the member may not have been told
 * about yet.
 */
export function settlementMarkerTimelineEntries(
  events: readonly {
    id: string;
    type: BookingEventType;
    occurredAt: Date;
    amountCents: number | null;
    reason: string | null;
    snapshot: unknown;
  }[],
): SettlementMarkerTimelineEntry[] {
  return events.flatMap((event) => {
    const marker = settlementMarkerOf(event);
    if (!marker) return [];
    const invoiceNumber = (event.snapshot as { invoiceNumber?: unknown })
      .invoiceNumber;
    const invoiceClause =
      typeof invoiceNumber === "string" && invoiceNumber
        ? ` Xero invoice ${invoiceNumber}.`
        : "";
    return [
      {
        id: event.id,
        occurredAt: event.occurredAt,
        amountCents: event.amountCents,
        title: marker.adminTitle,
        detail: (event.reason ?? marker.reason) + invoiceClause,
        tone: marker.tone,
      },
    ];
  });
}

/**
 * True when a durable CANCELLED event is one of the admin-only settlement
 * markers in `SETTLEMENT_MARKERS`. NONE cancels the booking, so every consumer
 * that pattern-matches CANCELLED events must exclude them.
 */
export function isManualSettlementMarkerEvent(event: {
  type: BookingEventType;
  snapshot: unknown;
}): boolean {
  return settlementMarkerOf(event) !== null;
}

/**
 * ALP-948: true for the one marker that un-records a payment. The other
 * settlement markers record a second payment, a check or an alert, and leave
 * the booking's payment standing.
 */
export function isManualSettlementReversalEvent(event: {
  type: BookingEventType;
  snapshot: unknown;
}): boolean {
  return settlementMarkerOf(event)?.kind === MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND;
}
