/**
 * #5204: what the app says each Xero overpayment or prepayment still backs.
 * One loader, read by the conversion's cap (`xero-cash-credit-conversion.ts`)
 * and by the finance queue's mismatch flags (`xero-cash-credit-mismatches.ts`),
 * and one room-to-convert rule ({@link conversionRoom}) both read, so the two
 * can never disagree about how much of a document is already the app's
 * (`INV-SSOT`). It reads the app's records only and never calls Xero.
 *
 * Of a document's credit, Xero still holds on the document:
 * - the free credit of every lot it backs, whichever member now holds the lot
 *   (a member merge can move one), after officers' deductions;
 * - cents a booking holds that Xero has not allocated yet (no allocation id).
 *
 * Cents allocated in Xero have left the document there. Cents on their way
 * back are neither: the return removes the whole allocation in Xero before it
 * records the removal, so for a moment Xero holds a returning slice's held and
 * returning cents while the app counts neither. Nothing is converted while any
 * slice on the document is returning (`returningCents`).
 *
 * Ordinary credit an officer granted earlier that may be the same money
 * (`xero-cash-credit-earlier-grants.ts`) is held back from conversion too.
 *
 * #5527: an overpayment the app created for a credit of a member's own money
 * is that credit already, so none of it is ever converted, even after the
 * credit is spent or deducted. While such a receipt is still being recorded,
 * nothing on its member's Xero contact is converted either: until it is
 * stamped, the app cannot tell its overpayment from one recorded by hand. An
 * overpayment that looks like a second record of an app receipt
 * (`own-money-receipt-findings.ts`) is held back whole, for finance to check.
 */
import type { Prisma } from "@prisma/client";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { compareOrdinal } from "@/lib/ordinal-order";
import { CASH_CREDIT_DEDUCTION_WHERE, CONVERTED_LOT_WHERE } from "@/lib/xero-cash-credit-deductions";
import { approvedMarkCents, earlierOwnMoneyGrantsByDocument, overlapMarksByDocument, unmarkedAdviceCents, type DocumentOverlapMark, type EarlierGrant } from "@/lib/xero-cash-credit-earlier-grants";
import { PENDING_RECEIPT_LOT_WHERE } from "@/lib/own-money-receipt";
import { possibleReceiptDuplicateIds, RECEIPT_FINDING_SELECT, type ReceiptFindingDocument } from "@/lib/own-money-receipt-findings";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-kind-words";

export interface XeroCashCreditBacking {
  /** Free backed credit per member holding a lot on the document. */
  freeCentsByMember: Map<string, number>;
  /** Cents held on bookings that Xero has not allocated yet. */
  unallocatedHeldCents: number;
  /** Cents officers deducted from the document's credit; Xero was not told. */
  deductedCents: number;
  /** What Xero would hold if only the app had used the document: its total, less the app's allocations in Xero and finance's approved marks on it. */
  expectedInXeroCents: number;
  /** When a slice on the document last changed, or null with none. */
  lastSliceChangeAt: Date | null;
  /** Cents on their way back to the document after a cancel, not yet recorded as returned. */
  returningCents: number;
  /** Ordinary "member's own money" grants that may already be this document's money, oldest request first. */
  earlierGrants: readonly EarlierGrant[];
  /** #5682: finance's marks recorded against this document, whoever its contact is linked to now. */
  overlapMarks: readonly DocumentOverlapMark[];
  /** #5527: the app created this overpayment for a credit of a member's own money. */
  appReceipt: boolean;
  /** #5527: a member on this document's contact has a credit whose Xero receipt is not recorded yet. */
  receiptPendingOnContact: boolean;
  /** #5527: not the app's, but on the same contact (or its member's) for the same total, near the date of one of its receipts. */
  possibleReceiptDuplicate: boolean;
}

/** The cents of a document's credit that Xero should still hold on it. */
export function backedCentsXeroHolds(backing: XeroCashCreditBacking): number {
  let free = 0;
  for (const cents of backing.freeCentsByMember.values()) free += cents;
  return free + backing.unallocatedHeldCents;
}

/** How much less Xero holds on a document than the converted credit it should still back: the queue's "Xero holds less". */
export function xeroShortOfCreditCents(remainingCents: number, backing: XeroCashCreditBacking): number {
  return Math.max(0, backedCentsXeroHolds(backing) - Math.max(0, remainingCents));
}

/**
 * Why a document cannot all be converted: credit returning to it, credit already converted, an earlier grant,
 * the app's own receipt for a credit (#5527), such a receipt on the contact not yet recorded, or a document that
 * looks like a second record of one.
 */
