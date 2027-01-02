/**
 * WHICH PAYMENT A SHARED CREDIT NOTE COUNTS ON (#5466, `INV-PAY-126`,
 * `INV-SSOT`): the one rule both halves of the refunded-total decision apply -
 * the links' decision (`decideLinkedRefundedTotalCents`, a payment's earlier
 * notes) and the inbound recount (`repairRefundedPaymentBusinessState`, the
 * note being synced).
 *
 * A payment counts a note DIRECTLY through its own refund or account-credit
 * row (`COUNTED_NOTE_ROLES`, `countedNoteRowsCents`), and an edit's note (one
 * with an active `MODIFICATION_CREDIT_NOTE` link) BY ALLOCATION. One payment
 * holds one booking, so a note that reaches two payments reaches two bookings.
 * It counts once:
 *
 * - **An edit's note raised for one booking that has a payment** (its
 *   `MODIFICATION_CREDIT_NOTE` anchors, a `BookingModification` or a
 *   `Booking`, all on that booking): only that booking's payment, its ANCHOR,
 *   counts it - by its own row if it has a counting one, else by each
 *   allocation of the note to its own invoice or to an invoice that names
 *   another payment, an older one that payment is still linked to included
 *   (`countsAllocatedAnywhere`); one to an older invoice of its own booking,
 *   or to an invoice naming no payment, counts nowhere (#5289 C). A row or an
 *   allocation on any other payment never counts it (lane decision D1, 2 Dec
 *   2026, #5466). Who links what directly no longer moves it.
 * - **D2: what the anchor's own money has already covered.** The note is the
 *   anchor's money, so what it paid on another booking comes off the anchor's
 *   refund, card and bank alike (owner decision, 30 Dec 2026, #5466). Only
 *   the cents the anchor can no longer give up (`spilledNoteCents`) count on
 *   the payments whose invoices the note is allocated to, off the anchor's
 *   own invoice, in invoice order (`spillShareCents`). A CARD anchor gives
 *   up what it still holds for its notes (`readCardAnchorHeldCents`); the
 *   rest has already gone back, on the card or otherwise, so it overflows
 *   (`cardAnchorOverflowCents`) and no two bookings give back more than came
 *   in. That its own refunded total cannot show the
 *   note (Stripe refunded nothing for it) is no reason to move it. A
 *   BANK-TRANSFER anchor's overflow is what its clamp and floors leave out,
 *   as before. A recipient shows them up to its own amount; a card
 *   recipient's Stripe cap can hide them, and a card total is never lowered
 *   from Xero, so one that showed them keeps them after the allocation goes.
 * - **Any other note**: not an edit's note, one whose anchors name two
 *   bookings, or one whose booking has no payment. Every payment with a
 *   counting row counts it, and then no allocation does ("a direct row
 *   outranks an allocation"); with no counting row, each allocation counts
 *   where it lands.
 *
 * The census of 2 Dec 2026 found no writer that anchors one note to two
 * bookings, and no way for a booking that has an edit's note to lose its
 * payment: the last rule covers the shapes only hand edits make.
 */
