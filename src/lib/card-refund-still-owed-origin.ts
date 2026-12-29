import type { Prisma } from "@prisma/client";

import { cardRefundStillOwedSource, type CardRefundStillOwedSource } from "@/lib/card-refund-still-owed-keys";
import { cardRefundPaidAnotherWayClosesWhere, paidAnotherWayUnpaidCents, paymentRecoveryOperationIdOfPaidAnotherWay } from "@/lib/manual-refund-task-settlement-rules";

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
 * close closed, or the one its undone answer had paid (which the key names itself where that answer paid several). A key that names no such row, or whose record is gone, is left out.
 * One query for the answers and one for the closes, however many keys, and neither when none need it.
 */
export async function readCardRefundCarriedFrom(store: CardRefundCarriedFromStore, idempotencyKeys: readonly string[]): Promise<Map<string, string>> {
  const sources = idempotencyKeys.flatMap((key) => {
    const source = cardRefundStillOwedSource(key);
    return source ? [{ key, source }] : [];
  });
  const answerIds = sources.flatMap(({ source }) => (source.kind === "undone-answer" && source.closedOperationId === undefined ? [source.answerId] : []));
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
      const from = source.kind === "part-close" ? fromByLink.get(source.recordId) : (source.closedOperationId ?? fromByLink.get(source.answerId));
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
  return carriedToOf(rows, await readCardRefundCarriedFrom(store, rows.map((row) => row.idempotencyKey)));
}

/** `INV-SSOT`: links already read (`readCardRefundCarriedFrom`), forward. */
export function carriedToOf<Row extends { id: string; idempotencyKey: string }>(rows: readonly Row[], from: ReadonlyMap<string, string>): Map<string, Row[]> {
  const to = new Map<string, Row[]>();
  for (const row of rows) {
    const sourceId = from.get(row.idempotencyKey);
    if (sourceId) to.set(sourceId, [...(to.get(sourceId) ?? []), row]);
  }
  return to;
}

/** The bank payments that closed these rows "Paid another way", by row (`INV-SSOT`): when, what each paid, and what the club kept of the row. */
export async function readCardRefundBankCloses(store: Pick<Prisma.TransactionClient, "manualRefundTask">, operationIds: readonly string[]) {
  const closes = await store.manualRefundTask.findMany({
    where: cardRefundPaidAnotherWayClosesWhere(operationIds),
    select: { kind: true, occurrenceKey: true, createdAt: true, amountCents: true, raisedAmountCents: true },
  });
  const closed = closes.flatMap((close) => {
    const operationId = paymentRecoveryOperationIdOfPaidAnotherWay(close);
    return operationId ? [{ ...close, operationId }] : [];
  });
  return {
    bankCloses: new Map(closed.map((close) => [close.operationId, { closedAt: close.createdAt, paidCents: close.amountCents ?? 0 }])),
    // A close whose rest is still owed records only what it paid, so nothing reads as kept.
    keptAtClose: new Map(closed.map((close) => [close.operationId, paidAnotherWayUnpaidCents(close)])),
  };
}
