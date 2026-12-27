import "server-only";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { CreditNote } from "xero-node";
import { prisma } from "@/lib/prisma";
import { compareOrdinal } from "@/lib/ordinal-order";
import { readXeroConnection } from "@/lib/xero-connection";
import { getXeroConnectedOrganisation } from "@/lib/xero-organisation";
import { requireConnection, XeroSyncNowError } from "@/lib/xero-sync-now";
import { createXeroCreditNoteReader, XERO_CONNECTION_CHANGED_MESSAGE, XeroCreditNoteReaderTenantChangedError } from "@/lib/xero-revived-refund-note-reader";
import { RevivedReportStop } from "@/lib/xero-revived-refund-note-report";
import { type XeroObjectLinkInput } from "@/lib/xero-sync";
import { xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";
import { getRefundContributionCentsFromCreditNoteMetadata } from "@/lib/xero-inbound/amounts";
import { bankTransferPaymentsOfNoteAllocations } from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import { findPaymentIdsWithCancelledRefundNoteMirror } from "@/lib/xero-inbound/object-links";
import { writeCreditNoteLinks, type NoteLinkWriteGuard } from "@/lib/xero-inbound/modification-note-status-write";
import { creditNoteReadingLinks, refundLinksForUncoveredPayments, refundPaymentsOfReading } from "@/lib/xero-inbound/credit-note-reading-links";
import { readStoredCreditNoteSnapshots } from "@/lib/xero-inbound/retire-unlisted-credit-note-allocations";
import { recountAfterCreditNoteReading } from "@/lib/xero-inbound/credit-note-reading-recount";
import type { BankTransferFloorAlert } from "@/lib/xero-inbound/credit-note-bank-transfer-floor";
import { retiredByAnotherOfficerMessage, retirementNotStandingMessage, storedRefundNoteLinks } from "@/lib/xero-refund-note-retirement-claim";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { asRecord } from "@/lib/xero-json";
import { isStandingRetirement, readRetirementUndone, RETIRED_NOT_FOUND_IN_XERO_KEY, readRetiredNotFoundInXero, type RefundNoteLinkRole, type RetiredNotFoundInXero } from "@/lib/xero-missing-refund-note";

/** The usage meter's name for the retirement's one read of the note. */
const RETIRE_READ_WORKFLOW = "xeroRefundNoteRetireNotFound";
/** How the retirement's refusals name what the read was for. */
const RETIRE_READ_FOR: XeroReadFor = { tomorrow: "Retire the link tomorrow.", before: "a link can be retired" };

export type Totals = { refundedAmountCents: number; coverageCents: number };
/**
 * Another payment whose refunded total or cover the retirement changed. `before` is null only for a payment the recount
 * reached that no reading named beforehand, which is recorded whether or not it moved.
 */
export type OtherPayment = { paymentId: string; before: OtherTotals | null; after: OtherTotals | null };
/** Cover is null where a Xero operation of that payment's cannot be read; the operator's own payment refuses that instead. */
export type OtherTotals = { refundedAmountCents: number; coverageCents: number | null };
type RetirementAudit = {
  number: string | null;
  countedCents: number | null;
  organisationName: string | null;
  tenantId: string;
  /** The tenant an earlier attempt retired the link under, when a Finish recount confirms another (a reconnect). */
  firstRetiredTenantId: string | null;
  before: Totals | null;
  after: Totals | null;
  otherPayments: OtherPayment[];
};

/** Carries only operator-safe facts, including those available before a refusal. */
export class RefundNoteRetirementError extends Error {
  constructor(readonly original: unknown, readonly audit: RetirementAudit) {
    super("Refund-note retirement did not finish", { cause: original });
  }
}

export async function assertTenant(tenantId: string) {
  if ((await readXeroConnection())?.tenantId !== tenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
}

export async function missingRefundNoteOrganisation() {
  await requireConnection();
  const connection = await readXeroConnection();
  if (!connection?.tenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
  const organisation = await getXeroConnectedOrganisation(true);
  await assertTenant(connection.tenantId);
  if (!organisation.name || organisation.readFailure) throw new XeroSyncNowError("Could not read the Xero organisation. Try again before confirming.", 502);
  return { organisationName: organisation.name, tenantId: connection.tenantId };
}

/** The stored figures stay for the audit trail; DELETED alone stops them counting, and always applies (#4288). */
function deletedSnapshot(metadata: unknown) {
  return xeroCreditNoteSnapshotMetadata({ ...asRecord(metadata), status: CreditNote.StatusEnum.DELETED, updatedDateUTC: null });
}

/** What a tenant-pinned read was for, as its refusals say it: when to come back, and what waits on a reconnect. */
export interface XeroReadFor { tomorrow: string; before: string }

/** A live read pinned to the confirmed tenant (`createPinnedXeroReader`), its failures worded for the officer. */
export async function readPinnedToTenant<T>(read: () => Promise<T>, readFor: XeroReadFor): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof XeroCreditNoteReaderTenantChangedError) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
    if (error instanceof RevivedReportStop) {
      throw error.reason === "daily-limit"
        ? new XeroSyncNowError(`The app's share of today's Xero calls is used up. ${readFor.tomorrow}`, 429)
        : new XeroSyncNowError(`Xero needs reconnecting (${adminMenuPath("xero")}) before ${readFor.before}.`, 409);
    }
    throw error;
  }
}

