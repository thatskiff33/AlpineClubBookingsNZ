/**
 * THE CLEARING REPORT'S XERO SIDE (#4997, PR 2b): what the interim Stripe fee
 * and payout poster did with each Stripe fact in the report's range.
 *
 * Read-only. Every fee-bearing transaction, each payout and each payout return
 * in the range gets one state, from its `StripeXeroPosting` record, that
 * record's outbox operation and the facts on its Xero link:
 *
 * - `NOT_QUEUED`: no posting record. Posting is off, the fact is before the
 *   start date or is one the poster never sends (a dispute's fee, a manual
 *   payout, another currency), or the next pass has not run yet;
 * - `QUEUED`, `POSTED`, `CANCELLED`, `FAILED`;
 * - `POSTED_REDATED`: a fee Xero's lock date covered, sent on the first open
 *   day instead;
 * - `HELD_PERIOD_LOCKED`: a payout or return the lock date covered, not sent;
 * - `RESOLVED_IN_XERO`: an officer recorded that the document is in Xero
 *   already (`INV-INT-025`: the row stays FAILED).
 *
 * Two sections name the rows a treasurer acts on. Only a fee is ever re-dated
 * and only a payout or return is ever held (owner, 11 Nov 2026): `stateOf`
 * says which (the hold through `isStripeXeroHeldForLock`, shared with the
 * health line), and each section is the rows in its state.
 */
import type { Prisma, StripeXeroPostingKind } from "@prisma/client";
import { calendarDateOfDateOnlyInstant, requireInstant } from "@/lib/club-time";
import { STRIPE_TRANSACTION_TYPES } from "@/lib/stripe-balance-classification";
import { isStripeXeroHeldForLock, STRIPE_XERO_POSTING_CODES, STRIPE_XERO_POSTING_LOCAL_MODEL, stripeXeroHeldFactsOf } from "@/lib/stripe-xero-posting-payload";
import { stripeFeeCentsOf } from "@/lib/stripe-xero-posting-plan";
import { z } from "zod";

export const STRIPE_XERO_REDATED_SECTION_TITLE = "Re-dated past a Xero lock: check for a hand-typed twin";
export const STRIPE_XERO_HELD_SECTION_TITLE = "Held: period locked in Xero";
export const STRIPE_XERO_HELD_NEXT_STEP =
  "Unlock the period in Xero and press Retry, or use Resolve in Xero with the hand entry's date and amount in the reason. " +
  "While posting is switched off, Retry cancels it without sending it: enter it in Xero by hand, then use Resolve in Xero.";

export type StripeXeroItemState =
  | "NOT_QUEUED" | "QUEUED" | "POSTED" | "POSTED_REDATED" | "HELD_PERIOD_LOCKED" | "RESOLVED_IN_XERO" | "FAILED" | "CANCELLED";

/** One posting record as the snapshot read it, with its operation and the facts on its Xero link. */
export interface ClearingXeroPosting {
  kind: StripeXeroPostingKind;
  stripeId: string;
  amountCents: number;
  /** A `@db.Date` column: its UTC midnight encodes the club day (INV-DATE-010). */
  stripeDate: Date;
  /** `responsePayload` is read only for a hold, and is null on every other row. */
  operation: { status: string; lastErrorCode: string | null; manuallyResolvedAt: Date | null; responsePayload: unknown };
  /** The link's `metadata`, written by the poster when Xero took the document; null before then. */
  facts: unknown;
}

/** The Stripe facts in the report's range that the poster could send, by the id its posting record carries. */
export interface ClearingXeroFact {
  kind: StripeXeroPostingKind;
  stripeId: string;
}

/** The part of the link's facts the report reads; the poster writes them (`xero-stripe-provider-postings.ts`). */
const LINK_FACTS = z.object({ documentDate: z.string(), redated: z.boolean().optional(), lockDay: z.string().nullable().optional() });

const isFee = (posting: Pick<ClearingXeroPosting, "kind">) => posting.kind === "FEE";

function stateOf(posting: ClearingXeroPosting): StripeXeroItemState {
  const operation = posting.operation;
  if (operation.manuallyResolvedAt) return "RESOLVED_IN_XERO";
  if (operation.status === "SUCCEEDED") {
    const facts = LINK_FACTS.safeParse(posting.facts);
    // Only a fee is re-dated: a transfer is sent on its own date or held.
    return isFee(posting) && facts.success && facts.data.redated === true ? "POSTED_REDATED" : "POSTED";
  }
  if (operation.status === "CANCELLED") return "CANCELLED";
  if (operation.status !== "FAILED") return "QUEUED";
  return isStripeXeroHeldForLock({ fee: isFee(posting), status: operation.status, lastErrorCode: operation.lastErrorCode }) ? "HELD_PERIOD_LOCKED" : "FAILED";
}

const dayOf = (posting: ClearingXeroPosting) => calendarDateOfDateOnlyInstant(requireInstant(posting.stripeDate));

