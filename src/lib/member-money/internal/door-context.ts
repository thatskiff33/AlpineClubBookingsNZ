import type { Prisma } from "@prisma/client";
import { loadClubTaxSchedule, type ClubTaxSchedule } from "../../club-tax-settings";
import { clubCalendarDateOf, requireInstant, type ClubTimeZone, type Instant } from "../../club-time";
import { getClubFormat } from "../../club-format-settings";
import { readClubTimeZoneOutsideRequest } from "../../club-time-zone-runtime";
import { prisma } from "../../prisma";
import { clubChargeCurrencyCodeOrThrow } from "../../stripe-charge-currency";
import { stripeFeeTaxTreatmentOn } from "../../stripe-fee-tax-treatment";
import { readStripeFeeTaxTreatment, stripeFeeDateTaxTreatment } from "../../stripe-fee-tax-treatment-settings";
import logger from "../../logger";
import { bookingJournalInactiveReason, type BookingJournalContext } from "./journal-activity";
import { MemberMoneyPlanError, type MemberMoneyPostingContext } from "./plan";
import { resolveMemberMoneyPostingContext } from "./post";
import type { StripeProviderFactKind } from "./provider-facts";

/** Said once per process: a club whose currency no card can be charged in posts nothing (`journal-activity.ts`). */
let inactiveLogged = false;

/**
 * The versions every M3b booking batch records (#4627). The policy version
 * names the rule set that maps legacy booking lines to journal legs
 * (`booking-charges.ts`); the coding version names the account registry
 * (`accounts.ts`). Bump one when its rules change, so a batch says which
 * rules wrote it.
 */
export const BOOKING_LEDGER_POLICY_VERSION = "booking-ledger-bridge-1";
export const MEMBER_MONEY_CODING_VERSION = "member-money-accounts-1";
/** #4519 (M7): the rules mapping subscription charges, joining fees and their receipts to legs (`subscription-charges.ts`). */
const SUBSCRIPTION_LEDGER_POLICY_VERSION = "subscription-ledger-1";

/**
 * A booking door's posting context, resolved BEFORE its transaction opens
 * (`INV-LOCK-004`): the club's timezone, format and tax schedule are read here
 * through the module client, never under the door's locks. The timezone and
 * format readers always answer; a tax setting that cannot be read is carried as
 * "unreadable", which refuses only a batch that needs a fresh split; and a club
 * whose currency no card can be charged in gets an inactive journal, so its
 * doors post nothing rather than fail (`journal-activity.ts`). The instant is the
 * door's own moment of acting, the source fact a booking event records; a door
 * that rolls back and retries resolves again and posts nothing twice, because
 * an event key already posted is a no-op (`postBookingLedgerJournal`).
 */
export async function resolveBookingMoneyPostingContext(options: DoorContextOptions = {}): Promise<BookingJournalContext> {
  return resolveDoorContext(BOOKING_LEDGER_POLICY_VERSION, options);
}

/**
 * #4519 (M7): a subscription or joining-fee door's context, resolved before its
 * transaction as a booking door's is, under the same inactive-currency rule;
 * only the policy version differs.
 */
export async function resolveSubscriptionMoneyPostingContext(options: DoorContextOptions = {}): Promise<BookingJournalContext> {
  return resolveDoorContext(SUBSCRIPTION_LEDGER_POLICY_VERSION, options);
}

interface DoorContextOptions {
  /** The club's timezone, where the door has already read it before its transaction: one read, one club day. */
  zone?: ClubTimeZone;
  /** The client the tax schedule is read through: the server's, unless a caller runs on its own. */
  db?: Pick<Prisma.TransactionClient, "clubTaxSettings">;
}

async function resolveDoorContext(policyVersion: string, options: DoorContextOptions): Promise<BookingJournalContext> {
  const effectiveAt = requireInstant(new Date());
  const [zone, format, taxSchedule] = await Promise.all([
    options.zone ?? readClubTimeZoneOutsideRequest(),
    getClubFormat(),
    // A read that fails is carried, not thrown: only a batch needing a fresh
    // split refuses it, naming why, inside the door's transaction, so the door
    // rolls back then; a correction repeats its posted split and needs no setting (D3).
    loadClubTaxSchedule(options.db ?? prisma).catch((error: unknown) => ({
      unreadable: error instanceof Error ? error.message : String(error),
    })),
  ]);
  // A pre-transaction decision: the door proceeds and posts nothing (never a caught refusal).
  const inactive = bookingJournalInactiveReason(format);
  if (inactive !== null) {
    if (!inactiveLogged) logger.warn({ currency: format.unusableStoredCurrency }, `Member-money journal inactive: ${inactive} (#4627)`);
    inactiveLogged = true;
    return { inactive: "unusable-currency", detail: inactive };
  }
  return resolveMemberMoneyPostingContext({
    effectiveAt,
    zone,
    format,
    policyVersion,
    codingVersion: MEMBER_MONEY_CODING_VERSION,
    taxSchedule,
  });
}

