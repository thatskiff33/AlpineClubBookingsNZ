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
 * A grant counts in full, however much of it was since spent, deducted or
 * voided. The conversion's cap holds those cents back and the finance queue
 * flags the document (`xero-cash-credit-mismatches.ts`), saying which cents
 * are still pending: those are not the member's money yet. It errs toward
 * holding back: finance applies what the cap holds back by hand in Xero, as
 * before #5204; there is no in-app override.
 *
 * The other order is refused at its source: an own-money grant is not
 * approved, nor asked for, while the member holds a lot converted from any
 * document, or their contact has one converted, whatever the document's date
 * ({@link assertOwnMoneyGrantNotConverted}). Both checks run under the
 * member's credit-ledger key, which a conversion's request and approval take
 * too, so neither can pass the other unseen (`INV-LOCK-001`).
 */
import type { AdminCreditGrantAccount, Prisma } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, clubCalendarDateOf, compareCalendarDates } from "@/lib/club-time";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { CONVERTED_LOT_WHERE } from "@/lib/xero-cash-credit-deductions";
import { XERO_CASH_CREDIT_KIND_WORD as KIND_WORD } from "@/lib/xero-cash-credit-problems";
import { readClubTimeZoneThrough, type ClubTimeSettingsDelegate } from "@/lib/club-time-zone-runtime";

/** A document as the earlier-grant count reads it: its contact and its date in Xero. */
export interface EarlierGrantDocument {
  id: string;
  xeroContactId: string;
  documentDate: Date | null;
}

/** The grant account for a member's own money: the one account both checks here read (`INV-SSOT`). */
const OWN_MONEY_ACCOUNT = "MEMBER_OWN_MONEY" as const satisfies AdminCreditGrantAccount;

/** Approved or pending grants that may be for money a document holds: not a conversion, own money or no account chosen. */
export const EARLIER_OWN_MONEY_GRANT_WHERE = {
  status: { in: ["APPROVED", "PENDING"] },
  amountCents: { gt: 0 },
  xeroCashCreditId: null,
  OR: [{ grantAccount: OWN_MONEY_ACCOUNT }, { grantAccount: null }],
} as const satisfies Prisma.AdminCreditAdjustmentRequestWhereInput;

type EarlierGrantDb = Pick<Prisma.TransactionClient, "member" | "adminCreditAdjustmentRequest"> & {
  clubTimeSettings?: ClubTimeSettingsDelegate;
};

/** The cents of ordinary grants that may already be a document's money, and how many of them are still pending. */
export interface EarlierGrantCents {
  cents: number;
  /** Of `cents`, those of requests still waiting for approval: held back, but not yet the member's credit. */
  pendingCents: number;
}

/** Per document id, the cents of ordinary grants that may already be its money. */
export async function earlierOwnMoneyGrantCentsByDocument(
  db: EarlierGrantDb,
  documents: readonly EarlierGrantDocument[],
): Promise<Map<string, EarlierGrantCents>> {
  const byDocument = new Map<string, EarlierGrantCents>(documents.map((document) => [document.id, { cents: 0, pendingCents: 0 }]));
  const contactIds = [...new Set(documents.map((document) => document.xeroContactId))];
  if (contactIds.length === 0) return byDocument;
  const members = await db.member.findMany({ where: { xeroContactId: { in: contactIds } }, select: { id: true, xeroContactId: true } });
  if (members.length === 0) return byDocument;
  const grants = await db.adminCreditAdjustmentRequest.findMany({
    where: { ...EARLIER_OWN_MONEY_GRANT_WHERE, memberId: { in: members.map((member) => member.id) } },
    select: { memberId: true, amountCents: true, status: true, reviewedAt: true, createdAt: true },
  });
  if (grants.length === 0) return byDocument;
  // The club's calendar, read through the caller's client (it may hold the member's ledger key).
  const zone = await readClubTimeZoneThrough(db);
  // Approval is when a grant became credit; a request approved later than it was made counts from then,
  // and a pending one from when it was asked for.
  const approved = grants.map((grant) => ({ ...grant, on: clubCalendarDateOf(grant.reviewedAt ?? grant.createdAt, zone) }));
  const contactByMember = new Map(members.map((member) => [member.id, member.xeroContactId] as const));
  for (const document of documents) {
    const from = document.documentDate ? calendarDateOfDateOnlyInstant(document.documentDate) : null;
    const counted: EarlierGrantCents = { cents: 0, pendingCents: 0 };
    for (const grant of approved) {
      if (contactByMember.get(grant.memberId) !== document.xeroContactId) continue;
      if (from && compareCalendarDates(grant.on, from) < 0) continue;
      counted.cents += grant.amountCents;
      if (grant.status === "PENDING") counted.pendingCents += grant.amountCents;
    }
    byDocument.set(document.id, counted);
  }
  return byDocument;
}

