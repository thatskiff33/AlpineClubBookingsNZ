/**
 * #4447: a live credit note no longer allocated to an invoice in Xero.
 *
 * The inbound sync writes one allocation link per invoice the note still
 * lists, and this turns off the note's links for every other invoice, in
 * that same pass, so a later refunded-total recount stops counting the
 * allocation the officer removed. Both writes go through the link funnel
 * (`upsertXeroObjectLink`). Turning one off keeps the stored metadata and
 * sets the link inactive.
 *
 * A voided reading of a modification note turns off every link it still has
 * (#5289 A), deciding each bank-transfer payment's total as a removal does,
 * and names every card payment its allocations reached for the sync's
 * recount (#5562); a voided reading of any other note turns
 * nothing off, since the recount already leaves a voided note out. A live reading that a stored snapshot of
 * the note refuses — a newer one, or a void — turns nothing off either. And a link whose own
 * stamp is newer than this reading is left as the newer write recorded it,
 * under that link's row lock. That covers the write for an invoice this
 * reading still lists, so an older sync cannot turn the removed allocation
 * back on after the newer one switched it off.
 *
 * #5685 (`INV-PAY-126`, `INV-LOCK-002`): an edit's note counts on the payment
 * of the booking it was raised for, wherever it is allocated. So each of an
 * edit note's writes (its allocations, their removal, its own status in
 * `modification-note-status-write.ts`) is one transaction that takes that
 * payment's row beside the rows of the payments its invoices name, ids sorted,
 * and decides every one of their totals from the links it leaves
 * (`writeUnderNotePaymentRows`). Nobody reads one figure without the other.
 */
import { PaymentSource, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { getClubFormat } from "@/lib/club-format-settings";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { type XeroObjectLinkInput, upsertXeroObjectLink } from "@/lib/xero-sync";
import { asRecord, readString } from "@/lib/xero-json";
import {
  type XeroCreditNoteSnapshotSource,
  isIncludedRefundCreditNoteStatus,
  readRefundNoteSnapshotAt,
  REFUND_NOTE_SNAPSHOT_AT_KEY,
  xeroCreditNoteSnapshotMetadata,
} from "@/lib/xero-refund-note-status";
import { readingIsCurrent } from "@/lib/xero-account-credit-note-reading";
import { type BankTransferFloorAlert, sendBankTransferFloorAlert } from "./credit-note-bank-transfer-floor";
import { decideLinkedRefundedTotalCents } from "./linked-refunded-total";
import { bankTransferPaymentIdsOfInvoices, bankTransferPaymentsOfNoteAllocations, paymentsOfInvoices } from "./bank-transfer-payment-of-invoice";
import { decideXeroRefundedColumns, lastPerPayment } from "./xero-refunded-columns";
import { recordUncountedNoteExcess } from "./uncounted-note-excess";
import { readCardPaymentsCountingNoteAllocations, readNoteAnchorPaymentIds } from "./shared-note-owner";
import { compareOrdinal } from "@/lib/ordinal-order";

/** #4449: the bank-transfer payment an allocation write decides, its invoice, and the note the alert names. */
export type DecidedPayment = { id: string; invoiceId: string; creditNoteId: string | null };
/**
 * #5678: the bank-transfer payment a note's own refund link names, whatever its invoice, shared or not recorded.
 * #5685: and the payment of the booking an edit's note was raised for, which its edit link names.
 */
export type PaymentOfNoteLink = Omit<DecidedPayment, "invoiceId"> & { invoiceId: null };
/** #5685: a payment whose total a write of an edit's note decides, under that payment's row. */
export type NotePaymentTarget = DecidedPayment | PaymentOfNoteLink;
/** #5685: where a note write reads its payments: outside its transaction first, then inside it. */
export type NotePaymentStore = Pick<Prisma.TransactionClient, "payment" | "xeroObjectLink" | "bookingModification">;

/** The snapshot time an allocation link records, beside the amount it applied. */
export function creditNoteAllocationSnapshotStamp(
  creditNote: XeroCreditNoteSnapshotSource,
): Record<string, string | null> {
  const at = readRefundNoteSnapshotAt(xeroCreditNoteSnapshotMetadata(creditNote));
  return { [REFUND_NOTE_SNAPSHOT_AT_KEY]: at?.toISOString() ?? null };
}

/** Every stored snapshot of this credit note, active or not, before a write replaces one. */
export async function readStoredCreditNoteSnapshots(creditNoteId: string): Promise<unknown[]> {
  const rows = await prisma.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: creditNoteId },
    select: { metadata: true },
  });
  return rows.map((row) => row.metadata);
}