/** The report's Xero block, built from what was read. Pure. */
export function buildStripeClearingXero(input: { facts: readonly ClearingXeroFact[]; postings: readonly ClearingXeroPosting[] }) {
  const key = (row: ClearingXeroFact) => `${row.kind}|${row.stripeId}`;
  const postings = new Map(input.postings.map((posting) => [key(posting), posting]));
  const items = input.facts.map((fact) => {
    const posting = postings.get(key(fact));
    if (!posting) return { ...fact, state: "NOT_QUEUED" as StripeXeroItemState, stripeDate: null, amountCents: null };
    const state = stateOf(posting);
    const code = state === "FAILED" || state === "CANCELLED" ? posting.operation.lastErrorCode : null;
    return { ...fact, state, stripeDate: dayOf(posting), amountCents: posting.amountCents, ...(code ? { code } : {}) };
  });

  const ranged = input.facts.flatMap((fact) => postings.get(key(fact)) ?? []);
  const redatedFees = ranged.filter((posting) => stateOf(posting) === "POSTED_REDATED").map((posting) => {
    const facts = LINK_FACTS.parse(posting.facts);
    return { stripeId: posting.stripeId, stripeDate: dayOf(posting), amountCents: posting.amountCents, lockDate: facts.lockDay ?? null, sentDated: facts.documentDate };
  });
  const heldTransfers = ranged.filter((posting) => stateOf(posting) === "HELD_PERIOD_LOCKED").map((posting) => {
    const held = stripeXeroHeldFactsOf(posting.operation.responsePayload);
    return { kind: posting.kind, stripeId: posting.stripeId, stripeDate: dayOf(posting), amountCents: posting.amountCents, lockDate: held?.lockDay ?? null };
  });

  return {
    items,
    redatedFees: { title: STRIPE_XERO_REDATED_SECTION_TITLE, rows: redatedFees },
    heldTransfers: { title: STRIPE_XERO_HELD_SECTION_TITLE, nextStep: STRIPE_XERO_HELD_NEXT_STEP, rows: heldTransfers },
  };
}

/** Which of the range's transactions and payouts the poster could send: a fee, a payout, a payout the bank returned. */
export function stripeClearingXeroFacts(input: {
  transactions: ReadonlyArray<{ id: string; type: string; reportingCategory: string; amountCents: number; feeCents: number }>;
  payouts: ReadonlyArray<{ id: string }>;
}): ClearingXeroFact[] {
  const facts: ClearingXeroFact[] = input.payouts.map((payout) => ({ kind: "PAYOUT", stripeId: payout.id }));
  for (const txn of input.transactions) {
    if (STRIPE_TRANSACTION_TYPES.payoutFailure.includes(txn.type)) facts.push({ kind: "PAYOUT_RETURN", stripeId: txn.id });
    if (stripeFeeCentsOf(txn) !== 0) facts.push({ kind: "FEE", stripeId: txn.id });
  }
  return facts;
}

const ID_PAGE = 5_000;

/** The posting records of these facts, each with its operation and link facts, read inside the report's snapshot. */
export async function readStripeClearingXeroPostings(tx: Prisma.TransactionClient, facts: readonly ClearingXeroFact[]): Promise<ClearingXeroPosting[]> {
  const read: ClearingXeroPosting[] = [];
  for (let start = 0; start < facts.length; start += ID_PAGE) {
    const page = facts.slice(start, start + ID_PAGE);
    const rows = await tx.stripeXeroPosting.findMany({
      where: { OR: (["FEE", "PAYOUT", "PAYOUT_RETURN"] as const).map((kind) => ({ kind, stripeId: { in: page.filter((fact) => fact.kind === kind).map((fact) => fact.stripeId) } })) },
      select: { id: true, kind: true, stripeId: true, amountCents: true, stripeDate: true, operationId: true },
    });
    const operationIds = rows.map((row) => row.operationId);
    const operations = await tx.xeroSyncOperation.findMany({
      where: { id: { in: operationIds } },
      select: { id: true, status: true, lastErrorCode: true, manuallyResolvedAt: true },
    });
    // Only a hold's stored response is read (for its lock date), so only those are fetched: every other row's is
    // Xero's whole answer. `stateOf` still decides what is held; this only narrows what is carried.
    const holds = await tx.xeroSyncOperation.findMany({
      where: { id: { in: operationIds }, lastErrorCode: STRIPE_XERO_POSTING_CODES.periodLocked },
      select: { id: true, responsePayload: true },
    });
    const responseOf = new Map(holds.map((hold) => [hold.id, hold.responsePayload]));
    const links = await tx.xeroObjectLink.findMany({
      where: { localModel: STRIPE_XERO_POSTING_LOCAL_MODEL, localId: { in: rows.map((row) => row.id) }, active: true },
      select: { localId: true, metadata: true },
    });
    const operationOf = new Map(operations.map((operation) => [operation.id, operation]));
    const factsOf = new Map(links.map((link) => [link.localId, link.metadata]));
    for (const row of rows) {
      const operation = operationOf.get(row.operationId);
      // The enqueue writes both rows in one transaction, so a record without its operation is a broken store, not a state.
      if (!operation) throw new Error(`Stripe Xero posting ${row.id} names operation ${row.operationId}, which does not exist.`);
      read.push({
        kind: row.kind, stripeId: row.stripeId, amountCents: row.amountCents, stripeDate: row.stripeDate,
        operation: { ...operation, responsePayload: responseOf.get(operation.id) ?? null }, facts: factsOf.get(row.id) ?? null,
      });
    }
  }
  return read;
}
