/**
 * WHAT THE STRIPE FEE AND PAYOUT POSTER WOULD POST, READ IN ONE PLACE (#4997
 * PR 2b; `INV-SSOT`). The read side of `xero-stripe-provider-postings.ts`: what
 * posting needs before anything is queued, and which Stripe facts are eligible
 * from a start date. The enqueue pass claims each fact this reader hands it;
 * the settings preview (`stripe-xero-posting-settings.ts`) counts the same
 * facts for a start date nobody has saved yet. Neither restates a rule.
 *
 * Read-only: no claim, no lock, no Xero call. The rules themselves are pure, in
 * `stripe-xero-posting-plan.ts`.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { loadClubTaxSchedule } from "@/lib/club-tax-settings";
import { calendarDateOfDateOnlyInstant, dateOnlyInstantOf, requireInstant, startOfClubDay, type CalendarDate, type ClubTimeZone } from "@/lib/club-time";
import { getClubFormat } from "@/lib/club-format-settings";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { prisma } from "@/lib/prisma";
import { decodeRawRows } from "@/lib/raw-sql-rows";
import { classifyStripeBalanceTransaction, readStripeClassificationIds, STRIPE_DISPUTE_REPORTING_CATEGORIES, STRIPE_TRANSACTION_TYPES } from "@/lib/stripe-balance-classification";
import { clubChargeCurrencyCodeOrThrow } from "@/lib/stripe-charge-currency";
import { readStripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment-settings";
import { stripeFeeCentsOf, stripeFeeEligibility, stripeFeeTaxCategoriesNeeded, stripePayoutEligibility, stripeXeroCorrelationKeys } from "@/lib/stripe-xero-posting-plan";
import {
  XERO_OUTBOX_STRIPE_FEE_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE,
  XERO_OUTBOX_STRIPE_PAYOUT_TYPE,
  type StripeXeroQueueType,
} from "@/lib/stripe-xero-posting-payload";
import { MAPPING_LABELS } from "@/lib/xero-account-mapping-keys";
import { getResolvedAccountMapping } from "@/lib/xero-mappings";
import { xeroDocumentDateFromInstant } from "@/lib/xero-provider-dates";
import { xeroTaxCategoryLabel } from "@/lib/xero-tax-categories";
import { loadXeroTaxCategoryMappings, mappedTaxTypeFor } from "@/lib/xero-tax-category-mappings";

/** The three account mappings the poster sends to; each keeps its Xero Setup writer. */
export type StripeXeroPosterAccountKey = "stripeBankAccount" | "stripeFees" | "memberReceiptsBankAccount";

/** One thing posting needs, which kinds wait for it, and whether it is set. */
export interface StripeXeroPrerequisite {
  name: string;
  /** The account mapping this is, when it is one, and the code it resolves to (null while unset). */
  account?: { key: StripeXeroPosterAccountKey; code: string | null };
  neededBy: readonly ("fees" | "transfers")[];
  met: boolean;
}

/**
 * What each kind of posting needs before any of it is queued: its accounts
 * mapped and, for fees, the Stripe contact chosen and the tax categories a fee
 * from the start may need (`stripeFeeTaxCategoriesNeeded`) mapped in the
 * connected Xero organisation. Only the mapping's presence is checked here; a
 * rate Xero no longer accepts is still held at send (`xero-tax-category-hold.ts`).
 */
export async function readStripeXeroPostingPrerequisites(stripeContactId: string | null, postFrom: CalendarDate): Promise<StripeXeroPrerequisite[]> {
  const account = async (key: StripeXeroPosterAccountKey, neededBy: StripeXeroPrerequisite["neededBy"]): Promise<StripeXeroPrerequisite> => {
    const code = (await getResolvedAccountMapping(key, prisma, { throwOnReadError: true })).code || null;
    return { name: `${MAPPING_LABELS[key]} account mapping (${key})`, account: { key, code }, neededBy, met: code !== null };
  };
  const [stripeBank, fees, payoutBank, schedule, treatment, taxMappings] = await Promise.all([
    account("stripeBankAccount", ["fees", "transfers"]), account("stripeFees", ["fees"]), account("memberReceiptsBankAccount", ["transfers"]),
    loadClubTaxSchedule(prisma), readStripeFeeTaxTreatment(), loadXeroTaxCategoryMappings(),
  ]);
  const taxCategories = stripeFeeTaxCategoriesNeeded(schedule, postFrom, treatment).map((category): StripeXeroPrerequisite => ({
    name: `${xeroTaxCategoryLabel(category)} tax category mapping`, neededBy: ["fees"], met: mappedTaxTypeFor(taxMappings, category) !== null,
  }));
  return [stripeBank, fees, payoutBank, { name: "Stripe supplier contact", neededBy: ["fees"], met: Boolean(stripeContactId) }, ...taxCategories];
}