function readingMayRetireAllocations(readingMetadata: unknown, storedSnapshots: readonly unknown[]): boolean {
  return readingIsCurrent(readingMetadata, storedSnapshots);
}

/**
 * A missing stamp on either side is not newer. That is `judgeRefundNoteWrite`:
 * equal timestamps are the same snapshot, and a reading with no timestamp applies.
 */
function storedAllocationStampIsNewer(storedMetadata: unknown, readingAt: Date | null): boolean {
  const storedAt = readRefundNoteSnapshotAt(storedMetadata);
  return storedAt !== null && readingAt !== null && storedAt.getTime() > readingAt.getTime();
}

/**
 * Write one allocation link unless the locked row already carries a newer
 * snapshot. A still-listed invoice reserves a missing row first, so two first
 * writers of it serialise on that row; turning one off does not, because the
 * row is already there. Returns whether this reading wrote the row.
 *
 * For a note no edit raised, whose allocations no refunded total is decided
 * from here: it takes the allocation row alone. An edit's note goes through
 * `writeNoteAllocations`.
 */
export async function writeCurrentCreditNoteAllocation(link: XeroObjectLinkInput): Promise<boolean> {
  return prisma.$transaction((tx) => writeLockedAllocation(tx, link));
}

async function writeLockedAllocation(tx: Prisma.TransactionClient, link: XeroObjectLinkInput): Promise<boolean> {
  const readingAt = readRefundNoteSnapshotAt(link.metadata);
  if (link.active !== false) {
    // A missing row cannot be locked. The reservation rolls back with this
    // transaction, the same way a refund-note write reserves its own row.
    await tx.xeroObjectLink.createMany({
      data: [{
        localModel: link.localModel,
        localId: link.localId,
        xeroObjectType: link.xeroObjectType,
        xeroObjectId: link.xeroObjectId,
        role: link.role,
        active: false,
      }],
      skipDuplicates: true,
    });
  }
  // The allocation row only. The decision and the funnel write share it, so
  // a newer sync's write of this same link is either already visible or
  // waits until this transaction ends.
  await tx.$executeRaw`
    SELECT 1 FROM "XeroObjectLink"
    WHERE "localModel" = ${link.localModel} AND "localId" = ${link.localId}
      AND "xeroObjectType" = ${link.xeroObjectType} AND "xeroObjectId" = ${link.xeroObjectId}
      AND "role" = ${link.role}
    FOR UPDATE`;
  const current = await tx.xeroObjectLink.findUnique({
    where: {
      localModel_localId_xeroObjectType_xeroObjectId_role: {
        localModel: link.localModel,
        localId: link.localId,
        xeroObjectType: link.xeroObjectType,
        xeroObjectId: link.xeroObjectId,
        role: link.role,
      },
    },
    select: { active: true, metadata: true },
  });
  if (storedAllocationStampIsNewer(current?.metadata, readingAt)) return false;
  // Already off: leave the row the write that turned it off recorded.
  if (link.active === false && !current?.active) return false;
  await upsertXeroObjectLink(link, { store: tx });
  return true;
}