import { PaymentSource, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { COUNTED_NOTE_ROLES, countedNoteRowsCount, type CountedNoteRow } from "@/lib/xero-account-credit-note-reading";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { isIncludedRefundCreditNoteStatus } from "@/lib/xero-refund-note-status";
import { CLEARING_ALLOCATION_LINK_WHERE } from "@/lib/xero-clearing-allocations";
import { asRecord, readString } from "@/lib/xero-json";
import { getRefundContributionCentsFromCreditNoteMetadata } from "./amounts";
import { paymentsOfInvoices } from "./bank-transfer-payment-of-invoice";
import { compareOrdinal } from "@/lib/ordinal-order";

type Store = Pick<Prisma.TransactionClient, "xeroObjectLink" | "bookingModification" | "payment">;

/** The invoice an allocation link records. */
const invoiceOf = (link: { metadata: unknown }) => readString(asRecord(link.metadata)?.invoiceId);

/**
 * What a payment's own rows for one note count, or null when they count
 * nothing: the rows in `COUNTED_NOTE_ROLES` order (refund row first), counted
 * only while `countedNoteRowsCount` says so (the first row active, no row
 * VOIDED/DELETED), at the first row's amount.
 */
export function countedNoteRowsCents(rows: readonly CountedNoteRow[]): number | null {
  const [first] = rows;
  return first && countedNoteRowsCount(rows) ? getRefundContributionCentsFromCreditNoteMetadata(first.metadata) : null;
}

/**
 * A note's owner as the rule above reads it. `anchorPaymentId`: the payment of
 * the one booking an edit's note was raised for, or undefined for any other
 * note (not an edit's, anchored to two bookings, or its booking has no
 * payment). `directPaymentIds`: the payments whose own rows count it.
 */
export type NoteOwner = { anchorPaymentId: string | undefined; directPaymentIds: ReadonlySet<string> };

/** Whether this payment's own counting row counts the note. An absent owner is a note no row counts and no edit anchors. */
export function countsDirectly(owner: NoteOwner | undefined, paymentId: string): boolean {
  return owner?.anchorPaymentId === undefined || owner.anchorPaymentId === paymentId;
}

/** Whether an allocation to this payment's invoice counts the note there. An anchored note never counts per invoice. */
export function countsByAllocation(owner: NoteOwner | undefined): boolean {
  if (!owner) return true;
  return owner.anchorPaymentId === undefined && owner.directPaymentIds.size === 0;
}

/**
 * Whether this payment, the note's anchor with no counting row of its own,
 * counts the note by its allocations: to its own invoice, or to one that names
 * another payment (`decideLinkedRefundedTotalCents` chooses which).
 */
export function countsAllocatedAnywhere(owner: NoteOwner | undefined, paymentId: string): boolean {
  return owner?.anchorPaymentId === paymentId && !owner.directPaymentIds.has(paymentId);
}

/**
 * The recount's note being synced, counted through a payment's rows: by the
 * rule above; with no counting row anywhere (no owner), the reading counts on
 * the one payment the sync matched, and on none when it matched several.
 */
export function countsSyncedNoteDirectly(owner: NoteOwner | undefined, paymentId: string, matchedPaymentIds: readonly string[]): boolean {
  if (owner) return owner.directPaymentIds.has(paymentId) && countsDirectly(owner, paymentId);
  return matchedPaymentIds.length === 1 && matchedPaymentIds[0] === paymentId;
}

/**
 * D2 for a CARD anchor: of the cents of its notes that pay other bookings'
 * invoices (`sharedCents`), those it no longer holds (`heldCents`,
 * `readCardAnchorHeldCents`). $400 paid for a booking now worth $350 holds the
 * $50 note's money, so nothing overflows; once $50 has gone back on the card
 * nothing is held, and all $50 overflows.
 */
export function cardAnchorOverflowCents(input: { sharedCents: number; heldCents: number }): number {
  return Math.max(0, input.sharedCents - Math.max(0, input.heldCents));
}

/**
 * D2: the cents of each spillable note (an anchored note its anchor counts
 * that is also allocated off the anchor's invoice, at most that much) that
 * overflow its anchor: `overflowCents` (a card anchor's
 * `cardAnchorOverflowCents`, or what a bank anchor's clamp and floors left
 * out), given to those notes in note order, each up to its own cents. A note
 * with none is absent.
 */
export function spilledNoteCents(spillable: ReadonlyArray<{ creditNoteId: string; cents: number }>, overflowCents: number): Map<string, number> {
  let left = Math.max(0, overflowCents);
  const spilled = new Map<string, number>();
  for (const note of [...spillable].sort((a, b) => compareOrdinal(a.creditNoteId, b.creditNoteId))) {
    const cents = Math.min(left, Math.max(0, note.cents));
    if (cents > 0) spilled.set(note.creditNoteId, cents);
    left -= cents;
  }
  return spilled;
}

/**
 * D2: the share of a note's spilled cents an invoice takes: the note's
 * allocations off its anchor's invoice, in invoice order, each up to its
 * amount. Never more in total than was spilled.
 */
export function spillShareCents(spilledCents: number, elsewhere: ReadonlyArray<{ invoiceId: string; cents: number }>, invoiceId: string): number {
  let left = spilledCents;
  for (const allocation of [...elsewhere].sort((a, b) => compareOrdinal(a.invoiceId, b.invoiceId))) {
    const cents = Math.min(left, Math.max(0, allocation.cents));
    if (allocation.invoiceId === invoiceId) return cents;
    left -= cents;
  }
  return 0;
}

/** One edit link of a note (`MODIFICATION_CREDIT_NOTE`): the booking, or the edit of one, it says the note was raised for. */
type AnchorLink = { localModel: string; localId: string; xeroObjectId: string };

/** Every active edit link of these notes, in a fixed order. */
const readAnchorLinks = (noteIds: readonly string[], store: Pick<Store, "xeroObjectLink">): Promise<AnchorLink[]> =>
  store.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true, xeroObjectId: { in: [...noteIds] } },
    select: { localModel: true, localId: true, xeroObjectId: true },
    orderBy: [{ xeroObjectId: "asc" }, { localModel: "asc" }, { localId: "asc" }],
  });

