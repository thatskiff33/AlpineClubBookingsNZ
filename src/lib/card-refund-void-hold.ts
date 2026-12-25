/**
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): WHAT A CARD REFUND'S
 * VOIDED NOTE HOLDS BACK. When someone voids a card refund's credit note in
 * Xero, the app asks an officer first and never makes another by itself. This
 * replaces the 21 Oct 2026 decision on #4250, which raised it again overnight.
 *
 * The refund stays in the payment's records - Stripe proves the money left -
 * so the void re-opens a gap no note covers. THE ONE READING of how much of
 * that gap is an officer's to answer, taken by every door that would raise a
 * card note: the enqueue, the note's own execution, the nightly check, the
 * repair tool, and an officer's retry.
 *
 * SHARING THE GAP. The gap is a payment-wide figure, so it is shared among the
 * payment's voided notes, each up to its own amount: the ones nobody has
 * answered first, newest void first, then those answered "none needed". What
 * is left was never raised, or its note failed, and is raised as before. A
 * voided note whose amount cannot be read takes all that is left - it errs
 * towards asking - so it goes after those that can be read, whose own money it
 * would otherwise take. One whose "none needed" was taken back goes before a
 * newer void: the officer is asked again about the answer they gave, and told
 * what it was, not about a note that would then leave that one with nothing
 * and no answer. A marker (`readBankRefundVoidMarker`) takes a note out: a
 * `spare` holds nothing, and a `fresh-note` or `recorded-in-xero` answer left
 * its refund to another note.
 *
 * WHAT AN ANSWER LEAVES. A note's own amount is only its first cap. "None
 * needed" caps its note at the refund money it was about (`marker.amountCents`),
 * still so where a failed refund took the answer back. "A new note" or "already
 * made" caps every other unanswered note of the pool at what it held then
 * (`readCardRefundVoidShareCents`). So one answer never decides another's money
 * or a later refund's (`card-refund-void-settle.ts`). What earlier answers gave
 * a note of its own comes off the amount for good (`unsettledCardRefundVoidCents`).
 *
 * "PAID ANOTHER WAY" CLOSES. A close's note answers its own record and nothing
 * else (`readPaidAnotherWayCloseShare`): the create row names the close, or the
 * link does where an officer made the note by hand. Its voided note is shared
 * within that close alone: it holds back that close's own note (`readCloseVoidShares`), is
 * reported here so an officer is told, and never comes off the card ask.
 *
 * A link counts as voided by its recorded status, active or not: until #4161's
 * nightly heal turns a cancelled link off, coverage already reads it as
 * nothing. A payment with no voided note costs one query.
 */
import type { Prisma } from "@prisma/client";

