/**
 * The switch for Stripe fee and payout postings (#4520, review of #5777).
 * Absent row is off (`INV-CONFIG-001`): an upgrade posts nothing until someone
 * turns the switch on. The cron records that as `disabled`, not as a warning.
 * The fee-tax treatment on the same row is written by
 * `saveStripeFeeTaxTreatment`, which never sets `enabled`.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { requireInstant } from "@/lib/club-time";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "@/lib/member-money";
import { exactPrefix } from "@/lib/prisma-exact-prefix";

/** The one row. Absent means the postings are off and fee tax stays in the fee. */
export const STRIPE_PROVIDER_POSTING_SETTINGS_ID = "default";

const ID = STRIPE_PROVIDER_POSTING_SETTINGS_ID;

type SettingsDb = Pick<PrismaClient, "stripeProviderPostingSettings"> | Pick<Prisma.TransactionClient, "stripeProviderPostingSettings">;

export type StripeProviderPostingSwitch =
  | { enabled: false }
  | { enabled: true; payoutsFrom: Date | null };

/** No row, or `enabled` false, is off. A turned-on row may not yet have frozen its payout start. */
export async function readStripeProviderPostingSwitch(db: SettingsDb): Promise<StripeProviderPostingSwitch> {
  const row = await db.stripeProviderPostingSettings.findUnique({
    where: { id: ID },
    select: { enabled: true, payoutsFrom: true },
  });
  if (!row?.enabled) return { enabled: false };
  return { enabled: true, payoutsFrom: row.payoutsFrom };
}

type CaptureLookup = Pick<PrismaClient, "memberMoneyEvent">;

/**
 * Refuse a payout start earlier than the journal's first capture (`capture:`).
 * That start would post payouts of money the journal never held. A journal
 * with no capture yet is refused too: there is no first capture to be on or
 * after. An instant equal to that capture is allowed.
 */
export async function assertPayoutStartOnOrAfterFirstCapture(db: CaptureLookup, from: Date): Promise<void> {
  const first = await db.memberMoneyEvent.findFirst({
    where: { eventKey: exactPrefix(eventKeyPrefixOf(memberMoneyEventKeys.capture)) },
    orderBy: { effectiveAt: "asc" },
    select: { effectiveAt: true },
  });
  if (!first) {
    throw new Error(
      "The journal has no card capture yet, so a payout start cannot be chosen with --from. A start before that first capture would post payouts of money the journal never held.",
    );
  }
  if (from.getTime() < first.effectiveAt.getTime()) {
    throw new Error(
      `The payout start ${from.toISOString()} is before the journal's first card capture at ${first.effectiveAt.toISOString()}. That would post payouts of money the journal never held. Choose an instant on or after that capture.`,
    );
  }
}

/**
 * Turn the postings on. A later call leaves `payoutsFrom` where it already is:
 * the first instant stored is the one that stands. Pass `payoutsFrom` when the
 * operator named the start (`--from`): that instant is refused when it is
 * earlier than the journal's first card capture, or when the journal has none
 * yet. Omit it to freeze the current instant, with no capture check.
 */
export async function enableStripeProviderPostings(db: SettingsDb & CaptureLookup, payoutsFrom?: Date): Promise<{ payoutsFrom: Date; alreadyOn: boolean }> {
  const start = payoutsFrom ?? requireInstant(new Date());
  if (payoutsFrom) await assertPayoutStartOnOrAfterFirstCapture(db, payoutsFrom);
  const existing = await db.stripeProviderPostingSettings.findUnique({
    where: { id: ID },
    select: { enabled: true, payoutsFrom: true },
  });
  if (existing?.enabled && existing.payoutsFrom) return { payoutsFrom: existing.payoutsFrom, alreadyOn: true };
  await db.stripeProviderPostingSettings.upsert({
    where: { id: ID },
    create: { id: ID, enabled: true, payoutsFrom: start },
    update: { enabled: true },
  });
  await db.stripeProviderPostingSettings.updateMany({
    where: { id: ID, payoutsFrom: null },
    data: { payoutsFrom: start },
  });
  const frozen = await db.stripeProviderPostingSettings.findUniqueOrThrow({ where: { id: ID }, select: { payoutsFrom: true } });
  return { payoutsFrom: frozen.payoutsFrom ?? start, alreadyOn: false };
}

/**
 * Turn the postings off. Does not write `payoutsFrom`: the frozen start stays
 * where it is, and a later enable does not move it. No row stays no row.
 */
export async function disableStripeProviderPostings(db: SettingsDb): Promise<{ enabled: false; payoutsFrom: Date | null }> {
  await db.stripeProviderPostingSettings.updateMany({
    where: { id: ID },
    data: { enabled: false },
  });
  const row = await db.stripeProviderPostingSettings.findUnique({
    where: { id: ID },
    select: { payoutsFrom: true },
  });
  return { enabled: false, payoutsFrom: row?.payoutsFrom ?? null };
}