/** What deciding one bank-transfer payment's total returns: its floor alert, and whether it left an unproven status (#3911). */
export type BankTransferRefundedDecision = { floorAlert: BankTransferFloorAlert | null; leftUnproven: boolean };

/**
 * #3911: where a writer that holds only Payment rows collects the payments it
 * left with no proof of capture, for the recount after its commit to decide
 * (`directRecountPaymentIds`, `recountUnprovenPayments`).
 */
export type UnprovenPaymentIds = string[];

/**
 * #4449: the bank-transfer payment's refunded total as its links now record
 * it, under the Payment row lock this transaction holds, through the step
 * every writer from Xero takes (`decideXeroRefundedColumns`: clamp, the
 * bank-transfer floor of `INV-ADDPAY-021`, the status rule).
 *
 * Re-checked under the lock: the payment is still the one bank-transfer
 * payment the allocated invoice names, by the settle's own rule
 * (`bankTransferPaymentIdsOfInvoices`, #5289 C: its own invoice id or an active
 * invoice link); otherwise it decides nothing and leaves the payment to the
 * recount after it. It decides with the payment's one invoice
 * (`decisionInvoiceIdsOf`), the one the settle decides it with.
 *
 * #5678 (`INV-PAY-189`): a payment the note's own refund link names (`PaymentOfNoteLink`) needs no invoice to say whose
 * the note is, so nothing is re-checked for it: the recount counts that link the same way.
 *
 * Written through a claim on the row as re-read, when the total or status
 * moves, and also whenever this transaction wrote the link: `updatedAt` then
 * moves too, so a lock-free recount that read the links before this write
 * loses its claim on the row it read and decides again.
 *
 * The floor's alert is returned whenever the total is held at the floor,
 * moved or not; which writer sends it is the sync's choice
 * (`withHeldFloorAlerts`), so each payment is alerted once per sync attempt.
 * #5289 B: the outbound completion of a note's own allocation decides through
 * this too, under the Payment row it took first (`completeUnderPaymentRows`).
 *
 * #3911: `leftUnproven` says it wrote the figure and left the status because a
 * total falling to nothing had no proof of capture (`unrefundedStatus`). Only
 * the recount decides that status, under `lock(1)`, which this transaction
 * cannot take after the Payment row, so every caller hands such a payment to a
 * recount after its commit (`UnprovenPaymentIds`).
 *
 * #5561 (`INV-PAY-180`): a total it lowers that leaves the payment above its
 * booking records the officer's alert in this transaction, with the total.
 */
export async function decideBankTransferRefundedTotal(
  tx: Prisma.TransactionClient,
  target: NotePaymentTarget,
  linkWritten: boolean,
): Promise<BankTransferRefundedDecision> {
  const decidedNothing: BankTransferRefundedDecision = { floorAlert: null, leftUnproven: false };
  const payment = await tx.payment.findUnique({
    where: { id: target.id },
    select: { id: true, bookingId: true, amountCents: true, refundedAmountCents: true, status: true, source: true, xeroInvoiceId: true, updatedAt: true, booking: { select: { organiserSettled: true } } },
  });
  if (!payment || payment.source !== PaymentSource.INTERNET_BANKING) return decidedNothing;
  if (target.invoiceId !== null && (await bankTransferPaymentIdsOfInvoices([target.invoiceId], tx)).get(target.invoiceId) !== payment.id) return decidedNothing;
  const linked = await decideLinkedRefundedTotalCents(tx, [payment]);
  const decided = await decideXeroRefundedColumns(tx, {
    payment,
    decidedCents: linked.get(payment.id)?.cents ?? 0,
    correctionCents: linked.get(payment.id)?.correctionCents ?? 0,
    creditNoteId: target.creditNoteId,
  });
  const result = { floorAlert: decided.floorAlert, leftUnproven: decided.unprovenUnrefund !== null };
  const changes = {
    ...(decided.refundedAmountCents !== payment.refundedAmountCents ? { refundedAmountCents: decided.refundedAmountCents } : {}),
    ...(decided.status && decided.status !== payment.status ? { status: decided.status } : {}),
  };
  if (Object.keys(changes).length === 0 && !linkWritten) return result;
  // A claim on the row as re-read under its lock (`INV-LOCK-002`). The lock
  // means nothing can move it in between, so a lost claim is a broken
  // invariant: thrown, it rolls back the allocation write with it, and the
  // inbound event is retried. The alert is returned only for a committed write.
  // `updatedAt` always moves forward, even on a frozen clock.
  const updatedAt = new Date(Math.max(new Date().getTime(), payment.updatedAt.getTime() + 1));
  const claimed = await tx.payment.updateMany({
    where: { id: payment.id, status: payment.status, refundedAmountCents: payment.refundedAmountCents, updatedAt: payment.updatedAt },
    data: { ...changes, updatedAt },
  });
  if (claimed.count !== 1) throw new Error(`Refunded-total claim lost under the Payment row lock (#4449): ${payment.id}`);
  await recordUncountedNoteExcess(tx, { payment, decided, creditNoteId: target.creditNoteId });
  return result;
}

