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
 * The other order no longer arises (#5527, owner decision F1): a new credit
 * of a member's own money is a receive overpayment the app creates and links
 * to its lot, so it cannot become credit a second time by conversion
 * (`conversionRoom`'s APP_RECEIPT), and a "Member's own money" request from
 * before then can no longer be approved (`adjustmentIsLegacyOwnMoneyGrant`).
 * The blanket refusal #5641 put on own-money grants while the member, or
 * their contact, held converted credit is retired with it: earlier converted
 * credit is not evidence that a new receipt is the same money. What the app
 * can see of a receipt recorded twice is `own-money-receipt-findings.ts`.
 * This hold-back stays for the grants approved before #5527.
 */
import type { AdminCreditGrantAccount, Prisma } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, clubCalendarDateOf, compareCalendarDates } from "@/lib/club-time";
import { readClubTimeZoneThrough, type ClubTimeSettingsDelegate } from "@/lib/club-time-zone-runtime";

/** A document as the earlier-grant count reads it: its contact and its date in Xero. */
export interface EarlierGrantDocument {
  id: string;
  xeroContactId: string;
  documentDate: Date | null;
}

/** The grant account for a member's own money, as grants before #5527 named it. */
const OWN_MONEY_ACCOUNT = "MEMBER_OWN_MONEY" as const satisfies AdminCreditGrantAccount;

/** Approved or pending grants that may be for money a document holds: not a conversion, own money or no account chosen. */
export const EARLIER_OWN_MONEY_GRANT_WHERE = {
  status: { in: ["APPROVED", "PENDING"] },
  amountCents: { gt: 0 },
  xeroCashCreditId: null,
  // #5527: a receipt request has its own overpayment in Xero; a document like it is checked by
  // `own-money-receipt-findings.ts` instead.
  ownMoneyReceiptAccount: null,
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