/** The unset prerequisites, by the kind that waits for them. */
export function missingStripeXeroPrerequisites(prerequisites: readonly StripeXeroPrerequisite[]): { fees: string[]; transfers: string[] } {
  const missing = (kind: "fees" | "transfers") => prerequisites.filter((item) => !item.met && item.neededBy.includes(kind)).map((item) => item.name);
  return { fees: missing("fees"), transfers: missing("transfers") };
}

/** Every unset prerequisite, whichever kind waits for it: what a start date needs set and what the health line names. */
export function unsetStripeXeroPrerequisites(prerequisites: readonly StripeXeroPrerequisite[]): string[] {
  return prerequisites.filter((item) => !item.met).map((item) => item.name);
}

/** The club day of a Stripe instant: the date in the reference (`INV-CONFIG-002`). */
export function stripeDateOf(at: Date, zone: ClubTimeZone): string {
  return xeroDocumentDateFromInstant(requireInstant(at), zone);
}

/** One eligible Stripe fact with no posting record: what the enqueue pass claims and the preview counts. */
export interface StripeXeroPostingFact {
  queueType: StripeXeroQueueType;
  stripeId: string;
  amountCents: number;
  stripeDate: string;
  correlationKey: string;
}

const ID_ROW = z.object({ id: z.string() });

/**
 * Hand `take` every eligible Stripe fact from `postFrom` that has no posting
 * record, transfers first, while `room()` says the caller will take more.
 *
 * `room` is asked again before each page and each fact, because taking one
 * changes it. `skip` hears each fact read and left alone, with the reason (a
 * manual payout, another currency, no arrival date). A kind switched off here
 * (`transfers`, `fees`) is not read at all. `truncated` says more may be
 * eligible than was handed over: a page ran past the room, or the room ran out
 * before a kind was read.
 *
 * A return is read only once its payout's transfer operation SUCCEEDED, so a
 * payout resolved in Xero, or never sent, gets no return.
 */
