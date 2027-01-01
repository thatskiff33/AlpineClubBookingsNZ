import type { Prisma } from "@prisma/client";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";

/**
 * THE LIVE RECEIPTS OF SUBSCRIPTION CHARGES AND JOINING FEES (#4519, Ledger M7; ALP-1394). A read only. One
 * definition for the doors, the held-cash read and the census (`INV-SSOT`): a
 * receipt is found by the `SUBSCRIPTION` link every receipt of a charge carries,
 * never by amount or date, and one reversed since is not live.
 */
export interface ChargeReceipt {
  chargeId: string;
  eventKey: string;
  kind: "manual" | "xero";
  /** The Xero invoice it was a payment on; null for one recorded by hand. */
  xeroInvoiceId: string | null;
  journalId: string;
  amountCents: number;
  appliedCents: number;
  /** The live events that apply it: reversing them lets the cash go. More than one where it paid more once another payment was deleted. */
  collectionJournalIds: string[];
  /** The leg that carries the cash, and the member it names: whoever owed the charge when the money came in. */
  creditLineId: string;
  memberId: string;
}

const MANUAL_PREFIX = eventKeyPrefixOf(memberMoneyEventKeys.subscriptionManualReceipt);

export async function receiptsOfCharges(db: Pick<Prisma.TransactionClient, "memberMoneySourceLink">, chargeIds: readonly string[]): Promise<ChargeReceipt[]> {
  if (chargeIds.length === 0) return [];
  const links = await db.memberMoneySourceLink.findMany({
    where: { sourceKind: "SUBSCRIPTION", sourceId: { in: [...chargeIds] }, journal: { event: { kind: "RECEIPT" }, reversedBy: null } },
    orderBy: [{ journal: { event: { recordedAt: "asc" } } }, { id: "asc" }],
    select: { sourceId: true, journal: { select: { id: true, event: { select: { eventKey: true } }, lines: {
      where: { account: "MEMBER_RECEIVABLE", side: "CREDIT" },
      select: { id: true, memberId: true, amountCents: true, evidence: true, applications: { where: { reversesApplicationId: null, reversedBy: null }, select: { amountCents: true, journalId: true } } },
    } } } },
  });
  return links.map(({ sourceId, journal }) => {
    const applications = journal.lines.flatMap((line) => line.applications);
    return {
      chargeId: sourceId, eventKey: journal.event.eventKey, kind: journal.event.eventKey.startsWith(MANUAL_PREFIX) ? "manual" as const : "xero" as const,
      journalId: journal.id, xeroInvoiceId: (journal.lines[0]!.evidence as { xeroInvoiceId?: string }).xeroInvoiceId ?? null,
      amountCents: journal.lines.reduce((sum, line) => sum + line.amountCents, 0),
      appliedCents: applications.reduce((sum, application) => sum + application.amountCents, 0),
      collectionJournalIds: applications.map((application) => application.journalId),
      creditLineId: journal.lines[0]!.id, memberId: journal.lines[0]!.memberId!,
    };
  });
}

/** Cash received for each charge that pays nothing, by charge id: what a close leaves held, and any overpayment. Only charges holding some. */
export async function readSubscriptionHeldCents(db: Pick<Prisma.TransactionClient, "memberMoneySourceLink">, chargeIds: readonly string[]): Promise<Map<string, number>> {
  const held = new Map<string, number>();
  for (const receipt of await receiptsOfCharges(db, chargeIds)) {
    const cents = receipt.amountCents - receipt.appliedCents;
    if (cents > 0) held.set(receipt.chargeId, (held.get(receipt.chargeId) ?? 0) + cents);
  }
  return held;
}

/** The Xero payments of these charges this app has retired as deleted, by the record their links sit on. */
export async function retiredPaymentIds(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, localModel: "MembershipSubscriptionCharge" | "MemberJoiningFeeCharge", chargeIds: readonly string[]): Promise<Set<string>> {
  const rows = await db.xeroObjectLink.findMany({ where: { localModel, localId: { in: [...chargeIds] }, xeroObjectType: "PAYMENT", active: false }, select: { xeroObjectId: true } });
  return new Set(rows.map((row) => row.xeroObjectId));
}

/**
 * Joining fees whose Xero invoice is worth reading again: what their live receipts
 * leave unpaid of the amount given, and those still counting a payment whose link this
 * app has retired as deleted.
 */
export async function readJoiningFeesToCheck(db: Pick<Prisma.TransactionClient, "memberMoneySourceLink" | "xeroObjectLink">, chargedCents: ReadonlyMap<string, number>): Promise<{ unpaid: Set<string>; holdingDeleted: Set<string> }> {
  const receipts = await receiptsOfCharges(db, [...chargedCents.keys()]);
  const retired = await retiredPaymentIds(db, "MemberJoiningFeeCharge", [...chargedCents.keys()]);
  const applied = (id: string) => receipts.reduce((sum, receipt) => sum + (receipt.chargeId === id ? receipt.appliedCents : 0), 0);
  return {
    unpaid: new Set([...chargedCents].filter(([id, cents]) => applied(id) < cents).map(([id]) => id)),
    holdingDeleted: new Set(receipts.filter((receipt) => retired.has(receipt.eventKey.split(":").at(-1)!)).map((receipt) => receipt.chargeId)),
  };
}
