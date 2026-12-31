import { Prisma, type PrismaClient, type StripeBalanceTransactionEvidence } from "@prisma/client";
import { z } from "zod";
import { decodeRawRows } from "../../raw-sql-rows";
import { STRIPE_TRANSACTION_TYPES } from "../../stripe-balance-classification";
import { CAPTURE_EVIDENCE_KEYS } from "./application-read";
import { eventKeyPrefixOf, GROUP_CARD_RECEIPT_KEY_PART, memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { journalKeysOfStripeClearingLegs, readStripeGroupReceiptKeys } from "./stripe-clearing-read";
import { MemberMoneyPlanError, type MemberMoneyAmountLeg, type MemberMoneyPostingContext, type MemberMoneySource } from "./plan";
import { readStripeFeeComponents, stripeFeeComponentAccount, type StripeFeeComponent } from "../../stripe-fee-tax-treatment";
import { postMemberMoneyEvent } from "./post";
import type { MemberMoneyPosting } from "./store";

/**
 * #4520 (Ledger M8 PR 2): the Stripe balance facts the journal records, R16 and
 * R17 (design section 6), read from the evidence tables the sweep fills (#5069)
 * and posted one fact per batch.
 *
 * - R16, `FEE`: the fee Stripe kept on a member capture or refund whose R06 or
 *   R12 the journal holds, one leg per `fee_details` component against one
 *   Stripe clearing leg. Stripe's `tax` component follows the treatment on the
 *   context: Stripe fees (the default), or the input-GST account. It is never
 *   member GST.
 * - R17, `TRANSFER`: a PAID payout, clearing to the bank, for the payout's
 *   amount; and its return (`payout_failure`, `payout_cancel`), the opposite,
 *   once the payout's R17 is in the journal. The whole payout is posted, not
 *   only the member part of it: the lane's interim choice (8 Dec 2026), an
 *   open question for the owner, and it gates turning the postings on.
 *
 * Each is keyed by the balance transaction's own id (`memberMoneyEventKeys`),
 * so a fact posts once whatever reads it, and never by amount or time.
 */

/** Which posting a candidate is for, decided by the reader; the caller still classifies it before it posts. */
export type StripeProviderFactKind = "FEE" | "PAYOUT" | "PAYOUT_RETURN";

/** One stored balance transaction the journal does not yet record, with the posting it is a candidate for. */
export type StripeProviderFact = StripeBalanceTransactionEvidence & { kind: StripeProviderFactKind };

export interface StripeProviderFactCandidates {
  facts: StripeProviderFact[];
  /** Whether more candidates wait beyond the limit, for the next run. */
  truncated: boolean;
  /** The member events the fee candidates name that the journal holds, and those a reversal journal reversed. */
  journalledEventKeys: ReadonlySet<string>;
  reversedEventKeys: ReadonlySet<string>;
}

type Db = Pick<PrismaClient, "$queryRaw" | "memberMoneyEvent" | "stripeBalanceTransactionEvidence" | "memberMoneyLine">;

const CANDIDATE_ROW = z.object({ id: z.string(), kind: z.enum(["FEE", "PAYOUT", "PAYOUT_RETURN"]) });

const prefix = {
  capture: eventKeyPrefixOf(memberMoneyEventKeys.capture),
  groupReceipt: eventKeyPrefixOf(memberMoneyEventKeys.groupReceipt),
  refund: eventKeyPrefixOf(memberMoneyEventKeys.refund),
  fee: eventKeyPrefixOf(memberMoneyEventKeys.stripeFee),
  payout: eventKeyPrefixOf(memberMoneyEventKeys.stripePayout),
  payoutReturn: eventKeyPrefixOf(memberMoneyEventKeys.stripePayoutReturn),
};

/**
 * The stored balance transactions in the journal's currency that still need a posting, oldest first, by anti-join on
 * the event key each would post:
 *
 * - a member item's fee, only once its R06 (`capture:<intent>`), the group receipt that names its payment, or its R12 (`refund:<refund>`) is in the journal, so a
 *   fee that arrives before its capture waits for it;
 * - a payout's own transaction, only once its stored head is PAID (a manual payout included), and only when it was
 *   created on or after `payoutsFrom`, the instant frozen the first time the postings were turned on. That instant
 *   does not move, so a later back-fill does not start posting older payouts;
 * - a payout returned, only once that payout's R17 is in the journal.
 *
 * A read; the existence checks read committed, immutable events, so a posting a concurrent run makes is at worst
 * read here as still owed, and the post then replays or loses its key.
 */
export async function readStripeProviderFactCandidates(
  db: Db,
  { limit, currency, payoutsFrom, excludeIds = [] }: { limit: number; currency: string; payoutsFrom: Date | null; excludeIds?: readonly string[] },
): Promise<StripeProviderFactCandidates> {
  const eventExists = (keyPrefix: string, id: Prisma.Sql) =>
    Prisma.sql`EXISTS (SELECT 1 FROM "MemberMoneyEvent" m WHERE m."eventKey" = ${keyPrefix}::text || ${id})`;
  /**
   * The card payments a group receipt is of: `readStripeGroupReceiptKeys`' rule, spelt again because SQL cannot call it.
   * Each is named by the receipt's own cash leg, whose event's key is the settlement's or that payment's own (ALP-1367).
   */
  const receiptIntent = Prisma.sql`l.evidence ->> ${CAPTURE_EVIDENCE_KEYS.receipt}::text`;
  const firstReceiptKey = Prisma.sql`${prefix.groupReceipt}::text || m."sourceIdentity"`;
  const groupPaidIntents = Prisma.sql`SELECT ${receiptIntent} FROM "MemberMoneyLine" l
            JOIN "MemberMoneyJournal" j ON j.id = l."journalId" JOIN "MemberMoneyEvent" m ON m.id = j."eventId"
            WHERE l.account = 'STRIPE_CLEARING' AND l.side = 'DEBIT' AND ${receiptIntent} IS NOT NULL
              AND m."eventKey" IN (${firstReceiptKey}, ${firstReceiptKey} || ${GROUP_CARD_RECEIPT_KEY_PART}::text || (${receiptIntent}))`;
  const captureTypes = Prisma.join(STRIPE_TRANSACTION_TYPES.capture);
  const refundTypes = Prisma.join(STRIPE_TRANSACTION_TYPES.refund);
  const failureTypes = Prisma.join(STRIPE_TRANSACTION_TYPES.payoutFailure);
  const payoutTypes = Prisma.join(STRIPE_TRANSACTION_TYPES.payout);
  // Null means the switch was turned on without a frozen start: post no payout until one is stored.
  const payoutOnOrAfter = payoutsFrom ? Prisma.sql`e."stripeCreatedAt" >= ${payoutsFrom}` : Prisma.sql`FALSE`;
  const notThese = excludeIds.length === 0 ? Prisma.empty : Prisma.sql`AND e.id NOT IN (${Prisma.join([...excludeIds])})`;
  // Raw only for the anti-join Prisma cannot express; it names ids and kinds, and the rows are read typed below.
  const found = decodeRawRows(await db.$queryRaw`
    SELECT e.id,
      CASE WHEN e.type IN (${payoutTypes}) THEN 'PAYOUT' WHEN e.type IN (${failureTypes}) THEN 'PAYOUT_RETURN' ELSE 'FEE' END AS kind
    FROM "StripeBalanceTransactionEvidence" e
    WHERE lower(e.currency) = lower(${currency}::text) ${notThese} AND (
      (e."feeCents" <> 0 AND NOT ${eventExists(prefix.fee, Prisma.sql`e.id`)} AND (
        (e.type IN (${captureTypes}) AND (${eventExists(prefix.capture, Prisma.sql`e."paymentIntentId"`)}
          OR e."paymentIntentId" IN (${groupPaidIntents})))
        OR (e.type IN (${refundTypes}) AND ${eventExists(prefix.refund, Prisma.sql`e."stripeRefundId"`)})))
      OR (e.type IN (${payoutTypes})
        AND EXISTS (SELECT 1 FROM "StripePayout" p WHERE p.id = e."payoutId" AND p.status = 'PAID')
        AND NOT ${eventExists(prefix.payout, Prisma.sql`e.id`)}
        AND ${payoutOnOrAfter})
      OR (e.type IN (${failureTypes})
        AND NOT ${eventExists(prefix.payoutReturn, Prisma.sql`e.id`)}
        AND EXISTS (SELECT 1 FROM "StripeBalanceTransactionEvidence" o
          WHERE o.type IN (${payoutTypes}) AND o."payoutId" = e."payoutId" AND ${eventExists(prefix.payout, Prisma.sql`o.id`)}))
    )
    ORDER BY e."stripeCreatedAt", e.id
    LIMIT ${limit + 1}`, CANDIDATE_ROW, "Stripe provider fact candidates");
  const kinds = new Map(found.slice(0, limit).map((row) => [row.id, row.kind]));
  const rows = await db.stripeBalanceTransactionEvidence.findMany({
    where: { id: { in: [...kinds.keys()] } }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }],
  });
  const facts: StripeProviderFact[] = rows.map((row) => ({ ...row, kind: kinds.get(row.id)! }));
  const groupReceiptKeys = await readStripeGroupReceiptKeys(db,
    facts.filter((fact) => fact.kind === "FEE").flatMap((fact) => fact.paymentIntentId ? [fact.paymentIntentId] : []));
  const memberKeys = [...groupReceiptKeys.values(), ...facts.filter((fact) => fact.kind === "FEE").flatMap((fact) => [
    builtKey(memberMoneyEventKeys.capture, fact.paymentIntentId),
    builtKey(memberMoneyEventKeys.refund, fact.stripeRefundId),
  ].filter((key): key is string => key !== null))];
  const events = memberKeys.length === 0 ? [] : await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: [...new Set(memberKeys)] } },
    select: { eventKey: true, journal: { select: { reversedBy: { select: { id: true } } } } },
  });
  const legs = events.flatMap((event) => {
    if (!event.journal) return [];
    const own = { eventKey: event.eventKey, reversesEventKey: null as string | null };
    return event.journal.reversedBy ? [own, { eventKey: event.eventKey, reversesEventKey: event.eventKey }] : [own];
  });
  return { facts, truncated: found.length > limit, ...journalKeysOfStripeClearingLegs(legs) };
}

