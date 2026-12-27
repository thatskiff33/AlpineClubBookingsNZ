import type { Prisma } from "@prisma/client";

import { cardRefundStillOwedSource, type CardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { paymentRecoveryOperationIdOfPaidAnotherWay } from "@/lib/manual-refund-task-settlement-rules";
import { parseRefundAllocationPlan } from "@/lib/refund-allocation-plan";

/**
 * #4516 review M4 (`INV-SSOT`): THE ROW A STILL-OWED REST WAS FIRST OWED ON. A part "Paid another way" close that
 * leaves the rest owed carries it to a row of its own (`card_refund_still_owed_<record>`), whose key names only the
 * close's record. Everything a reader decides from the row it came from - which debt it pays, whether it refunds a
 * late capture, whether a card note in Xero already answers a failed refund in it, whether it is the cancel's own
 * card part - is decided on that origin, followed back through each close (a still-owed rest can be part closed
 * again). #5535: so is the debt of a dashboard-refund match undone after its row closed, followed through the undone
 * answer to that row; a chain may mix both. Null for any other row, and where a link in the chain is gone.
 */
export const CARD_REFUND_STILL_OWED_ORIGIN_SELECT = {
  id: true,
  type: true,
  idempotencyKey: true,
  stripeKeyPrefix: true,
  bookingId: true,
  paymentId: true,
  paymentIntentId: true,
  amountCents: true,
  allocationPlan: true,
} as const;
export type CardRefundStillOwedOrigin = Prisma.PaymentRecoveryOperationGetPayload<{ select: typeof CARD_REFUND_STILL_OWED_ORIGIN_SELECT }>;

type OriginStore = CardRefundCarriedFromStore & Pick<Prisma.TransactionClient, "paymentRecoveryOperation">;

/** What reads the links: a part close's record, and an undone answer. */
export type CardRefundCarriedFromStore = Pick<Prisma.TransactionClient, "manualRefundTask" | "cardRefundDashboardAnswer">;

/**
 * THE ONE READING OF A LINK (`INV-SSOT`): for each still-owed row's key, the id of the row its debt came off - the one its
 * close closed, or the one its undone answer had paid. A key that names no such row, or whose record is gone, is left out.
 * One query for the answers and one for the closes, however many keys, and neither when none need it.
 */
export async function readCardRefundCarriedFrom(store: CardRefundCarriedFromStore, idempotencyKeys: readonly string[]): Promise<Map<string, string>> {
  const sources = idempotencyKeys.flatMap((key) => {
    const source = cardRefundStillOwedSource(key);
    return source ? [{ key, source }] : [];
  });
  const answerIds = sources.flatMap(({ source }) => (source.kind === "undone-answer" ? [source.answerId] : []));
  const recordIds = sources.flatMap(({ source }) => (source.kind === "part-close" ? [source.recordId] : []));
  const answers = answerIds.length
    ? await store.cardRefundDashboardAnswer.findMany({ where: { id: { in: answerIds } }, select: { id: true, paymentRecoveryOperationId: true } })
    : [];
  const records = recordIds.length
    ? await store.manualRefundTask.findMany({ where: { id: { in: recordIds } }, select: { id: true, kind: true, occurrenceKey: true } })
    : [];
  const fromByLink = new Map([
    ...answers.map((answer) => [answer.id, answer.paymentRecoveryOperationId] as const),
    ...records.map((record) => [record.id, paymentRecoveryOperationIdOfPaidAnotherWay(record)] as const),
  ]);
  return new Map(
    sources.flatMap(({ key, source }) => {
      const from = fromByLink.get(source.kind === "undone-answer" ? source.answerId : source.recordId);
      return from ? [[key, from] as const] : [];
    }),
  );
}

export async function cardRefundStillOwedOrigin(store: OriginStore, idempotencyKey: string): Promise<CardRefundStillOwedOrigin | null> {
  return (await cardRefundStillOwedChain(store, idempotencyKey))?.origin ?? null;
}

/**
 * That row, what first carried the debt off it (`by`: a part close, or the Undo of its match), and every row it came off, nearest
 * first. However long the chain: a debt lost past some number of links would leave the member-money journal with no
 * debt to settle. Each link was raised after the row it names, so no chain comes back on itself; one that did (damaged
 * rows) is refused, never walked forever.
 */
export async function cardRefundStillOwedChain(
  store: OriginStore,
  idempotencyKey: string,
): Promise<{ origin: CardRefundStillOwedOrigin; by: CardRefundStillOwedSource["kind"]; rows: CardRefundStillOwedOrigin[] } | null> {
  const rows: CardRefundStillOwedOrigin[] = [];
  let key = idempotencyKey;
  let source = cardRefundStillOwedSource(key);
  while (source !== null) {
    const operationId = (await readCardRefundCarriedFrom(store, [key])).get(key);
    if (!operationId) return null;
    const closed = await store.paymentRecoveryOperation.findUnique({ where: { id: operationId }, select: CARD_REFUND_STILL_OWED_ORIGIN_SELECT });
    if (!closed || rows.some((row) => row.id === closed.id)) return null;
    rows.push(closed);
    const by = source.kind;
    key = closed.idempotencyKey;
    source = cardRefundStillOwedSource(key);
    if (source === null) return { origin: closed, by, rows };
  }
  return null;
}

/** Every row a debt came off, by id, nearest first: none for a row no Undo or part close raised, which reads nothing. */
export async function cardRefundCameOffRowIds(store: OriginStore, idempotencyKey: string): Promise<string[]> {
  if (cardRefundStillOwedSource(idempotencyKey) === null) return [];
  return (await cardRefundStillOwedChain(store, idempotencyKey))?.rows.map((row) => row.id) ?? [];
}

/**
 * The rows an undone match's debt came off, nearest first, among a payment's rows already read. It stops at a part
 * close: what that close left owed is a debt no bank transfer paid.
 */
export async function undoneMatchRowIds(store: CardRefundCarriedFromStore, rows: ReadonlyArray<{ id: string; idempotencyKey: string }>, rowId: string): Promise<string[]> {
  const ids: string[] = [];
  let row = rows.find((each) => each.id === rowId);
  while (row && cardRefundStillOwedSource(row.idempotencyKey)?.kind === "undone-answer") {
    const from: string | undefined = (await readCardRefundCarriedFrom(store, [row.idempotencyKey])).get(row.idempotencyKey);
    if (!from || ids.includes(from)) break;
    ids.push(from);
    row = rows.find((each) => each.id === from);
  }
  return ids;
}

/**
 * The same links read forward: for each of a payment's rows, the rows that carry debt off it - the rest a part close left
 * owed, and each undone match's. A link is read from the row it raised, so a row nothing was carried off has no entry.
 */
export async function cardRefundCarriedTo<Row extends { id: string; idempotencyKey: string }>(store: CardRefundCarriedFromStore, rows: readonly Row[]): Promise<Map<string, Row[]>> {
  const from = await readCardRefundCarriedFrom(store, rows.map((row) => row.idempotencyKey));
  const to = new Map<string, Row[]>();
  for (const row of rows) {
    const sourceId = from.get(row.idempotencyKey);
    if (sourceId) to.set(sourceId, [...(to.get(sourceId) ?? []), row]);
  }
  return to;
}

/**
 * #5535: every row raised because a refund of one of these rows failed
 * (`madeByOperationId`), and every row raised for one of those in turn. One debt
 * can have two refunds in Stripe - the app's own, whose reply was lost, and a
 * dashboard refund that answered it. When the second fails, its debt moves to a
 * row of its own, and an officer may pay THAT row by bank before the first fails
 * too. The close is then on the raised row, not on the row that made the refund.
 * Where an Undo moved a maker's own debt is `movedDebt`'s to say, slice by slice:
 * a row an Undo raised names its maker too, but only for the version before this
 * one, and following it would hold another part of that maker's refund that fails.
 * Appeal outcomes supply the explicit carry links too: they follow the whole appeal, not one slice.
 * No Undo moves a debt off a raised row: a failed-later row refuses it (`closedMatchUndo`).
 */
export function rowsRaisedFor(
  rows: ReadonlyArray<Pick<CardRefundStillOwedOrigin, "id" | "idempotencyKey" | "allocationPlan">>,
  makerIds: ReadonlyArray<string | null>,
  carriedFrom?: ReadonlyMap<string, string>,
): string[] {
  const makers = new Set(makerIds);
  const raised = new Set<string>();
  for (let before = -1; before !== raised.size; ) {
    before = raised.size;
    for (const row of rows) {
      const origin = carriedFrom?.get(row.idempotencyKey);
      if (origin && (makers.has(origin) || raised.has(origin))) raised.add(row.id);
      if (raised.has(row.id) || cardRefundStillOwedSource(row.idempotencyKey)?.kind === "undone-answer") continue;
      const madeBy = (parseRefundAllocationPlan(row.allocationPlan) ?? []).flatMap((slice) => slice.madeByOperationId ?? []);
      if (madeBy.some((id) => makers.has(id) || raised.has(id))) raised.add(row.id);
    }
  }
  return [...raised];
}
