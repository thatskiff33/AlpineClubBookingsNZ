import { z } from "zod";
import { ADULT_SUPERVISION_REASON_MAX } from "@/lib/adult-supervision-question";
import { ARRIVAL_TIME_ERROR_MESSAGE, ARRIVAL_TIME_PATTERN } from "@/lib/arrival-time";
import { bookingAttemptSchema } from "@/lib/booking-create-attempt";
import { bookingCreateCoreShape } from "@/lib/booking-create-fields";
import { dependantIdentityDeclarationSchema } from "@/lib/booking-dependant-identity";
import {
  BOOKING_PAYMENT_METHOD_VALUES,
  DEFAULT_BOOKING_PAYMENT_METHOD,
} from "@/lib/booking-payment-methods";

/** The body `POST /api/bookings` accepts, kept out of the route for its size. */
export const createBookingSchema = z.object({
  // The stay, the party, the lodge and the note: shared with the AI app
  // action catalogue, which offers a draft booking these fields (ALP-653).
  ...bookingCreateCoreShape,
  // #2721: the booker's answers to "this guest has the same name as your own
  // recorded dependant". One entry per dependant the collision was with, each
  // naming that dependant explicitly — see `booking-dependant-identity.ts` for
  // why a generic override is not a shape this field can hold. The cap is far
  // above any real family and exists so a hostile payload cannot turn the guard
  // into a loop over an unbounded array.
  dependantIdentityDeclarations: z
    .array(dependantIdentityDeclarationSchema)
    .max(50)
    .optional(),
  promoCode: z.string().max(50).optional(),
  promoGuestIndexes: z.array(z.number().int().min(0)).optional(),
  // #3827: several codes, each opted in by the booker, in the booker's order
  // (D-3813-2). `order` sorts the list; omitted, the list's own order stands.
  // The legacy single `promoCode` stays accepted; sending both is refused.
  promoCodes: z
    .array(
      z.object({
        code: z.string().min(1).max(50),
        promoGuestIndexes: z.array(z.number().int().min(0)).optional(),
        order: z.number().int().min(0).optional(),
      }),
    )
    .max(20)
    .optional(),
  workPartyEventId: z.string().min(1).optional(),
  draft: z.boolean().optional(),
  waitlist: z.boolean().optional(),
  // #2621: display-only information for the hut leader — the shared pattern,
  // never a re-spelled literal. The copy that used to sit here read `[0-5]0` and
  // let a booking be created with an arrival time (:10/:20/:40/:50) that the
  // picker on the booking page could never show back to the member.
  expectedArrivalTime: z
    .string()
    .regex(ARRIVAL_TIME_PATTERN, ARRIVAL_TIME_ERROR_MESSAGE)
    .optional(),
  requestedRoomId: z.string().min(1).optional(),
  // Cross-lodge waitlist opt-in (ADR-004): other lodges the member would
  // also accept. Only meaningful with waitlist: true; ignored otherwise.
  alternateLodgeIds: z.array(z.string().min(1)).max(20).optional(),
  cancelIfGuestsBumped: z.boolean().optional(),
  // Account credit the member asks to put towards this booking, integer cents.
  // The upper bound is deliberately absurd rather than tight — the real limits
  // are the member's balance and the booking price, enforced downstream — but
  // it has to exist: without it a fat-fingered or hostile value sails past
  // validation and only fails deep in the money path, as an opaque 400 or a
  // 500, instead of as a plain field error on the credit input (#2265).
  // $1,000,000 is far above any club booking or balance.
  applyCreditCents: z.number().int().min(0).max(100_000_000).optional(),
  forMemberId: z.string().optional(),
  memberReviewJustification: z.string().trim().min(1).max(1000).optional(),
  // The admin's explicit on-behalf confirmation that they are accepting an
  // adult-member hosting exception (#2364, epic decision D-R4). Honoured ONLY
  // on an authorised on-behalf booking, and only as a reason — never as a bare
  // boolean, because "an admin ticked a box" is not an answer anybody can audit.
  // A dual-hat admin booking for themselves is a member here, exactly as #1442
  // decided for minimum stay, and this field does nothing for them.
  adultMemberHostingReason: z.string().trim().min(1).max(500).optional(),
  // The same for a child's nights with no adult (`INV-HOST-054`), on the same terms.
  adultSupervisionReason: z.string().trim().min(1).max(ADULT_SUPERVISION_REASON_MAX).optional(),
  paymentMethod: z
    .enum(BOOKING_PAYMENT_METHOD_VALUES)
    .optional()
    .default(DEFAULT_BOOKING_PAYMENT_METHOD),
  // Retroactive booking + email-choice flags (#1695). Admin-only, gated below;
  // a caller-controlled boolean can never widen authority (mirrors #1668).
  allowPastDates: z.boolean().optional(),
  confirmOverCapacity: z.boolean().optional(),
  notifyMember: z.boolean().optional(),
  // ALP-1093: the press this request is, so a repeat of it answers with the
  // first booking (`INV-PAY-182`). Not in the core shape above: the AI app's
  // draft has no button to press twice. Absent from a page opened before this
  // release, which books as it always did.
  attempt: bookingAttemptSchema.optional(),
});
