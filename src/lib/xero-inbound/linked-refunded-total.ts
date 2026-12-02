/**
 * THE REFUNDED TOTAL A PAYMENT'S LINKS RECORD (#4449, `INV-PAY-126`): its
 * refund and account credit notes, the modification notes allocated to it or
 * to its invoice, and its refund requests' paid-back cash, read on the
 * caller's client. The one decision behind every writer of a payment's
 * refunded total from Xero: the inbound credit-note recount
 * (`repairRefundedPaymentBusinessState`, which adds the note being synced, for
 * any payment with a Xero invoice, #4444), and for a bank transfer the kept
 * settle (`decideInternetBankingReceiptFigure`) and the note sync's allocation
 * write (`writeCurrentCreditNoteAllocation`), the last two inside their own
 * locked transactions. #4370 (`INV-PAY-155`): what card refunds
 * Stripe failed later take off is subtracted here, so every writer keeps that
 * rule. It writes nothing and takes no lock; callers clamp and floor what it
 * returns, and the recount caps a card payment's at Stripe's refunds (#4444).
 * #5466: a note two payments reach counts once (`shared-note-owner.ts`).
 */
import { type PaymentSource, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { type CreditNoteAllocationCents, getJsonRecord, getRefundContributionCentsFromCreditNoteMetadata, sumAppliedCentsByCreditNote } from "./amounts";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { COUNTED_NOTE_ROLES, type CountedNoteRow } from "@/lib/xero-account-credit-note-reading";
import {
  countedNoteRowsCents,
  countsAllocatedAnywhere,
  countsByAllocation,
  countsDirectly,
  type NoteOwner,
  readEditNoteIdsOfBookings,
  readNoteAllocationLinks,
  readNoteOwners,
  spilledNoteCents,
  spillShareCents,
} from "./shared-note-owner";
import { asRecord, readString } from "@/lib/xero-json";
import { decideXeroRefundedColumns } from "./xero-refunded-columns";
import { invoiceCorrectionNoteIds, noCashModificationNoteIds } from "./account-credit-modification-notes";
import { readRefundRequestPaidBackCentsByPaymentId } from "./refund-request-paid-back";
import { readFailedCardRefundRecountCentsByPayment, readFailedCardRefundRecountCentsIn } from "./failed-card-refund-recount";
import { paymentsCountingInvoiceCorrections, type ReceiptRow } from "./invoice-correction-payments";
import { CLEARING_ALLOCATION_LINK_WHERE, distinctClearingAllocations, NOTE_ALLOCATION_ROLE } from "@/lib/xero-clearing-allocations";
import { bankTransferPaymentIdsOfInvoices, decisionInvoiceIdsOf } from "./bank-transfer-payment-of-invoice";

type Store = Prisma.TransactionClient;

/**
 * #5289 D: a payment's refunded total as its links record it (`cents`), and
 * how much of it no refund on this payment moved (`correctionCents`): never in
 * the payment's own refund detail, which the bank-transfer floor adds back
 * (`bankTransferFloorCents`) - invoice corrections, and (#5466 D2) the cents
 * of another booking's edit note that its anchor's cap or clamp left out and
 * this payment's invoice took. Every other part is either in that detail
 * already (a refund note's, an account-credit note's or a cash edit note's
 * hand-back, a refund request paid back) or comes off it (a card refund Stripe
 * failed later): `LINKED_TOTAL_PARTS` in
 * `bank-transfer-floor-corrections.realdb.test.ts` lists them.
 * `spillNoteIds` (#5466): the edit notes this payment anchors whose allocations
 * reach another payment's invoice, whose cents that payment counts when this
 * one cannot keep them, whatever this payment counts of them now (a note it
 * counts at $0 may have spilled before), so a recount of this payment
 * recounts those payments after it; absent when none.
 */
export type LinkedRefundedTotal = { cents: number; correctionCents: number; spillNoteIds?: string[] };

type DecidedPayment = { id: string; bookingId: string; refundedAmountCents: number; source: PaymentSource; xeroInvoiceId: string | null };

type DecideOptions = {
  excludeCreditNoteId?: string | null;
  transactionRowsOverride?: ReadonlyMap<string, readonly ReceiptRow[]>;
  /**
   * #5466: the rule before #5466 (`"before-5466"`), for the read-only report
   * alone: every payment counts each note its active rows name (the first
   * with an amount) and each edit note allocated to it, with no owner and no
   * spill. Every writer uses the default.
   */
  rule?: "shared-note-owner" | "before-5466";
};

/** A note its anchor counts that is also allocated off the anchor's invoice: at most that much can spill (#5466 D2). */
type Spillable = { creditNoteId: string; cents: number; correction: boolean; elsewhere: Array<{ invoiceId: string; cents: number }> };

type Decided = { cents: number; correctionCents: number; spillable: Spillable[]; followNoteIds: string[] };

/**
 * Each payment's refunded total as its links record it, before any clamp or
 * floor: its direct refund and account notes, each modification note applied
 * to it or (#3979, #4444) to its Xero invoice once (`distinctClearingAllocations`,
 * summed per note by `sumAppliedCentsByCreditNote`) that moved cash, or is an
 * invoice correction against a receipt still at the stored figure, and (#4215,
 * `INV-PAY-118`) its refund requests' paid-back cash, less (#4370,
 * `INV-PAY-155`) what card refunds Stripe failed later take off. The
 * subtraction is applied here, before every caller's clamp and floor, and it
 * can take the figure below 0. `excludeCreditNoteId` is the note a recount is
 * syncing, which it adds itself.
 *
 * #5466 (`INV-PAY-126`, `shared-note-owner.ts`): a note two payments reach
 * counts once. An edit's note of one booking counts only on that booking's
 * payment, by its own row or else wherever it is allocated (D1), and the
 * cents of it that payment's clamp or card cap leaves out count on the
 * payments whose invoices carry it (D2: the anchor's figure is decided here
 * too, through `decideXeroRefundedColumns`, with no spill into it).
 *
 * On the root client (the recount) the links - the payments' own rows, their
 * allocations, and every note's owner (#5466) - and the failed refunds are
 * read in one read-only snapshot (`readFailedCardRefundRecountCentsByPayment`);
 * on a caller's transaction, in that transaction, read until two readings
 * agree (`readFailedCardRefundRecountCentsIn`). An anchor's own figure for D2
 * is a second such reading.
 */
export async function decideLinkedRefundedTotalCents(
  store: Store,
  payments: ReadonlyArray<DecidedPayment>,
  options: DecideOptions = {},
): Promise<Map<string, LinkedRefundedTotal>> {
  const decided = await decideLinked(store, payments, options, true);
  return new Map(
    [...decided].map(([paymentId, { cents, correctionCents, followNoteIds }]) => [
      paymentId,
      followNoteIds.length === 0 ? { cents, correctionCents } : { cents, correctionCents, spillNoteIds: followNoteIds },
    ]),
  );
}

async function decideLinked(store: Store, payments: ReadonlyArray<DecidedPayment>, options: DecideOptions, withSpill: boolean): Promise<Map<string, Decided>> {
  const paymentIds = payments.map((payment) => payment.id);
  const excluded = options.excludeCreditNoteId ?? null;
  const shared = (options.rule ?? "shared-note-owner") === "shared-note-owner";
  // Every link the decision reads, one statement at a time on one client, in a fixed order so two
  // readings of the same rows compare equal (`readFailedCardRefundRecountCentsIn`). #5466: the owners
  // are read here too, in the same snapshot as the payments' own rows (review fix 4).
  const readLinks = async (db: Store) => {
    const directRows = await db.xeroObjectLink.findMany({
      // #5466: active or not, as `countedNoteRowsCents` reads a payment's rows for a note.
      where: { localModel: "Payment", localId: { in: paymentIds }, xeroObjectType: "CREDIT_NOTE", role: { in: [...COUNTED_NOTE_ROLES] } },
      select: { localId: true, xeroObjectId: true, role: true, active: true, metadata: true },
      orderBy: [{ localId: "asc" }, { xeroObjectId: "asc" }, { role: "asc" }],
    });
    // The note's own role only: a payment's role-less links mirror its refund and account notes (#4786).
    const paymentAllocationLinks = await db.xeroObjectLink.findMany({
      where: { localModel: "Payment", localId: { in: paymentIds }, xeroObjectType: "ALLOCATION", role: NOTE_ALLOCATION_ROLE, active: true },
      select: { localId: true, xeroObjectId: true, role: true, metadata: true, updatedAt: true },
      orderBy: { id: "asc" },
    });
    // #3979, #4444 (`INV-PAY-126`): any payment's modification notes are found by
    // its Xero invoice too, whatever its source - which notes belong to a payment
    // is one rule; only the floors differ by source. #5289 C: one invoice per
    // payment (`decisionInvoiceIdsOf`): its own, or the one its only link names
    // while none is stamped; a caller deciding with the settle's invoice passes it
    // as `xeroInvoiceId` (the keep). An older invoice it is still linked to is never added.
    const decisionInvoices = [...(await decisionInvoiceIdsOf(payments, db))].sort(([a], [b]) => a.localeCompare(b));
    const invoiceIds = [...new Set(decisionInvoices.map(([, invoiceId]) => invoiceId))];
    // #4786: by invoice, also a role-less link an older repair wrote on the note's anchor.
    const invoiceAllocationLinks =
      invoiceIds.length === 0
        ? []
        : await db.xeroObjectLink.findMany({
            where: {
              xeroObjectType: "ALLOCATION",
              active: true,
              AND: [CLEARING_ALLOCATION_LINK_WHERE, { OR: invoiceIds.map((invoiceId) => ({ metadata: { path: ["invoiceId"], equals: invoiceId } })) }],
            },
            select: { localId: true, xeroObjectId: true, role: true, metadata: true, updatedAt: true },
            orderBy: { id: "asc" },
          });
    if (!shared) return { directRows, paymentAllocationLinks, decisionInvoices, invoiceAllocationLinks, owners: [], anchoredAllocationLinks: [], invoicePayments: [] };
    // #5466: every note any of these links names, and the edit notes these payments' bookings anchor.
    const noteIdsOf = (links: ReadonlyArray<{ metadata: unknown }>) => links.flatMap((link) => readString(asRecord(link.metadata)?.creditNoteId) ?? []);
    const noteIds = [
      ...directRows.map((row) => row.xeroObjectId),
      ...noteIdsOf(paymentAllocationLinks),
      ...noteIdsOf(invoiceAllocationLinks),
      ...(await readEditNoteIdsOfBookings(payments.map((payment) => payment.bookingId), db)),
    ];
    const owners = [...(await readNoteOwners(noteIds, db))].map(([creditNoteId, owner]) => ({
      creditNoteId,
      anchorPaymentId: owner.anchorPaymentId ?? null,
      directPaymentIds: [...owner.directPaymentIds].sort(),
    }));
    // Each anchored note's allocations wherever they landed: its anchor counts them (D1) and its spill follows them (D2).
    const anchoredAllocationLinks = await readNoteAllocationLinks(owners.filter((owner) => owner.anchorPaymentId !== null).map((owner) => owner.creditNoteId), db);
    // The payment each of those invoices names, if any: a payment stamped with it, else the one bank transfer the settle
    // matches it to, kept only where that invoice is the transfer's own decision invoice (`decisionInvoiceIdsOf`), the
    // one its recount reads a spill on. An invoice that names no payment so (an older invoice, #5289 C) counts nowhere.
    const anchoredInvoiceIds = [...new Set(anchoredAllocationLinks.flatMap((link) => readString(asRecord(link.metadata)?.invoiceId) ?? []))].sort();
    const stamped = anchoredInvoiceIds.length === 0 ? [] : await db.payment.findMany({ where: { xeroInvoiceId: { in: anchoredInvoiceIds } }, select: { id: true, xeroInvoiceId: true }, orderBy: { id: "asc" } });
    const bankTransfers = await bankTransferPaymentIdsOfInvoices(anchoredInvoiceIds.filter((invoiceId) => !stamped.some((payment) => payment.xeroInvoiceId === invoiceId)), db);
    const transferIds = [...new Set(bankTransfers.values())].sort();
    const transfers = transferIds.length === 0 ? [] : await db.payment.findMany({ where: { id: { in: transferIds } }, select: { id: true, source: true, xeroInvoiceId: true }, orderBy: { id: "asc" } });
    const transferInvoices = await decisionInvoiceIdsOf(transfers, db);
    const invoicePayments = [
      ...stamped.flatMap((payment) => (payment.xeroInvoiceId ? [[payment.xeroInvoiceId, payment.id] as [string, string]] : [])),
      ...[...bankTransfers].filter(([invoiceId, paymentId]) => transferInvoices.get(paymentId) === invoiceId).sort(([a], [b]) => a.localeCompare(b)),
    ];
    return { directRows, paymentAllocationLinks, decisionInvoices, invoiceAllocationLinks, owners, anchoredAllocationLinks, invoicePayments };
  };
  // #4215: requests' paid-back cash, read AFTER the payment rows the caller holds.
  const [{ notesCounted: links, centsByPayment: failedCardRefundCentsByPaymentId }, refundRequestPaidBackCentsByPaymentId] = await Promise.all([
    store === (prisma as Store) ? readFailedCardRefundRecountCentsByPayment(payments, readLinks) : readFailedCardRefundRecountCentsIn(store, payments, readLinks),
    readRefundRequestPaidBackCentsByPaymentId(paymentIds, store),
  ]);
  const owners = new Map<string, NoteOwner>(
    links.owners.map((owner) => [owner.creditNoteId, { anchorPaymentId: owner.anchorPaymentId ?? undefined, directPaymentIds: new Set(owner.directPaymentIds) }]),
  );
  const invoiceOfPayment = new Map(links.decisionInvoices);
  const invoicePaymentIds = new Map(links.decisionInvoices.map(([paymentId, invoiceId]) => [invoiceId, paymentId] as const));
  /** #5466: the payment an anchored note's allocated invoice names, if any. */
  const paymentOfAnchoredInvoice = new Map(links.invoicePayments);

  // #4095 (L1), #4786: each payment's links read as what each note applied to
  // each invoice, once (`distinctClearingAllocations`): per note and invoice
  // the newest own-role link with a positive amount, else the newest
  // role-less one, so the same allocation linked to several local objects, a
  // role-less link beside the mirror's, or an older amount left active beside
  // a re-synced one never counts twice.
  type AllocationLink = (typeof links.paymentAllocationLinks)[number];
  const linksByPaymentId = new Map<string, AllocationLink[]>();
  for (const { paymentId, link } of [
    ...links.paymentAllocationLinks.map((link) => ({ paymentId: link.localId, link })),
    ...links.invoiceAllocationLinks.flatMap((link) => {
      const invoiceId = getJsonRecord(link.metadata)?.invoiceId;
      const paymentId = typeof invoiceId === "string" ? invoicePaymentIds.get(invoiceId) : undefined;
      return paymentId ? [{ paymentId, link }] : [];
    }),
  ]) {
    linksByPaymentId.set(paymentId, [...(linksByPaymentId.get(paymentId) ?? []), link]);
  }
  const existingModificationAllocations = [...linksByPaymentId].flatMap(([paymentId, paymentLinks]) =>
    distinctClearingAllocations(paymentLinks, { requireAmount: true }).map((allocation) => ({ ...allocation, paymentId })),
  );
  // #5466 D1: each anchored note's allocations, once per invoice: to its anchor's own invoice (the one it decides with,
  // `decisionInvoiceIdsOf`) or to another payment's. One to an invoice that names no other payment - an older invoice of
  // the anchor's own booking - counts nowhere, as before (#5289 C: one invoice per payment).
  const anchoredAllocations = distinctClearingAllocations(links.anchoredAllocationLinks, { requireAmount: true }).filter((allocation) => {
    const anchorPaymentId = owners.get(allocation.creditNoteId)?.anchorPaymentId;
    const named = paymentOfAnchoredInvoice.get(allocation.invoiceId);
    return named !== undefined && (named !== anchorPaymentId || invoiceOfPayment.get(named) === allocation.invoiceId);
  });
  const candidateNoteIds = [
    ...new Set([...existingModificationAllocations, ...anchoredAllocations].map((allocation) => allocation.creditNoteId).filter((id) => id !== excluded)),
  ];
  const validModificationCreditNoteIds = new Set<string>();
  const validCorrectionNoteIds = new Set<string>();

  if (candidateNoteIds.length > 0) {
    const modificationCreditNotes = await store.xeroObjectLink.findMany({
      where: {
        xeroObjectType: "CREDIT_NOTE",
        role: "MODIFICATION_CREDIT_NOTE",
        xeroObjectId: { in: candidateNoteIds },
        active: true,
      },
      select: { xeroObjectId: true, metadata: true },
    });

    // #3809 (review M2), #3954: a give-back or billed-offset note moved no cash.
    // #3979: nor did an invoice correction, but it is counted against a payment
    // whose bank receipt was recorded at the stored figure.
    const [noCashNoteIds, correctionNoteIds] = await Promise.all([
      noCashModificationNoteIds(candidateNoteIds, store),
      invoiceCorrectionNoteIds(candidateNoteIds, store),
    ]);
    for (const link of modificationCreditNotes) {
      if (!isIncludedRefundCreditNoteStatus(getJsonRecord(link.metadata)?.status)) continue;
      if (!noCashNoteIds.has(link.xeroObjectId)) {
        validModificationCreditNoteIds.add(link.xeroObjectId);
      } else if (correctionNoteIds.has(link.xeroObjectId)) {
        validCorrectionNoteIds.add(link.xeroObjectId);
      }
    }
  }
  const paymentsCountingCorrections =
    validCorrectionNoteIds.size > 0
      ? await paymentsCountingInvoiceCorrections(paymentIds, store, options.transactionRowsOverride)
      : new Set<string>();
  /** Whether an allocation of this note counts on this payment: it moved cash, or it is an invoice correction this payment's receipt still counts. */
  const allocationCounts = (creditNoteId: string, paymentId: string) =>
    validModificationCreditNoteIds.has(creditNoteId) || (validCorrectionNoteIds.has(creditNoteId) && paymentsCountingCorrections.has(paymentId));

  // #4370 (`INV-PAY-155`): the failed-later card refunds come off here, once, before any caller's clamp or floor.
  const linkedCents = new Map(
    paymentIds.map((paymentId) => [
      paymentId,
      (refundRequestPaidBackCentsByPaymentId.get(paymentId) ?? 0) - (failedCardRefundCentsByPaymentId.get(paymentId) ?? 0),
    ]),
  );
  const correctionCents = new Map<string, number>();
  const add = (paymentId: string, cents: number, correction = false) => {
    linkedCents.set(paymentId, (linkedCents.get(paymentId) ?? 0) + cents);
    if (correction) correctionCents.set(paymentId, (correctionCents.get(paymentId) ?? 0) + cents);
  };
  /** The cents each payment counts of each anchored note it anchors (D1), for its spill (D2). */
  const anchoredCounted = new Map<string, number>();

  // #5466 (`INV-PAY-126`): each payment's own rows for each note, refund row first, counted by the one test
  // (`countedNoteRowsCents`), and only where the note's owner allows (`countsDirectly`). Before #5466
  // (the report's old figure): every active row, the first with an amount.
  const rowsByPaymentNote = new Map<string, { paymentId: string; creditNoteId: string; rows: CountedNoteRow[] }>();
  for (const role of COUNTED_NOTE_ROLES) {
    for (const link of links.directRows) {
      if (link.role !== role || link.xeroObjectId === excluded || (!shared && !link.active)) continue;
      const key = `${link.localId}|${link.xeroObjectId}`;
      const entry = rowsByPaymentNote.get(key) ?? { paymentId: link.localId, creditNoteId: link.xeroObjectId, rows: [] };
      entry.rows.push({ active: link.active, metadata: link.metadata });
      rowsByPaymentNote.set(key, entry);
    }
  }
  const directRefundCentsByPaymentId = new Map<string, Map<string, number>>();
  for (const { paymentId, creditNoteId, rows } of rowsByPaymentNote.values()) {
    const cents = shared
      ? countedNoteRowsCents(rows)
      : (rows.map((row) => getRefundContributionCentsFromCreditNoteMetadata(row.metadata)).find((amount) => amount !== null) ?? null);
    if (cents === null || !countsDirectly(owners.get(creditNoteId), paymentId)) continue;
    directRefundCentsByPaymentId.set(paymentId, (directRefundCentsByPaymentId.get(paymentId) ?? new Map<string, number>()).set(creditNoteId, cents));
    add(paymentId, cents);
    if (owners.get(creditNoteId)?.anchorPaymentId === paymentId) anchoredCounted.set(`${paymentId}|${creditNoteId}`, cents);
  }

  // #4095 (L1): a note's applications to a payment's invoices (one each, read
  // above), summed per note by the rule the kept settle applies
  // (`sumAppliedCentsByCreditNote`).
  const modificationAllocationsByPaymentId = new Map<string, CreditNoteAllocationCents[]>();
  // #4444, #5466: a note this payment counts by its own rows is never added again by an allocation, and an
  // allocation counts where it lands only for a note no edit of one booking anchors and no row counts (`countsByAllocation`).
  for (const { creditNoteId, paymentId, amountCents } of existingModificationAllocations) {
    if (creditNoteId === excluded || directRefundCentsByPaymentId.get(paymentId)?.has(creditNoteId)) continue;
    if (!countsByAllocation(owners.get(creditNoteId)) || !allocationCounts(creditNoteId, paymentId)) continue;
    if (amountCents === null) continue; // `requireAmount` above leaves none
    modificationAllocationsByPaymentId.set(paymentId, [
      ...(modificationAllocationsByPaymentId.get(paymentId) ?? []),
      { creditNoteId, appliedCents: Math.round(amountCents) },
    ]);
  }
  // #5466 D1: an anchored note its anchor has no counting row for counts on the anchor at every allocation, wherever it landed.
  for (const [creditNoteId, owner] of owners) {
    const paymentId = owner.anchorPaymentId;
    if (creditNoteId === excluded || paymentId === undefined || !linkedCents.has(paymentId) || !countsAllocatedAnywhere(owner, paymentId)) continue;
    if (!allocationCounts(creditNoteId, paymentId)) continue;
    for (const { amountCents } of anchoredAllocations.filter((allocation) => allocation.creditNoteId === creditNoteId)) {
      if (amountCents === null) continue;
      modificationAllocationsByPaymentId.set(paymentId, [
        ...(modificationAllocationsByPaymentId.get(paymentId) ?? []),
        { creditNoteId, appliedCents: Math.round(amountCents) },
      ]);
    }
  }
  for (const [paymentId, allocations] of modificationAllocationsByPaymentId) {
    for (const [creditNoteId, cents] of sumAppliedCentsByCreditNote(allocations)) {
      // Counted only as a correction (`validCorrectionNoteIds`), never as a note that moved cash.
      add(paymentId, cents, !validModificationCreditNoteIds.has(creditNoteId));
      if (owners.get(creditNoteId)?.anchorPaymentId === paymentId) anchoredCounted.set(`${paymentId}|${creditNoteId}`, cents);
    }
  }

  // #5466 D2: each note a payment anchors that is also allocated off its invoice: its recipients follow this payment's
  // recount whatever it counts of the note now (`followNoteIds`: one it counts at $0, voided with an allocation left on or a
  // correction its receipt no longer counts, may have spilled before), and up to what it counts, its cents can spill.
  const spillableByPayment = new Map<string, Spillable[]>();
  const followNoteIdsByPayment = new Map<string, string[]>();
  for (const [creditNoteId, { anchorPaymentId: paymentId }] of [...owners].sort(([a], [b]) => a.localeCompare(b))) {
    if (creditNoteId === excluded || paymentId === undefined || !linkedCents.has(paymentId)) continue;
    const ownInvoiceId = invoiceOfPayment.get(paymentId);
    const elsewhere = anchoredAllocations
      .filter((allocation) => allocation.creditNoteId === creditNoteId && allocation.invoiceId !== ownInvoiceId && allocation.amountCents !== null)
      .map((allocation) => ({ invoiceId: allocation.invoiceId, cents: Math.round(allocation.amountCents!) }))
      .sort((a, b) => a.invoiceId.localeCompare(b.invoiceId));
    const elsewhereCents = elsewhere.reduce((sum, allocation) => sum + allocation.cents, 0);
    if (elsewhereCents <= 0) continue;
    followNoteIdsByPayment.set(paymentId, [...(followNoteIdsByPayment.get(paymentId) ?? []), creditNoteId]);
    const counted = anchoredCounted.get(`${paymentId}|${creditNoteId}`) ?? 0;
    if (counted <= 0) continue;
    spillableByPayment.set(paymentId, [
      ...(spillableByPayment.get(paymentId) ?? []),
      { creditNoteId, cents: Math.min(counted, elsewhereCents), correction: !validModificationCreditNoteIds.has(creditNoteId), elsewhere },
    ]);
  }

  // #5466 D2: the cents of another booking's edit note its anchor leaves out, on the payment whose invoice took them.
  if (withSpill && shared) {
    const spillInto = new Map<string, Array<{ anchorPaymentId: string; creditNoteId: string; invoiceId: string }>>();
    for (const allocation of anchoredAllocations) {
      const anchorPaymentId = owners.get(allocation.creditNoteId)?.anchorPaymentId;
      const paymentId = invoicePaymentIds.get(allocation.invoiceId);
      if (allocation.creditNoteId === excluded || !anchorPaymentId || !paymentId || paymentId === anchorPaymentId) continue;
      spillInto.set(anchorPaymentId, [...(spillInto.get(anchorPaymentId) ?? []), { anchorPaymentId, creditNoteId: allocation.creditNoteId, invoiceId: allocation.invoiceId }]);
    }
    for (const [anchorPaymentId, recipients] of spillInto) {
      const spilled = await anchorSpilledNotes(store, anchorPaymentId, options);
      for (const { creditNoteId, invoiceId } of recipients) {
        const note = spilled.get(creditNoteId);
        const paymentId = invoicePaymentIds.get(invoiceId)!;
        if (!note) continue;
        const cents = spillShareCents(note.cents, note.elsewhere, invoiceId);
        if (cents > 0) add(paymentId, cents, true);
      }
    }
  }
  return new Map(
    paymentIds.map((paymentId) => [
      paymentId,
      {
        cents: linkedCents.get(paymentId) ?? 0,
        correctionCents: correctionCents.get(paymentId) ?? 0,
        spillable: spillableByPayment.get(paymentId) ?? [],
        followNoteIds: followNoteIdsByPayment.get(paymentId) ?? [],
      },
    ]),
  );
}

/**
 * #5466 D2: the anchor's figure as every writer from Xero decides it - its
 * links (with no spill into it) through `decideXeroRefundedColumns`'s clamp,
 * card floor and cap and bank floor - and so the cents of each note it
 * anchors that it leaves out (`spilledNoteCents`). Reads only: the floors'
 * alerts are dropped, and the anchor's row is not locked, so a recipient's
 * figure follows the anchor's at the anchor's next recount
 * (`repairRefundedPaymentBusinessState` recounts the recipients after it).
 */
async function anchorSpilledNotes(store: Store, anchorPaymentId: string, options: DecideOptions): Promise<Map<string, { cents: number; elsewhere: Spillable["elsewhere"] }>> {
  const anchor = await store.payment.findUnique({
    where: { id: anchorPaymentId },
    select: { id: true, bookingId: true, amountCents: true, refundedAmountCents: true, status: true, source: true, xeroInvoiceId: true, booking: { select: { organiserSettled: true } } },
  });
  if (!anchor) return new Map();
  const decided = (await decideLinked(store, [anchor], { rule: options.rule }, false)).get(anchor.id);
  if (!decided || decided.spillable.length === 0) return new Map();
  const kept = await decideXeroRefundedColumns(store, { payment: anchor, decidedCents: decided.cents, correctionCents: decided.correctionCents, creditNoteId: null });
  const spilled = spilledNoteCents(decided.spillable, decided.cents, kept.refundedAmountCents);
  return new Map(
    decided.spillable.flatMap((note) => {
      const cents = spilled.get(note.creditNoteId);
      return cents ? [[note.creditNoteId, { cents, elsewhere: note.elsewhere }] as const] : [];
    }),
  );
}
