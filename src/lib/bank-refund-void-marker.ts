/**
 * THE MARKER A VOIDED REFUND NOTE'S LINK CARRIES once it is done with, and the
 * link fields its readers share. A leaf: the note-raising doors read it
 * (`card-refund-void-hold.ts`) without the scans behind it.
 */
import type { Prisma } from "@prisma/client";

import { asRecord, readNumber, readString } from "@/lib/xero-json";

/**
 * THE ONE READING of the amount a refund-note link itself records
 * (`amountCents`, #1162), from its metadata alone: never negative, and null when
 * it records none (`INV-SSOT-001`).
 */
export function readRefundNoteLinkRecordedCents(metadata: unknown): number | null {
  const recorded = asRecord(metadata)?.amountCents;
  return typeof recorded === "number" && Number.isFinite(recorded) ? Math.max(0, Math.round(recorded)) : null;
}

/** The link metadata key a handled-without-a-follow-up marker lives under. */
export const BANK_REFUND_VOID_MARKER_KEY = "bankRefundVoid";

/**
 * Why a voided note was handled with no nightly follow-up: a spare, answered by
 * a person on Stuck States, or picked in full by a person (each pick raised its
 * own follow-up; the marker says no more picks are owed).
 *
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): on a CARD payment the
 * marker is an officer's answer instead - `fresh-note` (the app makes a new
 * one), `recorded-in-xero` (they made one by hand, recorded with its number) or
 * `none-needed` - or `spare`, a void the payment's other notes already cover
 * (`card-refund-void-hold.ts` says what each does to the payment's gap).
 */
export const BANK_REFUND_VOID_MARKER_OUTCOMES = ["spare", "answered", "picked", "fresh-note", "recorded-in-xero", "none-needed"] as const;
export type BankRefundVoidMarkerOutcome = (typeof BANK_REFUND_VOID_MARKER_OUTCOMES)[number];

export interface BankRefundVoidMarker {
  outcome: BankRefundVoidMarkerOutcome;
  at: string;
  memberId?: string | null;
  note?: string | null;
  /** #6010: the refund money a card answer was about: all a `none-needed` note may ever hold back. */
  amountCents?: number | null;
}

/**
 * #6010: the most a voided CARD note nobody has answered may still hold back,
 * kept when another note of its pool was answered (`freezeOtherVoidShares`), so
 * it can never take the money that answer was about, and when its own "none
 * needed" was taken back (`takeAnswersBack`). Nothing is a real value:
 * a note that held nothing then holds nothing from then on.
 */
export const CARD_REFUND_VOID_SHARE_KEY = "cardRefundVoidShareCents";

export function readCardRefundVoidShareCents(metadata: unknown): number | null {
  return heldCentsOrNull(readNumber(asRecord(metadata)?.[CARD_REFUND_VOID_SHARE_KEY]));
}

/**
 * ALP-1102: the cents of a voided CARD note that have a note of their own by
 * an officer's earlier answers ("a new note", "already made"), added up each
 * time one was taken back to ask about the rest (`takeAnswersBack`). It never
 * comes down. The note may be asked about its own amount less this, or a second
 * return of money would ask again for what the first answer noted. A standing
 * answer is not in it; a share kept under `CARD_REFUND_VOID_SHARE_KEY` is
 * already less this.
 */
export const CARD_REFUND_VOID_SETTLED_KEY = "cardRefundVoidSettledCents";

/** The settled cents a link records: nothing where it records none. */
export function readCardRefundVoidSettledCents(metadata: unknown): number {
  return heldCentsOrNull(readNumber(asRecord(metadata)?.[CARD_REFUND_VOID_SETTLED_KEY])) ?? 0;
}

/** What is left of a voided note's amount once its settled cents are off it; null when the amount cannot be read. */
export function unsettledCardRefundVoidCents(amountCents: number | null, metadata: unknown): number | null {
  return amountCents === null ? null : Math.max(0, amountCents - readCardRefundVoidSettledCents(metadata));
}

/** A recorded share, nothing included, or null where none was recorded. */
export function heldCentsOrNull(cents: number | null | undefined): number | null {
  return typeof cents === "number" && Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

/**
 * #6010: the "none needed" answer taken back from a voided CARD note because a
 * refund on its payment failed since (`settleNoneNeededAfterFailure`), or the
 * nightly run found it overtaken (`settleOutlivedNoneNeeded`), kept so the
 * officer asked again is told what was said. The note holds as if nobody
 * had answered it, up to the amount that answer was about.
 */
export const CARD_REFUND_VOID_ASKED_AGAIN_KEY = "cardRefundVoidAskedAgain";

/** The answer taken back, or null where none was. */
export function readCardRefundVoidAnswerTakenBack(metadata: unknown): BankRefundVoidMarker | null {
  return readMarkerUnder(metadata, CARD_REFUND_VOID_ASKED_AGAIN_KEY);
}

/** The marker a link carries, or null. */
export function readBankRefundVoidMarker(metadata: unknown): BankRefundVoidMarker | null {
  return readMarkerUnder(metadata, BANK_REFUND_VOID_MARKER_KEY);
}

function readMarkerUnder(metadata: unknown, key: string): BankRefundVoidMarker | null {
  const marker = asRecord(asRecord(metadata)?.[key]);
  const read = readString(marker?.outcome);
  const outcome = BANK_REFUND_VOID_MARKER_OUTCOMES.find((known) => known === read);
  const at = readString(marker?.at);
  if (!outcome || !at) return null;
  return {
    outcome,
    at,
    memberId: readString(marker?.memberId),
    note: readString(marker?.note),
    amountCents: readNumber(marker?.amountCents),
  };
}

/** The voided note link's fields every reader needs. */
export const VOIDED_LINK_SELECT = {
  id: true,
  localModel: true,
  localId: true,
  xeroObjectType: true,
  xeroObjectId: true,
  xeroObjectNumber: true,
  role: true,
  active: true,
  metadata: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.XeroObjectLinkSelect;

export type VoidedLink = Prisma.XeroObjectLinkGetPayload<{ select: typeof VOIDED_LINK_SELECT }>;
