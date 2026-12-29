/**
 * #5204: turning a Xero overpayment or prepayment into member credit, through
 * the two-person credit adjustment (`member-credit.ts`). A conversion is an
 * `AdminCreditAdjustmentRequest` naming the document (`xeroCashCreditId`)
 * instead of a grant account. Approving it writes one positive credit lot
 * backed by the document and raises no credit note: the money is already the
 * member's, in Xero, and is spent by allocating the document (`INV-PAY-167`).
 *
 * THE CAP. A conversion may take no more than the room to convert
 * (`conversionRoom`, `xero-cash-credit-backing.ts`): the document's balance in
 * Xero less the credit already converted from it that Xero still holds, less
 * ordinary "member's own money" grants that may already be the same money
 * (`xero-cash-credit-earlier-grants.ts`). Those grants are found through the contact and
 * date the last refresh saved, and an app receipt's second record through its total too, so a
 * document that reads differently is refused until a refresh (ALP-1278, ALP-1292). A request is checked against the last refresh when
 * it is made. Approval reads the document fresh from Xero, before its
 * transaction, then re-checks under the DOCUMENT'S advisory key
 * ({@link lockXeroCashCreditDocument}), so two approvals of conversions of one
 * document, even for two members after a merge, cannot both fit under one
 * balance (`INV-PAY-173`). While credit from the document is on its way back
 * after a cancel, the room is none: the return removes the allocation in
 * Xero before it records that, so neither side can be read as settled.
 *
 * WHO. The document's contact must be the member's linked Xero contact, now,
 * and the document must be in the club's currency. A queue item with no linked
 * member cannot be converted.
 */
import type { Prisma, XeroCashCreditKind } from "@prisma/client";
import { adjustmentIsNamedDeduction } from "@/lib/admin-credit-grant-account";
import type { ClubFormat } from "@/lib/club-format";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/utils";
import { conversionRoom, loadXeroCashCreditBacking, XeroCashCreditBackingChangedError, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-kind-words";
import { readXeroCashCreditDocument, type XeroCashCreditDocument, type XeroCashCreditReader } from "@/lib/xero-cash-credits";

const DOCUMENT_LOCK_NAMESPACE = "xero-cash-credit-document";

/**
 * The per-document key: `hashtext('xero-cash-credit-document'), hashtext(<XeroCashCredit.id>)`.
 * Taken by a conversion's approval, by the approval of a mark that an overlap
 * was sorted in Xero (#5682, `xero-cash-credit-overlap-mark.ts`), by the
 * approval of a deduction that names the duplicate it is for (ALP-1205,
 * `xero-cash-credit-named-deduction.ts`) and by the stamp of the app's own
 * receipt (#5527, `xero-own-money-overpayment.ts`), each after its members'
 * credit-ledger keys, so it is always the last key any of these transactions
 * takes.
 */
export async function lockXeroCashCreditDocument(tx: Prisma.TransactionClient, xeroCashCreditId: string): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(
      hashtext(${DOCUMENT_LOCK_NAMESPACE}),
      hashtext(${xeroCashCreditId})
    )
  `;
}

/** A document reading as the cap uses it: its balance and currency, and the three facts the saved row must agree with. */
export type DocumentReading = Pick<XeroCashCreditDocument, "xeroContactId" | "documentDate" | "totalCents" | "currencyCode" | "remainingCents">;

/**
 * Refuse a conversion of `amountCents` the reading does not allow: another
 * contact, another currency, or more than the room to convert. Under the document key at
 * approval; a best-effort check against the snapshot when the request is made.
 */
async function assertConversionFits(
  tx: Prisma.TransactionClient,
  input: { memberId: string; xeroCashCreditId: string; kind: XeroCashCreditKind; amountCents: number; reading: DocumentReading; allocatedSince?: Date },
  format: ClubFormat,
): Promise<void> {
  const word = KIND_WORD[input.kind];
  const member = await tx.member.findUnique({ where: { id: input.memberId }, select: { xeroContactId: true } });
  if (!member?.xeroContactId || member.xeroContactId !== input.reading.xeroContactId) {
    throw new MemberCreditValidationError(
      `This ${word} belongs to a Xero contact that is not linked to this member, so it cannot become their credit.`,
    );
  }
  if (input.reading.currencyCode !== format.currencyCode) {
    throw new MemberCreditValidationError(
      `This ${word} is in ${input.reading.currencyCode}, not the club's currency, so it cannot become credit.`,
    );
  }
  const backing = await documentBackingForOfficer(tx, input.xeroCashCreditId, input.reading, { allocatedSince: input.allocatedSince });
  const room = conversionRoom(input.reading.remainingCents, backing);
  if (input.amountCents <= room.cents) return;
  throw new MemberCreditValidationError(conversionRefusal(word, room, format));
}