/**
 * A door's club time in one read (#4627): the club's zone, for its own club-day
 * decisions, and the journal's context on that same zone. Before the door's
 * transaction, like the resolver above.
 */
export async function resolveBookingDoorClock(): Promise<{ zone: ClubTimeZone; journal: BookingJournalContext }> {
  const zone = await readClubTimeZoneOutsideRequest();
  return { zone, journal: await resolveBookingMoneyPostingContext({ zone }) };
}

/**
 * #4520 (M8 PR 2): the rule set mapping a Stripe balance transaction to its R16 or R17 legs (`provider-facts.ts`).
 * `stripe-provider-facts-2` is the fee-tax setting: a `tax` component follows `feeTaxTreatment` instead of always
 * posting to Stripe fees. Booking batches keep `member-money-accounts-1`.
 */
export const STRIPE_PROVIDER_FACTS_POLICY_VERSION = "stripe-provider-facts-2";

/**
 * The Stripe fee and payout postings' clock, read once before any transaction (`INV-LOCK-004`): the club's zone,
 * format, chosen fee-tax treatment and GST schedule, and whether its journal is inactive (`journal-activity.ts`),
 * as a booking door decides it. The chosen treatment is read once. Under `INPUT_GST`, each fee then posts by its
 * own date: a date in an unregistered period, or a date the schedule does not cover, keeps the tax on the fee
 * (`stripeFeeTaxTreatmentOn`). A schedule that could not be read refuses that fee rather than guessing, because a
 * posted fee is not rewritten. A payout and a payout return carry no tax, so the same unread schedule does not
 * refuse them. Each fact posts at its own instant, Stripe's creation time of the balance
 * transaction, never the run's clock, so a replay hashes alike. No revenue leg is ever posted, so the posting
 * context still carries the schedule as unreadable and a fresh split is refused outright.
 */
export type StripeProviderFactClock =
  | { inactive: string }
  | { inactive: null; currency: string; contextAt: (effectiveAt: Instant, kind: StripeProviderFactKind) => MemberMoneyPostingContext };

type LoadedSchedule = ClubTaxSchedule | { unreadable: string };

function feeDateIsGstRegistered(schedule: ClubTaxSchedule, effectiveAt: Instant, zone: ClubTimeZone): boolean {
  return stripeFeeDateTaxTreatment(schedule, clubCalendarDateOf(effectiveAt, zone)).registered;
}

export async function resolveStripeProviderFactClock(): Promise<StripeProviderFactClock> {
  const [zone, format, chosen, taxSchedule] = await Promise.all([
    readClubTimeZoneOutsideRequest(),
    getClubFormat(),
    readStripeFeeTaxTreatment(),
    loadClubTaxSchedule(prisma).then((schedule): LoadedSchedule => schedule).catch((error: unknown): LoadedSchedule => ({
      unreadable: error instanceof Error ? error.message : String(error),
    })),
  ]);
  const inactive = bookingJournalInactiveReason(format);
  if (inactive !== null) return { inactive };
  const contextAt = (effectiveAt: Instant, kind: StripeProviderFactKind) => {
    let registered = false;
    // Only a fee reads the schedule. A payout and its return post no tax, so an unread history must not stop them.
    if (chosen === "INPUT_GST" && kind === "FEE") {
      if ("unreadable" in taxSchedule) {
        throw new MemberMoneyPlanError([
          "Stripe fee tax is set to input GST, but the club's GST history could not be read, so this balance transaction was not posted.",
        ]);
      }
      registered = feeDateIsGstRegistered(taxSchedule, effectiveAt, zone);
    }
    return resolveMemberMoneyPostingContext({
      effectiveAt,
      zone,
      format,
      policyVersion: STRIPE_PROVIDER_FACTS_POLICY_VERSION,
      codingVersion: MEMBER_MONEY_CODING_VERSION,
      taxSchedule: { unreadable: "Stripe fee and payout postings carry no revenue leg, so they read no tax setting" },
      stripeFeeTaxTreatment: stripeFeeTaxTreatmentOn(chosen, registered),
    });
  };
  return { inactive: null, currency: clubChargeCurrencyCodeOrThrow(format), contextAt };
}
