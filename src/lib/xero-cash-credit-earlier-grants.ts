/**
 * #5204 (named acceptance item of 22 Nov 2026): ordinary credit an officer may
 * already have granted for the same money a Xero overpayment or prepayment
 * holds. Before conversion existed, finance could only give a member their
 * own money back as an ordinary grant under "Member's own money (overpayment,
 * double charge)", which raises a credit note. Xero's balance on the document
 * does not fall when that happens, so the balance alone cannot show it.
 *
 * Nothing links such a grant to a document, so the app cannot tell a grant for
 * this payment from one for other money (a double card charge, say). It
 * therefore counts, against each document, every positive grant, approved or
 * still pending, that could have been for it:
 * - the grant's account is "Member's own money", or none (requests made before
 *   the account was chosen, #4431, cannot be told apart either);
 * - it converts no document itself;
 * - its member is the one linked to the document's Xero contact now;
 * - it was approved (a pending one: asked for) on or after the document's
 *   date, in the club's calendar (a document with no date counts every one).
 * A grant counts net of what officers deducted from its own credit (#5682,
 * `xero-cash-credit-grant-deductions.ts`), which removes the duplicate, and in
 * full however much of it was since spent or voided. The conversion's cap
 * holds those cents back and the finance queue flags the document
 * (`xero-cash-credit-mismatches.ts`), saying which cents are still pending:
 * those are not the member's money yet. It errs toward holding back: finance
 * applies what the cap holds back by hand in Xero, as before #5204.
 *
 * Finance can mark a grant's overlap with a document as sorted in Xero
 * (`INV-PAY-187`, `xero-cash-credit-overlap-mark.ts`). A mark is a request
 * like these, but adds no credit, so it is never counted as a grant. An
 * approved one that was not withdrawn ends the advice to deduct for its cents
 * on every document, because one grant is one payment's money; it never frees
 * room to convert.
 *
 * An approved deduction can name its grant and its document too (`INV-PAY-187`,
 * `xero-cash-credit-named-deduction.ts`). It ends the advice for its cents of
 * that grant on every document, as a mark does. Unlike a mark it moved credit
 * off one document, whose balance in Xero still holds the money until finance
 * resolves it: so the grant goes on holding those cents back there, whoever
 * the document's contact is linked to now, and no longer holds them back on
 * its other documents, which would hold the same cents twice.
 *
 * A grant with its own Xero receipt still counts against older documents on
 * the contact. Its own receipt is protected separately by APP_RECEIPT.
 */
import type { AdminCreditGrantAccount, Prisma, XeroCashCreditKind } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, clubCalendarDateOf, compareCalendarDates, type CalendarDate } from "@/lib/club-time";
import { readClubTimeZoneThrough, type ClubTimeSettingsDelegate } from "@/lib/club-time-zone-runtime";
import { creditGrantedAt, NAMED_DEDUCTION_WHERE, OVERLAP_MARK_WHERE, ownMoneyConfirmedDocumentIds } from "@/lib/admin-credit-grant-account";
import { GRANT_OWN_CREDIT_SELECT, grantOwnDeductions } from "@/lib/xero-cash-credit-grant-deductions";

/** A document as the earlier-grant count reads it: its contact and its date in Xero. */
export interface EarlierGrantDocument {
  id: string;
  xeroContactId: string;
  documentDate: Date | null;
}

/** The grant account for a member's own money, as grants before #5527 named it. */
const OWN_MONEY_ACCOUNT = "MEMBER_OWN_MONEY" as const satisfies AdminCreditGrantAccount;

/** Approved or pending grants that may be for money a document holds: not a conversion or a mark, own money or no account chosen. */
export const EARLIER_OWN_MONEY_GRANT_WHERE = {
  status: { in: ["APPROVED", "PENDING"] },
  amountCents: { gt: 0 },
  xeroCashCreditId: null,
  overlapGrantRequestId: null,
  NOT: { status: "APPROVED", ownMoneyReceiptAccount: { not: null }, approvedCredit: { is: null } },
  OR: [{ grantAccount: OWN_MONEY_ACCOUNT }, { grantAccount: null }],
} as const satisfies Prisma.AdminCreditAdjustmentRequestWhereInput;