/** How often an edit note's write runs again when a payment it must decide turns out not to be one it holds. */
const NOTE_WRITE_ATTEMPTS = 3;

/** Thrown inside the transaction so the write rolls back; never leaves this module. */
class PaymentNotHeldError extends Error {}

/** What a note write decided for one payment. */
export type NotePaymentDecision = BankTransferRefundedDecision & { paymentId: string };

/**
 * #5685, #5251 (`INV-PAY-126`, `INV-LOCK-001`, `INV-LOCK-002`): THE ONE
 * TRANSACTION OF EVERY WRITE THAT CHANGES WHAT AN EDIT'S NOTE COUNTS: its
 * allocations, their removal and its own status.
 *
 * `readTargets` names the payments the write moves: each bank transfer an
 * allocated invoice names, and the payment of the booking the note was raised
 * for. Their rows are taken first, ids sorted and each once
 * (`lockPaymentForRefundedTotal`; no advisory key, so nothing global is taken
 * after a Payment row), then `write` changes the links, then each payment's
 * total is decided once from the links this transaction leaves. A kept settle
 * or a cancellation holding one of the rows has therefore either committed
 * before the links change, or waits and reads the figure decided here.
 *
 * The payments are read before the lock, and again under it both before and
 * after the links change. One that was not held (an allocation, an invoice link
 * or an edit link committed in between) rolls the whole write back and it runs
 * again with that row too: a row is never added out of order. A payment either
 * reading names is decided, so the booking a note has just left is too.
 *
 * `write` returns how many links it wrote. Decisions are returned only for the
 * attempt that committed; the caller sends alerts and recounts after it. No
 * provider call is made inside.
 */
export async function writeUnderNotePaymentRows(input: {
  creditNoteId: string;
  /** A payment whose row `write` itself needs, whatever it decides (a retirement's guard, #5678). */
  alsoHold?: readonly string[];
  readTargets: (db: NotePaymentStore) => Promise<NotePaymentTarget[]>;
  write: (tx: Prisma.TransactionClient) => Promise<number>;
}): Promise<{ written: number; decisions: NotePaymentDecision[] }> {
  for (let attempt = 1; ; attempt += 1) {
    const named = await input.readTargets(prisma);
    const paymentIds = [...new Set([...named.map((target) => target.id), ...(input.alsoHold ?? [])])].sort();
    try {
      return await prisma.$transaction(async (tx) => {
        for (const paymentId of paymentIds) await lockPaymentForRefundedTotal(tx, paymentId);
        const readHeldTargets = async () => {
          const targets = await input.readTargets(tx);
          if (targets.some((target) => !paymentIds.includes(target.id))) throw new PaymentNotHeldError();
          return targets;
        };
        const before = await readHeldTargets();
        const written = await input.write(tx);
        // By payment, the first that names it: the note's own edit's payment before an invoice's, as `readTargets` lists them.
        const targets = new Map<string, NotePaymentTarget>();
        for (const target of [...(await readHeldTargets()), ...before]) if (!targets.has(target.id)) targets.set(target.id, target);
        const decisions: NotePaymentDecision[] = [];
        for (const target of targets.values()) decisions.push({ paymentId: target.id, ...(await decideBankTransferRefundedTotal(tx, target, written > 0)) });
        return { written, decisions };
      }, paymentIds.length > 0 ? PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS : undefined);
    } catch (err) {
      if (!(err instanceof PaymentNotHeldError)) throw err;
      if (attempt >= NOTE_WRITE_ATTEMPTS) {
        throw new Error(`Credit note ${input.creditNoteId}'s allocations kept changing while its links were written (#5251, #5685); the event is retried.`, { cause: err });
      }
    }
  }
}