function builtKey(build: (id: string) => string, id: string | null): string | null {
  if (!id) return null;
  try {
    return build(id);
  } catch {
    return null;
  }
}

/** A stored `fee_details` component, read by the one parser (`readStripeFeeComponents`); anything else refuses the fee. */
function feeComponents(fact: StripeProviderFact): StripeFeeComponent[] {
  const read = readStripeFeeComponents(fact.feeDetails, fact.feeCents);
  if (read.ok) return read.components;
  throw new MemberMoneyPlanError([
    read.problem === "not-components"
      ? `balance transaction ${fact.id}'s stored fee_details are not Stripe's components`
      : `balance transaction ${fact.id}'s fee_details do not sum to its fee`,
  ]);
}

const sideOf = (cents: number) => (cents > 0 ? "DEBIT" as const : "CREDIT" as const);
const opposite = (side: "DEBIT" | "CREDIT") => (side === "DEBIT" ? "CREDIT" as const : "DEBIT" as const);

/**
 * Post one fact's R16 or R17 inside the caller's short transaction, at the context the caller made for the fact's own
 * instant. A replay of the same fact returns the batch already posted; different content under its key conflicts
 * (`MemberMoneyPostingConflictError`). Touches no booking, capacity, member-night or credit state, so it takes no
 * advisory lock (`INV-LOCK-001`): the event key is the only claim.
 */
