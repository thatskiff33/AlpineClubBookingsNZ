/**
 * What a booking route may send a browser (`INV-LOCKOUT-066`, `INV-SSOT-001`).
 *
 * Every route under `src/app/api/bookings` and `src/app/api/group-bookings`
 * answers members, so each takes its `NextResponse` from here, or from
 * `member-booking-connection-reply.ts` when it also needs `connectionJson`. They
 * are the ordinary ones, typed so that a body naming an officer-only field does
 * not compile; `booking-no-emails-ui-contract.test.ts` holds the routes to them.
 * A route that saved a booking answers with `memberBookingReply`.
 *
 * The type reads what the compiler knows of a body, so it does not see everything.
 * It refuses `any`, but passes a nested `unknown`, a string index, and a row first
 * assigned to a narrower type: the row keeps its other columns at run time. Build
 * the body field by field. A body given to `new NextResponse(` never meets the
 * type; the contract test reports it.
 */
import type {
  Booking,
  BookingChangeRequest,
  BookingEvent,
  BookingGuest,
  GroupBooking,
  GroupBookingJoin,
  Payment,
  Prisma,
  RefundRequest,
} from "@prisma/client";
import { NextResponse as BaseNextResponse } from "next/server";

import type { MEMBER_BOOKING_CHANGE_REQUEST_EXCLUDED_COLUMNS } from "@/lib/booking-change-request-member-view";
import type { SavedBookingReply } from "@/lib/booking-create-attempt";
import type { CreatedExceptionRequest } from "@/lib/booking-exception-request-service";

export { NextRequest } from "next/server";

type BookingRowField =
  | keyof Booking
  | keyof Prisma.BookingInclude
  | keyof BookingGuest
  | keyof Payment
  | keyof Prisma.PaymentInclude
  | keyof BookingChangeRequest
  | keyof Prisma.BookingChangeRequestInclude
  | keyof RefundRequest
  | keyof GroupBooking
  | keyof GroupBookingJoin
  | keyof BookingEvent;

/**
 * Names on those rows that a member is rightly answered with elsewhere: how their
 * own exception request stands, the capacity rule it was asked under, and which of
 * the join form's own fields to correct.
 */
type AnsweredElsewhere =
  | "aggregateCapacityMode"
  | "lastConflictAt"
  | "lastConflictReason"
  | "supersededByRequestId"
  | "contactEmail"
  | "contactPhone";

/**
 * The fields a booking reply never carries: the "No emails" switch, the hosting
 * review, officers' own notes, holds and overrides, who did each, and the stored
 * plumbing of requests, joins and payments. Taken from the schema by name, so a
 * new column of the same kind is covered. `capacityOverridden` is a service's
 * result, not a column. A page may still show one it reads itself, such as who
 * made a booking.
 */
export type OfficerOnlyBookingField =
  | "capacityOverridden"
  | Exclude<
      Extract<
        BookingRowField,
        | (typeof MEMBER_BOOKING_CHANGE_REQUEST_EXCLUDED_COLUMNS)[number]
        | `noEmails${string}`
        | `adultMemberHostingReview${string}`
        | "adultSupervisionEvidence"
        | `adminCapacityHold${string}`
        | `capacityOverridden${string}`
        | `wholeLodgeHold${string}`
        | `manuallyMarkedPaid${string}`
        | `verificationToken${string}`
        | `${string}ById`
        | `${string}ByMemberId`
        | `${string}By`
        | "deletedReason"
        | "manualPaymentNote"
        | "guestsSnapshot"
        | "organiserMemberId"
        | "coverageInvalidationRevision"
        | "stripeCustomerId"
        | "stripePaymentMethodId"
        | "stripeSetupIntentId"
        | "actorMemberId"
        | "snapshot"
      >,
      AnsweredElsewhere
    >;

type IsAny<T> = 0 extends 1 & T ? true : false;
type Leaf = string | number | boolean | bigint | symbol | null | undefined | Date;

/** `T`, with every officer-only field in it, at any depth, made impossible. */
export type MemberReplyBody<T> =
  IsAny<T> extends true
    ? never
    : T extends Leaf
      ? T
      : T extends readonly (infer Item)[]
        ? readonly MemberReplyBody<Item>[]
        : T extends object
          ? { [Key in keyof T]: Key extends OfficerOnlyBookingField ? never : MemberReplyBody<T[Key]> }
          : T;

interface MemberNextResponse extends Omit<typeof BaseNextResponse, "json"> {
  new <Body = unknown>(body?: BodyInit | null, init?: ResponseInit): BaseNextResponse<Body>;
  json<Body>(body: Body & MemberReplyBody<Body>, init?: ResponseInit): BaseNextResponse<Body>;
}

export const NextResponse: MemberNextResponse = BaseNextResponse;
export type NextResponse<Body = unknown> = BaseNextResponse<Body>;

/**
 * The booking a save answers with: which one, and where it stands. The pages read
 * nothing else from a save, and `GET /api/bookings/[id]` reads the booking back.
 */
export function memberBookingReply(booking: { id: string; status: string }): SavedBookingReply {
  return { id: booking.id, status: booking.status };
}

/** A new exception request as its member is told of it. Not its hash: that is for the audit and the officers. */
export function createdExceptionRequestReply(created: CreatedExceptionRequest): Omit<CreatedExceptionRequest, "proposalHash"> {
  const { id, status, reasonCodes, aggregateCapacityMode, capacityHeld, proposal } = created;
  return { id, status, reasonCodes, aggregateCapacityMode, capacityHeld, proposal };
}

/** What an edit tells the browser of its own outcome, beside the saved booking. */
const MEMBER_EDIT_REPLY_FIELDS = [
  "priceDiffCents",
  "changeFeeCents",
  "refundAmountCents",
  "accountCreditAmountCents",
  "appliedCreditGivenBackCents",
  "heldForCheckCents", // ALP-1230: on hold, never told as "no refund"
  "refundedExcessCreditCents",
  "policyRetainedAmountCents",
  "additionalAmountCents",
  "billedToOrganiserCents",
  "settlementMethod",
  "creditElectionCents",
  "promoRemoved",
  "promoChanged",
  "promoCoverage",
  "promoChangeNotApplied",
  "choreWarnings",
  "otherHalfNotice",
] as const;
type MemberEditReplyField = (typeof MEMBER_EDIT_REPLY_FIELDS)[number];

/** The reply to a saved edit: named fields only, so one the edit service gains stays on the server. */
export function memberEditReply<Result extends { booking: { id: string; status: string } }>(
  result: Result,
): { booking: SavedBookingReply } & Pick<Result, MemberEditReplyField & keyof Result> {
  const facts = Object.fromEntries(
    MEMBER_EDIT_REPLY_FIELDS.filter((field) => field in result).map((field) => [
      field,
      (result as Partial<Record<MemberEditReplyField, unknown>>)[field],
    ]),
  ) as Pick<Result, MemberEditReplyField & keyof Result>;
  return { ...facts, booking: memberBookingReply(result.booking) };
}