export type ConversionLimit =
  | "RETURNING"
  | "ALREADY_CREDIT"
  | "EARLIER_OWN_MONEY_GRANT"
  | "APP_RECEIPT"
  | "RECEIPT_PENDING"
  | "POSSIBLE_RECEIPT_DUPLICATE";

/** The finance queue's word for a row whose backing could not be read steadily ({@link XeroCashCreditBackingChangedError}). */
export const BACKING_UNREAD = "BACKING_CHANGING" as const;

/** The room to convert, and the figures the finance queue's flags read from it. */
export interface ConversionRoom {
  /** What may be converted now. */
  cents: number;
  /** What took the most recent cents off, or null when the whole balance can be converted. */
  limitedBy: ConversionLimit | null;
  /** Xero's balance on the document. */
  balanceCents: number;
  /** Xero's balance beyond the converted credit Xero still holds: what was never converted. */
  unconvertedCents: number;
}

/**
 * THE ROOM TO CONVERT (`INV-PAY-173`): Xero's balance on the document, less
 * the credit already converted from it that Xero still holds, less earlier
 * ordinary grants that may be the same money (net of what was deducted from
 * their own credit, #5682); none at all while credit is on its way back to
 * it, when neither side can be read as settled. The conversion's cap, the
 * finance queue's Convert control and its flags all read it (`INV-SSOT`).
 */
export function conversionRoom(remainingCents: number, backing: XeroCashCreditBacking | undefined): ConversionRoom {
  const balance = Math.max(0, remainingCents);
  if (!backing) return { cents: balance, limitedBy: null, balanceCents: balance, unconvertedCents: balance };
  const unconvertedCents = Math.max(0, balance - backedCentsXeroHolds(backing));
  if (backing.appReceipt) return { cents: 0, limitedBy: "APP_RECEIPT", balanceCents: balance, unconvertedCents };
  if (backing.returningCents > 0) return { cents: 0, limitedBy: "RETURNING", balanceCents: balance, unconvertedCents };
  if (backing.receiptPendingOnContact) return { cents: 0, limitedBy: "RECEIPT_PENDING", balanceCents: balance, unconvertedCents };
  if (backing.possibleReceiptDuplicate) return { cents: 0, limitedBy: "POSSIBLE_RECEIPT_DUPLICATE", balanceCents: balance, unconvertedCents };
  const cents = Math.max(0, unconvertedCents - backing.earlierGrants.reduce((sum, grant) => sum + grant.roomCents, 0));
  if (cents < unconvertedCents) return { cents, limitedBy: "EARLIER_OWN_MONEY_GRANT", balanceCents: balance, unconvertedCents };
  return { cents, limitedBy: cents < balance ? "ALREADY_CREDIT" : null, balanceCents: balance, unconvertedCents };
}

/**
 * WHETHER A READING OF XERO'S BALANCE CAN BE JUDGED against the app's side. Not
 * while credit is on its way back to the document, and not when a booking's
 * use of the document last changed at or after the reading was taken: either
 * side may then be short only because one of them moved. The finance queue's
 * balance flags and the cap of a mark (`INV-PAY-187`) both ask (`INV-SSOT`).
 */
export function readingIsSettled(room: ConversionRoom, backing: XeroCashCreditBacking, readAt: Date): boolean {
  const fresh = backing.lastSliceChangeAt === null || readAt > backing.lastSliceChangeAt;
  return fresh && room.limitedBy !== "RETURNING";
}

/** What left a document in Xero outside the app and no approved mark covers, beyond the credit converted from it. */
const leftXeroCents = (room: ConversionRoom, backing: XeroCashCreditBacking): number =>
  Math.max(0, backing.expectedInXeroCents - backedCentsXeroHolds(backing) - room.unconvertedCents);

/** ALP-1205: the grants' cents that deductions naming them took from this document's credit, for finance to resolve in Xero. */
const namedHereCents = (backing: XeroCashCreditBacking): number =>
  backing.earlierGrants.reduce((sum, grant) => sum + grant.namedHereCents, 0);

/**
 * What left a document in Xero outside the app that neither an approved mark nor a deduction naming its grant
 * accounts for, beyond the credit converted from it: finance resolving a named deduction there is expected, never
 * money to mark. Converted credit Xero no longer holds is {@link xeroShortOfCreditCents}, a problem of its own that
 * no mark settles. A mark's cap and the figure its second officer is shown both read it (`INV-SSOT`).
 */
