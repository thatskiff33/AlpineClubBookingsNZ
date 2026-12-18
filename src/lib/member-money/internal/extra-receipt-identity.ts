import type { Prisma } from "@prisma/client";
import { exactPrefix } from "../../prisma-exact-prefix";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";

export const extraSettlementLine = { side: "SETTLEMENT", kind: "BANK_RECEIPT" } as const;

export function extraReceiptIdentity(transactionId: string) {
  const current = memberMoneyEventKeys.organiserExtraReceipt(transactionId);
  const legacy = (lineId: string) => memberMoneyEventKeys.receipt(transactionId, lineId);
  const prefix = eventKeyPrefixOf(legacy);
  return {
    current,
    where: { OR: [{ eventKey: current }, { eventKey: exactPrefix(prefix) }] },
    keyFor: (eventKey: string) => eventKey === current ? current : legacy(eventKey.slice(prefix.length)),
  };
}

export async function extraReceiptEvents(tx: Prisma.TransactionClient, transactionId: string) {
  const identity = extraReceiptIdentity(transactionId);
  const events = await tx.memberMoneyEvent.findMany({ where: identity.where,
    select: { eventKey: true, journal: { select: { id: true, reversedBy: { select: { id: true } } } } },
    orderBy: { eventKey: "asc" } });
  return events.map(({ eventKey, journal }) => ({ eventKey: identity.keyFor(eventKey), journal }));
}
