import { GstAccountingBasis, GstReturnFrequency } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import { parseJsonRequestBody } from "@/lib/api-json";
import { countBookingsKeepingTreatmentFrom, readClubTaxAdminState } from "@/lib/club-tax-admin-state";
import { MAX_TAX_RATE_BASIS_POINTS } from "@/lib/club-tax-settings";
import {
  deleteClubTaxPeriod,
  saveClubTaxPeriod,
  type ClubTaxWriteOutcome,
  type ClubTaxWriteRefusal,
} from "@/lib/club-tax-settings-write";
import { parseCalendarDate } from "@/lib/club-time";
import logger from "@/lib/logger";
import { isSingletonUpsertContention } from "@/lib/prisma-errors";
import { requireAdmin } from "@/lib/session-guards";

/**
 * The club's GST / tax schedule (#4632, ALP-757; `INV-CONFIG-007`), behind the
 * schedule on the Finance GST page.
 *
 * FINANCE READS; ONLY A FULL ADMIN CHANGES (the #3596 precedent: any admin who
 * may see club-wide money facts reads them, and changing how a club's money is
 * recorded is Full Admin). `GET` is `finance:view`, the area the path is
 * registered under. `PUT` and `DELETE` are `requireAdmin({ permission: false
 * })`, stricter than the map's `finance:edit`, and declared as such in
 * `REVIEWED_PERMISSION_DIVERGENCES`: a wrong save changes the tax on every new
 * Xero document and journal leg, so it is not a finance editor's call.
 *
 * THE CONFIRMATION IS ENFORCED HERE, not only in the card: the card is not the
 * only caller. The rules on WHAT may change (a treatment change starts
 * tomorrow, or covers a closed past range no charge anchors in; a Xero code
 * Xero carries when Xero is on) and the transaction are
 * `club-tax-settings-write.ts`, the one writer.
 */

/*
 * Retryable failures, answered 503: P2028 (transaction API error) and P2034
 * (the serialisation failure Serializable provokes in the loser of two saves).
 * P2002 joins them because the only unique keys the writer can hit are the
 * period's start date, which it checks inside the same Serializable
 * transaction, and its random id: a collision is a concurrent save of the same
 * date that slipped past, and retrying is safe because the loser wrote nothing.
 *
 * The set and the predicate are `isSingletonUpsertContention`
 * (`@/lib/prisma-errors`); this comment is why `P2002` is safe for this writer.
 */

const calendarDate = z.string().max(10).transform((value, context) => {
  const date = parseCalendarDate(value);
  if (!date) {
    context.addIssue({ code: "custom", message: "not a date" });
    return z.NEVER;
  }
  return date;
});

export async function GET(request: Request) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "view" } });
  if (!guard.ok) return guard.response;

  // `?from=` asks how many bookings a change starting then would leave on the old treatment.
  const fromParam = new URL(request.url).searchParams.get("from");
  const from = fromParam === null ? null : calendarDate.safeParse(fromParam);
  if (from && !from.success) return NextResponse.json({ error: "Invalid date" }, { status: 400 });

  const [state, keepingOldTreatment] = await Promise.all([
    readClubTaxAdminState(),
    from ? countBookingsKeepingTreatmentFrom(from.data) : Promise.resolve(null),
  ]);
  return NextResponse.json({ state, keepingOldTreatment });
}

const saveSchema = z
  .object({
    gstRegistered: z.boolean(),
    taxRateBasisPoints: z.number().int().min(0).max(MAX_TAX_RATE_BASIS_POINTS),
    xeroTaxType: z.string().max(50).nullable(),
    effectiveFrom: calendarDate,
    returnFrequency: z.enum(GstReturnFrequency).nullable(),
    accountingBasis: z.enum(GstAccountingBasis).nullable(),
    /** The start date of the period being edited; absent or null adds a period. */
    replacing: calendarDate.nullable().optional(),
    confirmed: z.boolean().optional(),
  })
  .strict();

const deleteSchema = z.object({ effectiveFrom: calendarDate, confirmed: z.boolean().optional() }).strict();

