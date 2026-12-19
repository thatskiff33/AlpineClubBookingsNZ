import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { parseJsonRequestBody } from "@/lib/api-json";
import { isCalendarDate } from "@/lib/club-time";
import { calendarDateSchema } from "@/lib/edit-financial-review-context";
import logger from "@/lib/logger";
import { isSingletonUpsertContention } from "@/lib/prisma-errors";
import { checkRateLimit, rateLimitedResponse } from "@/lib/rate-limit";
import { requireAdmin } from "@/lib/session-guards";
import {
  previewStripeXeroPostings,
  readStripeXeroPostingSettingsView,
  saveStripeXeroPostingSettings,
} from "@/lib/stripe-xero-posting-settings";

/**
 * The Stripe fee and payout posting settings (#4997 PR 2b; `INV-INT-053`),
 * behind the "Stripe fees and payouts" card on the Xero page.
 *
 * `GET` is `finance:view`: what is stored and what posting still needs or,
 * when `?postFrom=` is sent, the preview of what would post from that date
 * instead. It writes nothing. `PUT` is `finance:edit`: the start date (the switch) and the
 * Stripe supplier contact. Every rule on what may be saved is the settings
 * module's; this route only checks the body's shape and who is asking.
 *
 * Each read may call Xero (the contact, the lock date, the chart, the tax
 * rates) and so may a save, so both are counted per officer under one limit,
 * as `xero/search-contacts` is: one officer, or one tab looping, cannot spend
 * the club's Xero minute budget.
 * Contention on the one settings row answers 503 (`isSingletonUpsertContention`).
 */

const limiter = { id: "xero-stripe-postings", limit: 30, windowSeconds: 60 };

/**
 * A Xero contact id is a GUID. The id becomes part of a Xero address, so nothing else is let through: "." would
 * turn "this contact" into Xero's contact list, and the card would name whichever contact came first.
 */
const contactIdSchema = z.guid();
/** What the screen read is only compared with what is stored, never sent to Xero, so a hand-stored id still matches. */
const loadedContactIdSchema = z.string().max(100);

const saveSchema = z.object({
  /** Null switches posting off. */
  postFrom: calendarDateSchema.nullable(),
  stripeContactId: loadedContactIdSchema.nullable(),
  confirmed: z.boolean().optional(),
  previewDigest: z.string().max(128).nullable().optional(),
  /** What the officer's screen read before editing: the writer refuses a save over anything else. */
  loaded: z.object({ postFrom: calendarDateSchema.nullable(), stripeContactId: loadedContactIdSchema.nullable() }).strict(),
}).strict().refine(
  // A contact id must be a Xero id, with one exception: switching posting off keeps the contact the screen read, so
  // an id stored by hand never stands between the officer and switching off. With no start date it reaches no Xero call.
  (body) => body.stripeContactId === null || contactIdSchema.safeParse(body.stripeContactId).success
    || (body.postFrom === null && body.stripeContactId === body.loaded.stripeContactId),
);

export async function GET(request: NextRequest) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "view" } });
  if (!guard.ok) return guard.response;
  const limit = await checkRateLimit(limiter, guard.session.user.id);
  if (!limit.success) return rateLimitedResponse(limit);

  const postFrom = request.nextUrl.searchParams.get("postFrom");
  if (postFrom !== null && !isCalendarDate(postFrom)) {
    return NextResponse.json({ error: "Choose a real date to preview from." }, { status: 400 });
  }
  if (postFrom === null) return NextResponse.json({ settings: await readStripeXeroPostingSettingsView() });
  const contact = contactIdSchema.nullable().safeParse(request.nextUrl.searchParams.get("stripeContactId") || null);
  if (!contact.success) return NextResponse.json({ error: "Choose the contact again." }, { status: 400 });
  return NextResponse.json({ preview: await previewStripeXeroPostings({ postFrom, stripeContactId: contact.data }) });
}

export async function PUT(request: Request) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;
  const limit = await checkRateLimit(limiter, guard.session.user.id);
  if (!limit.success) return rateLimitedResponse(limit);

  const jsonBody = await parseJsonRequestBody(request, { error: "Invalid JSON" });
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = saveSchema.safeParse(jsonBody.body);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  try {
    const result = await saveStripeXeroPostingSettings({
      postFrom: parsed.data.postFrom,
      stripeContactId: parsed.data.stripeContactId,
      confirmed: parsed.data.confirmed === true,
      previewDigest: parsed.data.previewDigest ?? null,
      loaded: parsed.data.loaded,
      actingMemberId: guard.session.user.id,
      request,
    });
    if (!result.ok) return NextResponse.json({ error: result.error, reasons: result.reasons }, { status: result.status });
    return NextResponse.json({ changed: result.changed, postFrom: result.postFrom, stripeContactId: result.stripeContactId });
  } catch (error) {
    // P2002 counts as contention here: the transaction writes the one constant-id settings row and an audit row,
    // and an audit row's only unique key is its generated id. So P2002 can only be the upsert's create arm losing
    // to a concurrent first save, which wrote nothing of this one.
    if (!isSingletonUpsertContention(error)) throw error;
    logger.warn({ err: error }, "Stripe fee and payout posting settings save hit write contention");
    return NextResponse.json({ error: "Another update is in progress — try again shortly." }, { status: 503 });
  }
}
