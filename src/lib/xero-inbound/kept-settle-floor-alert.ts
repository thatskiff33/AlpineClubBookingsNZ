/**
 * THE KEPT SETTLE'S FLOOR ALERT, RECORDED WITH THE TOTAL IT EXPLAINS (#5289 F,
 * owner decision D4, `INV-ADDPAY-021`).
 *
 * A kept bank-transfer settle that moves the payment's refunded total and holds
 * it at the bank-transfer floor owes the officer the floor's alert. Before
 * #5289 that alert lived only in the settle's process: stopped between the
 * commit and the send, it was gone, and a retry could not send it again (the
 * total was already at the floor, so the keep moved nothing).
 *
 * Now the alert is a durable admin-only marker (`IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND`,
 * one of `SETTLEMENT_MARKERS`) written in the settle's own transaction, as
 * #3979's cash-settlement marker is, and claimed, sent and recorded sent after
 * the commit by `owed-marker-alerts.ts`, which says how.
 *
 * The marker is this alert's own claim, so it is sent straight through
 * `sendAdminXeroSyncErrorAlert`, never through the hour's one Xero error alert
 * (`notifyXeroSyncError`): an hour another error already holds would swallow
 * it, and the marker would record sent an alert nobody was shown.
 */
import { BookingEventType, Prisma } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { sendAdminXeroSyncErrorAlert } from "@/lib/email";
import {
  asIbKeptSettleFloorAlertSnapshot,
  IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND,
  IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_REASON,
  type IbKeptSettleFloorAlertEventSnapshot,
} from "@/lib/manual-settlement-reversal-event";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { type BankTransferFloorAlert, bankTransferFloorAlertOf } from "./credit-note-bank-transfer-floor";
import { type OwedAlertScope, type OwedMarkerAlert, sendOwedMarkerAlerts } from "./owed-marker-alerts";

/** In the settle's transaction: the marker for a keep held at the floor, its alert owed. */
export async function recordKeptFloorAlertInTransaction(
  tx: Prisma.TransactionClient,
  input: { bookingId: string; invoiceId: string; invoiceNumber: string | null; alert: BankTransferFloorAlert },
): Promise<void> {
  const { alert } = input;
  const snapshot: IbKeptSettleFloorAlertEventSnapshot = {
    kind: IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND,
    paymentId: alert.paymentId,
    invoiceId: input.invoiceId,
    invoiceNumber: input.invoiceNumber,
    creditNoteId: alert.creditNoteId,
    creditNoteNumber: alert.creditNoteNumber,
    xeroDerivedCents: alert.xeroDerivedCents,
    floorCents: alert.floorCents,
    alertClaimedAt: null,
    alertSentAt: null,
  };
  await tx.bookingEvent.create({
    data: {
      bookingId: input.bookingId,
      type: BookingEventType.CANCELLED,
      actorMemberId: null,
      amountCents: alert.floorCents,
      reason: IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_REASON,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    },
  });
}

/** The floor's alert, worded from its marker. */
const keptFloorAlert = (format: ClubFormat): OwedMarkerAlert<IbKeptSettleFloorAlertEventSnapshot> => ({
  kind: IB_KEPT_SETTLE_FLOOR_ALERT_EVENT_KIND,
  name: "a kept bank-transfer settle's floor alert (#5289)",
  asSnapshot: asIbKeptSettleFloorAlertSnapshot,
  send: ({ bookingId, snapshot, now }) => {
    const alert = bankTransferFloorAlertOf(
      {
        paymentId: snapshot.paymentId,
        bookingId,
        creditNoteId: snapshot.creditNoteId,
        creditNoteNumber: snapshot.creditNoteNumber,
        xeroDerivedCents: snapshot.xeroDerivedCents,
        floorCents: snapshot.floorCents,
      },
      format,
    );
    return sendAdminXeroSyncErrorAlert({ ...alert, errorMessage: redactSensitiveText(alert.errorMessage), timestamp: now });
  },
});

/** Send every owed floor alert in `scope`; answers how many it recorded sent. */
export const sendOwedKeptFloorAlerts = (scope: OwedAlertScope, format: ClubFormat): Promise<number> => sendOwedMarkerAlerts(keptFloorAlert(format), scope);