const UNCONFIRMED_MESSAGE =
  "Changing how the club is taxed has to be confirmed before it is saved: tick that you understand what it changes.";

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function refusalResponse(refusal: ClubTaxWriteRefusal) {
  switch (refusal.refused) {
    case "not-future":
      return NextResponse.json(
        {
          error: `That would change the tax on today or later from a date that has started. A change to today's treatment can start on ${refusal.earliest} at the earliest. To record a past change, first add the period that follows it, so the change ends before today.`,
        },
        { status: 400 },
      );
    case "charges-in-range": {
      const counts = new Intl.ListFormat("en-NZ", { type: "conjunction" }).format([
        refusal.bookings > 0 ? plural(refusal.bookings, "booking", "bookings") : null,
        refusal.subscriptionCharges > 0 ? plural(refusal.subscriptionCharges, "subscription charge", "subscription charges") : null,
        refusal.subscriptions > 0 ? plural(refusal.subscriptions, "subscription", "subscriptions") : null,
        refusal.xeroOperations > 0
          ? plural(refusal.xeroOperations, "entrance fee or account credit Xero document", "entrance fee or account credit Xero documents")
          : null,
      ].filter((count) => count !== null));
      const feeClause = refusal.stripeFeeInputGst === 0
        ? null
        : refusal.stripeFeeInputGst === 1
          ? "a Stripe fee in that time was recorded as input GST and keeps that record"
          : `${refusal.stripeFeeInputGst} Stripe fees in that time were recorded as input GST and keep that record`;
      const chargedClause = counts.length > 0
        ? `${counts} were made in that time and keep the treatment they were made under`
        : null;
      // A fee-only refusal follows "but" as one clause. When charges are named
      // first, the fee record is its own sentence.
      const feeSentence = feeClause === null
        ? null
        : chargedClause === null
          ? feeClause
          : `${feeClause.charAt(0).toUpperCase()}${feeClause.slice(1)}`;
      const because = [chargedClause, feeSentence].filter((part): part is string => part !== null).join(". ");
      return NextResponse.json(
        {
          error: `That would change the tax from ${refusal.from} to ${refusal.until}, but ${because}. Past tax can only change where nothing was charged.`,
          bookings: refusal.bookings,
          subscriptionCharges: refusal.subscriptionCharges,
          subscriptions: refusal.subscriptions,
          xeroOperations: refusal.xeroOperations,
          stripeFeeInputGst: refusal.stripeFeeInputGst,
        },
        { status: 409 },
      );
    }
    case "return-record-missing":
      return NextResponse.json(
        { error: "Choose how often the club files GST returns, and its accounting basis, for a GST-registered period." },
        { status: 400 },
      );
    case "xero-code-missing":
      return NextResponse.json({ error: "Choose the Xero tax code a GST-registered club's sales carry." }, { status: 400 });
    case "xero-code":
      return NextResponse.json({ error: refusal.message }, { status: 400 });
    case "xero-unreadable":
      return NextResponse.json(
        { error: "Xero's tax rates could not be read, so the code cannot be checked. Check the Xero connection and try again." },
        { status: 503 },
      );
    case "date-taken":
      return NextResponse.json(
        { error: "Another period already starts on that date. Edit that period instead." },
        { status: 409 },
      );
    case "out-of-order":
      return NextResponse.json(
        { error: "The first period must start before every other period. Choose an earlier date, or a later one for this period." },
        { status: 409 },
      );
    case "unchanged":
      return NextResponse.json(
        { error: "That is already the club's tax treatment and GST return record on that date, so there is nothing to save." },
        { status: 400 },
      );
    case "not-found":
      return NextResponse.json({ error: "No tax period starts on that date." }, { status: 404 });
    case "baseline":
      return NextResponse.json(
        { error: "The first period cannot be deleted: every later date needs a treatment. Edit it instead." },
        { status: 409 },
      );
    case "stale":
      return NextResponse.json(
        { error: "The tax schedule changed while this was being saved. Reload the page and try again." },
        { status: 409 },
      );
  }
}

async function answerWrite(run: () => Promise<ClubTaxWriteOutcome>) {
  try {
    const outcome = await run();
    if ("refused" in outcome) return refusalResponse(outcome);
    return NextResponse.json({ changed: true, state: await readClubTaxAdminState() });
  } catch (error) {
    // P2002 counts as contention for this writer; the reason is the
    // "Retryable failures" comment near the top of this file.
    if (!isSingletonUpsertContention(error)) throw error;
    logger.warn({ err: error }, "Club tax treatment save hit write contention");
    return NextResponse.json({ error: "Another update is in progress — try again shortly." }, { status: 503 });
  }
}

export async function PUT(request: Request) {
  const guard = await requireAdmin({ permission: false });
  if (!guard.ok) return guard.response;

  const jsonBody = await parseJsonRequestBody(request, { error: "Invalid JSON" });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = saveSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  if (parsed.data.confirmed !== true) return NextResponse.json({ error: UNCONFIRMED_MESSAGE }, { status: 400 });
  const { confirmed: _confirmed, replacing, ...input } = parsed.data;

  return answerWrite(() =>
    saveClubTaxPeriod({ input, replacing: replacing ?? null, actingMemberId: guard.session.user.id, request }));
}

export async function DELETE(request: Request) {
  const guard = await requireAdmin({ permission: false });
  if (!guard.ok) return guard.response;

  const jsonBody = await parseJsonRequestBody(request, { error: "Invalid JSON" });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = deleteSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  if (parsed.data.confirmed !== true) {
    return NextResponse.json({ error: "Deleting a tax period has to be confirmed." }, { status: 400 });
  }

  return answerWrite(() =>
    deleteClubTaxPeriod({ effectiveFrom: parsed.data.effectiveFrom, actingMemberId: guard.session.user.id, request }));
}