export async function postStripeProviderFact(
  tx: Prisma.TransactionClient,
  context: MemberMoneyPostingContext,
  fact: StripeProviderFact,
): Promise<MemberMoneyPosting> {
  if (fact.currency.toUpperCase() !== context.currency) {
    throw new MemberMoneyPlanError([`balance transaction ${fact.id} is in ${fact.currency}, not the journal's ${context.currency}`]);
  }
  const transaction = { balanceTransaction: fact.id, type: fact.type };
  const sourceFor = (eventKey: MemberMoneyEventKey): MemberMoneySource => ({ kind: "PROVIDER_FACT", id: fact.id, version: eventKey });

  if (fact.kind === "FEE") {
    const eventKey = memberMoneyEventKeys.stripeFee(fact.id);
    if (fact.feeCents === 0) throw new MemberMoneyPlanError([`balance transaction ${fact.id} carries no fee`]);
    const treatment = context.stripeFeeTaxTreatment;
    const fees: MemberMoneyAmountLeg[] = feeComponents(fact).map((component) => ({
      type: "amount", account: stripeFeeComponentAccount(treatment, component.type), side: sideOf(component.amountCents), amountCents: Math.abs(component.amountCents),
      evidence: { ...transaction, component: component.type, description: component.description },
    }));
    return postMemberMoneyEvent(tx, context, {
      kind: "FEE", eventKey, origin: "STRIPE", source: sourceFor(eventKey),
      reason: `Stripe fee on ${fact.type} ${fact.id}`,
      legs: [...fees, { type: "amount", account: "STRIPE_CLEARING", side: opposite(sideOf(fact.feeCents)), amountCents: Math.abs(fact.feeCents), evidence: transaction }],
    });
  }

  // A payout leaves the balance (negative); its return comes back (positive). The bank receives the payout's amount:
  // a fee Stripe charged on the payout itself is not money the bank received.
  const isPayout = fact.kind === "PAYOUT";
  if (isPayout ? fact.amountCents >= 0 : fact.amountCents <= 0) {
    throw new MemberMoneyPlanError([`balance transaction ${fact.id} moves ${fact.amountCents}, the wrong way for a ${isPayout ? "payout" : "payout returned"}`]);
  }
  const eventKey = isPayout ? memberMoneyEventKeys.stripePayout(fact.id) : memberMoneyEventKeys.stripePayoutReturn(fact.id);
  const clearing = sideOf(fact.amountCents);
  const evidence = { ...transaction, payout: fact.payoutId };
  return postMemberMoneyEvent(tx, context, {
    kind: "TRANSFER", eventKey, origin: "STRIPE", source: sourceFor(eventKey),
    reason: isPayout ? `Stripe payout ${fact.payoutId} paid to the bank` : `Stripe payout ${fact.payoutId} returned from the bank`,
    legs: [
      { type: "amount", account: "BANK", side: opposite(clearing), amountCents: Math.abs(fact.amountCents), evidence },
      { type: "amount", account: "STRIPE_CLEARING", side: clearing, amountCents: Math.abs(fact.amountCents), evidence },
    ],
  });
}
