import { NextResponse } from "next/server";
import { z } from "zod";

import { parseJsonRequestBody } from "@/lib/api-json";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isSingletonUpsertContention } from "@/lib/prisma-errors";
import { requireAdmin } from "@/lib/session-guards";
import {
  STRIPE_FEE_TAX_DRAIN_REQUIRED_MESSAGE,
  STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE,
  STRIPE_FEE_TAX_TREATMENTS,
} from "@/lib/stripe-fee-tax-treatment";
import { readStripeProviderPostingSwitch } from "@/lib/stripe-provider-posting-settings";
import {
  readStripeFeeTaxTreatment,
  saveStripeFeeTaxTreatment,
  STRIPE_FEE_TAX_UNCHANGED_MESSAGE,
  STRIPE_FEE_TAX_UNCONFIRMED_MESSAGE,
} from "@/lib/stripe-fee-tax-treatment-settings";

/**
 * Where the GST Stripe charges on its fee is recorded (#4520, follow-up to
 * #5777; INV-CONFIG-001), on the Finance GST page beside the GST history.
 *
 * FINANCE READS; ONLY A FULL ADMIN CHANGES (the #3596 precedent, the same as
 * `/api/admin/club-tax`). `GET` is `finance:view`. `PUT` is
 * `requireAdmin({ permission: false })`, stricter than the map's
 * `finance:edit`, and declared in `REVIEWED_PERMISSION_DIVERGENCES`.
 *
 * The confirmation is enforced here, not only on the card. Saving input GST
 * while that recording is already on also needs confirmation that the previous
 * version has finished; a GST history that cannot be read is a named 503, not
 * an uncaught error. The save never turns Stripe fee postings on. `GET` also
 * says whether that recording is already on, so the card does not claim it is
 * off. Contention on the one settings row answers 503
 * (`isSingletonUpsertContention`).
 */

const saveSchema = z.object({
  treatment: z.enum(STRIPE_FEE_TAX_TREATMENTS),
  confirmed: z.boolean().optional(),
  previousColourDrained: z.boolean().optional(),
}).strict();

export async function GET() {
  const guard = await requireAdmin({ permission: { area: "finance", level: "view" } });
  if (!guard.ok) return guard.response;
  const [treatment, postings] = await Promise.all([
    readStripeFeeTaxTreatment(),
    readStripeProviderPostingSwitch(prisma),
  ]);
  return NextResponse.json({ treatment, recordingEnabled: postings.enabled });
}

export async function PUT(request: Request) {
  const guard = await requireAdmin({ permission: false });
  if (!guard.ok) return guard.response;

  const jsonBody = await parseJsonRequestBody(request, { error: "Invalid JSON" });
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = saveSchema.safeParse(jsonBody.body);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  if (parsed.data.confirmed !== true) {
    return NextResponse.json({ error: STRIPE_FEE_TAX_UNCONFIRMED_MESSAGE }, { status: 400 });
  }

  try {
    const result = await saveStripeFeeTaxTreatment(prisma, {
      treatment: parsed.data.treatment,
      confirmed: true,
      previousColourDrained: parsed.data.previousColourDrained === true,
      actingMemberId: guard.session.user.id,
      request,
    });
    if (!result.changed) {
      const error = result.refused === "unchanged"
        ? STRIPE_FEE_TAX_UNCHANGED_MESSAGE
        : result.refused === "gst-history-unreadable"
          ? STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE
          : result.refused === "previous-colour-not-drained"
            ? STRIPE_FEE_TAX_DRAIN_REQUIRED_MESSAGE
            : STRIPE_FEE_TAX_UNCONFIRMED_MESSAGE;
      const status = result.refused === "gst-history-unreadable" ? 503 : 400;
      return NextResponse.json({ error }, { status });
    }
    return NextResponse.json({ treatment: result.treatment, ...(result.warning ? { warning: result.warning } : {}) });
  } catch (error) {
    if (!isSingletonUpsertContention(error)) throw error;
    logger.warn({ err: error }, "Stripe fee tax treatment save hit write contention");
    return NextResponse.json({ error: "Another update is in progress — try again shortly." }, { status: 503 });
  }
}
