/**
 * The switch for Stripe fee and payout postings (#4520, review of #5777).
 * Absent row is off (`INV-CONFIG-001`): an upgrade posts nothing until someone
 * turns the switch on. The cron records that as `disabled`, not as a warning.
 */
import type { Prisma, PrismaClient } from "@prisma/client";

const ID = "default";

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

/**
 * Turn the postings on. A later call leaves `payoutsFrom` where it already is:
 * the first instant stored is the one that stands.
 */
export async function enableStripeProviderPostings(db: SettingsDb, payoutsFrom: Date): Promise<{ payoutsFrom: Date; alreadyOn: boolean }> {
  const existing = await db.stripeProviderPostingSettings.findUnique({
    where: { id: ID },
    select: { enabled: true, payoutsFrom: true },
  });
  if (existing?.enabled && existing.payoutsFrom) return { payoutsFrom: existing.payoutsFrom, alreadyOn: true };
  await db.stripeProviderPostingSettings.upsert({
    where: { id: ID },
    create: { id: ID, enabled: true, payoutsFrom },
    update: { enabled: true },
  });
  await db.stripeProviderPostingSettings.updateMany({
    where: { id: ID, payoutsFrom: null },
    data: { payoutsFrom },
  });
  const frozen = await db.stripeProviderPostingSettings.findUniqueOrThrow({ where: { id: ID }, select: { payoutsFrom: true } });
  return { payoutsFrom: frozen.payoutsFrom ?? payoutsFrom, alreadyOn: false };
}