/**
 * The anchor each note's edit links name, by note: the payment of the one
 * booking they all sit on. A note they name two bookings for, an edit that is
 * gone, or a booking with no payment has none and is absent. The one home of
 * that rule: `readNoteOwners` asks it of the stored links, and
 * `readNoteAnchorPaymentIds` of the links a write is about to store.
 */
async function anchorPaymentsOfLinks(anchorLinks: readonly AnchorLink[], store: Pick<Store, "bookingModification" | "payment">): Promise<Map<string, string>> {
  const editIds = [...new Set(anchorLinks.filter((link) => link.localModel === "BookingModification").map((link) => link.localId))];
  const edits = editIds.length === 0 ? [] : await store.bookingModification.findMany({ where: { id: { in: editIds } }, select: { id: true, bookingId: true } });
  const bookingOfEdit = new Map(edits.map((edit) => [edit.id, edit.bookingId]));

  const anchorBookingByNote = new Map<string, string>();
  for (const noteId of new Set(anchorLinks.map((link) => link.xeroObjectId))) {
    const bookingIds = new Set<string | undefined>(
      anchorLinks
        .filter((link) => link.xeroObjectId === noteId)
        .map((link) => (link.localModel === "Booking" ? link.localId : link.localModel === "BookingModification" ? bookingOfEdit.get(link.localId) : undefined)),
    );
    const [only, ...more] = bookingIds;
    if (only !== undefined && more.length === 0) anchorBookingByNote.set(noteId, only);
  }
  const anchorBookingIds = [...new Set(anchorBookingByNote.values())];
  const payments = anchorBookingIds.length === 0 ? [] : await store.payment.findMany({ where: { bookingId: { in: anchorBookingIds } }, select: { id: true, bookingId: true } });
  const paymentOfBooking = new Map(payments.map((payment) => [payment.bookingId, payment.id]));
  return new Map(
    [...anchorBookingByNote].flatMap(([noteId, bookingId]) => {
      const paymentId = paymentOfBooking.get(bookingId);
      return paymentId === undefined ? [] : [[noteId, paymentId] as const];
    }),
  );
}

/**
 * #5685: the payments a write of a note may move as its anchor: the anchor its
 * stored edit links name now, and the one they will name once `incoming` (the
 * note's edit links about to be stored) is written. Usually one payment; two
 * when the write moves the note to another booking; none for a note no edit of
 * one booking with a payment raised. Reads only; no lock.
 */
export async function readNoteAnchorPaymentIds(
  creditNoteId: string,
  incoming: ReadonlyArray<{ localModel: string; localId: string; active?: boolean | null }>,
  store: Store,
): Promise<string[]> {
  const stored = await readAnchorLinks([creditNoteId], store);
  const before = (await anchorPaymentsOfLinks(stored, store)).get(creditNoteId);
  const key = (link: { localModel: string; localId: string }) => `${link.localModel}|${link.localId}`;
  const rewritten = new Set(incoming.map(key));
  const written = incoming.filter((link) => link.active ?? true).map(({ localModel, localId }) => ({ localModel, localId, xeroObjectId: creditNoteId }));
  const after = incoming.length === 0 ? before : (await anchorPaymentsOfLinks([...stored.filter((link) => !rewritten.has(key(link))), ...written], store)).get(creditNoteId);
  return [...new Set([before, after].filter((paymentId): paymentId is string => paymentId !== undefined))];
}

/**
 * Each note's owner, read on the caller's client, one statement at a time:
 * every payment's own rows for it (active or not, so `countedNoteRowsCents`
 * sees a refund row turned off beside an active account-credit row) and its
 * edit anchors. A note neither anchored nor counted by any row is absent
 * (unshared). Reads only; no lock.
 */
