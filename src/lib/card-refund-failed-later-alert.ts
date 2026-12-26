/** The officers' alert that a card refund Stripe accepted has failed since (`card-refund-failed-later.ts`, `INV-PAY-128`). */
import { failedLaterAlertMessage, type FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import logger from "@/lib/logger";
import { formatCents } from "@/lib/utils";

/**
 * The officers' alert, once per decision, after the commit that wrote it.
 * Never throws: the debt is already owed. Limit: no outcome is stored as an
 * alert owed, so a process that stops between the commit and this sends none.
 * For those no row is raised for (#5535: `owed-elsewhere`, `owed-where-counted`,
 * `owed-on-held-row`, `not-resent-may-be-held`), the row that owes the money is
 * then what says so, and the audit log where the failed refund's own debt owes
 * nothing.
 */
export async function alertFailedLaterCardRefunds(debts: ReadonlyArray<FailedLaterCardRefundDebt>): Promise<void> {
  if (debts.length === 0) return;
  try {
    const [{ clubFormatValues }, { alertPaymentRecoveryOfficers }] = await Promise.all([
      import("@/lib/club-format-server"),
      import("@/lib/payment-recovery-alert"),
    ]);
    const format = await clubFormatValues();
    for (const debt of debts) {
      await alertPaymentRecoveryOfficers(
        {
          bookingId: debt.bookingId,
          operationId: debt.operationId ?? undefined,
          amountCents: debt.amountCents,
          paymentIntentId: debt.paymentIntentId ?? "",
          errorMessage: failedLaterAlertMessage(debt, formatCents(debt.amountCents, format), formatCents(debt.rowOwesCents ?? debt.amountCents, format)),
        },
        format,
      ).catch((err: unknown) =>
        logger.error({ err, operationId: debt.operationId }, "Could not alert the officers to a card refund that failed later (#4104)"),
      );
    }
  } catch (err) {
    logger.error({ err }, "Could not alert the officers to card refunds that failed later (#4104)");
  }
}