/**
 * Refuse a "Member's own money" grant, at request and at approval, while the
 * member holds a lot converted from a Xero overpayment or prepayment (a merge
 * may have moved it to them), or their Xero contact has one converted, held by
 * whoever holds it now: the grant may be that same money. The document's date
 * does not matter here, because once converted the member has the money. A lot
 * counts however much of it was since spent or deducted; nothing in the app
 * lifts the refusal (#5527 is to change how such grants are recorded). The
 * caller holds the member's credit-ledger key (`lockMemberCreditLedger`), the
 * key a conversion's request and approval take first, so a conversion cannot
 * land between this read and the grant's write. A member merge takes other
 * keys, so a grant approved while a merge commits reads the lot where it was
 * (`CONCURRENCY_AND_LOCKING.md`, a stated limit).
 */
export async function assertOwnMoneyGrantNotConverted(
  tx: Prisma.TransactionClient,
  request: { memberId: string; amountCents: number; grantAccount: string | null; xeroCashCreditId: string | null },
): Promise<void> {
  if (request.amountCents <= 0 || request.xeroCashCreditId || request.grantAccount !== OWN_MONEY_ACCOUNT) return;
  // The credit the member holds, wherever it came from; failing that, credit their current contact's documents back.
  // Each read writes its select and orderBy inline, so the credit-lot order census (`INV-PAY-127`) can read them. The
  // order only makes the lot the refusal names the same every time; no lot is used from it, so it is by id alone.
  const held = await tx.memberCredit.findFirst({
    where: { ...CONVERTED_LOT_WHERE, memberId: request.memberId },
    select: { xeroCashCredit: { select: { kind: true, xeroDocumentId: true } } },
    orderBy: { id: "asc" },
  });
  if (held?.xeroCashCredit) {
    throw new MemberCreditValidationError(ownMoneyGrantRefusal(KIND_WORD[held.xeroCashCredit.kind], held.xeroCashCredit.xeroDocumentId, "MEMBER"));
  }
  const member = await tx.member.findUnique({ where: { id: request.memberId }, select: { xeroContactId: true } });
  if (!member?.xeroContactId) return;
  const onContact = await tx.memberCredit.findFirst({
    where: { ...CONVERTED_LOT_WHERE, xeroCashCredit: { is: { xeroContactId: member.xeroContactId } } },
    select: { xeroCashCredit: { select: { kind: true, xeroDocumentId: true } } },
    orderBy: { id: "asc" },
  });
  if (!onContact?.xeroCashCredit) return;
  throw new MemberCreditValidationError(ownMoneyGrantRefusal(KIND_WORD[onContact.xeroCashCredit.kind], onContact.xeroCashCredit.xeroDocumentId, "CONTACT"));
}

/**
 * What the officer is told when an own-money grant may repeat converted credit: `MEMBER` when the grant's member
 * holds the lot, `CONTACT` when another member does, through a document on this member's Xero contact. The other
 * member is not named, as before (the acting officer may not be allowed to see them): the document is enough to find it.
 */
export function ownMoneyGrantRefusal(word: string, xeroDocumentId: string, holder: "MEMBER" | "CONTACT"): string {
  const opening = holder === "MEMBER"
    ? `This member holds credit converted from Xero ${word} ${xeroDocumentId}, so a "Member's own money" grant cannot be asked for or approved for them: it may give them the same money twice.`
    : `Another member holds credit converted from Xero ${word} ${xeroDocumentId}, which is on this member's Xero contact, so a "Member's own money" grant cannot be asked for or approved for this member: it may give the same money twice.`;
  const forThatPayment = holder === "MEMBER"
    ? `If the grant is for that payment, reject or drop this request: the member already has the credit converted from it, and once this request is gone any part of that payment Xero Unallocated Payments still offers to convert can be converted there.`
    : `If the grant is for that payment, reject or drop this request: that payment's credit is already in the app, and once this request is gone any part of it Xero Unallocated Payments still offers to convert can be converted there.`;
  return `${opening} This applies even after that credit is spent or deducted, until a later app update changes how such grants are recorded. ${forThatPayment} If it is for other money that Xero holds as an overpayment or prepayment, convert that from Xero Unallocated Payments instead. For any other money, such as a double card charge, finance records it directly in Xero; the app will not show it as credit the member can spend.`;
}
