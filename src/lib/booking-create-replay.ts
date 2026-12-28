import { createHmac } from "node:crypto";

import type { BookingStatus, Prisma } from "@prisma/client";
import { NextResponse, type NextRequest } from "@/lib/member-booking-reply";
import { isAdditionalAskRetiredBookingStatus } from "@/lib/additional-payment-chase";
import { readBookingOwnDueCents } from "@/lib/booking-amount-owed";
import {
  BOOKING_ATTEMPT_DIFFERENT_CODE,
  BOOKING_ATTEMPT_ENDED_CODE,
  differentAttemptMessage,
  endedAttemptMessage,
  type BookingAttemptEnd,
  type BookingAttemptInput,
  type SavedBookingReply,
} from "@/lib/booking-create-attempt";
import { BOOKING_OWNER_NAME_SELECT, bookingOwnerName } from "@/lib/booking-owner-name";
import { formatStayDate, type ClubDateFormat } from "@/lib/club-time";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { requireAuthSecret } from "@/lib/runtime-config";
import { stableDigest } from "@/lib/stable-digest";

/**
 * A repeat of one press of a create button answers with the booking the first
 * press made (ALP-1093, `INV-PAY-182`). `POST /api/bookings` looks for the first
 * press three times, always through {@link lookUpAttempt}:
 *
 *  1. {@link lookBeforeCreate}, once the caller is known and before any refusal,
 *     so a repeat is not told its members are already booked or the lodge is full;
 *  2. {@link stopRepeatPress}, under the lodge capacity lock, where a press that
 *     waited behind the first one sees its commit;
 *  3. {@link answerRepeatPresses}, before a refusal or a fault leaves the route.
 *
 * No `server-only` import: `booking-create.ts` is reachable from the command line.
 */

/** One press, scoped to whoever pressed. */
export interface BookingCreateAttempt {
  requestedById: string;
  requestKey: string;
  /** What was asked for: the same key with another ask is refused, never merged. */
  fingerprint: string;
}

type EarlierPress =
  | { type: "replay"; bookingId: string }
  | { type: "ended"; how: BookingAttemptEnd; bookingId: string | null; ownerName: string | null }
  | { type: "different"; bookingId: string; status: BookingStatus; checkIn: Date; checkOut: Date; ownerName: string };

const MISSING_SECRET_ERROR = "AUTH_SECRET or NEXTAUTH_SECRET is required to recognise a repeated booking press";

/**
 * What a press asked for: the whole parsed request, with the price and credit
 * choice the page showed. The requested credit AMOUNT is left out, because the
 * first press may have spent it and a page that re-quotes then asks for less. So
 * are the officer's answers to the over-capacity and no-host warnings: a repeat
 * whose first press was answered is not asked again, and sends none.
 * As JSON first: the digest sorts plain objects and would read every parsed
 * `Date` as an empty one, so two stays would look the same.
 * Keyed with the server's secret: the row outlives an anonymised party, and
 * nobody holding a copy of the database may test guesses at the names or note in
 * it. After a change of secret a repeat of an older press is refused as
 * different, which is safe: it books nothing and names the first booking.
 */
export function fingerprintOf(
  ask: Readonly<Record<string, unknown>> & { attempt?: BookingAttemptInput },
): string {
  const { quotedPriceCents, useCredit } = ask.attempt ?? {};
  const asked = {
    ...ask,
    applyCreditCents: undefined,
    confirmOverCapacity: undefined,
    adultMemberHostingReason: undefined,
    attempt: { quotedPriceCents, useCredit },
  };
  return createHmac("sha256", requireAuthSecret(MISSING_SECRET_ERROR))
    .update(`booking-create-press:${stableDigest(JSON.parse(JSON.stringify(asked)))}`)
    .digest("hex");
}

function howItEnded(booking: {
  status: BookingStatus;
  deletedAt: Date | null;
  modifications: readonly unknown[];
}): BookingAttemptEnd | null {
  if (booking.deletedAt) return "removed";
  if (isAdditionalAskRetiredBookingStatus(booking.status)) return "cancelled";
  return booking.modifications.length > 0 ? "changed" : null;
}

/** The booking this key already made, or null when the key is unused. */
export async function lookUpAttempt(
  db: Prisma.TransactionClient,
  attempt: BookingCreateAttempt,
): Promise<EarlierPress | null> {
  const { requestedById, requestKey } = attempt;
  const row = await db.bookingCreateRequest.findUnique({
    where: { requestedById_requestKey: { requestedById, requestKey } },
    select: {
      fingerprint: true,
      booking: {
        select: {
          id: true,
          status: true,
          deletedAt: true,
          checkIn: true,
          checkOut: true,
          ...BOOKING_OWNER_NAME_SELECT,
          modifications: { select: { id: true }, take: 1 },
        },
      },
    },
  });
  if (!row) return null;
  const { booking } = row;
  if (!booking) return { type: "ended", how: "removed", bookingId: null, ownerName: null };
  const ownerName = bookingOwnerName(booking);
  const how = howItEnded(booking);
  if (how) return { type: "ended", how, bookingId: how === "removed" ? null : booking.id, ownerName };
  return row.fingerprint === attempt.fingerprint
    ? { type: "replay", bookingId: booking.id }
    : {
        type: "different",
        bookingId: booking.id,
        status: booking.status,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        ownerName,
      };
}

/** Thrown out of a create's transaction, so everything it wrote rolls back. */
export class BookingCreateReplayError extends Error {
  constructor(readonly earlier: EarlierPress) {
    super("An earlier press with this key already made a booking");
    this.name = "BookingCreateReplayError";
  }
}