/**
 * One document's backing for an officer's request or approval, checked against `reading`, the document as the caller saw it.
 * `reading` is null only when Xero no longer holds the document open: there is nothing to compare, and no credit can come from
 * it. A saved row that disagrees, or credit that kept moving while it was read, is the officer's refusal, with what to do next.
 */
export async function documentBackingForOfficer(
  tx: Prisma.TransactionClient,
  xeroCashCreditId: string,
  reading: DocumentReading | null,
  options: { allocatedSince?: Date } = {},
): Promise<XeroCashCreditBacking | undefined> {
  try {
    return (await loadXeroCashCreditBacking(tx, [xeroCashCreditId], { ...options, reading: reading ?? undefined })).get(xeroCashCreditId);
  } catch (error) {
    if (error instanceof XeroCashCreditBackingChangedError) throw new MemberCreditValidationError(error.message);
    throw error;
  }
}

/** Why the room is short, in the words the officer sees (the queue says the same of a row it will not offer). */
function conversionRefusal(word: string, room: ReturnType<typeof conversionRoom>, format: ClubFormat): string {
  if (room.limitedBy === "APP_RECEIPT") {
    return `This ${word} is the receipt the app recorded for a credit of the member's own money, so it is that credit already and cannot be converted.`;
  }
  if (room.limitedBy === "RECEIPT_PENDING") {
    return `A credit of this member's own money is still being recorded in Xero as an overpayment, so nothing on their Xero contact can be converted until it is: the app cannot yet tell that receipt from this ${word}. Try again once the receipt is recorded.`;
  }
  if (room.limitedBy === "RETURNING") {
    return `Credit from this ${word} is still being returned to it after a cancellation. Convert it once the return has finished.`;
  }
  if (room.limitedBy === "EARLIER_OWN_MONEY_GRANT") {
    const left = room.cents === 0 ? `None of this ${word} can be converted` : `Only ${formatCents(room.cents, format)} of this ${word} can be converted`;
    return `${left}: since its date this member was granted ordinary credit that may be the same money (as "Member's own money", or before grants named an account). If that grant was for this ${word}, the member already has the credit. If it was for other money, finance applies the rest of the ${word} by hand in Xero.`;
  }
  return room.cents === 0
    ? `Nothing of this ${word} is left to convert: Xero's balance is already credit in the app.`
    : `Only ${formatCents(room.cents, format)} of this ${word} is left to convert.`;
}

/** The app's snapshot row of a document; refuses one it does not hold. */
export async function xeroCashCreditRow(db: Pick<Prisma.TransactionClient, "xeroCashCredit">, xeroCashCreditId: string) {
  const row = await db.xeroCashCredit.findUnique({
    where: { id: xeroCashCreditId },
    select: { id: true, kind: true, xeroDocumentId: true, xeroContactId: true, documentDate: true, totalCents: true, currencyCode: true, remainingCents: true, syncedAt: true },
  });
  if (!row) throw new MemberCreditValidationError("That Xero overpayment or prepayment was not found. Refresh the list and try again.");
  return row;
}

/**
 * At request time, inside the request's transaction and its member key: the
 * last refresh must show room for it. Approval checks again against Xero.
 */
export async function assertConversionRequestable(
  tx: Prisma.TransactionClient,
  input: { memberId: string; xeroCashCreditId: string; amountCents: number },
  format: ClubFormat,
): Promise<void> {
  const row = await xeroCashCreditRow(tx, input.xeroCashCreditId);
  await assertConversionFits(tx, { ...input, kind: row.kind, reading: row }, format);
}

/** What approval read from Xero before its transaction opened. */
export interface ConversionReading {
  xeroCashCreditId: string;
  kind: XeroCashCreditKind;
  xeroDocumentId: string;
  /** When the read began: an allocation recorded since may still be in the balance it read. */
  readStartedAt: Date;
  /** Null when Xero no longer holds the document open. */
  document: XeroCashCreditDocument | null;
}