/** One allocation link an edit note's reading turns on or off, with the invoice it is on: a removal's own write carries only its stamp. */
type NoteAllocationChange = { link: XeroObjectLinkInput; invoiceId: string | null };

/**
 * #4449, #5685 (`INV-PAY-126`): the payments these invoices' allocations of an
 * edit's note decide, the note's own edit's payment first.
 *
 * - The one bank-transfer payment the settle matches each invoice to (#5289 C,
 *   `bankTransferPaymentIdsOfInvoices`). A card payment's total is Stripe-led
 *   and decided by the recount alone (#1353, #4444).
 * - The payment of the booking the note was raised for, whenever one of the
 *   invoices names another payment (`paymentsOfInvoices`, an older invoice and a
 *   card payment's included): it counts the note there. An allocation to its own
 *   invoice is the case above, and one to an invoice naming nobody moves nobody
 *   (the recount's own test, `anchorDecisionOfSync`, #3979). Its row is taken
 *   when it was paid by card too, as what the others count is read from it; only
 *   a bank transfer's total is then decided.
 */
async function paymentsOfAllocatedInvoices(creditNoteId: string, invoiceIds: readonly string[], db: NotePaymentStore): Promise<NotePaymentTarget[]> {
  const transfers = await bankTransferPaymentIdsOfInvoices(invoiceIds, db);
  const anchors = await readNoteAnchorPaymentIds(creditNoteId, [], db);
  const named = anchors.length === 0 ? [] : [...(await paymentsOfInvoices(invoiceIds, db, { decisionInvoiceOnly: false })).values()];
  return [
    ...anchors.filter((anchorId) => named.some((paymentId) => paymentId !== anchorId)).map((id) => ({ id, invoiceId: null, creditNoteId })),
    ...[...transfers].map(([invoiceId, id]) => ({ id, invoiceId, creditNoteId })),
  ];
}

const allocationOrder = (a: NoteAllocationChange, b: NoteAllocationChange) =>
  compareOrdinal(a.link.xeroObjectId, b.link.xeroObjectId) || compareOrdinal(a.link.localModel, b.link.localModel) ||
  compareOrdinal(a.link.localId, b.link.localId) || compareOrdinal(a.link.role ?? "", b.link.role ?? "");

/**
 * #5685: turn an edit note's allocations on and off in one transaction, under
 * the rows of every payment they move. All of a reading's changes go together:
 * a note moved from one invoice to another, or spread over two, is never half
 * counted on the booking it was raised for. The link rows go in one order, so
 * two readings of one note cannot each hold what the other waits for.
 */
function writeNoteAllocations(creditNoteId: string, changes: readonly NoteAllocationChange[]) {
  const invoiceIds = [...new Set(changes.flatMap((change) => change.invoiceId ?? []))];
  return writeUnderNotePaymentRows({
    creditNoteId,
    readTargets: (db) => paymentsOfAllocatedInvoices(creditNoteId, invoiceIds, db),
    write: async (tx) => {
      let written = 0;
      for (const { link } of [...changes].sort(allocationOrder)) if (await writeLockedAllocation(tx, link)) written += 1;
      return written;
    },
  });
}

