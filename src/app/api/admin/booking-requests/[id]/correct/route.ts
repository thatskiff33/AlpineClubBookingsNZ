import { NextRequest, NextResponse } from "next/server";
import { CORRECTION_NOT_RELOADED_MESSAGE } from "@/lib/booking-request-write-copy";
import { z } from "zod";

import { parseJsonRequestBody } from "@/lib/api-json";
import { BookingRequestError, bookingRequestGuestSchema, serializeBookingRequestForAdmin } from "@/lib/booking-request";
import { BookingRequestCorrectionCommittedError } from "@/lib/booking-request-correction-hold";
import { correctBookingRequest } from "@/lib/booking-request-corrections";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { parsedDateOnlySchema } from "@/lib/date-only-schema";
import { prisma } from "@/lib/prisma";
import { getClientIp } from "@/lib/rate-limit";
import {
  EmptySchoolNameError,
  SchoolRecordAcknowledgementError,
} from "@/lib/school-organisation-preview";
import { schoolChildCountsSchema } from "@/lib/admin-bookings-schemas/requests";
import { schoolTeacherSchema } from "@/lib/school-booking-request";
import { requireAdmin } from "@/lib/session-guards";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { nameField, noCrlf } from "@/lib/zod-helpers";
import { requireRecentAuth } from "@/lib/require-recent-auth";

/**
 * POST /api/admin/booking-requests/[id]/correct — #2936.
 *
 * The ONE write behind the officer's "Correct this request" form. Every rule
 * lives in `booking-request-corrections.ts`; this handler parses, delegates and
 * maps refusals to status codes, so the service cannot be routed around by a
 * second caller with a looser idea of what a correction is.
 *
 * `requireAdmin()` bare: the inferred requirement for a POST under
 * `/api/admin/booking-requests` is `{ area: "bookings", level: "edit" }`, the
 * same gate price, hold, approve and decline sit behind.
 */

const schoolRecordAcknowledgementSchema = z.object({
  outcome: z.enum(["existing", "new"]),
  schoolRecordId: z.string().min(1).max(64).optional().nullable(),
});

const correctionSchema = z.object({
  // The row version the officer's screen was showing. The service refuses a
  // correction written over a request something else has moved.
  expectedVersion: z.number().int().min(0),
  reason: z
    .string()
    .min(1, "Record why you are correcting this request")
    .max(500)
    .refine(noCrlf, "The reason cannot contain line breaks"),
  checkIn: parsedDateOnlySchema,
  checkOut: parsedDateOnlySchema,
  contactFirstName: nameField(),
  contactLastName: nameField(),
  contactEmail: z.string().email("Invalid email address").max(200),
  contactPhone: z
    .string()
    .max(30)
    .refine(noCrlf, "Phone number cannot contain line breaks")
    .optional()
    .nullable(),
  // GENERAL requests send the corrected party in full.
  guests: z.array(bookingRequestGuestSchema).min(1).max(200).optional(),
  // SCHOOL requests send their own half instead: the same shapes the public
  // school form posts, plus the officer's answer to "which school is this?".
  school: z
    .object({
      schoolName: z
        .string()
        .min(1, "School name is required")
        .max(200)
        .refine(noCrlf, "School name cannot contain line breaks"),
      teachers: z.array(schoolTeacherSchema).min(1).max(50),
      // #3413: a count only. No anonymous teacher/guest identity is accepted.
      pendingAdultCount: z.number().int().min(0).max(200),
      childCounts: schoolChildCountsSchema,
      cateringPreference: z.enum(["CATERED", "NON_CATERED", "QUOTE_BOTH"]),
      schoolRecord: schoolRecordAcknowledgementSchema,
    })
    .optional(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const session = guard.session;

  const { id } = await params;
  const recent = await requireRecentAuth();
  if (!recent.ok) return recent.response;
  const jsonBody = await parseJsonRequestBody(req, {
    error: "Invalid JSON payload",
  });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;

  const parsed = correctionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten().fieldErrors },
      { status: 422 },
    );
  }

  const input = parsed.data;
  try {
    const result = await correctBookingRequest({
      requestId: id,
      adminMemberId: session.user.id,
      ipAddress: getClientIp(req),
      expectedVersion: input.expectedVersion,
      reason: input.reason,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      contactFirstName: input.contactFirstName,
      contactLastName: input.contactLastName,
      contactEmail: input.contactEmail,
      contactPhone: input.contactPhone ?? null,
      guests: input.guests ?? null,
      school: input.school
        ? {
            schoolName: input.school.schoolName,
            teachers: input.school.teachers.map((teacher) => ({
              firstName: teacher.firstName,
              lastName: teacher.lastName,
              email: teacher.email ?? null,
            })),
            pendingAdultCount: input.school.pendingAdultCount,
            childCounts: input.school.childCounts,
            cateringPreference: input.school.cateringPreference,
            schoolRecord: input.school.schoolRecord,
          }
        : null,
    });

    const updated = await prisma.bookingRequest.findUnique({ where: { id } });
    if (!updated) {
      return NextResponse.json(
        { error: CORRECTION_NOT_RELOADED_MESSAGE },
        { status: 500 },
      );
    }
    return NextResponse.json({
      request: serializeBookingRequestForAdmin(updated),
      changedFields: result.changedFields,
      holdOutcome: result.holdOutcome,
      supersededQuoteCount: result.supersededQuoteCount,
      clearedMemberLinkCount: result.clearedMemberLinkCount,
      schoolRecord: result.schoolRecord,
      availability: result.availability,
    });
  } catch (err) {
    // The correction is ALREADY saved and something after the claim was not.
    // Reported as its own shape so the panel says what actually happened rather
    // than inviting a retry that would refuse on the bumped version anyway —
    // and the recovery fields ride along with the hosting-retry response too,
    // which is why that check comes second and takes them. `decline/route.ts`
    // composes the identical pair.
    const committedRecovery =
      err instanceof BookingRequestCorrectionCommittedError
        ? { corrected: true, holdReleasePending: err.holdReleasePending }
        : undefined;
    const hostingRetry = hostingCoverageParticipantRetryResponse(
      err,
      committedRecovery,
    );
    if (hostingRetry) return hostingRetry;
    if (err instanceof BookingRequestCorrectionCommittedError) {
      return NextResponse.json(
        { error: err.message, ...committedRecovery },
        { status: err.status },
      );
    }
    // `INV-LOCK-006`: the correction's claim rolled back; a failure after it
    // is the committed shape above.
    const contended = transactionContendedResponse(
      err,
      "Booking request correction contended for the lock(1) budget",
      { context: { requestId: id } },
    );
    if (contended) return contended;
    if (
      err instanceof BookingRequestError ||
      err instanceof SchoolRecordAcknowledgementError ||
      err instanceof EmptySchoolNameError
    ) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
