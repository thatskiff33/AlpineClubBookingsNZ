/**
 * The club's choice of where the GST on Stripe's fee is recorded (#4520,
 * follow-up to #5777). Absent row is `STRIPE_FEES`, the same as the column
 * default (`INV-CONFIG-001`): an upgrade keeps today's legs. Saving never
 * turns the posting switch on, and turning the switch on never changes this.
 *
 * Lock-free (`INV-LOCK-001`): one serializable read-then-write of this column
 * and its audit row, no journal write, no advisory key. A mid-run save applies
 * on the next cron run, which reads the treatment once before its facts.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { buildStructuredAuditLogCreateArgs, getAuditRequestContext } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { STRIPE_PROVIDER_POSTING_SETTINGS_ID } from "@/lib/stripe-provider-posting-settings";
import {
  DEFAULT_STRIPE_FEE_TAX_TREATMENT,
  isStripeFeeTaxTreatment,
  type StripeFeeTaxTreatment,
} from "@/lib/stripe-fee-tax-treatment";

type TreatmentDb = Prisma.TransactionClient | PrismaClient;

/** No row, or a value this release does not know, keeps the tax inside the fee. */
export async function readStripeFeeTaxTreatment(db: TreatmentDb = prisma): Promise<StripeFeeTaxTreatment> {
  const row = await db.stripeProviderPostingSettings.findUnique({
    where: { id: STRIPE_PROVIDER_POSTING_SETTINGS_ID },
    select: { feeTaxTreatment: true },
  });
  return row && isStripeFeeTaxTreatment(row.feeTaxTreatment) ? row.feeTaxTreatment : DEFAULT_STRIPE_FEE_TAX_TREATMENT;
}

export const STRIPE_FEE_TAX_UNCHANGED_MESSAGE =
  "That is already how Stripe's fee tax is recorded, so there is nothing to save.";

export const STRIPE_FEE_TAX_UNCONFIRMED_MESSAGE =
  "Tick that you have checked this with the club's adviser before saving.";

export type StripeFeeTaxSaveResult =
  | { changed: true; treatment: StripeFeeTaxTreatment }
  | { changed: false; refused: "unconfirmed" | "unchanged" };

type TreatmentWriter = PrismaClient;

/**
 * Record the choice. A row that is absent is created with the postings off.
 * An existing row is updated on this column only, so a switch already on stays
 * on and one that is off stays off.
 */
export async function saveStripeFeeTaxTreatment(
  db: TreatmentWriter,
  input: {
    treatment: StripeFeeTaxTreatment;
    confirmed: boolean;
    actingMemberId: string;
    request: Request;
  },
): Promise<StripeFeeTaxSaveResult> {
  if (input.confirmed !== true) return { changed: false, refused: "unconfirmed" };
  return db.$transaction(async (tx) => writeStripeFeeTaxTreatment(tx, input), { isolationLevel: "Serializable" });
}

async function writeStripeFeeTaxTreatment(
  tx: Prisma.TransactionClient,
  input: {
    treatment: StripeFeeTaxTreatment;
    actingMemberId: string;
    request: Request;
  },
): Promise<StripeFeeTaxSaveResult> {
  const row = await tx.stripeProviderPostingSettings.findUnique({
    where: { id: STRIPE_PROVIDER_POSTING_SETTINGS_ID },
    select: { feeTaxTreatment: true },
  });
  const before = row?.feeTaxTreatment ?? DEFAULT_STRIPE_FEE_TAX_TREATMENT;
  if (before === input.treatment) return { changed: false, refused: "unchanged" };
  if (row) {
    await tx.stripeProviderPostingSettings.update({
      where: { id: STRIPE_PROVIDER_POSTING_SETTINGS_ID },
      data: { feeTaxTreatment: input.treatment },
    });
  } else {
    await tx.stripeProviderPostingSettings.create({
      data: {
        id: STRIPE_PROVIDER_POSTING_SETTINGS_ID,
        enabled: false,
        feeTaxTreatment: input.treatment,
      },
    });
  }
  await tx.auditLog.create(
    buildStructuredAuditLogCreateArgs({
      action: "STRIPE_FEE_TAX_TREATMENT_SAVED",
      actor: { memberId: input.actingMemberId },
      entity: { type: "StripeProviderPostingSettings", id: STRIPE_PROVIDER_POSTING_SETTINGS_ID },
      category: "admin",
      severity: "important",
      outcome: "success",
      summary: `Stripe fee tax treatment saved as ${input.treatment}`,
      metadata: { before, after: input.treatment },
      request: getAuditRequestContext(input.request),
    }),
  );
  return { changed: true, treatment: input.treatment };
}