/** Floor alerts go out after every write's commit, outside any transaction (#5289 B: the outbound completion's too). */
export async function sendFloorAlerts(alerts: readonly BankTransferFloorAlert[]): Promise<void> {
  if (alerts.length === 0) return;
  const format = await getClubFormat();
  for (const alert of alerts) await sendBankTransferFloorAlert(alert, format);
}

/**
 * #4449 (`INV-ADDPAY-021`, verify low 2): the floor alerts an inbound
 * credit-note sync's allocation writes and removals hold, and the payments
 * its recount (`repairRefundedPaymentBusinessState`) decides, which the sync
 * records just before that recount runs.
 */
export type HeldFloorAlerts = { alerts: BankTransferFloorAlert[]; recountedPaymentIds: ReadonlySet<string> };

/**
 * #4449: one floor alert per payment per sync attempt. `run` is the sync from
 * its allocation writes to its recount: the writes and removals push each
 * alert into `held` as soon as their own transaction returns, and the recount
 * floors and alerts every payment it decides. Whether `run` returns or throws,
 * the held alerts then go out for the payments the recount did not decide (all
 * of them when it failed before recording that set), so a sync that fails
 * after its writes still alerts those payments - a removal's among them, which
 * a retry cannot see again because its link is off - and the recount's own
 * alerts come with the retry. A retried attempt alerts a listed write's
 * payment again, as the recount's own alerts on a retry do. The send never
 * masks `run`'s error. #5251: `alreadyHeld` are the alerts the note's status
 * writes returned before `run` (`writeCreditNoteLinks`); a payment several
 * writes held is alerted once, with the last of them.
 */
export async function withHeldFloorAlerts<T>(run: (held: HeldFloorAlerts) => Promise<T>, alreadyHeld: BankTransferFloorAlert[] = []): Promise<T> {
  const held: HeldFloorAlerts = { alerts: alreadyHeld, recountedPaymentIds: new Set() };
  try {
    return await run(held);
  } finally {
    await sendFloorAlertsNotRecounted(held.alerts, held.recountedPaymentIds);
  }
}

/** The held alerts for payments the recount did not decide; a failure to send is logged, never thrown. */
async function sendFloorAlertsNotRecounted(alerts: readonly BankTransferFloorAlert[], recountedPaymentIds: ReadonlySet<string>): Promise<void> {
  try {
    await sendFloorAlerts(lastPerPayment(alerts.filter((alert) => !recountedPaymentIds.has(alert.paymentId))));
  } catch (err) {
    logger.error({ err, paymentIds: alerts.map((alert) => alert.paymentId) }, "Failed to send held bank-transfer floor alerts (#4449)");
  }
}

/** With a holder each alert is pushed into it at once; without one they are sent, the write having committed. */
async function holdOrSendFloorAlerts(decisions: readonly NotePaymentDecision[], held: BankTransferFloorAlert[] | undefined): Promise<void> {
  const alerts = decisions.flatMap(({ floorAlert }) => floorAlert ?? []);
  if (held) held.push(...alerts);
  else await sendFloorAlerts(alerts);
}

/** The payments a note write left with no proof of capture (#3911), for the recount after it. */
export const unprovenPaymentsOf = (decisions: readonly NotePaymentDecision[]): string[] =>
  decisions.filter(({ leftUnproven }) => leftUnproven).map(({ paymentId }) => paymentId);

/** A reading of a credit note, as the removal judges it: whether it may turn allocations off, and the invoices it still lists. */
export type NoteReading = {
  status: unknown;
  readingMetadata: unknown;
  priorSnapshots: readonly unknown[];
  listedInvoiceIds: ReadonlySet<string>;
};