export async function totals(paymentId: string): Promise<Totals> {
  const resolved = await readResolvedRefundCreditNoteCoverage(paymentId);
  if (resolved.unreadableOperationIds.length) throw new XeroSyncNowError("Refund-note coverage could not be read. Resolve the Xero operation before retrying.", 409);
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { refundedAmountCents: true } });
  return { refundedAmountCents: payment.refundedAmountCents, coverageCents: await sumRefundCreditNoteCoverageCents(paymentId, resolved) };
}

export async function otherTotals(paymentIds: readonly string[]): Promise<Map<string, OtherTotals>> {
  const rows = await prisma.payment.findMany({ where: { id: { in: [...paymentIds] } }, select: { id: true, refundedAmountCents: true } });
  return new Map(await Promise.all(rows.map(async (row): Promise<[string, OtherTotals]> => {
    const resolved = await readResolvedRefundCreditNoteCoverage(row.id);
    const coverageCents = resolved.unreadableOperationIds.length ? null : await sumRefundCreditNoteCoverageCents(row.id, resolved);
    return [row.id, { refundedAmountCents: row.refundedAmountCents, coverageCents }];
  })));
}

/**
 * The payments a retirement (or its undo, #5678) can change, read before it writes, by the reading's own rules: those its refund-note
 * links or a pointer name (`refundPaymentsOfReading`), those whose bank-transfer allocations it turns off, and those
 * whose mirror is already cancelled (the recount's `findPaymentIdsWithCancelledRefundNoteMirror`).
 */
export async function paymentIdsTheReadingReaches(creditNoteId: string, links: readonly XeroObjectLinkInput[]): Promise<string[]> {
  const [refunded, allocations, mirrors] = await Promise.all([
    refundPaymentsOfReading(creditNoteId, links),
    bankTransferPaymentsOfNoteAllocations(creditNoteId),
    findPaymentIdsWithCancelledRefundNoteMirror(creditNoteId),
  ]);
  const ids = [...refunded.map((row) => row.id), ...allocations.flatMap((allocation) => (allocation.paymentId ? [allocation.paymentId] : [])), ...mirrors];
  return [...new Set(ids)].sort();
}