export function settledOutsideAppCents(room: ConversionRoom, backing: XeroCashCreditBacking): number {
  return Math.max(0, leftXeroCents(room, backing) - namedHereCents(backing));
}

/**
 * The approved marks' cents that have not left Xero: a mark made because an ordinary deduction took the duplicate off
 * other credit, or by mistake. Xero's balance less what it would hold had the marked cents gone. A booking's use the
 * app has not recorded may already be out of that balance, and must not pass for marked money. So there are two
 * figures: the least, as the balance reads, and the most, with that use added back.
 */
export function marksStillInXeroCents(room: ConversionRoom, backing: XeroCashCreditBacking): { leastCents: number; mostCents: number } {
  const markedCents = approvedMarkCents(backing.overlapMarks.map(({ mark }) => mark));
  const stillThere = (balanceCents: number) => Math.min(markedCents, Math.max(0, balanceCents - backing.expectedInXeroCents));
  return { leastCents: stillThere(room.balanceCents), mostCents: stillThere(room.balanceCents + backing.unallocatedHeldCents) };
}

/** A grant whose cents beyond the hold-back may be held twice. */
export interface DuplicateGrant {
  grant: EarlierGrant;
  /** The most of it that may be the same money. */
  cents: number;
  /** The most of it finance can mark as sorted in Xero: less than `cents` only while {@link DuplicateAdvice.markLimited}. */
  markableCents: number;
}

/** Why a deduction of a duplicate can take less than the advice, or nothing, on a document now ({@link duplicateAdvice}). */
export type NamedDeductionLimit = "MARK_STILL_IN_XERO" | "BOOKING_USE_UNRECORDED";

/** What a document's earlier grants may have credited a second time ({@link duplicateAdvice}). */
export interface DuplicateAdvice {
  /** From approved grants: the cents an officer may need to deduct. */
  approvedCents: number;
  /** From requests still pending, which can only be rejected. */
  pendingCents: number;
  /** The approved grants those cents may come from. Theirs can add up to more than `approvedCents`. */
  approvedGrants: readonly DuplicateGrant[];
  /** ALP-1205: the cents of `approvedCents` that deductions naming those grants may take now, together. */
  deductibleCents: number;
  /** ALP-1205: what keeps `deductibleCents` under `approvedCents`, or null. */
  deductionLimit: NamedDeductionLimit | null;
  /** ALP-1205: a deduction already names a grant on this document, so only money seen to leave Xero beyond it can be marked. */
  markLimited: boolean;
  /** ALP-1205: cents already deducted by naming their grant that Xero still holds on the document: finance only resolves them there. */
  namedHeldCents: number;
}

/**
 * THE CENTS A GRANT MAY HAVE CREDITED TWICE (`INV-PAY-173`, #5682): past what
 * the room holds back, a grant may be the same money as the converted credit
 * Xero still backs, up to that credit. A grant whose approver confirmed on the
 * record it was different money (#5527) is left out: the stored confirmation
 * is read, never re-derived. So are the cents finance marked as sorted in
 * Xero (`INV-PAY-187`); the mark's own approval reads this figure too.
 * Nothing is judged for the app's own receipt, or while credit is on its way
 * back.
 *
 * A pending request counted here (one from before #5527) cannot be approved
 * and can only be rejected, which removes its cents. So pending requests are
 * counted first: what is left on approved grants is then never more than the
 * duplicate after those rejections, and deducting it never takes money the
 * member paid.
 *
 * A mark (`INV-PAY-187`) may name more than the advice to deduct, which stops
 * at the converted credit: of $150 overpaid, $100 granted and $50 converted,
 * finance settles $100 in Xero and all of it was the grant's. So it may cover
 * every cent past the hold-back that left Xero's balance outside the app.
 *
 * A deduction that names its grant leaves its cents in Xero's balance until
 * finance resolves them there. What leaves Xero is taken to be those cents
 * first. They are that grant's, already answered, so they never stand in as
 * the hold-back of another grant, whose own duplicate would then go unasked.
 *
 * WHAT LEFT XERO ANSWERS ONE THING. A mark takes its cents off what Xero is
 * expected to hold, and a named deduction expects its own to leave. A mark for
 * money still in Xero, beside a named deduction, would read finance resolving
 * that deduction as the marked money going, and ask for both again. So once
 * there is a named deduction the approved marks never exceed what left Xero
 * beyond it: none is made while a marked cent is still in Xero, and after one
 * a mark names only what was seen to leave (`markLimited`).
 *
 * A booking's use of the document that the app has not recorded in Xero may
 * already be out of Xero's balance, which reads as the grant's money gone and
 * the advice too high by that much. So neither of the two counts those cents.
 */