/**
 * The inbound credit-note sync's allocation writes (#4447). A note no edit
 * raised writes each link alone. An edit's note (#4449, `INV-PAY-126`) writes
 * them all under the rows of the payments they move (`writeNoteAllocations`,
 * #5685); each floor alert is held for the sync (`withHeldFloorAlerts`) as soon
 * as the write commits or, with no holder, sent then. #3911: a payment the
 * write left with no proof of capture goes in `unprovenPaymentIds`.
 *
 * #5685: `reading` also turns off, in that same transaction, the edit note's
 * links for the invoices a live reading no longer lists. Turned off only by the
 * removal pass after it, a note moved from one invoice to another would read
 * twice its amount on the booking it was raised for until that pass committed.
 * A cancelled reading's removal stays the removal pass's: its status write has
 * already stopped the note counting.
 */
export async function writeCurrentCreditNoteAllocations(
  links: readonly XeroObjectLinkInput[],
  input: { creditNoteId: string; isModificationNote: boolean; reading?: NoteReading; heldFloorAlerts?: BankTransferFloorAlert[]; unprovenPaymentIds?: UnprovenPaymentIds },
): Promise<void> {
  if (links.length === 0) return;
  if (!input.isModificationNote) {
    for (const link of links) await writeCurrentCreditNoteAllocation(link);
    return;
  }
  const { reading } = input;
  const moved = reading && isIncludedRefundCreditNoteStatus(reading.status) ? await unlistedAllocations({ ...reading, creditNoteId: input.creditNoteId, isModificationNote: true }) : null;
  const { decisions } = await writeNoteAllocations(input.creditNoteId, [
    ...links.map((link) => ({ link, invoiceId: readString(asRecord(link.metadata)?.invoiceId) ?? null })),
    ...(moved ?? []),
  ]);
  input.unprovenPaymentIds?.push(...unprovenPaymentsOf(decisions));
  await holdOrSendFloorAlerts(decisions, input.heldFloorAlerts);
}

/**
 * What a removal pass did: the links it turned off, (#5289 A) the payments
 * whose totals it decided, and (#5562) for a cancelled reading the card
 * payments its allocations reached, whose totals only the recount decides.
 */
export type RetiredAllocations = { retired: number; decidedPaymentIds: string[]; cardPaymentIds: string[]; unprovenPaymentIds: string[] };

const retiredNothing = (): RetiredAllocations => ({ retired: 0, decidedPaymentIds: [], cardPaymentIds: [], unprovenPaymentIds: [] });

/**
 * The payments a note's sync hands its recount by id
 * (`repairRefundedPaymentBusinessState`): those the note links, those whose
 * mirror its void turned off (#4291), and, #5289 A, for a cancelled reading
 * the payments its removal decided or the card payments its allocations
 * reached (#5562), which
 * nothing else finds once their links are off; and, #3911, whatever the
 * reading, the payments a removal left in a refunded status with no proof of
 * capture, whose status only the recount decides (and alerts on). Each once.
 */
export function directRecountPaymentIds(input: {
  linkedPaymentIds: readonly string[];
  voidedMirrorPaymentIds: readonly string[];
  status: unknown;
  removedPaymentIds: readonly string[];
  unprovenPaymentIds?: readonly string[];
}): string[] {
  const removed = isIncludedRefundCreditNoteStatus(input.status) ? [] : input.removedPaymentIds;
  return [...new Set([...input.linkedPaymentIds, ...input.voidedMirrorPaymentIds, ...removed, ...(input.unprovenPaymentIds ?? [])])];
}

/**
 * The changes that turn off this note's active allocation links whose invoice
 * this reading no longer lists; null when the reading may not remove any.
 */
