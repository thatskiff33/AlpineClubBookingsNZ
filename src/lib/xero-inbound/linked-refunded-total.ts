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
import { PaymentSource, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { type CreditNoteAllocationCents, getJsonRecord, getRefundContributionCentsFromCreditNoteMetadata, sumAppliedCentsByCreditNote } from "./amounts";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { COUNTED_NOTE_ROLES, type CountedNoteRow } from "@/lib/xero-account-credit-note-reading";
import {
  cardAnchorOverflowCents,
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
import { organiserChildRefundedCents } from "@/lib/organiser-child-refund";
import { CARD_ANCHOR_HELD_SELECT, readCardAnchorHeldCents } from "./card-anchor-held";
import { decideXeroRefundedColumns } from "./xero-refunded-columns";
import { invoiceCorrectionNoteIds, noCashModificationNoteIds } from "./account-credit-modification-notes";
import { readRefundRequestPaidBackCentsByPaymentId } from "./refund-request-paid-back";
import { readFailedCardRefundRecountCentsByPayment, readFailedCardRefundRecountCentsIn } from "./failed-card-refund-recount";
import { paymentsCountingInvoiceCorrections, type ReceiptRow } from "./invoice-correction-payments";
import { CLEARING_ALLOCATION_LINK_WHERE, distinctClearingAllocations, NOTE_ALLOCATION_ROLE } from "@/lib/xero-clearing-allocations";
import { decisionInvoiceIdsOf, paymentsOfInvoices } from "./bank-transfer-payment-of-invoice";
import { compareOrdinal } from "@/lib/ordinal-order";

type Store = Prisma.TransactionClient;

/**
 * #5289 D: a payment's refunded total as its links record it (`cents`), and
 * how much of it no refund on this payment moved (`correctionCents`): never in
 * the payment's own refund detail, which the bank-transfer floor adds back
 * (`bankTransferFloorCents`) - invoice corrections, and (#5466 D2) the cents
 * of another booking's edit note that overflowed its anchor and this
 * payment's invoice took. Every other part is either in that detail
 * already (a refund note's, an account-credit note's or a cash edit note's
 * hand-back, a refund request paid back) or comes off it (a card refund Stripe
 * failed later): `LINKED_TOTAL_PARTS` in
 * `bank-transfer-floor-corrections.realdb.test.ts` lists them.
 * `spillNoteIds` (#5466): the edit notes this payment anchors whose allocations
 * reach another payment's invoice, whose cents that payment counts when this
 * one cannot keep them, whatever this payment counts of them now (a note it
 * counts at $0 may have spilled before), so a recount of this payment
 * recounts those payments after it; absent when none.
 * `failedCardRefundCents` (ALP-1230): what `cents` is already less by for the
 * card refunds Stripe failed later, for the step that adds notes to the rows
 * (`decideXeroRefundedColumns`), off this one reading; absent when none.
 */
export type LinkedRefundedTotal = { cents: number; correctionCents: number; spillNoteIds?: string[]; failedCardRefundCents?: number };

type DecidedPayment = { id: string; bookingId: string; refundedAmountCents: number; source: PaymentSource; xeroInvoiceId: string | null };

type DecideOptions = {
  excludeCreditNoteId?: string | null;
  /**
   * #5466: the note a recount is syncing (`decideLinkedRefundedTotalsOfSync`):
   * excluded, as `excludeCreditNoteId` is, unless this decision's own reading
   * finds an edit of one booking with a payment anchoring it; then it counts
   * from its links like any other note. Its owner is read with the rest.
   */
  syncedCreditNoteId?: string | null;
  transactionRowsOverride?: ReadonlyMap<string, readonly ReceiptRow[]>;
  /**
   * #5466: the rule before #5466 (`"before-5466"`), for the read-only report
   * alone: every payment counts each note its active rows name and each edit
   * note allocated to it, with no owner and no spill. Where a payment's
   * refund and account-credit rows for one note both carry an amount, it
   * takes the refund row's; main took whichever row it read last, in no fixed
   * order, so the old figure is main's only where those amounts agree.
   * `"card-cap-spill"`, for the same report alone: the rule of 2 Dec 2026,
   * where a card anchor spilled whatever its refunded total could not show.
   * Every writer uses the default.
   */
  rule?: SharedNoteRule;
};

/** The rule every writer applies, and the two before it, which only the read-only report asks for. */
export type SharedNoteRule = "shared-note-owner" | "card-cap-spill" | "before-5466";

/** A note its anchor counts that is also allocated off the anchor's invoice: at most that much can spill (#5466 D2). */
type Spillable = { creditNoteId: string; cents: number; correction: boolean; elsewhere: Array<{ invoiceId: string; paymentId: string; cents: number }> };

/** A note its anchor counts that pays any other payment's invoice, an older one included, which no spill reaches: for the report. */
type UsedElsewhere = Pick<Spillable, "creditNoteId" | "cents" | "elsewhere">;

type Decided = { cents: number; correctionCents: number; failedCardRefundCents: number; spillable: Spillable[]; usedElsewhere: UsedElsewhere[]; followNoteIds: string[] };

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
 * payment, by its own row or else by its allocations on its own invoice or
 * another payment's (D1), and the
 * cents of it that overflow that payment's own money count on the payments
 * whose invoices carry it (D2, `readAnchorSharedNotes`).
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
  options: Omit<DecideOptions, "syncedCreditNoteId"> = {},
): Promise<Map<string, LinkedRefundedTotal>> {
  return (await decideLinkedRefundedTotalsOfSync(store, payments, options)).totals;
}

/**
 * #5466: `decideLinkedRefundedTotalCents` for the recount of a note being
 * synced (`syncedCreditNoteId`), with that note's owner as the same reading
 * found it (`syncedNoteOwner`), so the recount judges the note by the owner
 * the links were counted with, never one read apart from them.
 */
export async function decideLinkedRefundedTotalsOfSync(
  store: Store,
  payments: ReadonlyArray<DecidedPayment>,
  options: DecideOptions = {},
): Promise<{ totals: Map<string, LinkedRefundedTotal>; syncedNoteOwner: NoteOwner | undefined }> {
  const { decided, owners } = await decideLinked(store, payments, options, true);
  const totals = new Map(
    [...decided].map(([paymentId, { cents, correctionCents, followNoteIds, failedCardRefundCents }]) => [
      paymentId,
      { cents, correctionCents, ...(followNoteIds.length === 0 ? {} : { spillNoteIds: followNoteIds }), ...(failedCardRefundCents > 0 ? { failedCardRefundCents } : {}) },
    ]),
  );
  return { totals, syncedNoteOwner: options.syncedCreditNoteId ? owners.get(options.syncedCreditNoteId) : undefined };
}

/**
 * #5466: one note's allocations to invoices that name a payment other than its anchor (`paymentId`), in invoice order,
 * with their sum: by the invoices a recount reads a spill on, or by every invoice another payment is linked to.
 */
function allocationsOnOtherPayments(
  allocations: ReadonlyArray<{ creditNoteId: string; invoiceId: string; amountCents: number | null }>,
  note: { creditNoteId: string; paymentId: string; ownInvoiceId: string | undefined; paymentOfInvoice: ReadonlyMap<string, string> },
): { elsewhere: Spillable["elsewhere"]; cents: number } {
  const elsewhere = allocations
    .flatMap(({ creditNoteId, invoiceId, amountCents }) => {
      const named = note.paymentOfInvoice.get(invoiceId);
      if (creditNoteId !== note.creditNoteId || invoiceId === note.ownInvoiceId || amountCents === null || named === undefined || named === note.paymentId) return [];
      return [{ invoiceId, paymentId: named, cents: Math.round(amountCents) }];
    })
    .sort((a, b) => compareOrdinal(a.invoiceId, b.invoiceId));
  return { elsewhere, cents: elsewhere.reduce((sum, allocation) => sum + allocation.cents, 0) };
}

async function decideLinked(
  store: Store,
  payments: ReadonlyArray<DecidedPayment>,
  options: DecideOptions,
  withSpill: boolean,
): Promise<{ decided: Map<string, Decided>; owners: Map<string, NoteOwner> }> {
  const paymentIds = payments.map((payment) => payment.id);
  const rule = options.rule ?? "shared-note-owner";
  const shared = rule !== "before-5466";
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
    const decisionInvoices = [...(await decisionInvoiceIdsOf(payments, db))].sort(([a], [b]) => compareOrdinal(a, b));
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
    if (!shared) return { directRows, paymentAllocationLinks, decisionInvoices, invoiceAllocationLinks, owners: [], anchoredAllocationLinks: [], invoiceOwners: [], invoicePayments: [] };
    // #5466: every note any of these links names, and the edit notes these payments' bookings anchor.
    const noteIdsOf = (links: ReadonlyArray<{ metadata: unknown }>) => links.flatMap((link) => readString(asRecord(link.metadata)?.creditNoteId) ?? []);
    const noteIds = [
      ...directRows.map((row) => row.xeroObjectId),
      ...noteIdsOf(paymentAllocationLinks),
      ...noteIdsOf(invoiceAllocationLinks),
      ...(await readEditNoteIdsOfBookings(payments.map((payment) => payment.bookingId), db)),
      ...(options.syncedCreditNoteId ? [options.syncedCreditNoteId] : []),
    ];
    const owners = [...(await readNoteOwners(noteIds, db))].map(([creditNoteId, owner]) => ({
      creditNoteId,
      anchorPaymentId: owner.anchorPaymentId ?? null,
      directPaymentIds: [...owner.directPaymentIds].sort(),
    }));
    // Each anchored note's allocations, on any invoice: its anchor counts those its rule allows (D1) and its spill follows
    // those on another payment's decision invoice (D2).
    const anchoredAllocationLinks = await readNoteAllocationLinks(owners.filter((owner) => owner.anchorPaymentId !== null).map((owner) => owner.creditNoteId), db);
    // The payment each of those invoices names (`paymentsOfInvoices`): whose invoice it is, for the anchor's count (D1),
    // an older invoice another payment is still linked to included (`invoiceOwners`); and only where it is that payment's
    // own decision invoice, the one its recount reads a spill on (D2, `invoicePayments`). An invoice naming no payment
    // counts nowhere.
    const anchoredInvoiceIds = [...new Set(anchoredAllocationLinks.flatMap((link) => readString(asRecord(link.metadata)?.invoiceId) ?? []))].sort();
    const invoiceOwners = [...(await paymentsOfInvoices(anchoredInvoiceIds, db, { decisionInvoiceOnly: false }))];
    const invoicePayments = [...(await paymentsOfInvoices(anchoredInvoiceIds, db, { decisionInvoiceOnly: true }))];
    return { directRows, paymentAllocationLinks, decisionInvoices, invoiceAllocationLinks, owners, anchoredAllocationLinks, invoiceOwners, invoicePayments };
  };
  // #4215: requests' paid-back cash, read AFTER the payment rows the caller holds.
  const [{ notesCounted: links, centsByPayment: failedCardRefundCentsByPaymentId }, refundRequestPaidBackCentsByPaymentId] = await Promise.all([
    store === (prisma as Store) ? readFailedCardRefundRecountCentsByPayment(payments, readLinks) : readFailedCardRefundRecountCentsIn(store, payments, readLinks),
    readRefundRequestPaidBackCentsByPaymentId(paymentIds, store),
  ]);
  const owners = new Map<string, NoteOwner>(
    links.owners.map((owner) => [owner.creditNoteId, { anchorPaymentId: owner.anchorPaymentId ?? undefined, directPaymentIds: new Set(owner.directPaymentIds) }]),
  );
  // The note a recount syncs is its own to add, unless this reading finds it anchored (#5466): then it counts from the links.
  const synced = options.syncedCreditNoteId ?? null;
  const excluded = options.excludeCreditNoteId ?? (synced !== null && owners.get(synced)?.anchorPaymentId === undefined ? synced : null);
  const invoiceOfPayment = new Map(links.decisionInvoices);
  // The payments being decided by the invoice each decides with, as the caller holds them (a keep passes the invoice it
  // settles as `xeroInvoiceId`): `decisionInvoiceIdsOf` inverted, not a read of which payment an invoice names. On stored
  // rows it is `paymentsOfInvoices` with `decisionInvoiceOnly`, restricted to these payments.
  const invoicePaymentIds = new Map(links.decisionInvoices.map(([paymentId, invoiceId]) => [invoiceId, paymentId] as const));
  /** #5466: the payment an anchored note's allocated invoice names (D1), and the one that would count a spill there (D2). */
  const ownerOfAnchoredInvoice = new Map(links.invoiceOwners);
  const spillPaymentOfInvoice = new Map(links.invoicePayments);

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
  // `decisionInvoiceIdsOf`) or to another payment's, an older invoice that payment is still linked to included (review
  // N1: the note is still the anchor's refund). One to an invoice that names no other payment - an older invoice of the
  // anchor's own booking - counts nowhere, as before (#5289 C: one invoice per payment).
  const anchoredAllocations = distinctClearingAllocations(links.anchoredAllocationLinks, { requireAmount: true }).filter((allocation) => {
    const anchorPaymentId = owners.get(allocation.creditNoteId)?.anchorPaymentId;
    const named = ownerOfAnchoredInvoice.get(allocation.invoiceId);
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
  // #5466 D1: an anchored note its anchor has no counting row for counts on the anchor at each allocation kept above.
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

  // #5466 D2: each note a payment anchors that is also allocated to another payment's decision invoice (never an older
  // invoice it is only linked to: no recount reads a spill there): its recipients follow this payment's recount whatever it
  // counts of the note now (`followNoteIds`: one it counts at $0, voided with an allocation left on or a correction its
  // receipt no longer counts, may have spilled before), and up to what it counts, its cents can spill.
  const spillableByPayment = new Map<string, Spillable[]>();
  const usedElsewhereByPayment = new Map<string, UsedElsewhere[]>();
  const followNoteIdsByPayment = new Map<string, string[]>();
  for (const [creditNoteId, { anchorPaymentId: paymentId }] of [...owners].sort(([a], [b]) => compareOrdinal(a, b))) {
    if (creditNoteId === excluded || paymentId === undefined || !linkedCents.has(paymentId)) continue;
    const onOthers = (paymentOfInvoice: ReadonlyMap<string, string>) =>
      allocationsOnOtherPayments(anchoredAllocations, { creditNoteId, paymentId, ownInvoiceId: invoiceOfPayment.get(paymentId), paymentOfInvoice });
    const { elsewhere, cents: elsewhereCents } = onOthers(spillPaymentOfInvoice);
    const counted = anchoredCounted.get(`${paymentId}|${creditNoteId}`) ?? 0;
    const used = onOthers(ownerOfAnchoredInvoice);
    const usedCents = Math.min(counted, used.cents);
    if (usedCents > 0) usedElsewhereByPayment.set(paymentId, [...(usedElsewhereByPayment.get(paymentId) ?? []), { creditNoteId, cents: usedCents, elsewhere: used.elsewhere }]);
    if (elsewhereCents <= 0) continue;
    followNoteIdsByPayment.set(paymentId, [...(followNoteIdsByPayment.get(paymentId) ?? []), creditNoteId]);
    if (counted <= 0) continue;
    spillableByPayment.set(paymentId, [
      ...(spillableByPayment.get(paymentId) ?? []),
      { creditNoteId, cents: Math.min(counted, elsewhereCents), correction: !validModificationCreditNoteIds.has(creditNoteId), elsewhere },
    ]);
  }

  // #5466 D2: the cents of another booking's edit note that overflow its anchor, on the payment whose invoice took them.
  if (withSpill && shared) {
    const spillInto = new Map<string, Array<{ anchorPaymentId: string; creditNoteId: string; invoiceId: string }>>();
    for (const allocation of anchoredAllocations) {
      const anchorPaymentId = owners.get(allocation.creditNoteId)?.anchorPaymentId;
      const paymentId = invoicePaymentIds.get(allocation.invoiceId);
      if (allocation.creditNoteId === excluded || !anchorPaymentId || !paymentId || paymentId === anchorPaymentId) continue;
      spillInto.set(anchorPaymentId, [...(spillInto.get(anchorPaymentId) ?? []), { anchorPaymentId, creditNoteId: allocation.creditNoteId, invoiceId: allocation.invoiceId }]);
    }
    for (const [anchorPaymentId, recipients] of spillInto) {
      const spilled = await anchorSpilledNotes(store, anchorPaymentId, rule);
      for (const { creditNoteId, invoiceId } of recipients) {
        const note = spilled.get(creditNoteId);
        const paymentId = invoicePaymentIds.get(invoiceId)!;
        if (!note) continue;
        const cents = spillShareCents(note.cents, note.elsewhere, invoiceId);
        if (cents > 0) add(paymentId, cents, true);
      }
    }
  }
  const decided = new Map(
    paymentIds.map((paymentId) => [
      paymentId,
      {
        cents: linkedCents.get(paymentId) ?? 0,
        correctionCents: correctionCents.get(paymentId) ?? 0,
        failedCardRefundCents: failedCardRefundCentsByPaymentId.get(paymentId) ?? 0,
        spillable: spillableByPayment.get(paymentId) ?? [],
        usedElsewhere: usedElsewhereByPayment.get(paymentId) ?? [],
        followNoteIds: followNoteIdsByPayment.get(paymentId) ?? [],
      },
    ]),
  );
  return { decided, owners };
}

/** One payment's edit notes that pay other payments' invoices now, and what it has given back. */
export type AnchorSharedNotes = {
  /** The notes that can spill: on other payments' decision invoices. */
  notes: ReadonlyArray<UsedElsewhere>;
  /** Every note that pays another payment's invoice, an older one included, for the report's check list. */
  usedElsewhere: ReadonlyArray<UsedElsewhere>;
  /**
   * What a card payment has given back (`organiserChildRefundedCents`): its card refunds, and the account credit and
   * hand-backs its stored total holds too. Null for a bank transfer, whose returns only its links record.
   */
  cardReturnedCents: number | null;
  /** The cents of `notes` the payment cannot give up, which its recipients count (D2). */
  overflowCents: number;
};

/**
 * #5466 D2: the edit notes this payment anchors that pay other payments'
 * invoices, and how much of them overflows it.
 *
 * - **Card** (owner decision, 30 Dec 2026): what the notes come to above the
 *   money it still holds for them (`cardAnchorOverflowCents`,
 *   `readCardAnchorHeldCents`). What it has given back is read by the one
 *   answer every cancellation and the card cap use
 *   (`organiserChildRefundedCents`), never the total its links read, which
 *   holds the note itself whether or not its money went back.
 * - **Bank transfer**: what `decideXeroRefundedColumns`'s clamp and floor
 *   leave out of its links' figure, with no spill into it, as every writer
 *   from Xero decides it.
 *
 * Reads only: the floors' alerts are dropped, and the anchor's row is not
 * locked, so a recipient's figure follows the anchor's at the anchor's next
 * recount (`repairRefundedPaymentBusinessState` recounts the recipients after
 * it). `rule` is the report's; `"card-cap-spill"` decides a card as a bank.
 */
export async function readAnchorSharedNotes(store: Store, anchorPaymentId: string, rule: SharedNoteRule = "shared-note-owner"): Promise<AnchorSharedNotes> {
  const none: AnchorSharedNotes = { notes: [], usedElsewhere: [], cardReturnedCents: null, overflowCents: 0 };
  const anchor = await store.payment.findUnique({
    where: { id: anchorPaymentId },
    select: { ...CARD_ANCHOR_HELD_SELECT, status: true, xeroInvoiceId: true },
  });
  if (!anchor) return none;
  const decided = (await decideLinked(store, [anchor], {}, false)).decided.get(anchor.id);
  if (!decided || decided.usedElsewhere.length === 0) return none;
  const cardReturnedCents = anchor.source === PaymentSource.STRIPE ? await organiserChildRefundedCents(store, anchor) : null;
  const read = { notes: decided.spillable, usedElsewhere: decided.usedElsewhere, cardReturnedCents };
  if (decided.spillable.length === 0) return { ...read, overflowCents: 0 };
  if (cardReturnedCents !== null && rule !== "card-cap-spill") {
    const sharedCents = decided.spillable.reduce((sum, note) => sum + note.cents, 0);
    return { ...read, overflowCents: cardAnchorOverflowCents({ sharedCents, heldCents: await readCardAnchorHeldCents(store, anchor) }) };
  }
  const kept = await decideXeroRefundedColumns(store, { payment: anchor, decidedCents: decided.cents, correctionCents: decided.correctionCents, failedCardRefundCents: decided.failedCardRefundCents, creditNoteId: null });
  return { ...read, overflowCents: Math.max(0, decided.cents - kept.refundedAmountCents) };
}

/** #5466 D2: the cents of each note this payment anchors that its recipients count, with the invoices that take them. */
async function anchorSpilledNotes(store: Store, anchorPaymentId: string, rule: SharedNoteRule): Promise<Map<string, { cents: number; elsewhere: Spillable["elsewhere"] }>> {
  const { notes, overflowCents } = await readAnchorSharedNotes(store, anchorPaymentId, rule);
  const spilled = spilledNoteCents(notes, overflowCents);
  return new Map(
    notes.flatMap((note) => {
      const cents = spilled.get(note.creditNoteId);
      return cents ? [[note.creditNoteId, { cents, elsewhere: note.elsewhere }] as const] : [];
    }),
  );
}
