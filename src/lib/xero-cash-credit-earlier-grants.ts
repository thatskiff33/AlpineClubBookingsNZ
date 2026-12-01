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
 * therefore counts, against each document, every approved positive grant that
 * could have been for it:
 * - the grant's account is "Member's own money", or none (requests made before
 *   the account was chosen, #4431, cannot be told apart either);
 * - it converts no document itself;
 * - its member is the one linked to the document's Xero contact now;
 * - it was approved on or after the document's date, in the club's calendar
 *   (a document with no date counts every such grant).
 * The conversion's cap holds those cents back and the finance queue flags the
 * document (`xero-cash-credit-mismatches.ts`). It errs toward holding back:
 * finance applies what the cap holds back by hand in Xero, as before #5204.
 * Read only; never calls Xero.
 */
import type { Prisma } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, clubCalendarDateOf, compareCalendarDates } from "@/lib/club-time";
import { readClubTimeZoneThrough, type ClubTimeSettingsDelegate } from "@/lib/club-time-zone-runtime";

/** A document as the earlier-grant count reads it: its contact and its date in Xero. */
export interface EarlierGrantDocument {
  id: string;
  xeroContactId: string;
  documentDate: Date | null;
}

/** Approved grants that may be for money a document holds: not a conversion, own money or no account chosen. */
export const EARLIER_OWN_MONEY_GRANT_WHERE = {
  status: "APPROVED",
  amountCents: { gt: 0 },
  xeroCashCreditId: null,
  OR: [{ grantAccount: "MEMBER_OWN_MONEY" }, { grantAccount: null }],
} as const satisfies Prisma.AdminCreditAdjustmentRequestWhereInput;

type EarlierGrantDb = Pick<Prisma.TransactionClient, "member" | "adminCreditAdjustmentRequest"> & {
  clubTimeSettings?: ClubTimeSettingsDelegate;
};

/** Per document id, the cents of ordinary grants that may already be its money. */
export async function earlierOwnMoneyGrantCentsByDocument(
  db: EarlierGrantDb,
  documents: readonly EarlierGrantDocument[],
): Promise<Map<string, number>> {
  const byDocument = new Map<string, number>(documents.map((document) => [document.id, 0]));
  const contactIds = [...new Set(documents.map((document) => document.xeroContactId))];
  if (contactIds.length === 0) return byDocument;
  const members = await db.member.findMany({ where: { xeroContactId: { in: contactIds } }, select: { id: true, xeroContactId: true } });
  if (members.length === 0) return byDocument;
  const grants = await db.adminCreditAdjustmentRequest.findMany({
    where: { ...EARLIER_OWN_MONEY_GRANT_WHERE, memberId: { in: members.map((member) => member.id) } },
    select: { memberId: true, amountCents: true, reviewedAt: true, createdAt: true },
  });
  if (grants.length === 0) return byDocument;
  // The club's calendar, read through the caller's client (it may hold the member's ledger key).
  const zone = await readClubTimeZoneThrough(db);
  // Approval is when a grant became credit; a request approved later than it was made counts from then.
  const approved = grants.map((grant) => ({ ...grant, on: clubCalendarDateOf(grant.reviewedAt ?? grant.createdAt, zone) }));
  const contactByMember = new Map(members.map((member) => [member.id, member.xeroContactId] as const));
  for (const document of documents) {
    const from = document.documentDate ? calendarDateOfDateOnlyInstant(document.documentDate) : null;
    let cents = 0;
    for (const grant of approved) {
      if (contactByMember.get(grant.memberId) !== document.xeroContactId) continue;
      if (from && compareCalendarDates(grant.on, from) < 0) continue;
      cents += grant.amountCents;
    }
    byDocument.set(document.id, cents);
  }
  return byDocument;
}