import { CARD_REFUND_VOIDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";
import { readPaidAnotherWayCloseShare, readPaidAnotherWayUncoveredCents } from "@/lib/card-refund-paid-another-way-cash";
import { heldCentsOrNull, readBankRefundVoidMarker, readCardRefundVoidAnswerTakenBack, readCardRefundVoidShareCents, unsettledCardRefundVoidCents, VOIDED_LINK_SELECT, type BankRefundVoidMarkerOutcome, type VoidedLink } from "@/lib/bank-refund-void-marker";
import { asRecord, readString } from "@/lib/xero-json";
import { readRefundNoteWording, type RefundMethod, type RefundNoteWording } from "@/lib/xero-refund-method";
import {
  isRefundCreditNoteLinkCancelledInXero,
  readRefundNoteRaisingRow,
  recordedRefundNoteAmountCents,
  REFUND_CREDIT_NOTE_LINK_WHERE,
} from "@/lib/xero-refund-note-status";

type HoldStore = Pick<Prisma.TransactionClient, "xeroSyncOperation"> & Parameters<typeof readPaidAnotherWayUncoveredCents>[0];

/** One voided note of the payment's, and the refund money it holds back. */
export interface CardRefundVoidedNote {
  link: VoidedLink;
  /** The note's recorded amount, or null when it cannot be read. */
  amountCents: number | null;
  /** The most the note can hold: its amount less what earlier answers settled, or what one left it (see WHAT AN ANSWER LEAVES); null when neither can be read. */
  capCents: number | null;
  /** Refund money waiting on an officer's answer about this note. */
  awaitingOfficerCents: number;
  /** Refund money an officer said needs no note, on this note. */
  noneNeededCents: number;
  /** The "Paid another way" close whose own note this was, or null for a card refund's. */
  paidAnotherWayTaskId: string | null;
  /** The late capture whose refund this note answered, where its create row or its hand-made link names one. */
  paymentIntentId: string | null;
  /** The invoice the note credited, where its create row or its hand-made link names one. */
  creditsInvoiceId: string | null;
  /** The refund went by bank, whether as a close or as a cancellation's hand-back: a note in its place says so too. */
  paidByBank: boolean;
  /** "cash" where an officer said the refund was handed back in cash (`INV-PAY-116`): a note in its place says so too. */
  noteWording: RefundNoteWording | null;
}

export interface CardRefundVoidShares {
  awaitingOfficerCents: number;
  noneNeededCents: number;
}

export interface CardRefundVoidHold {
  /** Held out of the card gap the caller measured. */
  card: CardRefundVoidShares;
  /** Held out of the payment's "Paid another way" closes, each within its own record. */
  closes: CardRefundVoidShares;
  /** Every voided note that is not marked done with, those holding nothing included. */
  notes: CardRefundVoidedNote[];
}

const NOTHING: CardRefundVoidShares = { awaitingOfficerCents: 0, noneNeededCents: 0 };

/** The refund money held out of a caller's gap, whichever way it is held. */
export function heldShareCents(shares: CardRefundVoidShares): number {
  return shares.awaitingOfficerCents + shares.noneNeededCents;
}

/** What the enqueue, the retry doors and the operations list say of a card note held for an officer. */
const CARD_REFUND_VOID_ASKED_MESSAGE = `Not sent: a refund credit note on this payment was voided or retired, and the app asks an officer before making another. Retrying will not change that. It is listed on Stuck States under "${CARD_REFUND_VOIDS_TITLE}".`;

/** The same, where every voided note holding the refund back was answered "none needed". */
const CARD_REFUND_VOID_NONE_NEEDED_MESSAGE =
  "Not sent: a refund credit note on this payment was voided or retired, and an officer said no other is needed.";

/** Why a card note was not raised, for a hold that left nothing to raise. */
export function cardRefundVoidHeldMessage(shares: CardRefundVoidShares): string {
  return shares.awaitingOfficerCents > 0 ? CARD_REFUND_VOID_ASKED_MESSAGE : CARD_REFUND_VOID_NONE_NEEDED_MESSAGE;
}

/** A retry of a card note a voided note holds back: nothing ran, and trying again changes nothing. */
export class CardRefundNoteHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardRefundNoteHeldError";
  }
}

/** The response-payload key of a note row closed without raising anything because a voided note holds its refund back. */
export const SKIPPED_AWAITING_OFFICER_KEY = "skippedAwaitingOfficer";

interface NoteToShare {
  link: VoidedLink;
  /** The most this note can hold: null when it cannot be read, so it takes all that is left. */
  capCents: number | null;
  noneNeeded: boolean;
}

const wasTakenBack = ({ link }: NoteToShare) => readCardRefundVoidAnswerTakenBack(link.metadata) !== null;

/**
 * Notes whose amount can be read, then those whose "none needed" was taken back, then newest void first: the link's
 * last write is when the app found the note voided.
 */
function sharingOrder(a: NoteToShare, b: NoteToShare): number {
  return Number(a.capCents === null) - Number(b.capCents === null) || Number(wasTakenBack(b)) - Number(wasTakenBack(a)) || b.link.updatedAt.getTime() - a.link.updatedAt.getTime() || (a.link.id < b.link.id ? 1 : -1);
}

/** Share one gap among its voided notes (see the module comment), keyed by link id. */
function shareGap(gapCents: number, notes: readonly NoteToShare[]): Map<string, number> {
  const held = new Map<string, number>();
  let left = Math.max(0, gapCents);
  for (const noneNeeded of [false, true]) {
    for (const note of notes.filter((candidate) => candidate.noneNeeded === noneNeeded).sort(sharingOrder)) {
      const cents = Math.min(left, note.capCents ?? left);
      held.set(note.link.id, cents);
      left -= cents;
    }
  }
  return held;
}

function readableCents(cents: number | null | undefined): number | null {
  return typeof cents === "number" && Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

/** Which of these payments has a voided or retired refund note at all, whatever its marker says. */
export async function paymentIdsWithVoidedNote(db: Pick<HoldStore, "xeroObjectLink">, paymentIds: Iterable<string>): Promise<Set<string>> {
  const links = (await db.xeroObjectLink.findMany({
    where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: { in: [...new Set(paymentIds)] } },
    select: { localId: true, metadata: true },
  })) ?? [];
  return new Set(links.filter((link) => isRefundCreditNoteLinkCancelledInXero(link.metadata)).map((link) => link.localId));
}

/** THE card gap: the refund money no note covers, less what only a "Paid another way" close's own note may answer. */
export function cardRefundGapCents(uncoveredCents: number, closesUncoveredCents: number): number {
  return Math.max(0, uncoveredCents - closesUncoveredCents);
}

type VoidedNoteRecord = Pick<CardRefundVoidedNote, "amountCents" | "paymentIntentId" | "creditsInvoiceId" | "paidByBank" | "noteWording"> & { closeId: string | null };