/** The requests naming a grant that count: approved and never withdrawn, or still waiting for a second officer. */
const LIVE_NAMING_REQUEST_WHERE = {
  status: { in: ["PENDING", "APPROVED"] },
  overlapWithdrawnAt: null,
} as const satisfies Prisma.AdminCreditAdjustmentRequestWhereInput;

/** Those of them that are marks. */
const LIVE_OVERLAP_MARK_WHERE = { ...OVERLAP_MARK_WHERE, ...LIVE_NAMING_REQUEST_WHERE } as const satisfies Prisma.AdminCreditAdjustmentRequestWhereInput;

const LIVE_MARK_SELECT = {
  id: true, amountCents: true, status: true, overlapXeroCashCredit: { select: { id: true, kind: true, documentDate: true, totalCents: true, remainingCents: true } },
} as const satisfies Prisma.AdminCreditAdjustmentRequestSelect;

/** A live mark's row as its readers use it; none for a row that names no document, which a check constraint forbids. */
const liveMark = ({ id, amountCents, status, overlapXeroCashCredit: document }: Prisma.AdminCreditAdjustmentRequestGetPayload<{ select: typeof LIVE_MARK_SELECT }>): GrantOverlapMark[] =>
  document === null ? [] : [{ requestId: id, amountCents, pending: status === "PENDING", document: {
    id: document.id, kind: document.kind, documentDate: document.documentDate ? calendarDateOfDateOnlyInstant(document.documentDate) : null, totalCents: document.totalCents, remainingCents: document.remainingCents,
  } }];

type EarlierGrantDb = Prisma.TransactionClient & { clubTimeSettings?: ClubTimeSettingsDelegate };

/** Finance's mark that a grant's overlap with a document was sorted in Xero, while it is waiting for approval or in force. */
export interface GrantOverlapMark {
  requestId: string;
  amountCents: number;
  /** Waiting for a second officer: it changes nothing yet. */
  pending: boolean;
  /** The document it was recorded against. */
  document: { id: string; kind: XeroCashCreditKind; documentDate: CalendarDate | null; totalCents: number; remainingCents: number };
}

/** One ordinary grant that may already be a document's money, and what is left of it to count. */
export interface EarlierGrant {
  /** The grant's request. */
  requestId: string;
  memberId: string;
  amountCents: number;
  /** When it became credit, in the club's calendar; when it was asked for, while pending. */
  grantedOn: CalendarDate;
  /** Still waiting for approval: held back, but not yet the member's credit. */
  pending: boolean;
  /** #5527: its approver confirmed, on the record, it was different money from this document. */
  confirmedDifferent: boolean;
  /** What it holds back from conversion: the grant, less deductions of its own credit nothing can cancel, and less what deductions naming it already hold back on another document. */
  roomCents: number;
  /** What may still need deducting: the grant, less every deduction of its own credit that may stand, and less the approved deductions naming it. */
  adviceCents: number;
  /** ALP-1205: its cents that approved deductions naming it took from this document's credit. Xero holds them on the document until finance resolves them there. */
  namedHereCents: number;
  /** #5682: finance's marks on it. The approved ones come off `adviceCents` ({@link unmarkedAdviceCents}), never off `roomCents`. */
  marks: readonly GrantOverlapMark[];
  /** ALP-1205: the deductions naming it, on any document, their cents positive. A waiting one changes no figure here. */
  namedDeductions: readonly GrantOverlapMark[];
}

/** A mark recorded against a document, with the grant it names. */
export interface DocumentOverlapMark {
  mark: GrantOverlapMark;
  grant: Pick<EarlierGrant, "requestId" | "memberId" | "amountCents" | "grantedOn">;
}

/**
 * The marks recorded against each document, oldest first, whoever its contact is linked to now: finance settled them
 * on that document in Xero, and a later re-link does not change that. The approved ones count as settled there, so
 * every one is listed too: a mark made by mistake must be there to withdraw.
 */
