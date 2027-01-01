import { getGuestBedNightKeys, type BookingStayRange, type GuestStayRange } from "@/lib/booking-guest-stay-ranges";
import type { ClubDateFormat } from "@/lib/club-time";
import { addDaysDateOnly, formatDateOnly, parseDateOnly } from "@/lib/date-only";
import { formatStayDate } from "@/lib/club-time";
import {
  isGuestOperationallyPresent,
  type GuestWithConsent,
} from "@/lib/member-guest-consent";

/**
 * THE adult-supervision rule (`INV-HOST-054` to `INV-HOST-057`, `INV-HOST-062`): every night a
 * child stays needs an adult staying that night. The one copy, client-safe (no
 * Prisma values, no server reads), so every door that makes or changes a booking
 * asks the same question (`INV-SSOT-001`; #1100, #1422, #3770, ALP-1353).
 *
 * Only this party counts: the booking, and the other half of a split one
 * (`coverOnly`). An adult is any ADULT guest who has agreed to come, member or
 * not; one still waiting to answer may never come (D-12). A child is CHILD, YOUTH
 * or INFANT whatever their consent. A guest linked to a member is judged by the
 * member's recorded age, not the one on the row (`INV-HOST-062`).
 * Each row must STATE its consent, its nights and its linked member, so a view that
 * leaves one out does not type-check.
 */

/** What the club does about a child's night with no adult. Officer approval is the built-in answer. */
export type AdultSupervisionMode = "DISABLED" | "ADMIN_REVIEW_REQUIRED";

/** What says whether a guest is a child or an adult: the age on the row, and the linked member's own. */
export type SupervisionAge = {
  ageTier: string;
  /** Null for a guest linked to nobody, and for one not saved yet whose `ageTier` is already the member's. */
  member: { ageTier: string } | null;
};

export type SupervisionGuest = GuestWithConsent & SupervisionAge & {
  stayStart: GuestStayRange["stayStart"];
  stayEnd: GuestStayRange["stayEnd"];
  nights: GuestStayRange["nights"];
  /** The `BookingGuest` id; a guest not saved yet has none and is named by position. */
  id?: string | null;
  firstName?: string;
  lastName?: string;
  /** On the other half of a split booking: covers a night, and is judged on its own booking. */
  coverOnly?: boolean;
};

/** One child's nights: those with no adult, or those an officer has decided. */
export interface ChildNights {
  guestId: string;
  nights: string[];
}

export interface UncoveredChild extends ChildNights {
  name: string;
  /** Position in the party the assessment was given. */
  index: number;
}

export interface AdultSupervisionAssessment {
  mode: AdultSupervisionMode;
  /** Each child with a night no adult covers, in party order. Empty when the rule is off. */
  children: UncoveredChild[];
  /** Those nights across every child, sorted. */
  nights: string[];
}

const CHILD_TIERS: ReadonlySet<string> = new Set(["CHILD", "YOUTH", "INFANT"]);

const UNSAVED_GUEST_PREFIX = "unsaved:";

/** Whether an evidence entry names a guest who had no row yet when it was judged. */
export function isUnsavedGuestRef(guestId: string): boolean {
  return guestId.startsWith(UNSAVED_GUEST_PREFIX);
}

/**
 * The age this rule goes by: the linked member's, or the one on the row. A member marked
 * NOT_APPLICABLE has no age recorded, so the row's is used and a child is never missed.
 */
function supervisionAgeTier({ ageTier, member }: SupervisionAge): string {
  return member && member.ageTier !== "NOT_APPLICABLE" ? member.ageTier : ageTier;
}

export function isSupervisedChild(guest: SupervisionAge): boolean {
  return CHILD_TIERS.has(supervisionAgeTier(guest));
}

/** An adult who has agreed to come: the only guest who covers a child's night. */
export function isSupervisingAdult(guest: GuestWithConsent & SupervisionAge): boolean {
  return supervisionAgeTier(guest) === "ADULT" && isGuestOperationallyPresent(guest);
}

/** The nights an adult who has agreed is staying. */
export function supervisedNights(guests: readonly SupervisionGuest[], booking: BookingStayRange): Set<string> {
  return new Set(
    guests
      .filter(isSupervisingAdult)
      .flatMap((guest) => getGuestBedNightKeys(guest, booking)),
  );
}

/** Every night each child on the booking stays, with an adult or without. */
export function childNightsOf(guests: readonly SupervisionGuest[], booking: BookingStayRange): UncoveredChild[] {
  return guests.flatMap((guest, index) =>
    isSupervisedChild(guest) && !guest.coverOnly
      ? [{
          guestId: guest.id ?? `${UNSAVED_GUEST_PREFIX}${index}`,
          name: `${guest.firstName ?? ""} ${guest.lastName ?? ""}`.trim() || `Guest ${index + 1}`,
          index,
          nights: getGuestBedNightKeys(guest, booking),
        }]
      : [],
  );
}

export function assessAdultSupervision(
  guests: readonly SupervisionGuest[],
  booking: BookingStayRange,
  mode: AdultSupervisionMode,
): AdultSupervisionAssessment {
  if (mode === "DISABLED") return { mode, children: [], nights: [] };
  const covered = supervisedNights(guests, booking);
  const children = childNightsOf(guests, booking)
    .map((child) => ({ ...child, nights: child.nights.filter((night) => !covered.has(night)) }))
    .filter((child) => child.nights.length > 0);
  return { mode, children, nights: nightsOf(children) };
}

/** Every night in the list, once each, sorted. */
export function nightsOf(children: readonly ChildNights[]): string[] {
  return [...new Set(children.flatMap((child) => child.nights))].sort();
}

/** The most nights a sentence lists one by one. The evidence keeps them all. */
const NIGHTS_LISTED = 4;

/** "Sat 9 Jan 2027 and Sun 10 Jan 2027", or a count and range when there are many. */
export function describeSupervisionNights(nights: readonly string[], format: ClubDateFormat): string {
  const say = (night: string) => formatStayDate(parseDateOnly(night), format);
  const first = nights[0];
  const last = nights.at(-1);
  if (first === undefined || last === undefined) return "";
  if (nights.length === 1) return say(first);
  if (nights.length <= NIGHTS_LISTED) return `${nights.slice(0, -1).map(say).join(", ")} and ${say(last)}`;
  const unbroken = formatDateOnly(addDaysDateOnly(parseDateOnly(first), nights.length - 1)) === last;
  return unbroken
    ? `the ${nights.length} nights from ${say(first)} to ${say(last)}`
    : `${nights.length} nights between ${say(first)} and ${say(last)}`;
}