/** What one voided note was for, as its create row or its hand-made link records it. */
async function readVoidedNoteRecord(db: HoldStore, paymentId: string, link: VoidedLink): Promise<VoidedNoteRecord> {
  const amountCents = readableCents(await recordedRefundNoteAmountCents(paymentId, link, db));
  const raisedBy = asRecord((await readRefundNoteRaisingRow(paymentId, link.xeroObjectId, db))?.requestPayload);
  const onLink = asRecord(link.metadata);
  const named = (key: string) => readString(raisedBy?.[key]) ?? readString(onLink?.[key]);
  const closeId = named("paidAnotherWayTaskId");
  const refundMethod = named("refundMethod");
  const paidByBank = closeId !== null || refundMethod === ("internet-banking" satisfies RefundMethod);
  const noteWording = readRefundNoteWording({ refundMethod, noteWording: named("noteWording") }) ?? null;
  return { closeId, amountCents, paymentIntentId: named("paymentIntentId"), creditsInvoiceId: named("creditsInvoiceId"), paidByBank, noteWording };
}

/** A voided card refund note that is done with: it holds nothing back, so `notes` leaves it out. */
export interface SettledVoidedNote {
  link: VoidedLink;
  amountCents: number | null;
  /** Of the note's money, what has a note of its own by an officer's answer: nothing on a spare, null when it cannot be read. */
  replacedCents: number | null;
}

/**
 * The payment's voided card refund notes an officer's answer is done with, a
 * close's left out: "make a new note", "already made", or "none needed" trimmed
 * to a spare. Read only where cover was taken off since (`askAgainForReturnedMoney`):
 * the answer may have been about part of the note, and what trimmed one may be the
 * cover that went. One the nightly run marked spare is left out: live notes covered
 * every refund then, the failed one too, so money returned since is a later refund's.
 */
export async function readSettledVoidedNotes(db: HoldStore, paymentId: string): Promise<SettledVoidedNote[]> {
  const links = (await db.xeroObjectLink.findMany({ where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: paymentId }, select: VOIDED_LINK_SELECT })) ?? [];
  const settled: SettledVoidedNote[] = [];
  for (const link of links) {
    const marker = readBankRefundVoidMarker(link.metadata);
    if (!isRefundCreditNoteLinkCancelledInXero(link.metadata) || !marker || !SETTLED_OUTCOMES.has(marker.outcome) || !marker.memberId) continue;
    const { closeId, amountCents } = await readVoidedNoteRecord(db, paymentId, link);
    if (closeId === null) settled.push({ link, amountCents, replacedCents: marker.outcome === "spare" ? 0 : heldCentsOrNull(marker.amountCents) });
  }
  return settled;
}

const SETTLED_OUTCOMES: ReadonlySet<BankRefundVoidMarkerOutcome> = new Set(["fresh-note", "recorded-in-xero", "spare"]);

/**
 * What the voided refund notes on one card payment hold back. `cardGapCents`
 * is the card refund money no note covers: the payment's gap less its closes'
 * (`readPaidAnotherWayUncoveredCents`), which the caller has already measured.
 *
 * READ IT AFTER COVERAGE. A void landing between the two reads is then counted
 * as covered and also held, so a racing door raises too little, which the next
 * nightly check makes good, and never a replacement for the voided note. An
 * answer landing there does the opposite: it adds cover and lets the held money
 * go. So a note's own run, which takes no lock, reads the cover again after the
 * hold and is retried when it moved (`card-refund-note-size.ts`).
 */