export async function readNoteOwners(creditNoteIds: readonly string[], store: Store): Promise<Map<string, NoteOwner>> {
  const noteIds = [...new Set(creditNoteIds)].sort();
  const owners = new Map<string, NoteOwner>();
  if (noteIds.length === 0) return owners;
  const directRows = await store.xeroObjectLink.findMany({
    where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", role: { in: [...COUNTED_NOTE_ROLES] }, xeroObjectId: { in: noteIds } },
    select: { localId: true, xeroObjectId: true, role: true, active: true, metadata: true },
    orderBy: [{ localId: "asc" }, { xeroObjectId: "asc" }, { role: "asc" }],
  });
  const anchorPaymentByNote = await anchorPaymentsOfLinks(await readAnchorLinks(noteIds, store), store);

  for (const noteId of noteIds) {
    const rowsByPayment = new Map<string, CountedNoteRow[]>();
    for (const role of COUNTED_NOTE_ROLES) {
      for (const row of directRows.filter((link) => link.xeroObjectId === noteId && link.role === role)) {
        rowsByPayment.set(row.localId, [...(rowsByPayment.get(row.localId) ?? []), { active: row.active, metadata: row.metadata }]);
      }
    }
    const directPaymentIds = new Set([...rowsByPayment].filter(([, rows]) => countedNoteRowsCents(rows) !== null).map(([paymentId]) => paymentId));
    const anchorPaymentId = anchorPaymentByNote.get(noteId);
    if (directPaymentIds.size === 0 && anchorPaymentId === undefined) continue;
    owners.set(noteId, { anchorPaymentId, directPaymentIds });
  }
  return owners;
}

/**
 * #5466 D1: what the sync of an edit's note must do about its anchor, read
 * from what is stored, never from what one attempt changed: a removal or a
 * void commits before the sync's recount, so a retried event finds nothing
 * left to change and must still act the same way.
 *
 * - `"recount"`: decide the anchor. Some allocation link of the note, on or
 *   off, is on an invoice that names a payment other than the anchor
 *   (`paymentsOfInvoices`, an older invoice included), or the note's own edit
 *   link reads cancelled.
 * - `"follow-spills"`: recount only the payments the anchor's other notes
 *   spill into (sixth review). A switched-off allocation link is on an invoice
 *   naming the anchor itself: the removal already decided a bank anchor under
 *   its row, but what its clamp leaves over for its other notes moved. (A
 *   card anchor's overflow never reads a note on its own invoice.) Deciding the
 *   anchor again would raise its floor alert a second time in one sync, and
 *   again at every later sync (#4449, `INV-ADDPAY-021`).
 * - `"none"`: a live note whose every allocation link is on and on the
 *   anchor's own invoice, or names no payment (#3979).
 *
 * Reads only; no lock.
 */
export async function anchorDecisionOfSync(creditNoteId: string, anchorPaymentId: string, store: Store): Promise<"recount" | "follow-spills" | "none"> {
  const { allocations, named } = await readNoteAllocationPayments([creditNoteId], store, { includeInactive: true, decisionInvoiceOnly: false });
  const paymentsNamed = allocations.flatMap((link) => {
    const paymentId = named.get(invoiceOf(link) ?? "");
    return paymentId === undefined ? [] : [{ paymentId, active: link.active }];
  });
  if (paymentsNamed.some(({ paymentId }) => paymentId !== anchorPaymentId)) return "recount";
  const noteLinks = await store.xeroObjectLink.findMany({
    where: { xeroObjectType: "CREDIT_NOTE", role: MODIFICATION_CREDIT_NOTE_ROLE, active: true, xeroObjectId: creditNoteId },
    select: { metadata: true },
  });
  if (noteLinks.some((link) => !isIncludedRefundCreditNoteStatus(asRecord(link.metadata)?.status))) return "recount";
  return paymentsNamed.some(({ active }) => !active) ? "follow-spills" : "none";
}

/** The edit notes anchored on these bookings (a `Booking` link or one on any of their edits), in note order. */
export async function readEditNoteIdsOfBookings(bookingIds: readonly string[], store: Store): Promise<string[]> {
  const ids = [...new Set(bookingIds)];
  if (ids.length === 0) return [];
  const edits = await store.bookingModification.findMany({ where: { bookingId: { in: ids } }, select: { id: true }, orderBy: { id: "asc" } });
  const links = await store.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "CREDIT_NOTE",
      role: MODIFICATION_CREDIT_NOTE_ROLE,
      active: true,
      OR: [{ localModel: "Booking", localId: { in: ids } }, ...(edits.length === 0 ? [] : [{ localModel: "BookingModification", localId: { in: edits.map((edit) => edit.id) } }])],
    },
    select: { xeroObjectId: true },
  });
  return [...new Set(links.map((link) => link.xeroObjectId))].sort();
}

