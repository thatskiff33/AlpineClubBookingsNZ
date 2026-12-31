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
import { bankTransferPaymentIdsOfInvoices, bankTransferPaymentsOfNoteAllocations } from "./bank-transfer-payment-of-invoice";
import { decideXeroRefundedColumns, lastPerPayment } from "./xero-refunded-columns";
import { recordUncountedNoteExcess } from "./uncounted-note-excess";
import { readCardPaymentsCountingNoteAllocations } from "./shared-note-owner";

/** #4449: the bank-transfer payment an allocation write decides, its invoice, and the note the alert names. */
export type DecidedPayment = { id: string; invoiceId: string; creditNoteId: string | null };
/** #5678: the bank-transfer payment a note's own refund link names, whatever its invoice, shared or not recorded. */
export type PaymentOfNoteLink = Omit<DecidedPayment, "invoiceId"> & { invoiceId: null };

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
 * #4449 (`INV-PAY-126`): given the bank-transfer payment the allocated invoice
 * resolves to, the Payment row is locked FIRST (`lockPaymentForRefundedTotal`,
 * before the reservation and the allocation row, `INV-LOCK-002`), and the
 * payment's refunded total is decided under it from the links as this
 * transaction leaves them (`decideLinkedRefundedTotalCents`), so a kept settle
 * holding that row either already counted this allocation or is waited for
 * and its captured receipt read. That holds for a write that turns a link off
 * as much as one that turns it on. The floor's alert is returned for the
 * caller to send after the commit.
 */
export async function writeCurrentCreditNoteAllocation(
  link: XeroObjectLinkInput,
  options: { payment?: DecidedPayment } = {},
): Promise<{ written: boolean; floorAlert: BankTransferFloorAlert | null; leftUnproven: boolean }> {
  const readingAt = readRefundNoteSnapshotAt(link.metadata);
  const { payment } = options;
  return prisma.$transaction(async (tx) => {
    if (payment) await lockPaymentForRefundedTotal(tx, payment.id);
    const written = await writeLockedAllocation(tx, link, readingAt);
    const decided = payment ? await decideBankTransferRefundedTotal(tx, payment, written) : { floorAlert: null, leftUnproven: false };
    return { written, ...decided };
  }, payment ? PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS : undefined);
}