export async function readCardRefundVoidHold(db: HoldStore, paymentId: string, cardGapCents: number): Promise<CardRefundVoidHold> {
  const hold: CardRefundVoidHold = { card: { ...NOTHING }, closes: { ...NOTHING }, notes: [] };
  const links = (await db.xeroObjectLink.findMany({ where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: paymentId }, select: VOIDED_LINK_SELECT })) ?? [];
  const voided = links.filter((link) => {
    if (!isRefundCreditNoteLinkCancelledInXero(link.metadata)) return false;
    const outcome = readBankRefundVoidMarker(link.metadata)?.outcome;
    return outcome === undefined || outcome === "none-needed";
  });
  if (voided.length === 0) return hold;
  // A bank transfer's voided notes have their own follow-up (`bank-refund-void-follow-up.ts`).
  const payment = await db.payment.findUnique({ where: { id: paymentId }, select: { source: true } });
  if (payment?.source !== "STRIPE") return hold;

  const pools = new Map<string | null, NoteToShare[]>();
  const read = new Map<string, Omit<VoidedNoteRecord, "closeId">>();
  for (const link of voided) {
    const marker = readBankRefundVoidMarker(link.metadata);
    const { closeId, ...note } = await readVoidedNoteRecord(db, paymentId, link);
    const { amountCents } = note;
    read.set(link.id, note);
    const pool = pools.get(closeId) ?? [];
    const capCents = (marker ? heldCentsOrNull(marker.amountCents) : readCardRefundVoidShareCents(link.metadata)) ?? unsettledCardRefundVoidCents(amountCents, link.metadata);
    pool.push({ link, capCents, noneNeeded: marker !== null });
    pools.set(closeId, pool);
  }
  for (const [closeId, pool] of pools) {
    const gapCents = closeId === null ? cardGapCents : ((await readPaidAnotherWayCloseShare(db, paymentId, closeId))?.uncoveredCents ?? 0);
    const held = shareGap(gapCents, pool);
    const shares = closeId === null ? hold.card : hold.closes;
    for (const { link, capCents, noneNeeded } of pool) {
      const cents = held.get(link.id) ?? 0;
      shares[noneNeeded ? "noneNeededCents" : "awaitingOfficerCents"] += cents;
      hold.notes.push({
        link,
        amountCents: read.get(link.id)?.amountCents ?? null,
        capCents,
        awaitingOfficerCents: noneNeeded ? 0 : cents,
        noneNeededCents: noneNeeded ? cents : 0,
        paidAnotherWayTaskId: closeId,
        paymentIntentId: read.get(link.id)?.paymentIntentId ?? null,
        creditsInvoiceId: read.get(link.id)?.creditsInvoiceId ?? null,
        paidByBank: read.get(link.id)?.paidByBank ?? false,
        noteWording: read.get(link.id)?.noteWording ?? null,
      });
    }
  }
  return hold;
}

/**
 * What a "Paid another way" close's own voided notes hold back of it. The hold
 * measures the close's share itself, so read it after sizing the note.
 */
export async function readCloseVoidShares(db: HoldStore, paymentId: string, closeId: string): Promise<CardRefundVoidShares> {
  const own = (await readCardRefundVoidHold(db, paymentId, 0)).notes.filter((note) => note.paidAnotherWayTaskId === closeId);
  return {
    awaitingOfficerCents: own.reduce((sum, note) => sum + note.awaitingOfficerCents, 0),
    noneNeededCents: own.reduce((sum, note) => sum + note.noneNeededCents, 0),
  };
}

/** Who holds a card note back: an officer still to answer, or an officer's "none needed". */
export type CardRefundVoidHolder = "officer" | "none-needed";

/** What may still be raised of an ask, and why the rest is held, where a voided note holds any back. */
export interface UnheldGap {
  unheldCents: number;
  /** `cardRefundVoidHeldMessage`, or null when nothing is held. */
  heldMessage: string | null;
  heldBy: CardRefundVoidHolder | null;
}

function lessHeld(gapCents: number, shares: CardRefundVoidShares): UnheldGap {
  const heldCents = heldShareCents(shares);
  if (heldCents === 0) return { unheldCents: gapCents, heldMessage: null, heldBy: null };
  return { unheldCents: gapCents - heldCents, heldMessage: cardRefundVoidHeldMessage(shares), heldBy: shares.awaitingOfficerCents > 0 ? "officer" : "none-needed" };
}

/** A "Paid another way" close's uncovered share, less what its own voided notes hold back. */
export async function readUnheldCloseGap(db: HoldStore, paymentId: string, closeId: string, uncoveredCents: number): Promise<UnheldGap> {
  return lessHeld(uncoveredCents, await readCloseVoidShares(db, paymentId, closeId));
}

/** The card gap (`cardRefundGapCents`), less what a voided note holds back. */
export async function readUnheldCardRefundGap(db: HoldStore, paymentId: string, cardGapCents: number): Promise<UnheldGap> {
  return lessHeld(cardGapCents, (await readCardRefundVoidHold(db, paymentId, cardGapCents)).card);
}

/**
 * The same of a payment-wide gap, for a caller that caps an ask rather than
 * measuring the whole gap (`readRefundCreditNoteGap` does that). With nothing
 * held the gap comes back untouched, closes' cash and all, as such a caller
 * read it before; with something held, the closes' cash is taken off too, so
 * the held refund is never filled from it.
 */
export async function readUnheldCardGap(db: HoldStore, paymentId: string, uncoveredCents: number): Promise<UnheldGap> {
  if (uncoveredCents <= 0) return lessHeld(0, NOTHING);
  const cardGapCents = cardRefundGapCents(uncoveredCents, await readPaidAnotherWayUncoveredCents(db, paymentId));
  const gap = await readUnheldCardRefundGap(db, paymentId, cardGapCents);
  return gap.heldBy !== null ? gap : lessHeld(uncoveredCents, NOTHING);
}