export function duplicateAdvice(room: ConversionRoom, backing: XeroCashCreditBacking): DuplicateAdvice {
  if (room.limitedBy === "RETURNING" || room.limitedBy === "APP_RECEIPT") return { approvedCents: 0, pendingCents: 0, approvedGrants: [], deductibleCents: 0, deductionLimit: null, markLimited: false, namedHeldCents: 0 };
  const open = backing.earlierGrants.flatMap((grant) => {
    const cents = grant.confirmedDifferent ? 0 : unmarkedAdviceCents(grant);
    return cents > 0 ? [{ grant, cents }] : [];
  });
  const sum = (grants: ReadonlyArray<{ cents: number }>) => grants.reduce((total, { cents }) => total + cents, 0);
  const backedCents = backedCentsXeroHolds(backing);
  const namedHeldCents = Math.min(room.unconvertedCents, Math.max(0, namedHereCents(backing) - leftXeroCents(room, backing)));
  const beyondHoldBackCents = Math.max(0, sum(open) - (room.unconvertedCents - namedHeldCents));
  const cents = Math.min(backedCents, beyondHoldBackCents);
  const pendingCents = Math.min(cents, sum(open.filter(({ grant }) => grant.pending)));
  const approvedCents = cents - pendingCents;
  const settledCents = Math.min(beyondHoldBackCents - pendingCents, settledOutsideAppCents(room, backing));
  const duplicateCents = Math.max(approvedCents, settledCents);
  const markLimited = namedHereCents(backing) > 0;
  const markableCents = markLimited ? Math.max(0, settledCents - backing.unallocatedHeldCents) : duplicateCents;
  const approvedGrants = approvedCents === 0 ? [] : open.filter(({ grant }) => !grant.pending)
    .map(({ grant, cents: openCents }) => ({ grant, cents: Math.min(openCents, duplicateCents), markableCents: Math.min(openCents, markableCents) }));
  const marksInXero = marksStillInXeroCents(room, backing);
  const deductibleCents = marksInXero.mostCents > 0 ? 0 : Math.max(0, approvedCents - backing.unallocatedHeldCents);
  const deductionLimit = deductibleCents === approvedCents ? null : marksInXero.leastCents > 0 ? "MARK_STILL_IN_XERO" : "BOOKING_USE_UNRECORDED";
  return { approvedCents, pendingCents, approvedGrants, deductibleCents, deductionLimit, markLimited, namedHeldCents };
}

/**
 * THE MOST A DEDUCTION NAMING `duplicate` CAN TAKE (`INV-PAY-187`): no more than the grant still has unanswered, than
 * the document lets such deductions take now (`deductibleCents`), or than the free credit from the document the member
 * holds. The advice and not the wider figure a mark may name: a deduction answers only what reads as credited twice. The
 * approval and the page's button both read it (`INV-SSOT`).
 */
export function namedDeductionCapCents(advice: DuplicateAdvice, duplicate: DuplicateGrant, freeCents: number): number {
  return Math.max(0, Math.min(duplicate.cents, advice.deductibleCents, freeCents));
}

/**
 * The backing cannot be judged as the records stand, and the message tells the officer what to do: the document's slices,
 * the holders of its credit or its earlier grants' members kept changing while it was read (try again later), or the
 * document's saved contact, date or total is not the one the caller read (refresh the list).
 */
export class XeroCashCreditBackingChangedError extends Error {
  override readonly name = "XeroCashCreditBackingChangedError";
}

/** Readings the loader throws away, because something changed under them, before it gives up. */
const BACKING_READ_ATTEMPTS = 3;

/** The first reading nothing changed under; `read` answers null for one that must be thrown away. */
async function firstSteadyReading<T>(read: () => Promise<T | null>): Promise<T> {
  for (let attempt = 0; attempt < BACKING_READ_ATTEMPTS; attempt += 1) {
    const reading = await read();
    if (reading) return reading;
  }
  throw new XeroCashCreditBackingChangedError("Credit from this Xero overpayment or prepayment kept changing while it was read. Try again shortly.");
}