async function writeLockedAllocation(tx: Prisma.TransactionClient, link: XeroObjectLinkInput, readingAt: Date | null): Promise<boolean> {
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
  target: DecidedPayment | PaymentOfNoteLink,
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
    correctionCents: linked.get(payment.id)?.correctionCents ?? 0, failedCardRefundCents: linked.get(payment.id)?.failedCardRefundCents ?? 0,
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

/**
 * #4449 (`INV-PAY-126`): for a modification note, the payment each allocated
 * invoice names: the one bank-transfer payment the settle matches it to
 * (#5289 C, `bankTransferPaymentIdsOfInvoices`: its own invoice id or an active
 * invoice link, exactly one). Only a bank transfer's total is decided here:
 * a card payment's is Stripe-led, decided by the recount alone under its
 * raise-only floor (#1353), though the shared decision finds its invoice
 * allocations too (#4444). Read before the lock;
 * `decideBankTransferRefundedTotal` re-checks it under it.
 */
async function bankTransferPaymentIdsByInvoiceId(
  links: ReadonlyArray<{ metadata?: unknown }>,
  isModificationNote: boolean,
): Promise<Map<string, string>> {
  if (!isModificationNote) return new Map();
  return bankTransferPaymentIdsOfInvoices(
    links.map((link) => readString(asRecord(link.metadata)?.invoiceId)).filter((id): id is string => Boolean(id)),
  );
}

/**
 * The payment a link's write decides (`bankTransferPaymentIdsByInvoiceId`), if
 * any, with the allocated invoice and the note, read from the link as stored:
 * a removal's own write carries only its snapshot stamp, so its alert names
 * the note from here.
 */
function decidedPaymentOf(link: { metadata?: unknown }, byInvoiceId: ReadonlyMap<string, string>): { payment?: DecidedPayment } {
  const metadata = asRecord(link.metadata);
  const invoiceId = readString(metadata?.invoiceId);
  const id = invoiceId ? byInvoiceId.get(invoiceId) : undefined;
  return id && invoiceId ? { payment: { id, invoiceId, creditNoteId: readString(metadata?.creditNoteId) ?? null } } : {};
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

/** With a holder each alert is pushed into it at once; without one they are collected and sent after the writes. */
function holdOrCollect(alert: BankTransferFloorAlert | null, held: BankTransferFloorAlert[] | undefined, collected: BankTransferFloorAlert[]): void {
  if (alert) (held ?? collected).push(alert);
}

/**
 * The inbound credit-note sync's allocation writes (#4447), each through
 * `writeCurrentCreditNoteAllocation`. #4449 (`INV-PAY-126`): a modification
 * note's write names the payment `bankTransferPaymentIdsByInvoiceId` finds,
 * whose refunded total that write decides; its floor alert is held for the
 * sync (`withHeldFloorAlerts`) as soon as it returns or, with no holder, sent after the loop.
 * #3911: a payment a write left with no proof of capture goes in `unprovenPaymentIds`.
 */
export async function writeCurrentCreditNoteAllocations(
  links: readonly XeroObjectLinkInput[],
  input: { isModificationNote: boolean; heldFloorAlerts?: BankTransferFloorAlert[]; unprovenPaymentIds?: UnprovenPaymentIds },
): Promise<void> {
  const byInvoiceId = await bankTransferPaymentIdsByInvoiceId(links, input.isModificationNote);
  const floorAlerts: BankTransferFloorAlert[] = [];
  for (const link of links) {
    const target = decidedPaymentOf(link, byInvoiceId);
    const { floorAlert, leftUnproven } = await writeCurrentCreditNoteAllocation(link, target);
    holdOrCollect(floorAlert, input.heldFloorAlerts, floorAlerts);
    if (target.payment && leftUnproven) input.unprovenPaymentIds?.push(target.payment.id);
  }
  await sendFloorAlerts(floorAlerts);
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
 * Turn off this note's active allocation links whose invoice is not in
 * `listedInvoiceIds`.
 *
 * #5289 A (owner decision D1): a cancelled (VOIDED/DELETED) reading of a
 * modification note lists nothing, so every link still active goes off, each
 * through the same write as a live removal (`writeCurrentCreditNoteAllocation`:
 * the Payment row, then the link, then the whole total decided under the row),
 * and the payments it decided are returned for the sync's recount to decide
 * too. The links are read by `active: true`, so a pass that stopped after the
 * first of two finishes the second on the retry. A cancelled reading of any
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
export async function retireUnlistedCreditNoteAllocations(input: {
  creditNoteId: string;
  /** #4449: a modification note's removal decides its bank-transfer payment's total, as its write does. */
  isModificationNote: boolean;
  /** #4449: where its floor alerts are held for the sync (`withHeldFloorAlerts`) as each returns; without it they are sent. */
  heldFloorAlerts?: BankTransferFloorAlert[];
  status: unknown;
  readingMetadata: unknown;
  priorSnapshots: readonly unknown[];
  listedInvoiceIds: ReadonlySet<string>;
}): Promise<RetiredAllocations> {
  if (typeof input.status !== "string") return retiredNothing();
  const cancelled = !isIncludedRefundCreditNoteStatus(input.status);
  if (cancelled && !input.isModificationNote) return retiredNothing();
  const currentSnapshots = await readStoredCreditNoteSnapshots(input.creditNoteId);
  if (!readingMayRetireAllocations(input.readingMetadata, [...input.priorSnapshots, ...currentSnapshots])) {
    return retiredNothing();
  }

  // One order, so a removal that fails part-way has turned off a known prefix. #4449, #5289 C: each
  // link's payment is the one the settle finds for its invoice, its Payment row taken first, as the
  // write that turned the link on took it.
  const allocations = await bankTransferPaymentsOfNoteAllocations(input.creditNoteId);
  const unlisted = cancelled ? allocations : allocations.filter((allocation) => !input.listedInvoiceIds.has(allocation.invoiceId));

  const readingAt = readRefundNoteSnapshotAt(input.readingMetadata);
  let retired = 0;
  const decidedPaymentIds = new Set<string>();
  const unprovenPaymentIds = new Set<string>();
  const floorAlerts: BankTransferFloorAlert[] = [];
  for (const { link, invoiceId, paymentId } of unlisted) {
    // A removal's own write carries only its snapshot stamp, so its alert is told the note here.
    const payment = input.isModificationNote && paymentId ? { id: paymentId, invoiceId, creditNoteId: input.creditNoteId } : undefined;
    const { written: turnedOff, floorAlert, leftUnproven } = await writeCurrentCreditNoteAllocation(
      {
        ...link,
        active: false,
        metadata: { [REFUND_NOTE_SNAPSHOT_AT_KEY]: readingAt?.toISOString() ?? null },
        mergeMetadata: true,
      },
      payment ? { payment } : {},
    );
    if (turnedOff) retired += 1;
    if (payment) decidedPaymentIds.add(payment.id);
    if (payment && leftUnproven) unprovenPaymentIds.add(payment.id);
    holdOrCollect(floorAlert, input.heldFloorAlerts, floorAlerts);
  }
  await sendFloorAlerts(floorAlerts);
  const cardPaymentIds = cancelled ? await readCardPaymentsCountingNoteAllocations(input.creditNoteId, prisma) : [];
  return { retired, decidedPaymentIds: [...decidedPaymentIds], cardPaymentIds, unprovenPaymentIds: [...unprovenPaymentIds] };
}
