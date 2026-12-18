/**
 * The club's choice of where the GST on Stripe's fee is recorded (#4520,
 * follow-up to #5777). Absent row is `STRIPE_FEES`, the same as the column
 * default (`INV-CONFIG-001`): an upgrade keeps today's legs. Saving never
 * turns the posting switch on, and turning the switch on never changes this.
 *
 * Lock-free (`INV-LOCK-001`): one serializable read-then-write of this column
 * and its audit row, no journal write, no advisory key. A mid-run save applies
 * on the next cron run, which reads the treatment and the GST schedule once
 * before its facts. Under input GST, each fee then follows its own date. Saving
 * input GST while today's period is not GST-registered warns and still saves.
 * Saving it while postings are already on is refused unless the request
 * confirms the previous version has drained. A GST history that cannot be
 * read refuses the save instead of guessing.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { buildStructuredAuditLogCreateArgs, getAuditRequestContext } from "@/lib/audit";
import { ClubTaxTreatmentUnavailableError, clubTaxPeriodOn, clubTaxTreatmentOn, loadClubTaxSchedule, type ClubTaxSchedule, type ClubTaxTreatment } from "@/lib/club-tax-settings";
import type { CalendarDate } from "@/lib/club-time";
import { clubCalendarDateOf, requireInstant } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { prisma } from "@/lib/prisma";
import { STRIPE_PROVIDER_POSTING_SETTINGS_ID } from "@/lib/stripe-provider-posting-settings";
import {
  DEFAULT_STRIPE_FEE_TAX_TREATMENT,
  isStripeFeeTaxTreatment,
  STRIPE_FEE_TAX_UNREGISTERED_TODAY_WARNING,
  stripeFeeTaxTreatmentOn,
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

/**
 * The club's tax treatment on a Stripe fee's own club date (#4520, #4997): the
 * one rule the journal's R16 and the Xero poster both read registration by. A
 * date the schedule does not cover counts as not registered, so the tax stays
 * on the fee rather than being claimed for a period nobody recorded.
 */
export function stripeFeeDateTaxTreatment(schedule: ClubTaxSchedule, date: CalendarDate): ClubTaxTreatment {
  try {
    return clubTaxTreatmentOn(schedule, date);
  } catch (error) {
    if (error instanceof ClubTaxTreatmentUnavailableError) return { registered: false };
    throw error;
  }
}

export const STRIPE_FEE_TAX_UNCHANGED_MESSAGE =
  "That is already how Stripe's fee tax is recorded, so there is nothing to save.";

export const STRIPE_FEE_TAX_UNCONFIRMED_MESSAGE =
  "Tick that you have checked this with the club's adviser before saving.";

export type StripeFeeTaxSaveResult =
  | { changed: true; treatment: StripeFeeTaxTreatment; warning?: string }
  | { changed: false; refused: "unconfirmed" | "unchanged" | "gst-history-unreadable" | "previous-colour-not-drained" };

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
    /** Set when saving input GST while postings are already on, after the previous version has finished. */
    previousColourDrained?: boolean;
    actingMemberId: string;
    request: Request;
  },
): Promise<StripeFeeTaxSaveResult> {
  if (input.confirmed !== true) return { changed: false, refused: "unconfirmed" };
  let warning: string | undefined;
  if (input.treatment === "INPUT_GST") {
    try {
      warning = await unregisteredTodayWarning(db);
    } catch (error) {
      if (!(error instanceof GstHistoryUnreadableError)) throw error;
      return { changed: false, refused: "gst-history-unreadable" };
    }
  }
  const written = await db.$transaction(async (tx) => writeStripeFeeTaxTreatment(tx, input), { isolationLevel: "Serializable" });
  if (!written.changed || warning === undefined) return written;
  return { ...written, warning };
}

/**
 * Read before the settings transaction (`INV-LOCK-004`). A registered period
 * today needs no warning. A date the schedule does not cover is not a
 * registered period. Only a failure to read the schedule is
 * `gst-history-unreadable`. A failure to read the club's time zone is raised
 * as itself.
 */
class GstHistoryUnreadableError extends Error {
  constructor(cause: unknown) {
    super("The club's GST history could not be read.");
    this.name = "GstHistoryUnreadableError";
    this.cause = cause;
  }
}

async function loadGstSchedule(db: Pick<PrismaClient, "clubTaxSettings">) {
  try {
    return await loadClubTaxSchedule(db);
  } catch (error) {
    throw new GstHistoryUnreadableError(error);
  }
}

async function unregisteredTodayWarning(db: Pick<PrismaClient, "clubTaxSettings">): Promise<string | undefined> {
  const zone = await readClubTimeZoneOutsideRequest();
  const schedule = await loadGstSchedule(db);
  const today = clubCalendarDateOf(requireInstant(new Date()), zone);
  let registered = false;
  try {
    registered = clubTaxPeriodOn(schedule, today).gstRegistered;
  } catch (error) {
    if (!(error instanceof ClubTaxTreatmentUnavailableError)) throw error;
  }
  return stripeFeeTaxTreatmentOn("INPUT_GST", registered) === "INPUT_GST" ? undefined : STRIPE_FEE_TAX_UNREGISTERED_TODAY_WARNING;
}

async function writeStripeFeeTaxTreatment(
  tx: Prisma.TransactionClient,
  input: {
    treatment: StripeFeeTaxTreatment;
    previousColourDrained?: boolean;
    actingMemberId: string;
    request: Request;
  },
): Promise<StripeFeeTaxSaveResult> {
  const row = await tx.stripeProviderPostingSettings.findUnique({
    where: { id: STRIPE_PROVIDER_POSTING_SETTINGS_ID },
    select: { feeTaxTreatment: true, enabled: true },
  });
  const before = row?.feeTaxTreatment ?? DEFAULT_STRIPE_FEE_TAX_TREATMENT;
  if (before === input.treatment) return { changed: false, refused: "unchanged" };
  // Re-read under the serializable transaction. An INPUT_GST line cannot be posted until the previous colour has drained.
  if (input.treatment === "INPUT_GST" && row?.enabled === true && input.previousColourDrained !== true) {
    return { changed: false, refused: "previous-colour-not-drained" };
  }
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