const emptyBacking = (): XeroCashCreditBacking => ({
  freeCentsByMember: new Map(),
  unallocatedHeldCents: 0,
  deductedCents: 0,
  expectedInXeroCents: 0,
  lastSliceChangeAt: null,
  returningCents: 0,
  earlierGrants: [],
  overlapMarks: [],
  appReceipt: false,
  receiptPendingOnContact: false,
  possibleReceiptDuplicate: false,
});

type BackingSlice = {
  id: string;
  xeroCashCreditId: string;
  heldCents: number;
  returningCents: number;
  generation: number;
  xeroAllocationId: string | null;
  updatedAt: Date;
};

const sliceStamp = (slices: readonly BackingSlice[]) =>
  JSON.stringify([...slices].sort((a, b) => compareOrdinal(a.id, b.id))
    .map((slice) => [slice.id, slice.heldCents, slice.returningCents, slice.generation, slice.xeroAllocationId, slice.updatedAt.getTime()]));

/**
 * Per document id (`XeroCashCredit.id`), what its credit backs, and the
 * earlier grants that may be its money. A document no credit names backs
 * nothing. Throws {@link XeroCashCreditBackingChangedError} when its slices
 * keep changing under the read, or member merges keep moving its credit or its
 * earlier grants, or when a document's saved row disagrees with `reading`.
 *
 * `allocatedSince`: a slice whose allocation was recorded at or after this
 * instant still counts as unallocated. The conversion passes the moment it
 * began reading the document from Xero, so an allocation that landed after
 * that read (and so is still in the balance it read) is never counted twice
 * as room to convert.
 *
 * `reading`: the contact, date and total the caller saw. A stale snapshot can
 * hide earlier grants, pending receipts or duplicates (`INV-PAY-173`).
 * One read of the row is both checked and matched by, so a
 * refresh that commits during this read cannot come between the two. One that
 * moves a receipt meanwhile does not hide it: a receipt is also found by its
 * member (`possibleReceiptDuplicateIds`).
 */