export async function readEligibleStripeXeroFacts(input: {
  postFrom: CalendarDate;
  transfers: boolean;
  fees: boolean;
  room: () => number;
  take: (fact: StripeXeroPostingFact) => Promise<void>;
  skip: (id: string, reason: string) => void;
}): Promise<{ truncated: boolean }> {
  const { postFrom, room, take, skip } = input;
  const [zone, format] = await Promise.all([readClubTimeZoneOutsideRequest(), getClubFormat()]);
  const baseCurrency = clubChargeCurrencyCodeOrThrow(format);
  const startAt = startOfClubDay(postFrom, zone);

  // Transfers go first, so a catch-up of old fees never takes a pass's places while payouts wait.
  // Payouts: each paid payout arriving on or after the start, with no posting record.
  const payoutPage = input.transfers && room() > 0 ? decodeRawRows(await prisma.$queryRaw`
    SELECT p.id FROM "StripePayout" p
    WHERE p.status = 'PAID' AND p.automatic AND lower(p.currency) = lower(${baseCurrency}::text) AND p."arrivalDate" >= ${dateOnlyInstantOf(postFrom)}
      AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" x WHERE x.kind = 'PAYOUT' AND x."stripeId" = p.id)
    ORDER BY p."arrivalDate", p.id
    LIMIT ${room() + 1}`, ID_ROW, "Stripe payouts to post to Xero") : [];
  const payoutsTruncated = payoutPage.length > room();
  const payouts = payoutPage.length === 0 ? [] : await prisma.stripePayout.findMany({ where: { id: { in: payoutPage.slice(0, room()).map((row) => row.id) } }, orderBy: [{ arrivalDate: "asc" }, { id: "asc" }] });
  for (const payout of payouts) {
    const arrivalDate = payout.arrivalDate ? calendarDateOfDateOnlyInstant(requireInstant(payout.arrivalDate)) : null;
    const eligibility = stripePayoutEligibility({ ...payout, baseCurrency, arrivalDate, postFrom });
    if (!eligibility.eligible || arrivalDate === null) {
      skip(payout.id, eligibility.eligible ? "Stripe gave it no arrival date" : eligibility.reason);
      continue;
    }
    await take({ queueType: XERO_OUTBOX_STRIPE_PAYOUT_TYPE, stripeId: payout.id, amountCents: payout.amountCents, stripeDate: arrivalDate, correlationKey: stripeXeroCorrelationKeys.payout(payout.id) });
  }

  // Returns: a payout the bank returned, once the app's transfer of it SUCCEEDED; never for one resolved in Xero.
  // A row that brings no money back is left out in SQL, so a skipped row never fills the page ahead of real returns.
  const failureTypes = Prisma.join(STRIPE_TRANSACTION_TYPES.payoutFailure);
  const returnsRead = input.transfers && room() > 0;
  const returnPage = returnsRead ? decodeRawRows(await prisma.$queryRaw`
    SELECT e.id FROM "StripeBalanceTransactionEvidence" e
    JOIN "StripeXeroPosting" x ON x.kind = 'PAYOUT' AND x."stripeId" = e."payoutId"
    JOIN "XeroSyncOperation" o ON o.id = x."operationId" AND o.status = 'SUCCEEDED'
    WHERE e.type IN (${failureTypes}) AND e."amountCents" > 0
      AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" r WHERE r.kind = 'PAYOUT_RETURN' AND r."stripeId" = e.id)
    ORDER BY e."stripeCreatedAt", e.id
    LIMIT ${room() + 1}`, ID_ROW, "Stripe payout returns to post to Xero") : [];
  const returnsTruncated = returnPage.length > room();
  const returns = returnPage.length === 0 ? [] : await prisma.stripeBalanceTransactionEvidence.findMany({ where: { id: { in: returnPage.slice(0, room()).map((row) => row.id) } }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
  for (const failure of returns) {
    if (!failure.payoutId || failure.amountCents <= 0) {
      skip(failure.id, "it names no payout, or does not bring money back");
      continue;
    }
    await take({
      queueType: XERO_OUTBOX_STRIPE_PAYOUT_RETURN_TYPE, stripeId: failure.id, amountCents: failure.amountCents,
      stripeDate: stripeDateOf(failure.stripeCreatedAt, zone), correlationKey: stripeXeroCorrelationKeys.payoutReturn(failure.payoutId, failure.id),
    });
  }

  // Fees: every fee-bearing transaction in the club's currency from the start, by anti-join on its posting record.
  // `excluded` names every row a page read, so the next page never returns one again: a row the class below skips,
  // and every row for a caller whose `take` writes no posting record (the preview, which only counts). A dispute's
  // (#4911) is left out in SQL as well as by the class, so skips are few and no pass re-reads disputes.
  const disputeCategories = Prisma.join(STRIPE_DISPUTE_REPORTING_CATEGORIES);
  const excluded: string[] = [];
  let feesRead = false;
  let feesTruncated = false;
  while (input.fees && room() > 0) {
    feesRead = true;
    const notThese = excluded.length === 0 ? Prisma.empty : Prisma.sql`AND e.id NOT IN (${Prisma.join(excluded)})`;
    const page = decodeRawRows(await prisma.$queryRaw`
      SELECT e.id FROM "StripeBalanceTransactionEvidence" e
      WHERE e."stripeCreatedAt" >= ${startAt}
        AND lower(e.currency) = lower(${baseCurrency}::text)
        AND (e."feeCents" <> 0 OR (e."reportingCategory" = 'fee' AND e."amountCents" <> 0))
        AND e."reportingCategory" NOT IN (${disputeCategories})
        AND NOT EXISTS (SELECT 1 FROM "StripeDispute" d WHERE d."stripeDisputeId" = e."sourceId")
        AND NOT EXISTS (SELECT 1 FROM "StripeXeroPosting" p WHERE p.kind = 'FEE' AND p."stripeId" = e.id)
        ${notThese}
      ORDER BY e."stripeCreatedAt", e.id
      LIMIT ${room() + 1}`, ID_ROW, "Stripe fees to post to Xero");
    if (page.length === 0) break;
    const taken = page.slice(0, room());
    feesTruncated = page.length > taken.length;
    const rows = await prisma.stripeBalanceTransactionEvidence.findMany({ where: { id: { in: taken.map((row) => row.id) } }, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
    const ids = await readStripeClassificationIds(prisma, rows.flatMap((row) => [row.paymentIntentId, row.sourceId]).filter((id): id is string => Boolean(id)));
    // Only the dispute test reads the class here; the journal keys never change it.
    const context = { journalledEventKeys: new Set<string>(), reversedEventKeys: new Set<string>(), ...ids };
    for (const row of rows) {
      excluded.push(row.id);
      const feeCents = stripeFeeCentsOf(row);
      const stripeDate = stripeDateOf(row.stripeCreatedAt, zone);
      const eligibility = stripeFeeEligibility({
        cls: classifyStripeBalanceTransaction(row, context).class, feeCents, currency: row.currency, baseCurrency, stripeDate, postFrom,
      });
      if (!eligibility.eligible) {
        skip(row.id, eligibility.reason);
        continue;
      }
      await take({ queueType: XERO_OUTBOX_STRIPE_FEE_TYPE, stripeId: row.id, amountCents: feeCents, stripeDate, correlationKey: stripeXeroCorrelationKeys.fee(row.id) });
    }
    if (!feesTruncated) break;
  }

  // An earlier kind that fills the room exactly leaves a later one unread. Whether more waits there is unknown, so
  // the answer says it may: a preview never reads "no fees" off fees it did not look at.
  const unread = (input.transfers && !returnsRead) || (input.fees && !feesRead);
  return { truncated: feesTruncated || payoutsTruncated || returnsTruncated || unread };
}
