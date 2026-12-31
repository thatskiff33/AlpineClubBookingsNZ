import type { Prisma } from "@prisma/client";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";

/**
 * THE LIVE RECEIPTS OF SUBSCRIPTION CHARGES (#4519, Ledger M7). A read only. One
 * definition for the doors, the held-cash read and the census (`INV-SSOT`): a
 * receipt is found by the `SUBSCRIPTION` link every receipt of a charge carries,
 * never by amount or date, and one reversed since is not live.
 */
export interface ChargeReceipt {
  chargeId: string;
  eventKey: string;
  kind: "manual" | "xero";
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
      select: { id: true, memberId: true, amountCents: true, applications: { where: { reversesApplicationId: null, reversedBy: null }, select: { amountCents: true, journalId: true } } },
    } } } },
  });
  return links.map(({ sourceId, journal }) => {
    const applications = journal.lines.flatMap((line) => line.applications);
    return {
      chargeId: sourceId, eventKey: journal.event.eventKey, kind: journal.event.eventKey.startsWith(MANUAL_PREFIX) ? "manual" as const : "xero" as const,
      journalId: journal.id,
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