export const CONVERSION_READ_FAILED_MESSAGE =
  "Xero could not be read, so this conversion was not approved. Nothing was changed; try again.";
export const OVERLAP_MARK_READ_FAILED_MESSAGE =
  "Xero could not be read, so this mark was not approved. Nothing was changed; try again.";
export const NAMED_DEDUCTION_READ_FAILED_MESSAGE =
  "Xero could not be read, so this deduction was not approved. Nothing was changed; try again.";

/**
 * Before the approval's transaction: the document a conversion turns into
 * credit, one finance marks an overlap with as sorted in Xero
 * (`xero-cash-credit-overlap-mark.ts`), or one a deduction of the duplicate
 * names, read now from Xero. Null for a request that names none, or one this admin cannot approve for this member as it
 * stands (the transaction then refuses it with its own message, and Xero is
 * not called). A provider failure refuses the approval, changing nothing.
 */
export async function readConversionBeforeApproval(
  approval: { requestId: string; memberId: string; adminId: string },
  deps: { db?: typeof prisma; reader?: XeroCashCreditReader; now?: () => Date } = {},
): Promise<ConversionReading | null> {
  const db = deps.db ?? prisma;
  const request = await db.adminCreditAdjustmentRequest.findUnique({
    where: { id: approval.requestId },
    select: { amountCents: true, xeroCashCreditId: true, overlapGrantRequestId: true, overlapXeroCashCreditId: true, memberId: true, status: true, requestedById: true },
  });
  if (!request) return null;
  const xeroCashCreditId = request.xeroCashCreditId ?? request.overlapXeroCashCreditId;
  if (!xeroCashCreditId) return null;
  if (request.memberId !== approval.memberId || request.status !== "PENDING" || request.requestedById === approval.adminId) return null;
  const row = await xeroCashCreditRow(db, xeroCashCreditId);
  const readStartedAt = (deps.now ?? (() => new Date()))();
  let document: XeroCashCreditDocument | null;
  try {
    document = await readXeroCashCreditDocument(row.kind, row.xeroDocumentId, deps.reader);
  } catch {
    throw new MemberCreditValidationError(request.xeroCashCreditId ? CONVERSION_READ_FAILED_MESSAGE
      : adjustmentIsNamedDeduction(request) ? NAMED_DEDUCTION_READ_FAILED_MESSAGE : OVERLAP_MARK_READ_FAILED_MESSAGE);
  }
  return { xeroCashCreditId: row.id, kind: row.kind, xeroDocumentId: row.xeroDocumentId, readStartedAt, document };
}

/**
 * Inside the approval's transaction, after its member key and the request's
 * status checks, before the PENDING -> APPROVED claim: take the document's key
 * and refuse a conversion Xero's balance no longer covers.
 */
export async function assertConversionApprovable(
  tx: Prisma.TransactionClient,
  request: { memberId: string; amountCents: number; xeroCashCreditId: string },
  reading: ConversionReading | null,
  format: ClubFormat,
): Promise<void> {
  if (!reading || reading.xeroCashCreditId !== request.xeroCashCreditId) {
    throw new MemberCreditValidationError(CONVERSION_READ_FAILED_MESSAGE);
  }
  await lockXeroCashCreditDocument(tx, request.xeroCashCreditId);
  if (!reading.document) {
    throw new MemberCreditValidationError(
      `Xero shows this ${KIND_WORD[reading.kind]} as fully used or removed, so there is nothing to convert. Refresh the list from Xero.`,
    );
  }
  await assertConversionFits(
    tx,
    { ...request, kind: reading.kind, reading: reading.document, allocatedSince: reading.readStartedAt },
    format,
  );
}

/**
 * The officers' record of where a conversion's credit comes from: the request
 * names the snapshot row; approval, having read Xero, names the document.
 */
export function conversionAuditClause(xeroCashCreditId: string | null, reading?: ConversionReading | null): string {
  if (!xeroCashCreditId) return "";
  return reading
    ? ` Converted from Xero ${KIND_WORD[reading.kind]} ${reading.xeroDocumentId}; no credit note raised.`
    : ` Converts Xero overpayment or prepayment record ${xeroCashCreditId}.`;
}