export async function overlapMarksByDocument(db: EarlierGrantDb, documentIds: readonly string[]): Promise<Map<string, DocumentOverlapMark[]>> {
  const marks = await db.adminCreditAdjustmentRequest.findMany({
    where: { ...LIVE_OVERLAP_MARK_WHERE, overlapXeroCashCreditId: { in: [...documentIds] } },
    select: { ...LIVE_MARK_SELECT, overlapGrantRequest: { select: { id: true, memberId: true, amountCents: true, reviewedAt: true, createdAt: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const byDocument = new Map<string, DocumentOverlapMark[]>();
  if (marks.length === 0) return byDocument;
  const zone = await readClubTimeZoneThrough(db);
  for (const { overlapGrantRequest: grant, ...row } of marks) {
    if (!grant) continue;
    for (const mark of liveMark(row)) {
      const listed = byDocument.get(mark.document.id) ?? [];
      listed.push({ mark, grant: { requestId: grant.id, memberId: grant.memberId, amountCents: grant.amountCents, grantedOn: clubCalendarDateOf(creditGrantedAt(grant), zone) } });
      byDocument.set(mark.document.id, listed);
    }
  }
  return byDocument;
}

/** The cents of the marks, or deductions naming a grant, in force: a waiting one changes nothing yet. */
export const approvedMarkCents = (marks: readonly GrantOverlapMark[]): number => marks.reduce((sum, mark) => sum + (mark.pending ? 0 : mark.amountCents), 0);

/** The cents of a grant that may still need deducting, once finance's approved marks are taken off. */
export function unmarkedAdviceCents(grant: Pick<EarlierGrant, "adviceCents" | "marks">): number {
  return Math.max(0, grant.adviceCents - approvedMarkCents(grant.marks));
}

/**
 * A grant's open cents, given once to the approved deductions naming it, oldest first, per document id. Deducting the
 * grant's own credit as well can leave fewer open than those deductions name, and no cent may count on two documents.
 */
function openCentsByNamedDocument(openCents: number, namedDeductions: readonly GrantOverlapMark[]): Map<string, number> {
  const byDocument = new Map<string, number>();
  let leftCents = Math.max(0, openCents);
  for (const { pending, amountCents, document } of namedDeductions) {
    if (pending) continue;
    const cents = Math.min(leftCents, amountCents);
    leftCents -= cents;
    byDocument.set(document.id, (byDocument.get(document.id) ?? 0) + cents);
  }
  return byDocument;
}

/** How many credit rows each member has. No row is ever deleted, so between two equal counts no merge moved any to or from them. */
const creditRowCounts = async (db: Pick<Prisma.TransactionClient, "memberCredit">, memberIds: readonly string[]): Promise<string> =>
  JSON.stringify((await db.memberCredit.groupBy({ by: ["memberId"], where: { memberId: { in: [...memberIds] } }, _count: { _all: true }, orderBy: { memberId: "asc" } }))
    .map((row) => [row.memberId, row._count._all]));

/** Which grants a read found, and whose each one is. */
const grantHolders = (grants: readonly { id: string; memberId: string }[]): string => JSON.stringify(grants.map((grant) => [grant.id, grant.memberId]));

/**
 * Per document id, the ordinary grants that may already be its money. Null when
 * a member merge may have committed under the read: the caller reads again. Any
 * other new grant, or credit row of a grant's member, answers null as well.
 */
export async function earlierOwnMoneyGrantsByDocument(
  db: EarlierGrantDb,
  documents: readonly EarlierGrantDocument[],
): Promise<Map<string, EarlierGrant[]> | null> {
  const byDocument = new Map<string, EarlierGrant[]>(documents.map((document) => [document.id, []]));
  const contactIds = [...new Set(documents.map((document) => document.xeroContactId))];
  if (contactIds.length === 0) return byDocument;
  const members = await db.member.findMany({ where: { xeroContactId: { in: contactIds } }, select: { id: true, xeroContactId: true } });
  const documentIds = documents.map((document) => document.id);
  const whichGrants = {
    // The linked members' grants, and those a deduction from one of these documents names: a re-link does not undo it.
    where: { ...EARLIER_OWN_MONEY_GRANT_WHERE, AND: [{ OR: [
      { memberId: { in: members.map((member) => member.id) } },
      { overlapMarks: { some: { ...NAMED_DEDUCTION_WHERE, status: "APPROVED", overlapXeroCashCreditId: { in: documentIds } } } },
    ] }] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  } satisfies Prisma.AdminCreditAdjustmentRequestFindManyArgs;
  const grants = await db.adminCreditAdjustmentRequest.findMany({
    ...whichGrants,
    select: { ...GRANT_OWN_CREDIT_SELECT, status: true, reviewedAt: true, createdAt: true, ownMoneyGrantConfirmation: true,
      // Marks and deductions both name the grant through this relation; the sign says which (`adjustmentIsOverlapMark`).
      overlapMarks: {
        where: LIVE_NAMING_REQUEST_WHERE,
        select: LIVE_MARK_SELECT,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      } },
  });
  if (grants.length === 0) return byDocument;
  // What was deducted from a grant's own credit is found by its member, whose key the caller may not hold: a grant a
  // deduction names stays here after its document's contact is re-linked. So a merge can commit between these reads
  // (ALP-1212). Of a member merged away it leaves no deduction to find, and the grant counts in full: the grant's
  // member id shows it. To one merged into it can add another member's deduction whose own grant or lot was not read,
  // and too little is held back: the grants found show the first, the count of the members' credit rows the second.
  const grantMemberIds = [...new Set(grants.map((grant) => grant.memberId))];
  const creditRowsBefore = await creditRowCounts(db, grantMemberIds);
  const deductions = await grantOwnDeductions(db, grants);
  const creditRowsAfter = await creditRowCounts(db, grantMemberIds);
  const grantsNow = await db.adminCreditAdjustmentRequest.findMany({ ...whichGrants, select: { id: true, memberId: true } });
  if (creditRowsBefore !== creditRowsAfter || grantHolders(grants) !== grantHolders(grantsNow)) return null;
  // The club's calendar, read through the caller's client (it may hold the member's ledger key).
  const zone = await readClubTimeZoneThrough(db);
  const contactByMember = new Map(members.map((member) => [member.id, member.xeroContactId] as const));
  for (const grant of grants) {
    const grantedOn = clubCalendarDateOf(creditGrantedAt(grant), zone);
    const confirmedDifferentFrom = new Set(ownMoneyConfirmedDocumentIds(grant.ownMoneyGrantConfirmation));
    const deducted = deductions.get(grant.id);
    const naming = grant.overlapMarks.flatMap(liveMark);
    const marks = naming.filter(({ amountCents }) => amountCents > 0);
    const namedDeductions = naming.flatMap((row) => row.amountCents < 0 ? [{ ...row, amountCents: -row.amountCents }] : []);
    const namedCents = approvedMarkCents(namedDeductions);
    // What is left of the grant's own credit to answer for: for the hold-back, and for the advice.
    const openRoomCents = grant.amountCents - (deducted?.settledCents ?? 0);
    const openAdviceCents = grant.amountCents - (deducted?.withReservedCents ?? 0);
    const heldByNamed = openCentsByNamedDocument(openRoomCents, namedDeductions);
    const toResolveByNamed = openCentsByNamedDocument(openAdviceCents, namedDeductions);
    const heldForNamedCents = Math.min(openRoomCents, namedCents);
    for (const document of documents) {
      const matches = contactByMember.get(grant.memberId) === document.xeroContactId
        && !(document.documentDate && compareCalendarDates(grantedOn, calendarDateOfDateOnlyInstant(document.documentDate)) < 0);
      if (!matches && !heldByNamed.has(document.id)) continue;
      const heldHereCents = heldByNamed.get(document.id) ?? 0;
      byDocument.get(document.id)?.push({
        requestId: grant.id,
        memberId: grant.memberId,
        amountCents: grant.amountCents,
        grantedOn,
        pending: grant.status === "PENDING",
        confirmedDifferent: confirmedDifferentFrom.has(document.id),
        roomCents: matches ? openRoomCents - (heldForNamedCents - heldHereCents) : heldHereCents,
        adviceCents: matches ? Math.max(0, openAdviceCents - namedCents) : 0,
        namedHereCents: toResolveByNamed.get(document.id) ?? 0,
        marks,
        namedDeductions,
      });
    }
  }
  return byDocument;
}