async function unlistedAllocations(input: NoteReading & { creditNoteId: string; isModificationNote: boolean }): Promise<NoteAllocationChange[] | null> {
  if (typeof input.status !== "string") return null;
  const cancelled = !isIncludedRefundCreditNoteStatus(input.status);
  if (cancelled && !input.isModificationNote) return null;
  const currentSnapshots = await readStoredCreditNoteSnapshots(input.creditNoteId);
  if (!readingMayRetireAllocations(input.readingMetadata, [...input.priorSnapshots, ...currentSnapshots])) return null;
  const allocations = await bankTransferPaymentsOfNoteAllocations(input.creditNoteId);
  const readingAt = readRefundNoteSnapshotAt(input.readingMetadata);
  return allocations
    .filter((allocation) => cancelled || !input.listedInvoiceIds.has(allocation.invoiceId))
    .map(({ link, invoiceId }) => ({
      invoiceId,
      link: { ...link, active: false, metadata: { [REFUND_NOTE_SNAPSHOT_AT_KEY]: readingAt?.toISOString() ?? null }, mergeMetadata: true },
    }));
}

/**
 * Turn off this note's active allocation links whose invoice is not in
 * `listedInvoiceIds`.
 *
 * #5289 A (owner decision D1): a cancelled (VOIDED/DELETED) reading of a
 * modification note lists nothing, so every link still active goes off, all
 * through the same write as a live removal (`writeNoteAllocations`: the Payment
 * rows, then the links, then each whole total decided under its row, #5685),
 * and the payments it decided are returned for the sync's recount to decide
 * too. It commits whole or not at all, so a pass that failed turns them all off
 * on the retry. A cancelled reading of any
 * other note turns nothing off: the recount already leaves a voided note out.
 * Nor does a reading that carries no status: it says neither which invoices
 * the note still credits nor that it was cancelled.
 *
 * #5562: a card payment on an allocated invoice is not decided here: its total
 * is Stripe-led and only the recount decides it, through the same step
 * (`decideXeroRefundedColumns`: the raise-only floor of #1353, its
 * `refund-ledger-divergence` alert, the status rule). So a cancelled reading
 * also returns every card payment the note's allocations reached
 * (`readCardPaymentsCountingNoteAllocations`), read after the removal from every
 * link on or off, so a retried sync that finds none left on still hands them
 * to the recount. A bank-transfer payment is not among them: the removal
 * decides it under its row, and a retry that finds its link already off
 * does not recount it again (#4449). Without the card list, a card payment
 * that is not the note's anchor keeps a total Xero no longer supports,
 * unchecked, until another writer decides it.
 */
export async function retireUnlistedCreditNoteAllocations(input: NoteReading & {
  creditNoteId: string;
  /** #4449: a modification note's removal decides the totals it moves, as its write does. */
  isModificationNote: boolean;
  /** #4449: where its floor alerts are held for the sync (`withHeldFloorAlerts`) once it commits; without it they are sent. */
  heldFloorAlerts?: BankTransferFloorAlert[];
}): Promise<RetiredAllocations> {
  const unlisted = await unlistedAllocations(input);
  if (!unlisted) return retiredNothing();
  if (!input.isModificationNote) {
    let retired = 0;
    for (const { link } of unlisted) if (await writeCurrentCreditNoteAllocation(link)) retired += 1;
    return { ...retiredNothing(), retired };
  }
  const { written: retired, decisions } = unlisted.length === 0 ? { written: 0, decisions: [] } : await writeNoteAllocations(input.creditNoteId, unlisted);
  await holdOrSendFloorAlerts(decisions, input.heldFloorAlerts);
  const cardPaymentIds = !isIncludedRefundCreditNoteStatus(input.status) ? await readCardPaymentsCountingNoteAllocations(input.creditNoteId, prisma) : [];
  return { retired, decidedPaymentIds: decisions.map(({ paymentId }) => paymentId), cardPaymentIds, unprovenPaymentIds: unprovenPaymentsOf(decisions) };
}