/**
 * Every active clearing allocation link of these notes, on any local object,
 * in a fixed order (two readings compare equal); with `includeInactive`, the
 * switched-off ones too (`anchorDecisionOfSync` reads what a removal left).
 */
export async function readNoteAllocationLinks(
  creditNoteIds: readonly string[],
  store: Pick<Prisma.TransactionClient, "xeroObjectLink">,
  options: { includeInactive?: boolean } = {},
) {
  const noteIds = [...new Set(creditNoteIds)].sort();
  if (noteIds.length === 0) return [];
  return store.xeroObjectLink.findMany({
    where: {
      xeroObjectType: "ALLOCATION",
      ...(options.includeInactive ? {} : { active: true }),
      AND: [CLEARING_ALLOCATION_LINK_WHERE, { OR: noteIds.map((creditNoteId) => ({ metadata: { path: ["creditNoteId"], equals: creditNoteId } })) }],
    },
    select: { id: true, localId: true, xeroObjectId: true, role: true, active: true, metadata: true, updatedAt: true },
    orderBy: { id: "asc" },
  });
}

/**
 * These notes' allocation links (`readNoteAllocationLinks`) and the payment
 * each one's invoice names (`paymentsOfInvoices`), keyed by invoice id.
 */
async function readNoteAllocationPayments(
  creditNoteIds: readonly string[],
  store: Store,
  options: { includeInactive: boolean; decisionInvoiceOnly: boolean },
) {
  const allocations = await readNoteAllocationLinks(creditNoteIds, store, { includeInactive: options.includeInactive });
  const named = await paymentsOfInvoices(allocations.flatMap((link) => invoiceOf(link) ?? []), store, { decisionInvoiceOnly: options.decisionInvoiceOnly });
  return { allocations, named };
}

/**
 * #5562: the card payments (any source but internet banking) that would count
 * a cent of this note's allocations (`paymentsOfInvoices`, decision invoice
 * only: a card payment's own invoice), through every allocation link the note
 * has, on or off: a cancelled reading's removal reads them after turning its
 * links off, and a retried sync after that removal committed. A bank transfer
 * is left out: the removal decides it under its row while its link is still
 * on, so a retry that finds its link off recounts it no more than before
 * (#4449). In invoice order. Read on the caller's client; no lock.
 */
export async function readCardPaymentsCountingNoteAllocations(creditNoteId: string, store: Store): Promise<string[]> {
  const { named } = await readNoteAllocationPayments([creditNoteId], store, { includeInactive: true, decisionInvoiceOnly: true });
  const paymentIds = [...new Set(named.values())];
  if (paymentIds.length === 0) return [];
  const cards = await store.payment.findMany({ where: { id: { in: paymentIds }, source: { not: PaymentSource.INTERNET_BANKING } }, select: { id: true } });
  const cardIds = new Set(cards.map((payment) => payment.id));
  return paymentIds.filter((paymentId) => cardIds.has(paymentId));
}

/**
 * The payments a note reaches: its anchor, each payment with a row for it
 * (counting or not), and the payment each invoice it is allocated to names
 * (`paymentsOfInvoices`: an older invoice still names its transfer, so this
 * is the wider set, never missing one a recount could move).
 * `recipientPaymentIds` are the last alone. Read on the root client.
 */
export async function readPaymentsReachedByNotes(creditNoteIds: readonly string[]): Promise<{ anchorPaymentIds: string[]; directPaymentIds: string[]; recipientPaymentIds: string[] }> {
  const noteIds = [...new Set(creditNoteIds)];
  if (noteIds.length === 0) return { anchorPaymentIds: [], directPaymentIds: [], recipientPaymentIds: [] };
  const owners = await readNoteOwners(noteIds, prisma);
  const directRows = await prisma.xeroObjectLink.findMany({
    where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: { in: noteIds }, role: { in: [...COUNTED_NOTE_ROLES] } },
    select: { localId: true },
  });
  const { named } = await readNoteAllocationPayments(noteIds, prisma, { includeInactive: false, decisionInvoiceOnly: false });
  return {
    anchorPaymentIds: [...new Set([...owners.values()].flatMap((owner) => (owner.anchorPaymentId ? [owner.anchorPaymentId] : [])))],
    directPaymentIds: [...new Set(directRows.map((row) => row.localId))],
    recipientPaymentIds: [...new Set(named.values())],
  };
}
