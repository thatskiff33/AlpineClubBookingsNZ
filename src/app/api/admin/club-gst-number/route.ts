import { NextResponse } from "next/server";
import { z } from "zod";

import { parseJsonRequestBody } from "@/lib/api-json";
import { CLUB_GST_NUMBER_RULE, parseClubGstNumber } from "@/lib/club-gst-number";
import {
  CLUB_GST_NUMBER_UNCHANGED_MESSAGE,
  readClubGstNumber,
  saveClubGstNumber,
} from "@/lib/club-gst-number-settings";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isSingletonUpsertContention } from "@/lib/prisma-errors";
import { requireAdmin } from "@/lib/session-guards";

/**
 * The club's GST number (#5291, `INV-CONFIG-007`), on the Finance GST page
 * beside the GST history.
 *
 * FINANCE VIEW READS; FINANCE EDIT CHANGES. The periods beside it
 * (`/api/admin/club-tax`) stay Full Admin because a period changes the tax on
 * documents and journal legs; this number changes no figure.
 */
const saveSchema = z.object({ gstNumber: z.string().max(200) }).strict();

export async function GET() {
  const guard = await requireAdmin({ permission: { area: "finance", level: "view" } });
  if (!guard.ok) return guard.response;
  return NextResponse.json({ gstNumber: await readClubGstNumber() });
}

export async function PUT(request: Request) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;

  const jsonBody = await parseJsonRequestBody(request, { error: "Invalid JSON" });
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = saveSchema.safeParse(jsonBody.body);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const number = parseClubGstNumber(parsed.data.gstNumber);
  if (!number.ok) return NextResponse.json({ error: CLUB_GST_NUMBER_RULE }, { status: 400 });

  try {
    const { changed } = await saveClubGstNumber(prisma, {
      gstNumber: number.gstNumber,
      actingMemberId: guard.session.user.id,
      request,
    });
    if (!changed) return NextResponse.json({ error: CLUB_GST_NUMBER_UNCHANGED_MESSAGE }, { status: 400 });
    return NextResponse.json({ gstNumber: number.gstNumber });
  } catch (error) {
    // P2002 is safe to retry here: the only unique key this transaction can hit
    // is the settings row's constant id, and the loser wrote nothing.
    if (!isSingletonUpsertContention(error)) throw error;
    logger.warn({ err: error }, "Club GST number save hit write contention");
    return NextResponse.json({ error: "Another update is in progress — try again shortly." }, { status: 503 });
  }
}
