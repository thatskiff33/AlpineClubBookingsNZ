/**
 * The nightly booking money check's identity and schedule (#4910,
 * `INV-PAY-166`).
 *
 * `30 5 * * *` is a CLUB-LOCAL SCHEDULED TIME, half past five in the morning
 * where the club is, half an hour after the credit reconciliation. The zone
 * that turns it into an instant is the club's persisted one (`INV-CONFIG-002`),
 * resolved at boot by `instrumentation.node.ts`.
 *
 * The one home for the job's name (`INV-SSOT`): the scheduler records each run
 * and checks in to Sentry under it, admin cron health defines the job by it,
 * and the stuck-state dashboard reads the latest `CronJobRun` row back by it.
 * Imports nothing, because `instrumentation.node.ts` loads it at boot.
 */

export const BOOKING_MONEY_CENSUS_JOB_NAME = "booking-money-census";
export const BOOKING_MONEY_CENSUS_CRON_SCHEDULE = "30 5 * * *";

/** The operator command that prints the full report a nightly summary is cut from. */
export const BOOKING_LEDGER_CENSUS_COMMAND = "pnpm run booking-ledger:census";
/** The operator command that prints the full booking-money reconciliation census. */
export const BOOKING_MONEY_RECONCILIATION_CENSUS_COMMAND = "pnpm run booking-money:census";
/** The owner's command that lists each refund debt out of balance (`REFUND_PAYABLE_UNBALANCED`, #5438) with each member's share. */
export const REFUND_FAMILY_CENSUS_COMMAND = "pnpm run member-money:refund-reservations --dry-run";
/** The owner's command that closes the ones it lists as repairable. */
export const REFUND_FAMILY_REPAIR_COMMAND = "pnpm run member-money:refund-reservations --repair-refund-families";

/** What the admin alert says about itself, in the email and in its editor default. */
export const BOOKING_MONEY_CENSUS_ALERT_NOTE =
  "The nightly check of booking money records found a booking whose records disagree that it has not reported before. Nothing was changed: the check only reads. Each disagreement is emailed once, and stays on the Stuck States page until it is put right. Known classes of difference are not emailed; they are listed on the Stuck States page.";