/**
 * Look 2. Call it straight after `acquireLodgeCapacityLock`: every create of
 * this press takes that lock first, so the first press has either committed, and
 * is seen here, or has rolled back.
 */
export async function stopRepeatPress(
  tx: Prisma.TransactionClient,
  attempt: BookingCreateAttempt | undefined,
): Promise<void> {
  const earlier = attempt ? await lookUpAttempt(tx, attempt) : null;
  if (earlier) throw new BookingCreateReplayError(earlier);
}

/** Records the press in its booking's own transaction, so both commit or neither does. */
export async function recordAttempt(
  tx: Prisma.TransactionClient,
  attempt: BookingCreateAttempt | undefined,
  bookingId: string,
): Promise<void> {
  if (attempt) await tx.bookingCreateRequest.create({ data: { ...attempt, bookingId } });
}

/** What one request to the create route knows about its press. */
export interface BookingCreatePress {
  /** The 429, held until look 1: a repeat is answered even over the limit. */
  rateLimited: Response | null;
  /** Set by look 1, with what wording an answer later needs. */
  keyed?: { attempt: BookingCreateAttempt; onBehalf: boolean; format: ClubDateFormat };
  /** Look 1 answered, so the handler's response is final. */
  answered?: boolean;
}

/**
 * The first booking as it stands now: only what the page needs to go where the
 * first press would have, never the row, which an officer may have written notes
 * on since. Reads only: the first press did the sending, the credit and the
 * invoice.
 */
async function replayResponse(bookingId: string): Promise<Response> {
  const booking = await prisma.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: {
      id: true,
      status: true,
      finalPriceCents: true,
      payment: { select: { status: true, changeFeeCents: true } },
      groupBookingAsOrganiser: { select: { id: true } },
    },
  });
  const answer: SavedBookingReply = {
    id: booking.id,
    status: booking.status,
    replay: {
      amountOwedCents: await readBookingOwnDueCents(booking),
      hasGroup: booking.groupBookingAsOrganiser !== null,
    },
  };
  return NextResponse.json(answer, { status: 200 });
}

async function answerForEarlierPress(
  earlier: EarlierPress,
  { onBehalf, format }: { onBehalf: boolean; format: ClubDateFormat },
): Promise<Response> {
  if (earlier.type === "replay") return replayResponse(earlier.bookingId);
  // The desk keeps its key across a change of member, so its officer has to be
  // told whose booking this is. A member's own press is never given a name.
  const bookedFor = onBehalf ? earlier.ownerName : null;
  if (earlier.type === "ended") {
    return NextResponse.json(
      { error: endedAttemptMessage(earlier.how, bookedFor), code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: earlier.bookingId },
      { status: 409 },
    );
  }
  const stay = [earlier.checkIn, earlier.checkOut].map((day) => formatStayDate(day.toISOString(), format)).join(" to ");
  const error = differentAttemptMessage(earlier.status, stay, bookedFor);
  return NextResponse.json(
    { error, code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: earlier.bookingId },
    { status: 409 },
  );
}

/**
 * Look 1. The answer for a press already booked, else the held 429, else null
 * and the create goes on. A request with no key behaves as it always did.
 */
export async function lookBeforeCreate(
  press: BookingCreatePress,
  input: {
    requestedById: string;
    ask: Parameters<typeof fingerprintOf>[0];
    /** A booking officer, allowed for and booking for a member. */
    onBehalf: boolean;
    format: ClubDateFormat;
  },
): Promise<Response | null> {
  if (!input.ask.attempt) return press.rateLimited;
  const attempt = {
    requestedById: input.requestedById,
    requestKey: input.ask.attempt.key,
    fingerprint: fingerprintOf(input.ask),
  };
  press.keyed = { attempt, onBehalf: input.onBehalf, format: input.format };
  const earlier = await lookUpAttempt(prisma, attempt);
  if (!earlier) return press.rateLimited;
  const answer = await answerForEarlierPress(earlier, input);
  press.answered = true;
  return answer;
}

/** Look 3. Null leaves the route's own answer standing, as does a failed look. */
async function lookOnceMore(press: BookingCreatePress): Promise<Response | null> {
  if (!press.keyed) return null;
  try {
    const earlier = await lookUpAttempt(prisma, press.keyed.attempt);
    return earlier && (await answerForEarlierPress(earlier, press.keyed));
  } catch (err) {
    logger.error({ err }, "Could not check whether an earlier press made this booking");
    return null;
  }
}

/**
 * The create route's outer layer. It ends a create stopped by look 2, gives the
 * held 429 to a request that never reached look 1, and before any refusal or
 * fault leaves the route looks once more for the first press: "the last beds just
 * went" is wrong when they went to this same press, and a fault can follow the
 * commit.
 */
export function answerRepeatPresses(
  handler: (request: NextRequest, press: BookingCreatePress) => Promise<Response>,
): (request: NextRequest) => Promise<Response> {
  return async (request) => {
    const press: BookingCreatePress = { rateLimited: null };
    try {
      const response = await handler(request, press);
      if (press.answered) return response;
      if (press.rateLimited) return press.rateLimited;
      return response.ok ? response : ((await lookOnceMore(press)) ?? response);
    } catch (err) {
      if (err instanceof BookingCreateReplayError && press.keyed) {
        return answerForEarlierPress(err.earlier, press.keyed);
      }
      const answer = press.rateLimited ?? (await lookOnceMore(press));
      if (answer) return answer;
      throw err;
    }
  };
}
