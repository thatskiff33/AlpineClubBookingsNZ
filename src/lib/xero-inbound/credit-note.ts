import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { bookingOwner } from "@/lib/booking-owner";
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { creditNoteMirrorEvidenceFrom, mirrorCreditNoteOutsideSpend } from "@/lib/xero-credit-note-mirror";
import { creditNoteSpendEvidenceMetadata, withCreditNoteSpendEvidence } from "@/lib/xero-credit-note-spend-evidence";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { invoicePaymentLinkMetadataFromXero } from "@/lib/xero-payment-link-metadata";
import { type XeroObjectLinkInput, upsertXeroObjectLink } from "@/lib/xero-sync";
import { buildCreditNoteAllocationTargets, buildSyntheticAllocationLinkId, buildXeroPaymentDisplayNumber, getCreditNoteAmountCents } from "./amounts";
import { creditNoteAllocationSnapshotStamp, readStoredCreditNoteSnapshots } from "./retire-unlisted-credit-note-allocations";
import { recountAfterCreditNoteReading } from "./credit-note-reading-recount";
import { dedupeXeroObjectLinks, getDerivedInboundAllocationRole, isDeletedXeroPaymentStatus } from "./object-links";
import { creditNotePaymentsForAbsence, retireDeletedPaymentLinksAbsentFromPayload } from "./deleted-payment-links";
import { writeXeroInboundAuditLogs } from "./audit";
import type { AccountCreditAllocationRepairResult, AccountCreditAllocationTarget, XeroAuditLocalLink } from "./types";
import { repairAccountCreditAllocationBusinessState, resolveAccountCreditPaymentsFromMemberCredits, resolveAppliedCreditPaymentsFromLocalProvenance } from "./credit-note-repairs";
import { writeCreditNoteLinks } from "./modification-note-status-write";
import { creditNoteReadingLinks, refundLinksForUncoveredPayments, refundPaymentsOfReading } from "./credit-note-reading-links";
import { allocationsPutBackInXero } from "./cancelled-booking-credit";
import type { BankTransferFloorAlert } from "./credit-note-bank-transfer-floor";
import { accountCreditNoteHeld, accountCreditNoteRaisedFor, stampCancellationCreditXeroNote } from "@/lib/xero-account-credit-note-stamp";
import { accountCreditNoteReadingIsCurrent } from "@/lib/xero-account-credit-note-reading";
import type { Prisma } from "@prisma/client";
import { adoptExistingRefundNote } from "@/lib/xero-existing-refund-note";
import { isAccountCreditNoteLinkOf, isIncludedRefundCreditNoteStatus, isRefundNoteLinkOf, withoutVoidedRefundNoteLinks, xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";

/** #4291: the audit source naming a recount reached only through a voided mirror. */
const VOIDED_MIRROR_RECOUNT_AUDIT_SOURCE = "xero-inbound-credit-note-voided-mirror-recount";

export class XeroCreditNoteNotFoundError extends Error {
  /** Xero's 404, kept so an inbound event's failure still records it as `lastErrorCode` (`xeroRefusedOperation`). */
  readonly statusCode?: number;
  constructor(readonly creditNoteId: string, cause?: unknown) {
    super(`Xero credit note ${creditNoteId} was not found`, { cause });
    this.name = "XeroCreditNoteNotFoundError";
    if (cause !== undefined) this.statusCode = 404;
  }
}

/** The note as Xero holds it now; an empty answer or a 404 is `XeroCreditNoteNotFoundError` (#5233). */
async function readXeroCreditNote(creditNoteId: string) {
  const askedAt = new Date();
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(
    () => xero.accountingApi.getCreditNote(tenantId, creditNoteId),
    {
      operation: "getCreditNote",
      resourceType: "CREDIT_NOTE",
      workflow: "reconcileXeroCreditNote",
      context: `reconcileXeroCreditNote(${creditNoteId})`,
    }
  ).catch((error: unknown) => {
    if (getXeroErrorStatusCode(error) === 404) throw new XeroCreditNoteNotFoundError(creditNoteId, error);
    throw error;
  });
  const creditNote = response.body.creditNotes?.[0];
  if (!creditNote?.creditNoteID) throw new XeroCreditNoteNotFoundError(creditNoteId);
  return { xero, tenantId, creditNote: creditNote as typeof creditNote & { creditNoteID: string }, askedAt };
}

/** The applied-credit repair of what the reading allocates; `readingMetadata` is refused when the account-credit row has moved past it (#4347). */
async function repairAllocationsOfReading({ creditNoteId, noteIsMatched, allocationTargets, readingMetadata, askedAt }: { creditNoteId: string; noteIsMatched: boolean; allocationTargets: AccountCreditAllocationTarget[]; readingMetadata: unknown; askedAt: Date }): Promise<AccountCreditAllocationRepairResult> {
  if (noteIsMatched) return repairAccountCreditAllocationBusinessState(creditNoteId, allocationTargets, readingMetadata, { askedAt });
  // ALP-1408: a cancelled booking's allocation, ended and then put back in Xero, is found by its ended link.
  const putBack = await allocationsPutBackInXero(creditNoteId, allocationTargets);
  if (putBack.length > 0) return repairAccountCreditAllocationBusinessState(creditNoteId, putBack, readingMetadata, { cancelledBookingsOnly: true, askedAt });
  return { matchedPayments: 0, createdAppliedCredits: 0, updatedAppliedCredits: 0, updatedAppliedPayments: 0, skippedAllocations: 0 };
}

export async function reconcileXeroCreditNote(creditNoteId: string) {
  const { xero, tenantId, creditNote, askedAt } = await readXeroCreditNote(creditNoteId);

  // #5233: the one rule shared with the operator's retirement of a note Xero cannot find.
  // #4288: each stamped with its UpdatedDateUTC; F4 (#1354): merged over the outbound inputs.
  let canonicalAccountCreditPayments: Awaited<ReturnType<typeof resolveAccountCreditPaymentsFromMemberCredits>> = [];
  const creditNoteLinks = await creditNoteReadingLinks({
    creditNoteId: creditNote.creditNoteID, includeRetirements: !isIncludedRefundCreditNoteStatus(creditNote.status),
    creditNoteNumber: creditNote.creditNoteNumber ?? null,
    snapshotFor: () => xeroCreditNoteSnapshotMetadata(creditNote),
    readAccountCreditPaymentIds: async () => {
      canonicalAccountCreditPayments = await resolveAccountCreditPaymentsFromMemberCredits(creditNote.creditNoteID);
      return canonicalAccountCreditPayments.map((payment) => payment.id);
    },
  });
  // #1925: applied-credit notes without CANCELLATION_REFUND provenance (e.g. an
  // admin-adjustment-minted remainder note) resolve to no account-credit payment
  // above. Fall back to unambiguous LOCAL provenance (precise slices + active
  // allocation links) so their deletion/allocation changes are repaired too. The
  // fallback fails closed (returns []) on any ambiguity, preserving the existing
  // skip-with-no-write behaviour. Notes WITH CANCELLATION_REFUND provenance keep
  // the existing resolver unchanged — the fallback only runs when it is empty.
  // #4712: these are payments on the bookings the credit was SPENT on, not ones
  // the note was raised for, so they only open the applied-credit repair below:
  // no ACCOUNT_CREDIT_NOTE link (it would block the booking's own cancellation
  // note), no refund recount and no stamp. The slices and their ALLOCATION
  // links already record the applied credit.
  const appliedCreditPayments =
    canonicalAccountCreditPayments.length > 0
      ? []
      : await resolveAppliedCreditPaymentsFromLocalProvenance(
          creditNote.creditNoteID
        );
  // #4447: snapshots as stored, before this event's writes replace a modification
  // note's. The retire below refuses a reading one of these already beat.
  const priorCreditNoteSnapshots = await readStoredCreditNoteSnapshots(creditNote.creditNoteID!);

  // #4220: what Xero sent about the note's spend, kept with its links for the early warning.
  // Advisory only: a failure leaves the previous reading (or none) and never fails the event.
  const spendEvidence = await creditNoteSpendEvidenceMetadata(creditNote, prisma).catch((err: unknown) => {
    logger.warn({ err, creditNoteId: creditNote.creditNoteID }, "Could not refresh a credit note's spend reading; its links keep the previous one until the note's next event");
    return {};
  });
  // #5251: a modification note's own status goes in under the Payment rows it is counted on, their totals decided again (#3911: unproven ones recounted).
  const statusFloorAlerts: BankTransferFloorAlert[] = [], statusUnprovenPaymentIds: string[] = [];
  await writeCreditNoteLinks(creditNote.creditNoteID!, creditNoteLinks.map((link) => withCreditNoteSpendEvidence(link, spendEvidence)), statusFloorAlerts, statusUnprovenPaymentIds);
  // #4347: whether the note's account-credit rows, as the writes above left
  // them, still take this reading. One they refused (a stored void, a newer
  // snapshot) neither stamps a member's credit nor mirrors outside spend.
  const readingMetadata = xeroCreditNoteSnapshotMetadata(creditNote);
  const readingIsCurrentOn = (db: Prisma.TransactionClient | typeof prisma) => accountCreditNoteReadingIsCurrent(creditNote.creditNoteID!, readingMetadata, db);

  const linkedAccountCreditPaymentIds = creditNoteLinks
    .filter((link) => isAccountCreditNoteLinkOf(link))
    .map((link) => link.localId);
  const paymentCandidates = await refundPaymentsOfReading(creditNote.creditNoteID, creditNoteLinks);
  const accountCreditPayments =
    linkedAccountCreditPaymentIds.length > 0
      ? await prisma.payment.findMany({
          where: {
            id: {
              in: linkedAccountCreditPaymentIds,
            },
          },
          // #4705: the stamp's pass ends at its first stamp, so it reads them in a fixed order.
          orderBy: { id: "asc" },
          select: {
            id: true,
            bookingId: true,
            booking: {
              select: {
                memberId: true,
              },
            },
          },
        })
      : [];

  const canApplyCanonicalRefundLink = paymentCandidates.length === 1;
  let updatedPayments = 0;
  for (const payment of paymentCandidates) {
    // #3880 F1: a per-refund note never becomes the payment's canonical one;
    // #4046: nor does a voided one, which the link loops just deactivated.
    if (
      !payment.xeroRefundCreditNoteId &&
      isIncludedRefundCreditNoteStatus(creditNote.status) &&
      canApplyCanonicalRefundLink &&
      (await adoptExistingRefundNote({ paymentId: payment.id, creditNoteId: creditNote.creditNoteID }, null)) === "adopted"
    ) {
      updatedPayments += 1;
    }
  }

  const creditNoteAmountCents = getCreditNoteAmountCents(creditNote);
  let updatedCredits = 0;
  // #4705: the note stamps the one credit it was raised for, through the
  // outbox's own stamp (`INV-INT-036`), and only while no lot or slice records
  // it - which also covers every note a resolver reached: a cancellation
  // credit holds it, or (#1925's local provenance) a slice does. Only a payment
  // whose own outbox row raised the note as an account-credit note is stamped
  // (PR #4711 review): an ACCOUNT_CREDIT_NOTE link alone can be one local
  // provenance wrote on a booking the credit was APPLIED to before #4712. The
  // credit that row named is stamped by id, else one equal credit, oldest
  // first; the first stamp ends the pass.
  const raisedFor =
    creditNoteAmountCents !== null && accountCreditPayments.length > 0 && (await readingIsCurrentOn(prisma)) && !(await accountCreditNoteHeld(creditNote.creditNoteID))
      ? await accountCreditNoteRaisedFor({ creditNoteId: creditNote.creditNoteID, paymentIds: accountCreditPayments.map((payment) => payment.id) })
      : null;
  if (raisedFor && creditNoteAmountCents !== null) {
    for (const payment of accountCreditPayments) {
      if (!raisedFor.paymentIds.includes(payment.id)) continue;

      // #3369: this stamps the note onto a MEMBER CREDIT row, and an
      // organisation-owned booking has none — credit belongs to a person's
      // account. Nothing to backfill.
      const creditOwnerMemberId = bookingOwner(payment.booking).memberId;
      if (!creditOwnerMemberId) continue;

      const stampedCreditId = await stampCancellationCreditXeroNote({
        memberId: creditOwnerMemberId,
        bookingId: payment.bookingId,
        refundAmountCents: creditNoteAmountCents,
        creditNoteId: creditNote.creditNoteID,
        ...(raisedFor.memberCreditId ? { memberCreditId: raisedFor.memberCreditId } : {}),
      });
      if (stampedCreditId) {
        updatedCredits += 1;
        break;
      }
    }
  }
  const allocationTargets = buildCreditNoteAllocationTargets(creditNote);
  const resolvedCreditNoteLinks = dedupeXeroObjectLinks([
    ...creditNoteLinks,
    // #5233: the second pass the retirement shares (`refundLinksForUncoveredPayments`).
    ...refundLinksForUncoveredPayments(creditNoteLinks, paymentCandidates, (paymentId) => ({
      localModel: "Payment",
      localId: paymentId,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: creditNote.creditNoteID!,
      xeroObjectNumber: creditNote.creditNoteNumber ?? null,
      role: "REFUND_CREDIT_NOTE",
      metadata: xeroCreditNoteSnapshotMetadata(creditNote),
      // F4 (#1354): merge over the outbound {amountCents, watermarkCents}
      // instead of destroying the per-delta covering inputs.
      mergeMetadata: true,
    })),
  ]);

  await writeCreditNoteLinks(creditNote.creditNoteID!, resolvedCreditNoteLinks, statusFloorAlerts, statusUnprovenPaymentIds);

  // #4288: a LIVE reading's allocations and refund payments are as old as its
  // status, so neither is written for a payment whose refund-note row (either
  // role) is VOIDED/DELETED when it is written - read fresh at that point, never
  // a verdict kept from the link write - and a void that won is never given
  // them. Under a newer live snapshot they are written as before #4288: no
  // writer of money reads a payment's CREDIT_NOTE_ALLOCATION links (the
  // refunded-total recount and the kept settle leave them out,
  // `CLEARING_ALLOCATION_LINK_WHERE`, #4786); the read-only hold under-clear
  // audit counts its refund note's, the newest per note and invoice
  // (`distinctClearingAllocations`); and a REFUND_PAYMENT reader asks only
  // whether one names the note. An older amount on an invoice this reading
  // still lists can so stay active beside the newer one. An invoice it no
  // longer lists is turned off in this same pass (#4447).
  const withoutVoidedRefundNoteRows = async (links: XeroObjectLinkInput[]) =>
    isIncludedRefundCreditNoteStatus(creditNote.status) ? withoutVoidedRefundNoteLinks(creditNote.creditNoteID!, links, prisma) : links;
  const allocationSourceLinks = await withoutVoidedRefundNoteRows(resolvedCreditNoteLinks);

  const allocationStamp = creditNoteAllocationSnapshotStamp(creditNote);
  const allocationLinks = dedupeXeroObjectLinks(
    allocationTargets.flatMap(({ invoiceId, amountCents }) => {
      return allocationSourceLinks.map(
        (link) =>
          ({
            localModel: link.localModel,
            localId: link.localId,
            xeroObjectType: "ALLOCATION",
            xeroObjectId: buildSyntheticAllocationLinkId(
              creditNote.creditNoteID!,
              invoiceId,
              amountCents
            ),
            xeroObjectUrl: buildXeroInvoiceUrl(invoiceId),
            role: getDerivedInboundAllocationRole(link.role),
            metadata: {
              creditNoteId: creditNote.creditNoteID,
              invoiceId,
              amountCents,
              ...allocationStamp,
            },
          }) satisfies XeroObjectLinkInput
      );
    })
  );

  // #4447: a newer stamp already on the row wins, so an older reading cannot
  // turn a removed allocation back on by listing its invoice again.
  // #4449 (`INV-PAY-126`): a modification note's write decides its bank-transfer payment's refunded total under the Payment row.
  const isModificationNote = resolvedCreditNoteLinks.some((link) => link.role === "MODIFICATION_CREDIT_NOTE");
  const { refundedPaymentRepair, voidedMirrorPaymentIds } = await recountAfterCreditNoteReading({
    creditNoteId: creditNote.creditNoteID!,
    creditNote: {
      status: creditNote.status ?? undefined,
      total: creditNote.total ?? undefined,
      appliedAmount: creditNote.appliedAmount ?? undefined,
      remainingCredit: creditNote.remainingCredit ?? undefined,
      creditNoteNumber: creditNote.creditNoteNumber ?? undefined, // #4230: named in the bank-transfer floor's alert
    },
    readingMetadata,
    priorSnapshots: priorCreditNoteSnapshots,
    isModificationNote,
    allocationTargets,
    allocationLinks,
    linkedPaymentIds: [...paymentCandidates, ...accountCreditPayments].map((payment) => payment.id),
    statusFloorAlerts, statusUnprovenPaymentIds,
  });
  const matchedPaymentIds = new Set(paymentCandidates.map((payment) => payment.id));
  // Audit-only entries naming the payments only the voided-mirror lookup found,
  // so their recount is attributed; never handed to a link write.
  const voidedMirrorAuditLinks: XeroAuditLocalLink[] = voidedMirrorPaymentIds
    .filter((paymentId) => !matchedPaymentIds.has(paymentId))
    .map((paymentId) => ({
      localModel: "Payment",
      localId: paymentId,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: creditNote.creditNoteID!,
      xeroObjectNumber: creditNote.creditNoteNumber ?? null,
      role: "REFUND_CREDIT_NOTE",
    }));

  const accountCreditAllocationRepair = await repairAllocationsOfReading({
    creditNoteId: creditNote.creditNoteID, allocationTargets, readingMetadata, askedAt,
    noteIsMatched: accountCreditPayments.length > 0 || appliedCreditPayments.length > 0,
  });

  // #4288: read again here, after the recount, for the same reason.
  const refundPaymentSourceLinks = await withoutVoidedRefundNoteRows(resolvedCreditNoteLinks);
  const refundPaymentLinks = dedupeXeroObjectLinks(
    (creditNote.payments ?? []).flatMap((payment) => {
      if (!payment.paymentID) {
        return [];
      }

      return refundPaymentSourceLinks
        .filter((link) => isRefundNoteLinkOf(link))
        .map(
          (link) =>
            ({
              localModel: link.localModel,
              localId: link.localId,
              xeroObjectType: "PAYMENT",
              xeroObjectId: payment.paymentID!,
              xeroObjectNumber: buildXeroPaymentDisplayNumber(payment),
              role: "REFUND_PAYMENT",
              active: !isDeletedXeroPaymentStatus(payment.status), // #4531: never re-adopted
              // #5749: cents, the shape the inbound payment sync stores on the same link.
              metadata: invoicePaymentLinkMetadataFromXero(payment, { invoiceId: null, creditNoteId: creditNote.creditNoteID }),
            }) satisfies XeroObjectLinkInput
        );
    })
  );

  for (const link of refundPaymentLinks) {
    await upsertXeroObjectLink(link);
  }
  // #4531: a refund payment deleted in Xero leaves the note's payload; retired once Xero confirms it.
  const deletedPaymentLinks = await retireDeletedPaymentLinksAbsentFromPayload({
    session: { xero, tenantId },
    document: { kind: "CREDIT_NOTE", id: creditNote.creditNoteID },
    payments: creditNotePaymentsForAbsence(creditNote),
    localScope: resolvedCreditNoteLinks.filter((link) => isRefundNoteLinkOf(link)),
  });

  // #4712: audit-only entries naming the payments reached only through local
  // provenance, so their applied-credit repair is attributed; never handed to
  // a link write.
  const appliedCreditAuditLinks: XeroAuditLocalLink[] = appliedCreditPayments.map((payment) => ({
    localModel: "Payment",
    localId: payment.id,
    xeroObjectType: "CREDIT_NOTE",
    xeroObjectId: creditNote.creditNoteID!,
    xeroObjectNumber: creditNote.creditNoteNumber ?? null,
    role: "APPLIED_CREDIT_ALLOCATION",
  }));
  const auditMetadata = {
    creditNoteId: creditNote.creditNoteID,
    creditNoteNumber: creditNote.creditNoteNumber ?? null,
    matchedPayments: paymentCandidates.length,
    matchedAccountCreditPayments: accountCreditPayments.length,
    matchedAppliedCreditPayments: appliedCreditPayments.length,
    updatedPayments,
    updatedCredits,
    updatedRefundedPayments: refundedPaymentRepair.updatedPayments,
    createdAppliedCredits: accountCreditAllocationRepair.createdAppliedCredits,
    updatedAppliedCredits: accountCreditAllocationRepair.updatedAppliedCredits,
    updatedAppliedPayments: accountCreditAllocationRepair.updatedAppliedPayments,
  };
  await writeXeroInboundAuditLogs({
    source: "xero-inbound-credit-note",
    links: [...resolvedCreditNoteLinks, ...allocationLinks, ...refundPaymentLinks, ...appliedCreditAuditLinks],
    metadata: auditMetadata,
  });
  // #4291: the payments recounted only through their voided mirror.
  await writeXeroInboundAuditLogs({
    source: VOIDED_MIRROR_RECOUNT_AUDIT_SOURCE,
    links: voidedMirrorAuditLinks,
    metadata: auditMetadata,
  });

  // #4270: LAST, after the links and repairs above, so a refund payment or booking invoice
  // the app made is already recorded when the mirror asks which spend is the app's own. It
  // reuses the note read above, writes only the credit ledger, and never fails the event:
  // the links are already written and a replay would only repeat them.
  let mirrorFailed = false;
  try {
    const mirrorEvidence = creditNoteMirrorEvidenceFrom(creditNote);
    // #4347: checked now, then again under the mirror's member-credit lock.
    if (mirrorEvidence && (await readingIsCurrentOn(prisma))) await mirrorCreditNoteOutsideSpend(mirrorEvidence, { readingIsCurrent: readingIsCurrentOn });
  } catch (err) {
    mirrorFailed = true;
    logger.error({ err, creditNoteId: creditNote.creditNoteID }, "Mirroring a credit note spent outside the app failed; the sweep will try again");
  }

  return {
    handled: true,
    kind: "CREDIT_NOTE",
    mirrorFailed,
    // #4095: a refunded total whose claim was lost twice was left unwritten; a
    // stored event fails on it after every write above, so it is retried.
    ...(refundedPaymentRepair.unsettledPaymentIds
      ? {
          recountLeftUnsettled: `The refunded total of payment(s) ${refundedPaymentRepair.unsettledPaymentIds.join(", ")} lost its claim twice to a concurrent writer while credit note ${creditNote.creditNoteID} was synced; the event is retried, and its retry recounts the payments it names and an edit note's own booking's payment wherever the stored links reach past it.`,
        }
      : {}),
    resourceId: creditNote.creditNoteID,
    creditNoteNumber: creditNote.creditNoteNumber ?? null,
    matchedPayments: paymentCandidates.length,
    matchedAccountCreditPayments: accountCreditPayments.length,
    matchedAppliedCreditPayments: appliedCreditPayments.length,
    updatedPayments,
    updatedCredits,
    matchedRefundedPayments: refundedPaymentRepair.matchedPayments,
    updatedRefundedPayments: refundedPaymentRepair.updatedPayments,
    matchedAllocatedPayments: accountCreditAllocationRepair.matchedPayments,
    createdAppliedCredits: accountCreditAllocationRepair.createdAppliedCredits,
    updatedAppliedCredits: accountCreditAllocationRepair.updatedAppliedCredits,
    updatedAppliedPayments: accountCreditAllocationRepair.updatedAppliedPayments,
    skippedAppliedCreditAllocations: accountCreditAllocationRepair.skippedAllocations,
    relatedLinksUpdated: resolvedCreditNoteLinks.length,
    allocationsUpdated: allocationLinks.length,
    refundPaymentsUpdated: refundPaymentLinks.length,
    deletedPaymentLinks,
  };
}