/** Each other payment the retirement reached whose figures moved, or whose figures before it no reading named. */
export function changedOtherPayments(before: ReadonlyMap<string, OtherTotals>, after: ReadonlyMap<string, OtherTotals>): OtherPayment[] {
  // Over `after`'s own entries, so every payment here has figures after; only `before` can lack them.
  return [...after.entries()].sort(([a], [b]) => compareOrdinal(a, b)).flatMap(([paymentId, now]) => {
    const was = before.get(paymentId) ?? null;
    const moved = !was || was.refundedAmountCents !== now.refundedAmountCents || was.coverageCents !== now.coverageCents;
    return moved ? [{ paymentId, before: was, after: now }] : [];
  });
}

const linkKey = (link: { localModel: string; localId: string; role: string }) => `${link.localModel}:${link.localId}:${link.role}`;

/**
 * The note's links as a DELETED reading writes them, by the void's own rule (`creditNoteReadingLinks`, account-credit
 * rows left out): each keeps its own stored figures (the operator's link's for a row not yet stored) and carries the
 * retirement's record, so no reader takes it for a void Xero recorded (#4162's follow-up, `INV-PAY-172`). The
 * operator's own link is written even when a retry finds it already inactive.
 */
async function deletedReadingLinks(input: { creditNoteId: string; paymentId: string; role: RefundNoteLinkRole; number: string | null; ownMetadata: unknown; retired: RetiredNotFoundInXero }) {
  const stored = new Map((await storedRefundNoteLinks(input.creditNoteId, prisma)).map((row) => [linkKey(row), row.metadata]));
  const snapshotFor = (link: { localModel: string; localId: string; role: string }) => ({
    ...deletedSnapshot(stored.get(linkKey(link)) ?? input.ownMetadata), [RETIRED_NOT_FOUND_IN_XERO_KEY]: input.retired,
  });
  const own = { localModel: "Payment", localId: input.paymentId, xeroObjectType: "CREDIT_NOTE", role: input.role };
  const links = await creditNoteReadingLinks({
    creditNoteId: input.creditNoteId, creditNoteNumber: input.number, snapshotFor, readAccountCreditPaymentIds: async () => [], withoutAccountCredit: true,
  });
  const ownLink: XeroObjectLinkInput = {
    localModel: "Payment", localId: input.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, xeroObjectNumber: input.number,
    role: input.role, active: false, mergeMetadata: true, metadata: snapshotFor(own),
  };
  return [ownLink, ...links.filter((link) => linkKey(link) !== linkKey(own))];
}

/**
 * #5678: Finish recount writes the retirement's marker again, so it must not write one an officer undid meanwhile. Asked
 * before each link, under the retiring payment's row, which an undo of that payment's link holds: that link must still
 * stand as THIS retirement left it, and the link about to be written must not be one an undo stopped part way brought
 * back. A first retirement (`earlier` false) finds no marker on its own link yet.
 */
function stillThisRetirement(own: { creditNoteId: string; paymentId: string; role: RefundNoteLinkRole }, retired: RetiredNotFoundInXero, earlier: boolean): NoteLinkWriteGuard {
  const isOwn = (link: { localModel: string; localId: string; role: string }) => link.localModel === "Payment" && link.localId === own.paymentId && link.role === own.role;
  return {
    paymentId: own.paymentId,
    async check(tx, link) {
      if (isOwn(link) && !earlier) return;
      const rows = await storedRefundNoteLinks(own.creditNoteId, tx);
      const ownRow = rows.find(isOwn) ?? null;
      if (!ownRow || !isStandingRetirement(ownRow)) throw new XeroSyncNowError(retirementNotStandingMessage(ownRow), 409);
      if (readRetiredNotFoundInXero(ownRow.metadata)?.retiredAt !== retired.retiredAt) throw new XeroSyncNowError(retiredByAnotherOfficerMessage(ownRow.xeroObjectNumber), 409);
      const row = rows.find((candidate) => linkKey(candidate) === linkKey(link));
      const undone = row && !isStandingRetirement(row) ? readRetirementUndone(row.metadata) : null;
      if (undone && undone.retiredAt === retired.retiredAt) {
        throw new XeroSyncNowError("An officer has started to undo this retirement, and part of it is already undone. Use Undo retirement to finish it, or refresh the page.", 409);
      }
    },
  };
}

