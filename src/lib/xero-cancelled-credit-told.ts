/**
 * ALP-1408 (`INV-PAY-194`, `INV-INT-042`): WHAT OFFICERS HAVE BEEN TOLD OF A CANCELLED BOOKING'S CREDIT IN XERO.
 *
 * A cancelled booking takes no credit row for a change in Xero, so its applied rows and Xero differ from then on. The
 * daily check (`xero-credit-sync-checker.ts`) may stop saying so only once officers have been TOLD, not once the app
 * has recorded the change. So the inbound repair's own transaction writes two `AlertCooldown` rows for each change:
 *
 * - the alert, as owed: the payments cron's sweep sends it if the send after the commit fails or never starts;
 * - a RECORD of the change, in the booking's order: the applied and allocated cents it left, and whether telling of it
 *   alone tells officers the whole difference. It does when the position before was the applied credit (`start`) or one
 *   already marked (`marked`). Otherwise it is `partial`: a told $30 must not hide a $20 nobody was told of.
 *
 * Nothing deletes a record: no job prunes `AlertCooldown` by age, and the sweep deletes only the owed row
 * (`docs/PRIVACY_RETENTION.md`). An alert is told when its once-ever claim is kept, so one still owed, or given up on
 * after seven days, is not told and the daily check speaks.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { readOnceEverClaimStates } from "@/lib/admin-alert-once";
import { onceEverOwedKey, sendReplayableAdminAlertOnceEver, type StoredReplayableAlert } from "@/lib/admin-alert-once-replayable";
import { markAlertOwed, writeAlertMarker } from "@/lib/alert-cooldown";
import { exactPrefix } from "@/lib/prisma-exact-prefix";

const LABEL = "cancelled booking's credit change alert";
const ERROR_TYPE = "applied-credit-restored-booking-allocation-change";
const ALERT_PREFIX = "cancelled-booking-credit-change:";
const RECORD_PREFIX = "cancelled-booking-credit-record:";

type Store = Pick<Prisma.TransactionClient, "alertCooldown">;
/** A booking's applied credit, and what its credit notes hold on its invoice. */
export type CreditPosition = { appliedCents: number; allocatedCents: number };
const COVERS = ["start", "marked", "partial"] as const;
type ChangeRecord = CreditPosition & { bookingId: string; order: number; covers: (typeof COVERS)[number]; changeId: string };

const recordKey = (record: ChangeRecord) =>
  `${RECORD_PREFIX}${[record.bookingId, record.order, record.appliedCents, record.allocatedCents, record.covers, record.changeId].join(":")}`;
const alertKey = (change: { bookingId: string; changeId: string }) => `${ALERT_PREFIX}${change.bookingId}:${change.changeId}`;

function parseRecord(key: string): ChangeRecord | null {
  const [bookingId, order, appliedCents, allocatedCents, covers, changeId, ...rest] = key.slice(RECORD_PREFIX.length).split(":");
  const known = COVERS.find((one) => one === covers);
  if (!bookingId || !known || !changeId || rest.length > 0) return null;
  return { bookingId, order: Number(order), appliedCents: Number(appliedCents), allocatedCents: Number(allocatedCents), covers: known, changeId };
}

/** Every record under `prefix`, each booking's own in the order its changes were recorded. */
async function readRecords(store: Store, prefix: string): Promise<ChangeRecord[]> {
  const rows = await store.alertCooldown.findMany({ where: { key: exactPrefix(prefix) }, select: { key: true } });
  return rows.flatMap(({ key }) => parseRecord(key) ?? []).sort((a, b) => a.order - b.order);
}
const readBookingRecords = (store: Store, bookingId: string) => readRecords(store, `${RECORD_PREFIX}${bookingId}:`);

/** The booking's records since Xero last agreed with its applied credit: what the present difference is made of. */
function sinceAgreed(records: readonly ChangeRecord[]): ChangeRecord[] {
  return records.slice(Math.max(0, records.map((record) => record.covers).lastIndexOf("start")));
}
const marks = (records: readonly ChangeRecord[], at: CreditPosition) =>
  records.some((record) => record.covers !== "partial" && record.appliedCents === at.appliedCents && record.allocatedCents === at.allocatedCents);

export type OwedCreditChange = { bookingId: string; changeId: string; alert: StoredReplayableAlert["alert"] & { kind: "xero-sync-error" } };

/**
 * In the transaction that records Xero's allocation, under the booking owner's credit ledger lock, which orders one
 * booking's changes. The change's id is new, so neither insert can collide and abort the transaction.
 */
export async function oweCancelledCreditChange(
  tx: Store,
  change: { bookingId: string; appliedCents: number; beforeCents: number; allocatedCents: number; creditNoteId: string; errorMessage: string },
): Promise<OwedCreditChange> {
  const { bookingId, appliedCents, beforeCents, allocatedCents } = change;
  const owed: OwedCreditChange = {
    bookingId,
    changeId: randomUUID(),
    alert: { kind: "xero-sync-error", errorType: ERROR_TYPE, operation: `inbound-applied-credit-repair:${change.creditNoteId}`, errorMessage: change.errorMessage, timestamp: new Date().toISOString() },
  };
  const earlier = await readBookingRecords(tx, bookingId);
  const covers = beforeCents === appliedCents ? "start" : marks(sinceAgreed(earlier), { appliedCents, allocatedCents: beforeCents }) ? "marked" : "partial";
  await markAlertOwed({ key: onceEverOwedKey(alertKey(owed)), due: "after-retry", retryAfterMs: 0, replayAlert: { label: LABEL, alert: owed.alert }, store: tx });
  await writeAlertMarker({ key: recordKey({ bookingId, order: (earlier.at(-1)?.order ?? 0) + 1, appliedCents, allocatedCents, covers, changeId: owed.changeId }), store: tx });
  return owed;
}

/** Once that transaction has committed. Never throws: what does not go out now is the sweep's. */
export async function sendCancelledCreditChange(owed: OwedCreditChange): Promise<void> {
  await sendReplayableAdminAlertOnceEver({ key: alertKey(owed), label: LABEL, context: { bookingId: owed.bookingId }, alert: owed.alert });
}

/** Which of these changes officers were told of: the alert was sent, or a copy of it waits for the email retry. */
async function readTold(store: Store, records: readonly ChangeRecord[], now: Date): Promise<(record: ChangeRecord) => boolean> {
  const states = await readOnceEverClaimStates(records.map(alertKey), now, store);
  return (record) => states.get(alertKey(record)) === "kept";
}

/** Whether officers know the booking stands exactly here: the position is marked, and no change since Xero last agreed is untold. */
export async function creditPositionWasTold(store: Store, bookingId: string, at: CreditPosition, now: Date): Promise<boolean> {
  const records = sinceAgreed(await readBookingRecords(store, bookingId));
  if (!marks(records, at)) return false;
  return records.every(await readTold(store, records, now));
}

/**
 * The bookings with a change officers were not told of. One that used no credit of its own has no applied row for the
 * daily check to find it by, so this is what puts it before that check.
 */
export async function listBookingsWithUntoldCreditChange(store: Store, now: Date): Promise<string[]> {
  const records = await readRecords(store, RECORD_PREFIX);
  const told = await readTold(store, records, now);
  return [...new Set(records.filter((record) => !told(record)).map((record) => record.bookingId))];
}