export async function loadXeroCashCreditBacking(
  db: Prisma.TransactionClient,
  xeroCashCreditIds: readonly string[],
  options: { allocatedSince?: Date; reading?: Pick<ReceiptFindingDocument, "xeroContactId" | "documentDate" | "totalCents"> } = {},
): Promise<Map<string, XeroCashCreditBacking>> {
  const byDocument = new Map(xeroCashCreditIds.map((id) => [id, emptyBacking()] as const));
  if (xeroCashCreditIds.length === 0) return byDocument;
  const ids = [...xeroCashCreditIds];
  const readSlices = (): Promise<BackingSlice[]> => db.memberCreditCashAllocation.findMany({
    where: { xeroCashCreditId: { in: ids } },
    select: { id: true, xeroCashCreditId: true, heldCents: true, returningCents: true, generation: true, xeroAllocationId: true, updatedAt: true },
  });
  /** Who holds credit converted from these documents, in one fixed order. */
  const readHolders = async (): Promise<string[]> => {
    const holders = await db.memberCredit.findMany({
      where: { ...CONVERTED_LOT_WHERE, xeroCashCreditId: { in: ids } },
      select: { memberId: true },
      distinct: ["memberId"],
    });
    return holders.map((holder) => holder.memberId).sort(compareOrdinal);
  };
  // The lots are read through `cashCentsDrawnByLot` (held and returning cents both drawn) and
  // the slices in their own statements. A holder the caller's keys do not cover can spend, or a
  // return can clear, between them: a clear would leave its cents counted as drawn on the lot
  // and as nothing on the slice, so missed. So the slices are read before and after the lots,
  // and the lots read again until both reads agree.
  // The holders are read before and after the lots for the same reason (ALP-1212): a merge of
  // two members the caller's keys do not cover can commit once the holders are read, and the
  // credit it moved would be missed. It deletes the member merged away, so a holder whose
  // credit moved is always gone from the second read.
  const { slices, lots } = await firstSteadyReading(async () => {
    const before = await readSlices();
    const holdersBefore = await readHolders();
    const lots = await loadFreeCreditLots(db, holdersBefore);
    const holdersAfter = await readHolders();
    const after = await readSlices();
    const sameHolders = JSON.stringify(holdersBefore) === JSON.stringify(holdersAfter);
    return sameHolders && sliceStamp(before) === sliceStamp(after) ? { slices: after, lots } : null;
  });
  // The deductions, marks and documents below are found by document, never by member. A receipt duplicate is also found by
  // the receipt's member; the one a conversion turns on is the credited member's, whose key keeps a merge out.
  const [deductions, marks, documents] = await Promise.all([
    db.memberCredit.groupBy({
      by: ["xeroCashCreditId"],
      where: { ...CASH_CREDIT_DEDUCTION_WHERE, xeroCashCreditId: { in: ids } },
      _sum: { amountCents: true },
    }),
    overlapMarksByDocument(db, ids),
    db.xeroCashCredit.findMany({ where: { id: { in: ids } }, select: RECEIPT_FINDING_SELECT }),
  ]);
  const { reading } = options;
  if (reading) {
    for (const document of documents) {
      const moved = document.xeroContactId !== reading.xeroContactId;
      if (!moved && document.totalCents === reading.totalCents && document.documentDate?.getTime() === reading.documentDate?.getTime()) continue;
      const change = moved ? "now belongs to another contact" : "has a different date or total";
      throw new XeroCashCreditBackingChangedError(`This ${KIND_WORD[document.kind]} ${change} in Xero. Refresh the list from Xero, then check it again.`);
    }
  }
  const pendingContacts = await contactsWithPendingReceipts(db, documents.map((document) => document.xeroContactId));
  const duplicates = await possibleReceiptDuplicateIds(db, documents);
  for (const document of documents) {
    const backing = byDocument.get(document.id);
    if (!backing) continue;
    backing.overlapMarks = marks.get(document.id) ?? [];
    backing.expectedInXeroCents = document.totalCents - approvedMarkCents(backing.overlapMarks.map(({ mark }) => mark));
    backing.appReceipt = Boolean(document.appReceiptMemberCreditId);
    backing.receiptPendingOnContact = pendingContacts.has(document.xeroContactId);
    backing.possibleReceiptDuplicate = duplicates.has(document.id);
  }
  for (const [id, earlierGrants] of await firstSteadyReading(() => earlierOwnMoneyGrantsByDocument(db, documents))) {
    const backing = byDocument.get(id);
    if (backing) backing.earlierGrants = earlierGrants;
  }
  for (const [memberId, { lots: free }] of lots) {
    for (const lot of free) {
      const backing = lot.xeroCashCreditId ? byDocument.get(lot.xeroCashCreditId) : undefined;
      if (!backing) continue;
      backing.freeCentsByMember.set(memberId, (backing.freeCentsByMember.get(memberId) ?? 0) + lot.remainingCents);
    }
  }
  for (const slice of slices) {
    const backing = byDocument.get(slice.xeroCashCreditId);
    if (!backing) continue;
    const allocatedTooLate = options.allocatedSince !== undefined && slice.updatedAt >= options.allocatedSince;
    if (slice.xeroAllocationId === null || allocatedTooLate) backing.unallocatedHeldCents += slice.heldCents;
    else backing.expectedInXeroCents -= slice.heldCents;
    backing.returningCents += slice.returningCents;
    if (!backing.lastSliceChangeAt || slice.updatedAt > backing.lastSliceChangeAt) backing.lastSliceChangeAt = slice.updatedAt;
  }
  for (const row of deductions) {
    const backing = row.xeroCashCreditId ? byDocument.get(row.xeroCashCreditId) : undefined;
    if (backing) backing.deductedCents = Math.max(0, -(row._sum.amountCents ?? 0));
  }
  return byDocument;
}

/**
 * #5527: of these Xero contacts, those whose linked member holds a credit of
 * their own money whose receipt is not recorded yet. Read under the member's
 * credit-ledger key by a conversion's approval: the key the receipt's approval
 * holds while it writes the lot. Without that key, a merge between the two
 * reads needs no second look: it leaves the merged-away member's contact linked
 * to nobody, so no pending receipt is found, which is the answer after it too.
 */
async function contactsWithPendingReceipts(
  db: Pick<Prisma.TransactionClient, "member" | "memberCredit">,
  contactIds: readonly string[],
): Promise<Set<string>> {
  const pending = new Set<string>();
  if (contactIds.length === 0) return pending;
  const members = await db.member.findMany({ where: { xeroContactId: { in: [...new Set(contactIds)] } }, select: { id: true, xeroContactId: true } });
  if (members.length === 0) return pending;
  const lots = await db.memberCredit.findMany({
    where: { ...PENDING_RECEIPT_LOT_WHERE, memberId: { in: members.map((member) => member.id) } },
    select: { memberId: true },
    distinct: ["memberId"],
  });
  const contactByMember = new Map(members.map((member) => [member.id, member.xeroContactId] as const));
  for (const lot of lots) {
    const contactId = contactByMember.get(lot.memberId);
    if (contactId) pending.add(contactId);
  }
  return pending;
}