/**
 * The closing write once the recount finished: every row THIS retirement marked, flagged recounted, so no sync offers
 * to finish it. Each is guarded by the marker still there (#5678): an officer who undid the retirement after its
 * recount committed keeps their undo, and a row retired again since keeps its own recount owed. One statement for each
 * link, so it never holds one while it waits for another: an undo takes them in an order of its own (`INV-LOCK-002`).
 */
async function markRecounted(creditNoteId: string, retired: RetiredNotFoundInXero) {
  for (const link of await storedRefundNoteLinks(creditNoteId, prisma)) {
    if (readRetiredNotFoundInXero(link.metadata)?.retiredAt !== retired.retiredAt) continue;
    await prisma.$executeRaw`
      UPDATE "XeroObjectLink"
      SET "metadata" = jsonb_set("metadata", ARRAY[${RETIRED_NOT_FOUND_IN_XERO_KEY}, 'recounted']::text[], 'true'::jsonb)
      WHERE "id" = ${link.id}
        AND "metadata" -> ${RETIRED_NOT_FOUND_IN_XERO_KEY}::text ->> 'recounted' = 'false'
        AND "metadata" -> ${RETIRED_NOT_FOUND_IN_XERO_KEY}::text ->> 'retiredAt' IS NOT DISTINCT FROM ${retired.retiredAt}::text`;
  }
}

/** Explicit operator retirement; never called by an automatic sync or a report. */
export async function retireRefundNoteXeroCannotFind(input: {
  bookingId: string; paymentId: string; creditNoteId: string; role: RefundNoteLinkRole;
  confirmedTenantId: string; actorId: string;
}) {
  const audit: RetirementAudit = {
    number: null, countedCents: null, organisationName: null, tenantId: input.confirmedTenantId, firstRetiredTenantId: null, before: null, after: null, otherPayments: [],
  };
  try {
    await requireConnection();
    await assertTenant(input.confirmedTenantId);
    const payment = await prisma.payment.findFirst({ where: { id: input.paymentId, bookingId: input.bookingId }, select: { id: true } });
    if (!payment) throw new XeroSyncNowError("Payment not found on this booking.", 404);
    const link = await prisma.xeroObjectLink.findFirst({ where: {
      localModel: "Payment", localId: input.paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, role: input.role,
    } });
    if (!link) throw new XeroSyncNowError("Refund-note link not found.", 404);
    audit.number = link.xeroObjectNumber;
    audit.countedCents = getRefundContributionCentsFromCreditNoteMetadata(link.metadata);
    // A retry after a committed retirement may still owe its recount: under the tenant it was retired under, or
    // (Finish recount after a reconnect) under another one, which the live read below must also find without the
    // note. Every other inactive link is refused.
    const earlier = readRetiredNotFoundInXero(link.metadata);
    const finishesUnderAnotherTenant = earlier !== null && !earlier.recounted && earlier.tenantId !== input.confirmedTenantId;
    if (!link.active && earlier?.tenantId !== input.confirmedTenantId && !finishesUnderAnotherTenant) {
      throw new XeroSyncNowError("This refund-note link is already inactive.", 409);
    }
    audit.firstRetiredTenantId = finishesUnderAnotherTenant ? earlier.tenantId : null;
    const organisation = await missingRefundNoteOrganisation();
    audit.organisationName = organisation.organisationName;
    if (organisation.tenantId !== input.confirmedTenantId) throw new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409);
    const reader = createXeroCreditNoteReader({ expectedTenantId: input.confirmedTenantId, workflow: RETIRE_READ_WORKFLOW });
    // Null means Xero does not hold the note.
    if (await readPinnedToTenant(() => reader(input.creditNoteId), RETIRE_READ_FOR)) {
      throw new XeroSyncNowError(isStandingRetirement(link)
        ? "Xero has this note, which was retired here. Use Undo retirement to count it again."
        : "Xero has this note; use Sync from Xero now.", 409);
    }
    await assertTenant(input.confirmedTenantId);
    // Recorded as a DELETED reading through the inbound sync's own path (`INV-PAY-172`), so the recount is a void's:
    // the note's links through `writeCreditNoteLinks` (a modification note's under the Payment rows it is counted on,
    // #5251; the payment's own role through the funnel's explicit-void path), then `recountAfterCreditNoteReading`.
    const retired: RetiredNotFoundInXero = earlier ?? { tenantId: input.confirmedTenantId, organisationName: organisation.organisationName, actorId: input.actorId, recounted: false, retiredAt: new Date().toISOString() };
    const ownMetadata = link.metadata;
    const priorSnapshots = await readStoredCreditNoteSnapshots(input.creditNoteId);
    const links = await deletedReadingLinks({ ...input, number: link.xeroObjectNumber, ownMetadata, retired: { ...retired, recounted: false } });
    audit.before = await totals(input.paymentId);
    const othersBefore = await otherTotals((await paymentIdsTheReadingReaches(input.creditNoteId, links)).filter((id) => id !== input.paymentId));
    const statusFloorAlerts: BankTransferFloorAlert[] = [];
    // #3911: a payment the status write left with no proof of capture, for the recount below to decide.
    const statusUnprovenPaymentIds: string[] = [];
    const guard = stillThisRetirement(input, retired, earlier !== null);
    await writeCreditNoteLinks(input.creditNoteId, links, statusFloorAlerts, statusUnprovenPaymentIds, guard);
    // The sync's second pass: a payment whose pointer was set to the note after the links were listed gets its own
    // marked link too, through the same rule.
    const refundPayments = await refundPaymentsOfReading(input.creditNoteId, links);
    const lateLinks = refundLinksForUncoveredPayments(links, refundPayments, (paymentId) => ({
      localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: input.creditNoteId, xeroObjectNumber: link.xeroObjectNumber,
      role: "REFUND_CREDIT_NOTE", mergeMetadata: true, metadata: { ...deletedSnapshot(ownMetadata), [RETIRED_NOT_FOUND_IN_XERO_KEY]: { ...retired, recounted: false } },
    }));
    if (lateLinks.length > 0) await writeCreditNoteLinks(input.creditNoteId, lateLinks, statusFloorAlerts, statusUnprovenPaymentIds, guard);
    const { refundedPaymentRepair, recountedPaymentIds } = await recountAfterCreditNoteReading({
      creditNoteId: input.creditNoteId,
      creditNote: { status: CreditNote.StatusEnum.DELETED, creditNoteNumber: link.xeroObjectNumber ?? undefined },
      readingMetadata: deletedSnapshot(ownMetadata),
      priorSnapshots,
      isModificationNote: links.some((written) => written.role === MODIFICATION_CREDIT_NOTE_ROLE),
      // A note Xero does not hold lists no allocation, as a voided reading lists none.
      allocationTargets: [],
      allocationLinks: [],
      // The void's own rule: the payments its refund-note links name, and any still pointing at it.
      linkedPaymentIds: refundPayments.map((row) => row.id),
      statusFloorAlerts, statusUnprovenPaymentIds,
    });
    if (refundedPaymentRepair.unsettledPaymentIds?.length) throw new XeroSyncNowError("The link is retired, but its refunded total could not be recounted. Retry Retire to finish.", 409);
    await markRecounted(input.creditNoteId, retired);
    audit.after = await totals(input.paymentId);
    const othersAfter = await otherTotals([...new Set([...othersBefore.keys(), ...recountedPaymentIds])].filter((id) => id !== input.paymentId));
    audit.otherPayments = changedOtherPayments(othersBefore, othersAfter);
    return { ...audit, message: "Refund-note link retired. The refunded total and note coverage have been recounted." };
  } catch (error) {
    throw new RefundNoteRetirementError(error, audit);
  }
}
