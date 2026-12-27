import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgeTier,
  BookingRequestPricingMode,
  BookingRequestQuoteStatus,
  BookingRequestStatus,
  BookingRequestType,
  BookingStatus,
  SchoolCateringOption,
} from "@prisma/client";

const mocks = vi.hoisted(() => ({
  prismaMock: {
    bookingRequest: {
      findUnique: vi.fn(),
      // #3412 (review, B2): the send re-reads the party INSIDE its claim, so the
      // email's headcount is the one the claim just fenced rather than a
      // pre-hold snapshot the hold itself guarantees is stale.
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    bookingRequestQuote: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    member: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      findUnique: vi.fn(),
    },
    // #2364: the hosting review is reconciled inside the approving/holding
    // transaction, so every prisma/tx double a booking-writing path runs
    // against needs this client. `findUnique` answering undefined is the
    // "booking not found" branch, which writes nothing.
    adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([]) },
    // A test that switches the policy to an active mode reaches the queue: every
    // seam that can change cover queues at both active modes (INV-HOST-045).
    hostingCoverageReevaluation: {
      create: vi.fn().mockResolvedValue({ id: "queued-reevaluation" }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    booking: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn(),
    },
    // MG4 (#2309): the pipeline computes the family boundary for its linked
    // members against the converted booking's owner. That owner is a non-login
    // contact in no family group, so both reads legitimately come back empty and
    // every linked member classifies BEYOND_FAMILY — the real production shape.
    familyGroupMember: { findMany: vi.fn().mockResolvedValue([]) },
    bookingGuest: {
      deleteMany: vi.fn(),
      findMany: vi.fn(),
    },
    bookingRequestPendingAdultReservationNight: {
      createMany: vi.fn(),
      deleteMany: vi.fn(),
      findMany: vi.fn(),
    },
    lodge: {
      findFirst: vi.fn(),
      count: vi.fn(),
    },
    // Rate resolver (#1930, E4): the hold path snapshots each guest's rate
    // membership type at create time (linked members via assignments; unlinked
    // guests resolve to the built-in NON_MEMBER type).
    seasonalMembershipAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    membershipType: {
      findMany: vi.fn().mockResolvedValue([
        { id: "type-full", key: "FULL" },
        { id: "type-nonmember", key: "NON_MEMBER" },
      ]),
    },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  },
  mockApproveBookingRequest: vi.fn(),
  mockApproveSchoolBookingRequest: vi.fn(),
  mockResolveSchoolGuestOverride: vi.fn(),
  mockLogAudit: vi.fn(),
  mockSendQuoteEmail: vi.fn(),
  mockSendQuoteAcceptedEmail: vi.fn(),
  mockSendQuoteAcceptedAdminEmail: vi.fn(),
  mockGetSettings: vi.fn(),
  // MG4 (#2309): both post-commit dispatchers, which the pipeline imports
  // lazily. Stubbed so these tests assert the WIRING — that the right people
  // are told, in the right direction — without dragging the email graph in.
  sendMemberGuestAddNotifications: vi.fn(),
  sendMemberGuestWithdrawnNotifications: vi.fn(),
  // ALP-1099: runs as the notifier is loaded, so a case can make the load fail.
  notifierLoads: vi.fn(),
  lockActiveBookingRequestLinkedMembers: vi.fn(),
  // #3167: an override for `splitPriceAcrossGuests`, so one test can hand the
  // hold a split SHORTER than the guest list and prove the writer refuses
  // instead of putting a zero in `BookingGuest.priceCents`. `vi.clearAllMocks`
  // does not reset a plain value, so `beforeEach` puts it back to null.
  shortPriceSplit: { value: null as number[] | null },
}));

const mockApproveBookingRequest = mocks.mockApproveBookingRequest;
const mockSendQuoteEmail = mocks.mockSendQuoteEmail;

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prismaMock }));

vi.mock("@/lib/adult-member-hosting-queue-participants", async () => {
  const actual = (await vi.importActual("@/lib/adult-member-hosting-queue-participants")) as typeof import("@/lib/adult-member-hosting-queue-participants");
  return {
    ...actual,
    lockActiveBookingRequestLinkedMembers:
      mocks.lockActiveBookingRequestLinkedMembers,
  };
});

vi.mock("@/lib/member-guest-consent-notifications", () => ({
  get sendMemberGuestAddNotifications() {
    mocks.notifierLoads();
    return mocks.sendMemberGuestAddNotifications;
  },
  get sendMemberGuestWithdrawnNotifications() {
    mocks.notifierLoads();
    return mocks.sendMemberGuestWithdrawnNotifications;
  },
}));

vi.mock("@/lib/booking-request", () => {
  class BookingRequestError extends Error {
    status: number;
    constructor(message: string, status = 400) {
      super(message);
      this.name = "BookingRequestError";
      this.status = status;
    }
  }

  return {
    BookingRequestError,
    // #2263: the quote/hold/price service guards ask whether the target row
    // came through the authenticated member whole-lodge door. Every fixture in
    // this suite is a public or SCHOOL request, so the real predicate's answer
    // is reproduced here rather than stubbed to a constant — a fixture that
    // later sets both columns must start failing the guard, not slip past it.
    isMemberWholeLodgeRequest: (request: {
      requestedByMemberId?: string | null;
      exclusivityRequested?: boolean;
    }) =>
      request.requestedByMemberId != null &&
      Boolean(request.exclusivityRequested),
    parseBookingRequestGuests: (raw: unknown) => raw,
    parseBookingRequestLinkedGuestMembers: (raw: unknown) => raw ?? [],
    linkedGuestMemberMap: (raw: unknown) =>
      new Map(
        Array.isArray(raw)
          ? raw.map((link: { guestIndex: number; memberId: string }) => [
              link.guestIndex,
              link.memberId,
            ])
          : []
      ),
    splitPriceAcrossGuests: (totalCents: number, guestCount: number) => {
      // #3167: a test may force a DELIBERATELY SHORT split here, to reach the
      // hold's guest-total refusal. Null (the default, restored in beforeEach)
      // means every other test in this file gets the faithful implementation it
      // always got.
      if (mocks.shortPriceSplit.value !== null) return mocks.shortPriceSplit.value;
      if (guestCount <= 0) return [];
      const base = Math.floor(totalCents / guestCount);
      const remainder = totalCents - base * guestCount;
      return Array.from({ length: guestCount }, (_, index) =>
        index === 0 ? base + remainder : base
      );
    },
    approveBookingRequest: (...args: unknown[]) =>
      mocks.mockApproveBookingRequest(...args),
    getBookingRequestSettings: (...args: unknown[]) =>
      mocks.mockGetSettings(...args),
    MAPPABLE_CONTACT_ROLES: ["NON_MEMBER", "SCHOOL"] as const,
    // Faithful re-implementation of the #1255 guard so the hold map/reject
    // paths are actually exercised (the real module is fully mocked here).
    assertMappableOwnerContact: async (
      tx: {
        member: {
          findUnique: (args: unknown) => Promise<{
            id: string;
            canLogin: boolean;
            role: string;
            archivedAt: Date | null;
            active: boolean;
          } | null>;
        };
      },
      ownerContactMemberId: string
    ) => {
      const contact = await tx.member.findUnique({
        where: { id: ownerContactMemberId },
        select: { id: true, canLogin: true, role: true, archivedAt: true, active: true },
      });
      if (!contact) {
        throw new BookingRequestError("The selected contact could not be found", 404);
      }
      if (contact.canLogin) {
        throw new BookingRequestError("login-capable member", 422);
      }
      if (contact.role !== "NON_MEMBER" && contact.role !== "SCHOOL") {
        throw new BookingRequestError("not an org contact", 422);
      }
      if (contact.archivedAt) {
        throw new BookingRequestError("archived contact", 422);
      }
      if (!contact.active) {
        throw new BookingRequestError("inactive contact", 422);
      }
      return contact.id;
    },
  };
});

/*
 * #3412: the quote service shares the school module's guest-override
 * resolver, so it must be present here before the service imports. (The count
 * schema now lives in `admin-bookings-schemas/requests.ts`, read for real.)
 *
 * NOT `importOriginal`: this file mocks `@/lib/capacity` down to two exports and
 * the real school module imports a third, so importing it for real fails at
 * import. The resolver is a spy each test states the resolution
 * for. What the resolver itself does — the strict read, the preserved teachers,
 * the regenerated children, the capacity bound — is proven directly against the
 * real implementation in `school-booking-request.test.ts`; these tests are about
 * what the QUOTE does with its answer.
 */
vi.mock("@/lib/school-booking-request", async () => {
  return {
    approveSchoolBookingRequest: (...args: unknown[]) =>
      mocks.mockApproveSchoolBookingRequest(...args),
    resolveSchoolGuestOverride: (...args: unknown[]) =>
      mocks.mockResolveSchoolGuestOverride(...args),
  };
});

vi.mock("@/lib/email", () => ({
  sendBookingRequestQuoteEmail: (...args: unknown[]) =>
    mocks.mockSendQuoteEmail(...args),
  sendBookingRequestQuoteAcceptedEmail: (...args: unknown[]) =>
    mocks.mockSendQuoteAcceptedEmail(...args),
  sendAdminBookingRequestQuoteAcceptedEmail: (...args: unknown[]) =>
    mocks.mockSendQuoteAcceptedAdminEmail(...args),
}));

vi.mock("@/lib/audit", () => ({ logAudit: mocks.mockLogAudit }));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithGlobalLockHeld: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/capacity", () => ({
  acquireLodgeCapacityLock: vi.fn().mockResolvedValue(undefined),
  checkCapacityForGuestRanges: vi.fn().mockResolvedValue({ available: true, nightDetails: [] }),
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));


// Keep the real BookingMemberNightConflictError; only the assertion is a spy.
vi.mock("@/lib/booking-member-night-conflicts", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("@/lib/booking-member-night-conflicts");
  return {
    ...actual,
    assertNoBookingMemberNightConflicts: vi.fn().mockResolvedValue(undefined),
  };
});

// MG4 (#2309): the pipeline reads the member-guest module and policy before it
// opens its transaction. Default ON so the consent tests below exercise the
// planner rather than the module flag; the module-off case sets it false.
vi.mock("@/lib/admin-modules", () => ({
  isEffectiveModuleEnabled: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/member-guest-settings", () => ({
  loadMemberGuestSettings: vi.fn().mockResolvedValue({
    approvalRequired: true,
    pendingHoldExpiryDays: 7,
    openMemberSearchEnabled: false,
    openMemberSearchIncludesMinors: false,
  }),
}));

import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import {
  fenceMemberFindMany,
  recordingBookingDouble,
} from "@/lib/__tests__/support/hosting-participant-fence-double";
import {
  createBookingRequestQuote,
  findLinkedGuestMemberNightConflicts,
  getBookingRequestQuoteContext,
  holdBookingRequestSlots,
  respondToBookingRequestQuote,
  sendBookingRequestQuote,
} from "@/lib/booking-request-quotes";
import { hashActionToken } from "@/lib/action-tokens";
import {
  assertNoBookingMemberNightConflicts,
  BookingMemberNightConflictError,
} from "@/lib/booking-member-night-conflicts";
import {
  acquireLodgeCapacityLock,
  checkCapacityForGuestRanges,
} from "@/lib/capacity";
import { HostingCoverageParticipantRetryError } from "@/lib/adult-member-hosting-queue-participants";
import { reconcileBedAllocationsForBookingWithGlobalLockHeld as reconcileBedAllocationsForBooking } from "@/lib/bed-allocation-lifecycle";
import { isEffectiveModuleEnabled } from "@/lib/admin-modules";
import {
  EMAIL_SENT,
  emailWithheldForEnvironment,
} from "@/lib/__tests__/helpers/email-outcomes";
import { dateOnlyInstantOf, requireCalendarDate } from "@/lib/club-time";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

// #3123 (`INV-LOCK-004`) — the CLUB's day, resolved by the caller BEFORE it opens
// its transaction and threaded in. Pinned to the frozen clock's club day, so
// these fixtures answer exactly as they did while the guard read the club's zone
// for itself.
const FIXTURE_CLUB_TODAY = dateOnlyInstantOf(requireCalendarDate("2026-07-01"));

const mockedModuleEnabled = vi.mocked(isEffectiveModuleEnabled);
const mockedAssertNoConflicts = vi.mocked(assertNoBookingMemberNightConflicts);
const mockedCheckCapacity = vi.mocked(checkCapacityForGuestRanges);
const mockedAcquireLodgeCapacityLock = vi.mocked(acquireLodgeCapacityLock);
const mockedReconcile = vi.mocked(reconcileBedAllocationsForBooking);

/*
 * The #2619 hosting participant fence.
 *
 * A hold writes a booking, and every booking write reconciles the hosting review
 * inside its own transaction — unconditionally, before any policy-mode check. That
 * reconciliation locks the source booking's owner Member row `FOR KEY SHARE
 * NOWAIT` and then, UNDER the lock, re-reads both the Member rows and each source
 * booking's owner and lodge to detect drift. It PLANS those participants from
 * `booking.findUnique`, so the same transaction's `booking.findMany` has to replay
 * exactly what that read served or the fence reports drift that never happened.
 *
 * `recordingBookingDouble` does the replay, which is why a test states the booking
 * its transaction serves through `serveBooking` rather than re-stubbing
 * `prisma.booking.findUnique`: re-stubbing would replace the recording wrapper and
 * the fence would find no source booking at all. The default is `null` — the
 * "booking not found" branch the mocked client documents above, which writes
 * nothing — and it is re-armed per test, because `vi.clearAllMocks()` clears CALLS
 * but not implementations and a booking row left behind by an earlier test is a
 * database state that never existed.
 */
let servedBooking: (args: unknown) => unknown = async () => null;

/** State the booking row this test's transaction serves, or a per-query function. */
// The function branch is listed first and the value branch is `object | null`
// rather than `unknown`: `unknown | fn` collapses to `unknown`, which would
// stop TypeScript inferring `args` for the per-query callers below.
function serveBooking(
  row: ((args: unknown) => unknown) | object | null,
): void {
  servedBooking =
    typeof row === "function"
      ? (row as (args: unknown) => unknown)
      : async () => row;
}

/**
 * A `member.findMany` that answers the fence's ids-only re-read itself and hands
 * every other query to `existing`, so adding it cannot change what a test that
 * stubs the delegate for its own reasons already asserts.
 */
function armMemberFindMany(existing?: (args: unknown) => unknown): void {
  const findMany = fenceMemberFindMany([], existing);
  vi.mocked(prisma.member.findMany).mockImplementation((async (args: unknown) =>
    findMany(args as never)) as never);
}

/** Wire both fence reads onto the shared prisma double for one test. */
function armParticipantFence(): void {
  servedBooking = async () => null;
  const fenceBooking = recordingBookingDouble((args) => servedBooking(args));
  vi.mocked(prisma.booking.findUnique).mockImplementation((async (
    args: unknown,
  ) => fenceBooking.findUnique(args)) as never);
  vi.mocked(prisma.booking.findMany).mockImplementation((async (args: unknown) =>
    fenceBooking.findMany(args)) as never);
  armMemberFindMany();
}

function memberNightConflictError() {
  return new BookingMemberNightConflictError([
    {
      memberId: "member-42",
      memberName: "Linked Member",
      bookingId: "existing-booking",
      bookingStatus: BookingStatus.CONFIRMED,
      bookingOwnerName: "Other Owner",
      bookingCheckIn: "2026-08-01",
      bookingCheckOut: "2026-08-03",
      guestId: "existing-guest",
      conflictingNights: ["2026-08-01"],
      isOwnBooking: false,
      // The admin guard passes actorRole "ADMIN", so the row is entitled and
      // carries the booking half above (#2250).
      canOpenBooking: true,
      canSelfRemove: false,
      isSelfGuest: false,
    },
  ], CLUB_FORMAT_TEST);
}

const GUESTS = [
  { firstName: "Tara", lastName: "Tester", ageTier: AgeTier.ADULT },
  { firstName: "Sam", lastName: "Student", ageTier: AgeTier.CHILD },
];

function baseRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    type: BookingRequestType.GENERAL,
    status: BookingRequestStatus.VERIFIED,
    cateringPreference: null,
    contactFirstName: "Tara",
    contactLastName: "Tester",
    contactEmail: "tara@example.test",
    contactPhone: null,
    schoolName: null,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    guests: GUESTS,
    linkedGuestMembers: null,
    message: null,
    priceCents: null,
    heldBookingId: null,
    version: 1,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  armParticipantFence();
  mockedModuleEnabled.mockResolvedValue(true);
  mocks.mockGetSettings.mockResolvedValue({
    showPricingToNonMembers: false,
    quoteResponseTtlDays: 14,
    quoteReminderLeadDays: 3,
  });
  vi.mocked(prisma.$transaction).mockImplementation((async (callback: never) =>
    (callback as (tx: typeof prisma) => Promise<unknown>)(prisma)) as never
  );
  vi.mocked(prisma.lodge.findFirst).mockResolvedValue({ id: "lodge-1" } as never);
  // MG4 (#2309): `collectNotifiedMemberGuestIds` reads this on every hold
  // release. Empty is the ordinary answer — a request whose guests are all
  // free-text names owes nobody a withdrawal notice.
  vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([] as never);
  mocks.lockActiveBookingRequestLinkedMembers.mockResolvedValue(undefined);
  // #3167: back to the faithful split for every test that does not ask for a
  // short one.
  mocks.shortPriceSplit.value = null;
  // #3412 / #2936: saving a quote CLAIMS the request row (version/status/
  // hold-guarded) rather than overwriting it, so every path through this suite
  // needs a winning claim by default; the tests that are about losing one say
  // so.
  vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
    count: 1,
  } as never);
  // #3412 (review, B2), and #2936 by the correction route: sending CLAIMS the
  // quote row on its status too, so a send that lost to a newer quote — or to
  // a correction that retired this one — cannot resurrect a SUPERSEDED row.
  // Every send here wins by default; the tests that are about losing say so.
  vi.mocked(prisma.bookingRequestQuote.updateMany).mockResolvedValue({
    count: 1,
  } as never);
  vi.mocked(prisma.bookingRequestQuote.findUniqueOrThrow).mockResolvedValue({
    id: "quote-1",
    version: 1,
    status: BookingRequestQuoteStatus.SENT,
    options: [],
    responseTokenExpiresAt: new Date("2026-08-01T00:00:00.000Z"),
  } as never);
  vi.mocked(prisma.bookingRequest.findUniqueOrThrow).mockResolvedValue(
    baseRequest() as never
  );
  // Public response actions re-read the live request under the lifecycle lock.
  // Individual race tests replace this with the state that won the lock.
  vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
    baseRequest({
      status: BookingRequestStatus.QUOTE_SENT,
      acceptedQuoteId: null,
    }) as never,
  );
});

function armAcceptedQuoteClaim() {
  vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
    baseRequest({
      status: BookingRequestStatus.QUOTE_SENT,
      heldBookingId: "held-1",
      acceptedQuoteId: null,
      convertedBookingId: null,
    }) as never,
  );
  vi.mocked(prisma.booking.findUnique).mockResolvedValue({
    status: BookingStatus.AWAITING_REVIEW,
    heldForBookingRequest: { id: "req-1" },
  } as never);
}

describe("createBookingRequestQuote", () => {
  it("creates a new overall-total quote version and supersedes active versions", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(baseRequest() as never);
    armMemberFindMany(async () => []);
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({ version: 1 } as never);
    vi.mocked(prisma.bookingRequestQuote.create).mockResolvedValue({
      id: "quote-2",
      bookingRequestId: "req-1",
      version: 2,
      status: BookingRequestQuoteStatus.DRAFT,
      pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
      options: [],
    } as never);

    await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: {
        pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
        options: [{ id: "STANDARD", totalCents: 12345 }],
      },
    });

    expect(prisma.bookingRequestQuote.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingRequestId: "req-1",
          status: { in: [BookingRequestQuoteStatus.DRAFT, BookingRequestQuoteStatus.SENT] },
        }),
        data: expect.objectContaining({
          status: BookingRequestQuoteStatus.SUPERSEDED,
        }),
      })
    );
    expect(prisma.bookingRequestQuote.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          version: 2,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          options: expect.arrayContaining([
            expect.objectContaining({ id: "STANDARD", totalCents: 12345 }),
          ]),
        }),
      })
    );
    // #3412: a CLAIM, fenced on the version the pricing above was computed
    // from and on the request still being quoteable.
    expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "req-1",
          version: 1,
          status: { in: expect.arrayContaining([BookingRequestStatus.VERIFIED]) },
        }),
        data: expect.objectContaining({
          status: BookingRequestStatus.QUOTED,
          priceCents: 12345,
        }),
      })
    );
    // A general request's party is never rewritten by a quote save.
    const claimData = vi.mocked(prisma.bookingRequest.updateMany).mock.calls[0][0]
      .data as unknown as Record<string, unknown>;
    expect(claimData).not.toHaveProperty("guests");
  });

  it("calculates per guest-night totals using linked member rates", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(baseRequest() as never);
    armMemberFindMany(async () => [{ id: "member-1" }]);
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.bookingRequestQuote.create).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      pricingMode: BookingRequestPricingMode.PER_GUEST_NIGHT,
      options: [],
    } as never);

    await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: {
        pricingMode: BookingRequestPricingMode.PER_GUEST_NIGHT,
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-1" }],
        options: [
          {
            id: "STANDARD",
            guestNightRates: [
              { ageTier: AgeTier.ADULT, isMember: true, rateCents: 3000 },
              { ageTier: AgeTier.CHILD, isMember: false, rateCents: 1500 },
            ],
          },
        ],
      },
    });

    const createData = vi.mocked(prisma.bookingRequestQuote.create).mock.calls[0][0]
      .data as unknown as { options: Array<{ totalCents: number }> };
    expect(createData.options[0].totalCents).toBe(9000);
    expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          linkedGuestMembers: [{ guestIndex: 0, memberId: "member-1" }],
        }),
      })
    );
  });

  it("requires school quote options to match the catering preference", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.SCHOOL,
        cateringPreference: "CATERED",
      }) as never
    );

    await expect(
      createBookingRequestQuote({
        requestId: "req-1",
        adminMemberId: "admin-1",
        quote: {
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          options: [
            {
              cateringOption: SchoolCateringOption.NON_CATERED,
              totalCents: 1000,
            },
          ],
        },
      })
    ).rejects.toMatchObject({ status: 422 });
  });
});

/*
 * #3412 — SAVING THE QUOTE IS WHERE THE OFFICER'S GROUP NUMBERS BECOME REAL.
 *
 * Live defect these cover: the panel showed "= 20 total" while every one of
 * fourteen quote versions priced the STORED 29, because the counts were only
 * applied at approval. The fix carries the same `childCounts` approval takes,
 * resolves them through the same helper, and persists the regenerated list on
 * the request in the transaction that mints the quote.
 *
 * The resolver is a spy here (see its mock, above) and each test states the
 * resolution it is answering with; the resolver's own behaviour is proven
 * against the real implementation in `school-booking-request.test.ts`.
 */
describe("createBookingRequestQuote school group numbers (#3412)", () => {
  const TEACHERS = [{ firstName: "Tui", lastName: "Teacher", email: null }];
  const STORED_SCHOOL_GUESTS = [
    { firstName: "Tui", lastName: "Teacher", ageTier: AgeTier.ADULT },
    ...Array.from({ length: 4 }, (_, index) => ({
      firstName: "School Child",
      lastName: String(index + 1),
      ageTier: AgeTier.YOUTH,
    })),
  ];
  const REGENERATED_GUESTS = [
    { firstName: "Tui", lastName: "Teacher", ageTier: AgeTier.ADULT },
    ...Array.from({ length: 2 }, (_, index) => ({
      firstName: "School Child",
      lastName: String(index + 1),
      ageTier: AgeTier.YOUTH,
    })),
  ];

  function schoolRequest(overrides: Record<string, unknown> = {}) {
    return baseRequest({
      type: BookingRequestType.SCHOOL,
      cateringPreference: "NON_CATERED",
      schoolName: "Test School",
      lodgeId: "lodge-1",
      teachers: TEACHERS,
      guests: STORED_SCHOOL_GUESTS,
      ...overrides,
    });
  }

  /** State what the shared resolver answers for this test. */
  function resolveAs(input: {
    guests: typeof STORED_SCHOOL_GUESTS;
    changed: boolean;
    teachers?: typeof TEACHERS;
  }) {
    mocks.mockResolveSchoolGuestOverride.mockResolvedValue({
      teachers: input.teachers ?? TEACHERS,
      storedGuests: STORED_SCHOOL_GUESTS,
      guests: input.guests,
      overridden: true,
      changed: input.changed,
    });
  }

  function armQuoteCreate() {
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.bookingRequestQuote.create).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      pricingMode: BookingRequestPricingMode.PER_GUEST_NIGHT,
      options: [],
    } as never);
  }

  function nonCateredPerGuestNight() {
    return {
      pricingMode: BookingRequestPricingMode.PER_GUEST_NIGHT,
      options: [
        {
          cateringOption: SchoolCateringOption.NON_CATERED,
          guestNightRates: [
            { ageTier: AgeTier.ADULT, isMember: false, rateCents: 3500 },
            { ageTier: AgeTier.YOUTH, isMember: false, rateCents: 3500 },
          ],
        },
      ],
      childCounts: { INFANT: 0, CHILD: 0, YOUTH: 2 },
    };
  }

  it("prices pending adults as unnamed adult quote lines", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest({ pendingAdultCount: 2 }) as never,
    );
    armMemberFindMany(async () => []);
    armQuoteCreate();
    mocks.mockResolveSchoolGuestOverride.mockResolvedValue({
      teachers: TEACHERS,
      storedGuests: STORED_SCHOOL_GUESTS,
      guests: STORED_SCHOOL_GUESTS,
      party: [
        ...STORED_SCHOOL_GUESTS.map((guest) => ({ kind: "NAMED", ageTier: guest.ageTier, guest })),
        { kind: "PENDING_ADULT", ageTier: AgeTier.ADULT },
        { kind: "PENDING_ADULT", ageTier: AgeTier.ADULT },
      ],
      pendingAdultCount: 2,
      overridden: true,
      changed: false,
    });
    await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: {
        pricingMode: BookingRequestPricingMode.PER_GUEST_NIGHT,
        options: [{
          cateringOption: SchoolCateringOption.NON_CATERED,
          guestNightRates: [
            { ageTier: AgeTier.ADULT, isMember: false, rateCents: 3500 },
            { ageTier: AgeTier.YOUTH, isMember: false, rateCents: 3500 },
          ],
        }],
        childCounts: { INFANT: 0, CHILD: 0, YOUTH: 4 },
      },
    });
    const option = (vi.mocked(prisma.bookingRequestQuote.create).mock.calls[0][0].data.options as unknown as Array<{
      totalCents: number;
      guestBreakdown: Array<{ kind: string; firstName?: string; lastName?: string; ageTier: string }>;
    }>)[0];
    expect(option.totalCents).toBe(7 * 2 * 3500);
    expect(option.guestBreakdown.slice(-2)).toEqual([
      expect.objectContaining({ kind: "PENDING_ADULT", ageTier: AgeTier.ADULT }),
      expect.objectContaining({ kind: "PENDING_ADULT", ageTier: AgeTier.ADULT }),
    ]);
    expect(option.guestBreakdown.slice(-2).every((entry) => !Object.hasOwn(entry, "firstName") && !Object.hasOwn(entry, "lastName"))).toBe(true);
  });

  it("prices the adjusted numbers and persists them on the request", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest() as never
    );
    armMemberFindMany(async () => []);
    armQuoteCreate();
    resolveAs({ guests: REGENERATED_GUESTS, changed: true });

    await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: nonCateredPerGuestNight(),
    });

    // The shared resolver is asked, with the officer's counts and the lodge
    // whose bed count bounds them.
    expect(mocks.mockResolveSchoolGuestOverride).toHaveBeenCalledWith(
      expect.objectContaining({
        childCounts: { INFANT: 0, CHILD: 0, YOUTH: 2 },
        lodgeId: "lodge-1",
      })
    );

    // Priced over THREE guests (1 teacher + 2 youth) x 2 nights x $35, not the
    // five stored: 3 x 2 x 3500 = 21000. The live defect was this number
    // computed over the stored list.
    const createData = vi.mocked(prisma.bookingRequestQuote.create).mock.calls[0][0]
      .data as unknown as {
      options: Array<{ totalCents: number; guestBreakdown: unknown[] }>;
    };
    expect(createData.options[0].totalCents).toBe(21000);
    expect(createData.options[0].guestBreakdown).toHaveLength(3);

    // And the new list is the request's party from now on, written in the same
    // transaction as the quote, so the hold and the approval read it too.
    const claim = vi.mocked(prisma.bookingRequest.updateMany).mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(claim.data.guests).toEqual(REGENERATED_GUESTS);
    expect(claim.data.priceCents).toBe(21000);
    // Version/status/hold-guarded: everything above was computed from the row
    // read before the transaction opened.
    expect(claim.where).toMatchObject({
      id: "req-1",
      version: 1,
      heldBookingId: null,
    });

    // #3412 review (F11): the overwrite destroys the school's submitted party,
    // and on the FIRST adjusted save no superseded quote exists — so without
    // this the number the school actually sent survives nowhere. Five before,
    // three after.
    const auditCall = mocks.mockLogAudit.mock.calls.at(-1)?.[0] as {
      metadata: Record<string, unknown>;
    };
    expect(auditCall.metadata).toMatchObject({
      guestCount: 3,
      guestListRegenerated: true,
      previousGuestCount: 5,
    });
  });

  it("writes no guest list when the officer re-sends the numbers already stored", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest() as never
    );
    armMemberFindMany(async () => []);
    armQuoteCreate();
    resolveAs({ guests: STORED_SCHOOL_GUESTS, changed: false });

    await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: { ...nonCateredPerGuestNight(), childCounts: { YOUTH: 4 } },
    });

    const claim = vi.mocked(prisma.bookingRequest.updateMany).mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(claim.data).not.toHaveProperty("guests");
    // Nothing is being replaced, so the hold fence is not armed either — a
    // re-save under a live hold has to keep working.
    expect(claim.where).not.toHaveProperty("heldBookingId");
    // Nothing was destroyed, so the audit row stays quiet about a previous
    // party (#3412 review, F11).
    const auditCall = mocks.mockLogAudit.mock.calls.at(-1)?.[0] as {
      metadata: Record<string, unknown>;
    };
    expect(auditCall.metadata).not.toHaveProperty("previousGuestCount");
  });

  it("refuses a count change while beds are held, naming the button that clears it", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest({ heldBookingId: "booking-held" }) as never
    );
    serveBooking({ id: "booking-held", status: BookingStatus.AWAITING_REVIEW });
    resolveAs({ guests: REGENERATED_GUESTS, changed: true });

    const refusal = await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: nonCateredPerGuestNight(),
    }).catch((err: unknown) => err as { status?: number; message?: string });
    expect(refusal.status).toBe(409);
    // The message is asserted as a STRING, not through `toMatchObject`, which
    // does not match a regex against one — a refusal thrown for some other
    // reason would otherwise satisfy this test.
    expect(refusal.message).toMatch(/release the hold/i);

    // Refused before anything was written: no quote row, no claim.
    expect(prisma.bookingRequestQuote.create).not.toHaveBeenCalled();
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
  });

  it("allows the change when the pointed-to hold is no longer live", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest({ heldBookingId: "booking-dead" }) as never
    );
    // An admin cancelled the held booking from the bed board; the pointer is
    // stale and reserves nothing, so it must not trap the officer.
    serveBooking({ id: "booking-dead", status: BookingStatus.CANCELLED });
    armMemberFindMany(async () => []);
    armQuoteCreate();
    resolveAs({ guests: REGENERATED_GUESTS, changed: true });

    await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: nonCateredPerGuestNight(),
    });

    const claim = vi.mocked(prisma.bookingRequest.updateMany).mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(claim.data.guests).toEqual(REGENERATED_GUESTS);
    // Fenced on the stale pointer itself: a hold placed between the read and
    // this write loses the claim rather than being silently re-priced under.
    expect(claim.where).toMatchObject({ heldBookingId: "booking-dead" });
  });

  /*
   * The link refusal itself moved into the shared resolver (#3412 review, B3),
   * because APPROVE applies its link map positionally against the regenerated
   * list too — a copy here covered one of the two doors. What is this service's
   * job is handing the resolver the right list: the POSTED links, which are what
   * this save is about to write, not the ones already stored.
   */
  it("hands the resolver the links it is about to write, and surfaces its refusal", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest({
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-old" }],
      }) as never
    );
    // The member exists and is linkable: the refusal under test must be about
    // WHERE they are linked, not about whether they could be found.
    armMemberFindMany(async () => [{ id: "member-1" }]);
    mocks.mockResolveSchoolGuestOverride.mockRejectedValue(
      Object.assign(new Error("A member is linked to School Child 1"), {
        status: 422,
      })
    );

    const refusal = await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: {
        ...nonCateredPerGuestNight(),
        // Index 1 is the first child: one teacher, so teacher indices end at 0.
        linkedGuestMembers: [{ guestIndex: 1, memberId: "member-1" }],
      },
    }).catch((err: unknown) => err as { status?: number; message?: string });
    expect(refusal.status).toBe(422);
    expect(refusal.message).toMatch(/School Child 1/);

    // The POSTED index, not the stored 0 — this save replaces the stored blob.
    expect(mocks.mockResolveSchoolGuestOverride).toHaveBeenCalledWith(
      expect.objectContaining({ linkedGuestIndexes: [1] })
    );
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
  });

  it("keeps a teacher's member link across a regeneration", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest() as never
    );
    armMemberFindMany(async () => [{ id: "member-1" }]);
    armQuoteCreate();
    resolveAs({ guests: REGENERATED_GUESTS, changed: true });

    await createBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      quote: {
        ...nonCateredPerGuestNight(),
        options: [
          {
            cateringOption: SchoolCateringOption.NON_CATERED,
            guestNightRates: [
              { ageTier: AgeTier.ADULT, isMember: true, rateCents: 2000 },
              { ageTier: AgeTier.YOUTH, isMember: false, rateCents: 3500 },
            ],
          },
        ],
        // Index 0 is the named teacher, whose identity survives renumbering.
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-1" }],
      },
    });

    const claim = vi.mocked(prisma.bookingRequest.updateMany).mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(claim.data.linkedGuestMembers).toEqual([
      { guestIndex: 0, memberId: "member-1" },
    ]);
  });

  it("refuses group numbers on a request that is not a school", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest() as never
    );

    await expect(
      createBookingRequestQuote({
        requestId: "req-1",
        adminMemberId: "admin-1",
        quote: {
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          options: [{ id: "STANDARD", totalCents: 1000 }],
          childCounts: { YOUTH: 2 },
        },
      })
    ).rejects.toMatchObject({ status: 422 });
    expect(mocks.mockResolveSchoolGuestOverride).not.toHaveBeenCalled();
  });

  it("saves nothing when the request moved under the save", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      schoolRequest() as never
    );
    armMemberFindMany(async () => []);
    armQuoteCreate();
    resolveAs({ guests: REGENERATED_GUESTS, changed: true });
    // A second officer's save, an accept, a hold or a correction landed first.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 0,
    } as never);

    await expect(
      createBookingRequestQuote({
        requestId: "req-1",
        adminMemberId: "admin-1",
        quote: nonCateredPerGuestNight(),
      })
    ).rejects.toMatchObject({ status: 409 });

    // Claim-first: the losing save touches no quote row at all, so the winner's
    // quote is neither superseded nor followed by a version priced from the
    // list it replaced.
    expect(prisma.bookingRequestQuote.updateMany).not.toHaveBeenCalled();
    expect(prisma.bookingRequestQuote.create).not.toHaveBeenCalled();
  });
});

describe("sendBookingRequestQuote", () => {
  it("stores only the response token hash and emails the raw token", async () => {
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: baseRequest(),
    } as never);
    // #2936: the flip is a CLAIM on the quote row (still DRAFT/SENT), so the
    // send refuses to resurrect a quote a correction has superseded. The row
    // itself is then re-read for the caller.
    vi.mocked(prisma.bookingRequestQuote.updateMany).mockResolvedValue({
      count: 1,
    } as never);
    vi.mocked(prisma.bookingRequestQuote.findUniqueOrThrow).mockResolvedValue({
      id: "quote-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      options: [],
      responseTokenExpiresAt: new Date("2026-08-01T00:00:00.000Z"),
    } as never);
    // Auto-hold on send (#1254): the request already holds a live
    // AWAITING_REVIEW booking, so holdBookingRequestSlots re-validates it and
    // short-circuits (reused); the send proceeds.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ heldBookingId: "held-1", quotes: [] }) as never
    );
    serveBooking({ status: "AWAITING_REVIEW" });
    // #1504 claim-first guard: request still quoteable, so the guarded updateMany
    // claims it (count 1) and the send proceeds.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({ count: 1 } as never);

    await sendBookingRequestQuote({ requestId: "req-1", adminMemberId: "admin-1" });

    const updateData = vi.mocked(prisma.bookingRequestQuote.updateMany).mock
      .calls[0][0].data as { responseTokenHash: string };
    const emailArgs = mockSendQuoteEmail.mock.calls[0][0] as { token: string };
    expect(updateData.responseTokenHash).toBe(hashActionToken(emailArgs.token));
  });

  function mockDraftQuoteForSend() {
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: baseRequest(),
    } as never);
    // #2936: the flip is a CLAIM on the quote row (still DRAFT/SENT), so the
    // send refuses to resurrect a quote a correction has superseded. The row
    // itself is then re-read for the caller.
    vi.mocked(prisma.bookingRequestQuote.updateMany).mockResolvedValue({
      count: 1,
    } as never);
    vi.mocked(prisma.bookingRequestQuote.findUniqueOrThrow).mockResolvedValue({
      id: "quote-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      options: [],
      responseTokenExpiresAt: new Date("2026-08-01T00:00:00.000Z"),
    } as never);
    // Auto-hold on send (#1254): the request already holds a live
    // AWAITING_REVIEW booking, so the hold re-validates and short-circuits
    // (reused); the send proceeds.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ heldBookingId: "held-1", quotes: [] }) as never
    );
    serveBooking({ status: "AWAITING_REVIEW" });
    // #1504 claim-first guard: the request is still in a quoteable state, so the
    // status-guarded updateMany claims it (count 1) and the send proceeds.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({ count: 1 } as never);
  }

  it("reports emailDelivered true when the quote email sends", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);

    const result = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    expect(result.emailDelivered).toBe(true);
  });

  // #3035 (ENV-SAFETY 2): the mailer RETURNS rather than throws when it
  // withholds, so this used to report `emailDelivered: true` and write an audit
  // row reading "Booking request quote sent" for a quote the requester has never
  // seen — while its response token sat live in the database.
  it("reports emailDelivered false when the environment boundary held the quote back", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(
      emailWithheldForEnvironment("environment_unknown"),
    );

    const result = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    expect(result.emailDelivered).toBe(false);
  });

  it("reports emailDelivered false on a confirmed copy too", async () => {
    // Terminal for that installation, and still not a delivery. A copy telling an
    // officer the quote went out is the same false statement.
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(
      emailWithheldForEnvironment("environment_non_production"),
    );

    const result = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    expect(result.emailDelivered).toBe(false);
  });

  it("threads a mapped owner contact through the auto-hold placed on send (#1255)", async () => {
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: baseRequest(),
    } as never);
    // #2936: the flip is a CLAIM on the quote row (still DRAFT/SENT), so the
    // send refuses to resurrect a quote a correction has superseded. The row
    // itself is then re-read for the caller.
    vi.mocked(prisma.bookingRequestQuote.updateMany).mockResolvedValue({
      count: 1,
    } as never);
    vi.mocked(prisma.bookingRequestQuote.findUniqueOrThrow).mockResolvedValue({
      id: "quote-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      options: [],
      responseTokenExpiresAt: new Date("2026-08-01T00:00:00.000Z"),
    } as never);
    // No existing hold, so send materialises a fresh owner — and must honour the
    // admin's map-to-existing decision rather than minting a new contact.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
      }) as never
    );
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({ count: 1 } as never);
    vi.mocked(prisma.member.findUnique).mockResolvedValue({
      id: "existing-contact",
      canLogin: false,
      role: "NON_MEMBER",
      archivedAt: null,
      active: true,
    } as never);
    vi.mocked(prisma.booking.create).mockResolvedValue({
      id: "held-1",
      // MG4 (#2309): the create selects its guest rows back, so the pipeline can
      // match its notification plan to ids that only exist after the write.
      guests: [],
    } as never);
    vi.mocked(prisma.bookingRequest.update).mockResolvedValue({} as never);
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);

    await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      ownerContactMemberId: "existing-contact",
    });

    expect(prisma.member.create).not.toHaveBeenCalled();
    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(bookingArgs.memberId).toBe("existing-contact");
  });

  it("still marks the quote SENT but reports emailDelivered false when delivery fails", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockRejectedValue(new Error("SES unavailable"));

    const result = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    expect(result.emailDelivered).toBe(false);
    const updateData = vi.mocked(prisma.bookingRequestQuote.updateMany).mock.calls[0][0]
      .data as { status: BookingRequestQuoteStatus };
    expect(updateData.status).toBe(BookingRequestQuoteStatus.SENT);
  });

  it("applies the admin-configured response window and resets the reminder flag", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);
    mocks.mockGetSettings.mockResolvedValue({
      showPricingToNonMembers: false,
      quoteResponseTtlDays: 7,
      quoteReminderLeadDays: 2,
    });

    const before = Date.now();
    const result = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    const expiresMs = result.responseTokenExpiresAt.getTime() - before;
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    expect(expiresMs).toBeGreaterThan(sevenDaysMs - 60_000);
    expect(expiresMs).toBeLessThan(sevenDaysMs + 60_000);

    const updateData = vi.mocked(prisma.bookingRequestQuote.updateMany).mock.calls[0][0]
      .data as { reminderSentAt: Date | null };
    expect(updateData.reminderSentAt).toBeNull();
  });

  it("blocks the send and does not mark SENT when the lodge is at capacity (issue #1254)", async () => {
    // A DRAFT quote exists, but no hold is placed yet, so the send must first
    // reserve the beds. When capacity is gone the send fails loudly instead of
    // promising unreserved dates.
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      options: [],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: baseRequest(),
    } as never);
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ priceCents: 12000, quotes: [] }) as never
    );
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({ count: 1 } as never);
    mockedCheckCapacity.mockResolvedValueOnce({
      available: false,
      minAvailable: -1,
      nightDetails: [
        { date: new Date("2026-08-01T00:00:00.000Z"), occupiedBeds: 10, availableBeds: -1 },
      ],
    } as never);

    await expect(
      sendBookingRequestQuote({ requestId: "req-1", adminMemberId: "admin-1" })
    ).rejects.toMatchObject({ status: 409 });

    // Quote is not marked SENT and no email goes out for an unreservable quote.
    expect(prisma.bookingRequestQuote.updateMany).not.toHaveBeenCalled();
    expect(mockSendQuoteEmail).not.toHaveBeenCalled();
  });

  it("409s a re-send and sends no email when a concurrent decline finalised the request (#1504)", async () => {
    // Narrow TOCTOU: an admin re-sends a SENT quote while a concurrent admin
    // decline moves the request to DECLINED (releasing its hold) in the window
    // after holdBookingRequestSlots' own status check. The re-send's
    // status-guarded updateMany (status in the quoteable set) claims NOTHING
    // (count 0), so it throws 409 BEFORE marking the quote SENT and BEFORE the
    // email — the DECLINED request is never resurrected to QUOTE_SENT.
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: baseRequest({ status: BookingRequestStatus.DECLINED }),
    } as never);
    armAcceptedQuoteClaim();
    // Hold was placed/reused before the decline released it; the re-send reaches
    // its transaction, where the guard is the last line of defence.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ heldBookingId: "held-1", quotes: [] }) as never
    );
    serveBooking({ status: "AWAITING_REVIEW" });
    // The concurrent decline already moved the row off the quoteable set, so the
    // guarded claim matches zero rows.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({ count: 0 } as never);

    await expect(
      sendBookingRequestQuote({ requestId: "req-1", adminMemberId: "admin-1" })
    ).rejects.toMatchObject({ status: 409 });

    // The request was never resurrected: the guarded claim targeted QUOTE_SENT
    // but only for still-quoteable rows (DECLINED excluded), and because it
    // claimed nothing the quote is not marked SENT and no email is delivered.
    const guardCall = vi.mocked(prisma.bookingRequest.updateMany).mock.calls[0][0] as {
      where: { status: { in: BookingRequestStatus[] } };
      data: { status: BookingRequestStatus };
    };
    expect(guardCall.data.status).toBe(BookingRequestStatus.QUOTE_SENT);
    expect(guardCall.where.status.in).toContain(BookingRequestStatus.QUOTE_SENT);
    expect(guardCall.where.status.in).not.toContain(BookingRequestStatus.DECLINED);
    expect(prisma.bookingRequestQuote.updateMany).not.toHaveBeenCalled();
    expect(mockSendQuoteEmail).not.toHaveBeenCalled();
  });

  /*
   * #3412 review (B2) — SENDING CLAIMS THE QUOTE ROW, IT DOES NOT OVERWRITE IT.
   *
   * The interleaving this closes: A presses Send on quote v1, priced for 29.
   * B saves new numbers, which supersedes v1 and mints v2 for 18. A's hold
   * reserves 18 beds. A's plain `update` by id then flipped the SUPERSEDED v1
   * back to SENT with a live accept token and emailed the school a quote for
   * 29 — a quote the requester could accept for a party the club is not
   * holding. A version fence on the REQUEST cannot cover this: the hold bumps
   * that version twice, so the snapshot is stale by construction.
   */
  it("sends nothing when a newer quote superseded this one mid-send", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);
    vi.mocked(prisma.bookingRequestQuote.updateMany).mockResolvedValue({
      count: 0,
    } as never);

    await expect(
      sendBookingRequestQuote({ requestId: "req-1", adminMemberId: "admin-1" })
    ).rejects.toMatchObject({ status: 409 });

    // The throw rolls the request claim back with it, and the email — the part
    // that cannot be rolled back — never runs.
    expect(mockSendQuoteEmail).not.toHaveBeenCalled();
  });

  it("claims the quote only while it is still DRAFT or SENT", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);

    await sendBookingRequestQuote({ requestId: "req-1", adminMemberId: "admin-1" });

    const claim = vi.mocked(prisma.bookingRequestQuote.updateMany).mock.calls[0][0] as {
      where: { id: string; status: { in: BookingRequestQuoteStatus[] } };
    };
    expect(claim.where.id).toBe("quote-1");
    expect(claim.where.status.in).toEqual([
      BookingRequestQuoteStatus.DRAFT,
      BookingRequestQuoteStatus.SENT,
    ]);
    expect(claim.where.status.in).not.toContain(
      BookingRequestQuoteStatus.SUPERSEDED
    );
  });

  it("tells the school the headcount the claim fenced, not the pre-hold snapshot", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);
    // The party was rewritten by a save that landed between this send's first
    // read and its hold — four people now, not the two on the snapshot.
    vi.mocked(prisma.bookingRequest.findUniqueOrThrow).mockResolvedValue(
      baseRequest({
        guests: [
          ...GUESTS,
          { firstName: "Ari", lastName: "Arrival", ageTier: AgeTier.ADULT },
          { firstName: "Bo", lastName: "Boarder", ageTier: AgeTier.CHILD },
        ],
      }) as never
    );

    await sendBookingRequestQuote({ requestId: "req-1", adminMemberId: "admin-1" });

    const emailArgs = mockSendQuoteEmail.mock.calls[0][0] as { guestCount: number };
    expect(emailArgs.guestCount).toBe(4);
  });

  /*
   * #3412 review (B1) — SEND QUOTE IS THE OTHER BUTTON THAT HOLDS BEDS.
   *
   * It reserves capacity AND emails the school, both from the party stored on
   * the request. Save a quote, adjust Youth 27 to 18, press Send: 29 beds held
   * and a quote for 29 while the panel reads "= 20 total" — the reported defect
   * exactly, one button over. The panel disables the button; this is the
   * backstop, because a disabled button is not one.
   */
  it("refuses to send while the officer's group numbers are unsaved", async () => {
    mockDraftQuoteForSend();
    const schoolRequest = baseRequest({
      type: BookingRequestType.SCHOOL,
      schoolName: "Test School",
      lodgeId: "lodge-1",
    });
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      options: [],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: schoolRequest,
    } as never);
    /*
     * #3412 (review round 5, A): the fixture has NO LIVE HOLD, and that is the
     * whole point of it.
     *
     * The first version of this test left `mockDraftQuoteForSend`'s held
     * booking in place, so `holdBookingRequestSlots` short-circuited on
     * "reused" and wrote nothing at all — and the refusal block could be moved
     * to AFTER the hold with all 76 tests still green. The comment claimed the
     * beds were protected; only the email and the quote claim were.
     *
     * A hold-free request with a priced quote is also the state the officer is
     * really in: a count change under a live hold is refused by the OTHER 409
     * ("release the hold first"), so the officer releases, edits, and presses
     * Send — and this is the send that would reserve beds for the stale party.
     */
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue({
      ...schoolRequest,
      heldBookingId: null,
      quotes: [
        {
          version: 1,
          options: [
            {
              id: "STANDARD",
              label: "Quote",
              cateringOption: null,
              totalCents: 1000,
              pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
              guestBreakdown: [],
            },
          ],
        },
      ],
    } as never);
    vi.mocked(prisma.member.create).mockResolvedValue({ id: "owner-1" } as never);
    vi.mocked(prisma.booking.create).mockResolvedValue({
      id: "held-new",
      guests: [],
    } as never);
    vi.mocked(prisma.bookingRequest.update).mockResolvedValue({} as never);
    mockedAssertNoConflicts.mockResolvedValue(undefined);
    mocks.mockResolveSchoolGuestOverride.mockResolvedValue({
      teachers: [],
      storedGuests: GUESTS,
      guests: GUESTS,
      overridden: true,
      changed: true,
    });

    const refusal = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      childCounts: { YOUTH: 18 },
    }).catch((err: unknown) => err as { status?: number; message?: string });

    expect(refusal.status).toBe(409);
    expect(refusal.message).toMatch(/Save quote first/i);
    // Refused before the beds and before the email — the two irreversible acts.
    // The bed half is asserted on the hold's OWN writes, not on the send's:
    // `booking.create` is the reservation and `bookingRequest.update` is the
    // `heldBookingId` pointer that would then 409 the officer's Release hold.
    // `bookingRequest.findUnique` is the hold's first act of any kind, so this
    // one fails the moment the refusal moves below `holdBookingRequestSlots`
    // even if the hold later throws for some unrelated fixture reason.
    expect(prisma.bookingRequest.findUnique).not.toHaveBeenCalled();
    expect(prisma.booking.create).not.toHaveBeenCalled();
    expect(prisma.bookingRequest.update).not.toHaveBeenCalled();
    expect(prisma.bookingRequestQuote.updateMany).not.toHaveBeenCalled();
    expect(mockSendQuoteEmail).not.toHaveBeenCalled();
  });

  it("sends when the numbers on screen are the numbers on the request", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      options: [],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: baseRequest({
        type: BookingRequestType.SCHOOL,
        schoolName: "Test School",
        lodgeId: "lodge-1",
      }),
    } as never);
    // The officer typed the stored numbers back, which the panel posts whenever
    // a box was touched at all — that must not block a send.
    mocks.mockResolveSchoolGuestOverride.mockResolvedValue({
      teachers: [],
      storedGuests: GUESTS,
      guests: GUESTS,
      overridden: true,
      changed: false,
    });

    const result = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
      childCounts: { CHILD: 1 },
    });

    expect(result.emailDelivered).toBe(true);
  });

  it("still sends when the request is in a live quoteable state (#1504 happy path)", async () => {
    mockDraftQuoteForSend();
    mockSendQuoteEmail.mockResolvedValue(EMAIL_SENT);

    const result = await sendBookingRequestQuote({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    // The claim-first guard passed (count 1): the quote is marked SENT and the
    // email is delivered, so a legitimate re-send is unaffected.
    const guardCall = vi.mocked(prisma.bookingRequest.updateMany).mock.calls.at(-1)?.[0] as {
      where: { status: { in: BookingRequestStatus[] } };
      data: { status: BookingRequestStatus };
    };
    expect(guardCall.data.status).toBe(BookingRequestStatus.QUOTE_SENT);
    expect(guardCall.where.status.in).not.toContain(BookingRequestStatus.DECLINED);
    expect(guardCall.where.status.in).not.toContain(BookingRequestStatus.CANCELLED);
    const updateData = vi.mocked(prisma.bookingRequestQuote.updateMany).mock.calls[0][0]
      .data as { status: BookingRequestQuoteStatus };
    expect(updateData.status).toBe(BookingRequestQuoteStatus.SENT);
    expect(result.emailDelivered).toBe(true);
    expect(mockSendQuoteEmail).toHaveBeenCalledTimes(1);
  });
});

describe("public quote response", () => {
  it("returns quote context for a valid token", async () => {
    const token = "a".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest(),
    } as never);

    const context = await getBookingRequestQuoteContext(token);

    expect(context.options[0].totalCents).toBe(1000);
    expect(prisma.bookingRequestQuote.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { responseTokenHash: hashActionToken(token) },
      })
    );
  });

  it("returns the durable accepted option and later decline time for requester confirmation", async () => {
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      version: 1,
      status: BookingRequestQuoteStatus.ACCEPTED,
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        { id: "OPTION-1", label: "One", cateringOption: null, totalCents: 1000, pricingMode: BookingRequestPricingMode.OVERALL_TOTAL, guestBreakdown: [] },
        { id: "OPTION-2", label: "Two", cateringOption: null, totalCents: 2500, pricingMode: BookingRequestPricingMode.OVERALL_TOTAL, guestBreakdown: [] },
      ],
      bookingRequest: baseRequest({
        status: BookingRequestStatus.DECLINED,
        acceptedQuoteId: "quote-1",
        acceptedQuoteOptionId: "OPTION-2",
        acceptedPriceCents: 2500,
        reviewedAt: new Date("2026-07-02T01:30:00.000Z"),
        declineReason: "The officer could not approve these dates.",
      }),
    } as never);

    const context = await getBookingRequestQuoteContext("b".repeat(64));

    expect(context).toMatchObject({
      accepted: true,
      declinedAfterAcceptance: true,
      acceptedQuoteOptionId: "OPTION-2",
      acceptedPriceCents: 2500,
      declinedAt: "2026-07-02T01:30:00.000Z",
    });
  });

  it("cancels the held booking, frees its beds, and detaches heldBookingId (issue #1254)", async () => {
    const token = "c".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest({ heldBookingId: "held-1", pendingAdultCount: 2 }),
    } as never);
    // #1423: the request status update is now a status-guarded updateMany that
    // runs FIRST (lock BookingRequest before the quote); a live request claims it.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 1,
    } as never);
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        status: BookingRequestStatus.QUOTE_SENT,
        heldBookingId: "held-1",
        heldBooking: { id: "held-1", lodgeId: "quote-lodge" },
        acceptedQuoteId: null,
      }) as never,
    );

    const result = await respondToBookingRequestQuote({ token, action: "CANCEL" });

    expect(result).toEqual({ outcome: "cancelled" });
    expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: BookingRequestStatus.CANCELLED, pendingAdultCount: 0 }),
    }));
    // The reserved hold is released so it stops consuming capacity...
    expect(prisma.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "held-1" },
        data: { status: BookingStatus.CANCELLED, nonMemberHoldUntil: null },
      })
    );
    expect(mockedReconcile).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "held-1" })
    );
    // ...and the pointer is detached so a future re-hold can never reuse it.
    expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ heldBookingId: "held-1" }),
        data: { heldBookingId: null, version: { increment: 1 } },
      })
    );
  });

  it("409s a CANCEL on an already-finalised request and touches neither quote nor hold (#1423)", async () => {
    // In-flight window: the requester POST loaded the quote as SENT a moment
    // before a concurrent admin decline finalised the request (and released its
    // hold). The status-guarded claim (notIn [DECLINED, CANCELLED, CONVERTED,
    // APPROVED]) claims nothing, so CANCEL must not overwrite DECLINED -> CANCELLED
    // nor re-touch the hold.
    const token = "k".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [],
      bookingRequest: baseRequest({
        status: BookingRequestStatus.DECLINED,
        heldBookingId: "held-1",
      }),
    } as never);
    // The request is already finalised: the guarded claim matches nothing.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 0,
    } as never);

    await expect(
      respondToBookingRequestQuote({ token, action: "CANCEL" })
    ).rejects.toMatchObject({ status: 409 });

    // Neither the quote nor the hold is touched.
    expect(prisma.bookingRequestQuote.update).not.toHaveBeenCalled();
    expect(prisma.booking.update).not.toHaveBeenCalled();
    expect(mockedReconcile).not.toHaveBeenCalled();
    expect(prisma.bookingRequest.update).not.toHaveBeenCalled();
  });

  it("accepts request and quote atomically, then leaves conversion for an officer", async () => {
    const token = "b".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 2500,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest(),
    } as never);
    armAcceptedQuoteClaim();

    const result = await respondToBookingRequestQuote({
      token,
      action: "ACCEPT",
      optionId: "STANDARD",
    });

    expect(result).toMatchObject({ outcome: "accepted", priceCents: 2500 });
    expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "req-1",
          status: BookingRequestStatus.QUOTE_SENT,
        }),
        data: expect.objectContaining({
          status: BookingRequestStatus.ACCEPTED,
          acceptedQuoteId: "quote-1",
          acceptedPriceCents: 2500,
        }),
      })
    );
    expect(mockApproveBookingRequest).not.toHaveBeenCalled();
    expect(prisma.bookingRequestQuote.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: BookingRequestQuoteStatus.ACCEPTED,
        }),
      })
    );
  });

  it("refuses to resurrect a request an admin already declined/cancelled (#1423)", async () => {
    // Decline-wins-first race: the admin decline finalised the request to
    // DECLINED/CANCELLED and released its hold AFTER this accept passed the
    // SENT-token check. The status-guarded re-arm (notIn [DECLINED, CANCELLED])
    // must claim NOTHING (count 0) → 409, and NEVER call approve/convert, so no
    // new booking + Payment + PaymentLink is minted off a declined request.
    const token = "f".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 2500,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest({ status: BookingRequestStatus.DECLINED }),
    } as never);
    // The guard finds the request already finalised → nothing to re-arm.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 0,
    } as never);

    await expect(
      respondToBookingRequestQuote({ token, action: "ACCEPT", optionId: "STANDARD" })
    ).rejects.toMatchObject({ status: 409 });

    // No conversion, no booking, no quote flip to ACCEPTED.
    expect(mockApproveBookingRequest).not.toHaveBeenCalled();
    expect(mocks.mockApproveSchoolBookingRequest).not.toHaveBeenCalled();
    expect(prisma.booking.create).not.toHaveBeenCalled();
    expect(prisma.bookingRequestQuote.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: BookingRequestQuoteStatus.ACCEPTED,
        }),
      })
    );
  });

  it("replays an already accepted matching option without another write (#1232)", async () => {
    // Double-accept idempotency (#1232): a CONVERTED request passes the
    // notIn [DECLINED, CANCELLED] guard (count 1), so approve runs and its
    // convertedBookingId replay returns the ONE existing booking rather than
    // minting a second one. The guard must not break this pre-existing behaviour.
    const token = "g".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.ACCEPTED,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 2500,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest({
        status: BookingRequestStatus.CONVERTED,
        acceptedQuoteId: "quote-1",
        acceptedQuoteOptionId: "STANDARD",
        acceptedPriceCents: 2500,
      }),
    } as never);

    const result = await respondToBookingRequestQuote({
      token,
      action: "ACCEPT",
      optionId: "STANDARD",
    });

    expect(result).toMatchObject({
      outcome: "accepted",
      priceCents: 2500,
    });
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
    expect(mockApproveBookingRequest).not.toHaveBeenCalled();
  });

  it("rejects an expired token with a distinct 410 status", async () => {
    const token = "c".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      status: BookingRequestQuoteStatus.SENT,
      responseTokenExpiresAt: new Date(Date.now() - 60_000),
      options: [],
      bookingRequest: baseRequest(),
    } as never);

    await expect(getBookingRequestQuoteContext(token)).rejects.toMatchObject({
      status: 410,
      message: "This quote has expired.",
    });
  });

  it("rejects a superseded quote with a 409 'no longer active' status", async () => {
    const token = "d".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      status: BookingRequestQuoteStatus.SUPERSEDED,
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [],
      bookingRequest: baseRequest(),
    } as never);

    await expect(getBookingRequestQuoteContext(token)).rejects.toMatchObject({
      status: 409,
      message: "This quote was replaced. Please use the most recent quote email.",
    });
  });

  it("does not recheck capacity or convert while accepting a held quote", async () => {
    const token = "e".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 2500,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest(),
    } as never);
    armAcceptedQuoteClaim();
    await expect(respondToBookingRequestQuote({ token, action: "ACCEPT", optionId: "STANDARD" })).resolves.toMatchObject({ outcome: "accepted" });
    expect(mockApproveBookingRequest).not.toHaveBeenCalled();
  });

  it("does NOT un-decline a request the admin declined concurrently when a losing accept reverts (#1423)", async () => {
    // decline-wins-first during accept: the request was finalised to DECLINED
    // after this accept re-armed it to PRICED. approve loses on capacity and the
    // revert runs — but its status-guarded updateMany (notIn [DECLINED,
    // CANCELLED]) claims NOTHING (count 0), so the DECLINED request is never
    // un-declined back to QUOTE_SENT. The accept still 409s via capacityExceeded.
    const token = "h".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 2500,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest(),
    } as never);
    armAcceptedQuoteClaim();
    // First call (step-1 re-arm) claims; second call (the revert) finds the
    // request already DECLINED and claims nothing.
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({ count: 0 } as never);

    await expect(
      respondToBookingRequestQuote({ token, action: "ACCEPT", optionId: "STANDARD" })
    ).rejects.toMatchObject({ status: 409 });

    // The revert was attempted with the finalisation guard and simply claimed
    // nothing — never a plain update that could un-decline.
    expect(prisma.bookingRequest.update).not.toHaveBeenCalled();
    expect(prisma.bookingRequest.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: BookingRequestStatus.QUOTE_SENT,
        }),
        data: expect.objectContaining({
          status: BookingRequestStatus.ACCEPTED,
        }),
      })
    );
  });

  it.each([
    ["MODIFY", "modification_requested", BookingRequestStatus.MODIFICATION_REQUESTED],
    ["QUERY", "query_sent", BookingRequestStatus.QUERY_PENDING],
  ] as const)(
    "processes a requester %s on a live QUOTE_SENT request (guarded re-status still passes)",
    async (action, outcome, expectedStatus) => {
      const token = "j".repeat(64);
      vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
        id: "quote-1",
        bookingRequestId: "req-1",
        version: 1,
        status: BookingRequestQuoteStatus.SENT,
        createdByMemberId: "admin-1",
        responseTokenExpiresAt: new Date(Date.now() + 60_000),
        options: [],
        bookingRequest: baseRequest({ status: BookingRequestStatus.QUOTE_SENT }),
      } as never);
      // Live request: the guarded re-status claims it.
      vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
        count: 1,
      } as never);

      const result = await respondToBookingRequestQuote({
        token,
        action,
        message: "please change dates",
      });

      expect(result).toMatchObject({ outcome });
      expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: expectedStatus }),
        })
      );
      // #2936: the supersede is a CLAIM on the live quote, not a bare update by
      // id. Mutation-check: widen this `where` back to `{ id }` and the case
      // below stops discriminating anything.
      expect(prisma.bookingRequestQuote.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "quote-1",
            status: BookingRequestQuoteStatus.SENT,
          }),
          data: expect.objectContaining({
            status: BookingRequestQuoteStatus.SUPERSEDED,
          }),
        })
      );
      expect(prisma.bookingRequestQuote.update).not.toHaveBeenCalled();
    }
  );

  it.each(["MODIFY", "QUERY"] as const)(
    "leaves a correction's supersede mark alone when a %s lands after it (#2936)",
    async (action) => {
      // The fourth writer a correction re-opens past, and the one deliberately
      // NOT lock-fenced: the request flip is allowed to stand (a status and the
      // requester's own words, nothing else). What must NOT stand is re-stamping
      // a quote the officer's correction already SUPERSEDED with the requester's
      // timestamp — or flipping a CANCELLED quote to SUPERSEDED. The claim is
      // what refuses both, and it refuses them by claiming nothing.
      const token = "k".repeat(64);
      vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
        id: "quote-1",
        bookingRequestId: "req-1",
        version: 1,
        status: BookingRequestQuoteStatus.SENT,
        createdByMemberId: "admin-1",
        responseTokenExpiresAt: new Date(Date.now() + 60_000),
        options: [],
        // The correction has already landed: the request is back at VERIFIED,
        // which is not DECLINED or CANCELLED, so the request guard passes.
        bookingRequest: baseRequest({ status: BookingRequestStatus.VERIFIED }),
      } as never);
      vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
        count: 1,
      } as never);
      // The quote is already SUPERSEDED, so the DRAFT/SENT claim matches no row.
      vi.mocked(prisma.bookingRequestQuote.updateMany).mockResolvedValue({
        count: 0,
      } as never);

      const result = await respondToBookingRequestQuote({
        token,
        action,
        message: "can we add two more children?",
      });

      // The message is still recorded rather than thrown away — that is the
      // whole reason this branch is not fenced.
      expect(result).toMatchObject({
        outcome:
          action === "MODIFY" ? "modification_requested" : "query_sent",
      });
      expect(prisma.bookingRequestQuote.update).not.toHaveBeenCalled();
      expect(
        vi.mocked(prisma.bookingRequestQuote.updateMany).mock.calls[0][0]
      ).toMatchObject({
        where: {
          status: BookingRequestQuoteStatus.SENT,
        },
      });
    }
  );

  it.each(["MODIFY", "QUERY"] as const)(
    "refuses a requester %s once the request was declined/cancelled (#1423)",
    async (action) => {
      // decline-wins-first for the MODIFY/QUERY branch: a POST that loaded the
      // SENT quote just before the decline retired it must not resurrect the
      // finalised request. The status-guarded updateMany (notIn [DECLINED,
      // CANCELLED]) claims nothing → 409, and the throw rolls back the quote
      // supersede in the same transaction.
      const token = "i".repeat(64);
      vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
        id: "quote-1",
        bookingRequestId: "req-1",
        version: 1,
        status: BookingRequestQuoteStatus.SENT,
        createdByMemberId: "admin-1",
        responseTokenExpiresAt: new Date(Date.now() + 60_000),
        options: [],
        bookingRequest: baseRequest({ status: BookingRequestStatus.DECLINED }),
      } as never);
      // The request is already finalised: the guarded re-status claims nothing.
      vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
        count: 0,
      } as never);

      await expect(
        respondToBookingRequestQuote({ token, action, message: "hello" })
      ).rejects.toMatchObject({ status: 409 });

      // Guarded updateMany (not a plain update) and no booking mutation.
      expect(prisma.bookingRequest.update).not.toHaveBeenCalled();
      expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "req-1",
            status: BookingRequestStatus.QUOTE_SENT,
            acceptedQuoteId: null,
          }),
        })
      );
      expect(prisma.booking.create).not.toHaveBeenCalled();
      expect(prisma.booking.update).not.toHaveBeenCalled();
    }
  );
  it("does not let a stale cancel release a hold after acceptance wins the lifecycle lock", async () => {
    const token = "z".repeat(64);
    const sentQuote = {
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [],
      bookingRequest: baseRequest({
        status: BookingRequestStatus.QUOTE_SENT,
        heldBookingId: "held-1",
        acceptedQuoteId: null,
        version: 1,
      }),
    };
    vi.mocked(prisma.bookingRequestQuote.findUnique)
      .mockResolvedValueOnce(sentQuote as never)
      .mockResolvedValueOnce({ status: BookingRequestQuoteStatus.ACCEPTED } as never);
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue({
      version: 2,
      status: BookingRequestStatus.ACCEPTED,
      heldBookingId: "held-1",
      acceptedQuoteId: "quote-1",
    } as never);

    await expect(respondToBookingRequestQuote({ token, action: "CANCEL" })).rejects.toMatchObject({ status: 409 });
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.bookingRequestQuote.updateMany).not.toHaveBeenCalled();
    expect(prisma.booking.update).not.toHaveBeenCalled();
  });

  it.each(["MODIFY", "QUERY"] as const)(
    "does not let a stale %s overwrite acceptance after it wins the lifecycle lock",
    async (action) => {
      const token = "y".repeat(64);
      const sentQuote = {
        id: "quote-1",
        bookingRequestId: "req-1",
        version: 1,
        status: BookingRequestQuoteStatus.SENT,
        responseTokenExpiresAt: new Date(Date.now() + 60_000),
        options: [],
        bookingRequest: baseRequest({
          status: BookingRequestStatus.QUOTE_SENT,
          acceptedQuoteId: null,
          version: 1,
        }),
      };
      vi.mocked(prisma.bookingRequestQuote.findUnique)
        .mockResolvedValueOnce(sentQuote as never)
        .mockResolvedValueOnce({ status: BookingRequestQuoteStatus.ACCEPTED } as never);
      vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue({
        version: 2,
        status: BookingRequestStatus.ACCEPTED,
        acceptedQuoteId: "quote-1",
      } as never);

      await expect(respondToBookingRequestQuote({ token, action, message: "too late" })).rejects.toMatchObject({ status: 409 });
      expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
      expect(prisma.bookingRequestQuote.updateMany).not.toHaveBeenCalled();
    },
  );
});

describe("holdBookingRequestSlots owner role", () => {
  beforeEach(() => {
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({ count: 1 } as never);
    vi.mocked(prisma.member.create).mockResolvedValue({ id: "owner-1" } as never);
    vi.mocked(prisma.booking.create).mockResolvedValue({
      id: "held-1",
      // MG4 (#2309): the create selects its guest rows back, so the pipeline can
      // match its notification plan to ids that only exist after the write.
      guests: [],
    } as never);
    vi.mocked(prisma.bookingRequest.update).mockResolvedValue({} as never);
    // Default to no member-night conflict; individual tests override to reject.
    mockedAssertNoConflicts.mockResolvedValue(undefined);
  });

  it("reserves one anonymous bed per night without minting a guest identity", async () => {
    vi.stubEnv("PENDING_SCHOOL_ADULTS_ENABLED", "1");
    vi.stubEnv("BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED", "1");
    try {
      const breakdown = [
        { guestIndex: 0, kind: "NAMED", firstName: "Tara", lastName: "Tester", ageTier: AgeTier.ADULT, isMember: false, memberId: null, nightCount: 2, rateCents: null, totalCents: 100 },
        { guestIndex: 1, kind: "NAMED", firstName: "Sam", lastName: "Student", ageTier: AgeTier.CHILD, isMember: false, memberId: null, nightCount: 2, rateCents: null, totalCents: 100 },
        { guestIndex: 2, kind: "PENDING_ADULT", ageTier: AgeTier.ADULT, isMember: false, memberId: null, nightCount: 2, rateCents: null, totalCents: 100 },
      ];
      vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(baseRequest({
        type: BookingRequestType.SCHOOL,
        pendingAdultCount: 1,
        lodgeId: "lodge-1",
        quotes: [{ options: [{ id: "NON_CATERED", label: "Non-catered", cateringOption: SchoolCateringOption.NON_CATERED, totalCents: 300, pricingMode: BookingRequestPricingMode.OVERALL_TOTAL, guestBreakdown: breakdown }] }],
      }) as never);
      await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });
      const ranges = mockedCheckCapacity.mock.calls.at(-1)?.[3] as unknown[];
      expect(ranges).toHaveLength(3);
      const heldCreate = vi.mocked(prisma.booking.create).mock.calls.at(-1)?.[0] as { data: { guests: { create: unknown[] } } };
      expect(heldCreate.data.guests.create).toHaveLength(2);
      expect(prisma.bookingRequestPendingAdultReservationNight.createMany).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          expect.objectContaining({ bookingId: "held-1", adultCount: 1, lodgeId: "lodge-1" }),
        ]),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks capacity with each named guest's linked member and a null for every pending adult (#3789/#3821)", async () => {
    // A ticked custodian on the booking counts once, so the capacity ranges
    // carry the linked member; the unnamed pending adults are nobody in
    // particular. The exact list, in guest order, pins both halves.
    vi.stubEnv("PENDING_SCHOOL_ADULTS_ENABLED", "1");
    vi.stubEnv("BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED", "1");
    try {
      const breakdown = [
        { guestIndex: 0, kind: "NAMED", firstName: "Tara", lastName: "Tester", ageTier: AgeTier.ADULT, isMember: true, memberId: "member-42", nightCount: 2, rateCents: null, totalCents: 100 },
        { guestIndex: 1, kind: "NAMED", firstName: "Sam", lastName: "Student", ageTier: AgeTier.CHILD, isMember: false, memberId: null, nightCount: 2, rateCents: null, totalCents: 100 },
        { guestIndex: 2, kind: "PENDING_ADULT", ageTier: AgeTier.ADULT, isMember: false, memberId: null, nightCount: 2, rateCents: null, totalCents: 100 },
        { guestIndex: 3, kind: "PENDING_ADULT", ageTier: AgeTier.ADULT, isMember: false, memberId: null, nightCount: 2, rateCents: null, totalCents: 100 },
      ];
      vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(baseRequest({
        type: BookingRequestType.SCHOOL,
        pendingAdultCount: 2,
        lodgeId: "lodge-1",
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-42" }],
        quotes: [{ options: [{ id: "NON_CATERED", label: "Non-catered", cateringOption: SchoolCateringOption.NON_CATERED, totalCents: 400, pricingMode: BookingRequestPricingMode.OVERALL_TOTAL, guestBreakdown: breakdown }] }],
      }) as never);
      await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });
      const ranges = mockedCheckCapacity.mock.calls.at(-1)?.[3] as Array<{ memberId: string | null }>;
      expect(ranges.map((range) => range.memberId)).toEqual(["member-42", null, null, null]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("locks transaction-current linked members after lodge and before the versioned claim", async () => {
    const request = baseRequest({
      type: BookingRequestType.GENERAL,
      priceCents: 12000,
      quotes: [],
      linkedGuestMembers: [
        { guestIndex: 0, memberId: "member-b" },
        { guestIndex: 1, memberId: "member-a" },
      ],
    });
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      request as never,
    );

    await holdBookingRequestSlots({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    expect(mocks.lockActiveBookingRequestLinkedMembers).toHaveBeenCalledWith(
      prisma,
      ["member-b", "member-a"],
    );
    expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "req-1", version: 1 }),
      }),
    );
    const lodgeOrder = mockedAcquireLodgeCapacityLock.mock.invocationCallOrder[0];
    const currentReadOrder = vi.mocked(prisma.bookingRequest.findUnique)
      .mock.invocationCallOrder[1];
    const linkedLockOrder =
      mocks.lockActiveBookingRequestLinkedMembers.mock.invocationCallOrder[0];
    const claimOrder = vi.mocked(prisma.bookingRequest.updateMany)
      .mock.invocationCallOrder[0];
    const createOrder = vi.mocked(prisma.booking.create).mock.invocationCallOrder[0];
    expect(lodgeOrder).toBeLessThan(currentReadOrder);
    expect(currentReadOrder).toBeLessThan(linkedLockOrder);
    expect(linkedLockOrder).toBeLessThan(claimOrder);
    expect(claimOrder).toBeLessThan(createOrder);
  });

  it("rolls back before claim when the transaction-current link snapshot changed", async () => {
    const initial = baseRequest({
      type: BookingRequestType.GENERAL,
      priceCents: 12000,
      quotes: [],
      linkedGuestMembers: [{ guestIndex: 0, memberId: "member-old" }],
    });
    const changed = {
      ...initial,
      version: 2,
      linkedGuestMembers: [{ guestIndex: 0, memberId: "member-new" }],
    };
    vi.mocked(prisma.bookingRequest.findUnique)
      .mockResolvedValueOnce(initial as never)
      .mockResolvedValueOnce(changed as never);

    await expect(
      holdBookingRequestSlots({
        requestId: "req-1",
        adminMemberId: "admin-1",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.lockActiveBookingRequestLinkedMembers).not.toHaveBeenCalled();
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.booking.create).not.toHaveBeenCalled();
  });

  it("propagates the fixed linked-member retry before claim or guest creation", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-42" }],
      }) as never,
    );
    mocks.lockActiveBookingRequestLinkedMembers.mockRejectedValueOnce(
      new HostingCoverageParticipantRetryError(),
    );

    await expect(
      holdBookingRequestSlots({
        requestId: "req-1",
        adminMemberId: "admin-1",
      }),
    ).rejects.toBeInstanceOf(HostingCoverageParticipantRetryError);
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.member.create).not.toHaveBeenCalled();
    expect(prisma.booking.create).not.toHaveBeenCalled();
  });

  it("creates a NON_MEMBER owner record for general booking requests", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
      }) as never
    );

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const memberArgs = vi.mocked(prisma.member.create).mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(memberArgs.role).toBe("NON_MEMBER");
    expect(memberArgs.canLogin).toBe(false);
  });

  it("creates a SCHOOL owner record for school booking requests", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.SCHOOL,
        schoolName: "New Plymouth Primary School",
        priceCents: 12000,
        quotes: [],
      }) as never
    );

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const memberArgs = vi.mocked(prisma.member.create).mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(memberArgs.role).toBe("SCHOOL");
    expect(memberArgs.firstName).toBe("New Plymouth Primary School");
  });

  it("records the adult-member hosting review on the hold itself (#2364)", async () => {
    // A hold is a capacity-holding booking carrying the requested party — every
    // guest a non-member, owned by a non-login contact — so it is a hazard from
    // the moment it exists, on the same terms as a WAITLISTED booking. An
    // officer looking at the board should not have to wait for the requester to
    // pay before the club's own rule becomes visible.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
      }) as never
    );
    vi.mocked(prisma.adultMemberHostingPolicy.findMany).mockResolvedValue([
      {
        id: "policy-club",
        scopeKey: "club-wide",
        lodgeId: null,
        mode: "ADMIN_REVIEW_REQUIRED",
        capacityMode: "NO_HOLD",
        version: 2,
      },
    ] as never);
    serveBooking({
      id: "held-1",
      memberId: "owner-1",
      parentBookingId: null,
      lodgeId: "lodge-1",
      checkIn: new Date("2026-08-01T00:00:00.000Z"),
      checkOut: new Date("2026-08-02T00:00:00.000Z"),
      adultMemberHostingReview: null,
      adultMemberHostingReviewStatus: null,
      guests: [
        {
          id: "guest-1",
          firstName: "Non",
          lastName: "Member",
          stayStart: new Date("2026-08-01T00:00:00.000Z"),
          stayEnd: new Date("2026-08-02T00:00:00.000Z"),
          consentStatus: null,
          nights: [{ stayDate: new Date("2026-08-01T00:00:00.000Z") }],
          member: null,
        },
      ],
    });

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const call = vi
      .mocked(prisma.booking.update)
      .mock.calls.find(
        (entry) =>
          (entry[0].data as Record<string, unknown>)
            .adultMemberHostingReviewStatus !== undefined,
      );
    expect(call).toBeDefined();
    expect(call![0].where).toEqual({ id: "held-1" });
    expect(
      (call![0].data as Record<string, unknown>).adultMemberHostingReviewStatus,
    ).toBe("PENDING");
  });

  it("holds the booking at the request's lodge instead of the default lodge", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        lodgeId: "lodge-2",
        priceCents: 12000,
        quotes: [],
      }) as never
    );

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    // The default-lodge resolver must not run when the request names a lodge.
    expect(vi.mocked(prisma.lodge.findFirst)).not.toHaveBeenCalled();
    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0]
      .data as Record<string, unknown>;
    expect(bookingArgs.lodgeId).toBe("lodge-2");
  });

  it("maps the hold owner to an existing non-login contact instead of creating one (#1255)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
      }) as never
    );
    vi.mocked(prisma.member.findUnique).mockResolvedValue({
      id: "existing-contact",
      canLogin: false,
      role: "NON_MEMBER",
      archivedAt: null,
      active: true,
    } as never);

    const result = await holdBookingRequestSlots({
      requestId: "req-1",
      adminMemberId: "admin-1",
      ownerContactMemberId: "existing-contact",
    });

    expect(result).toMatchObject({ type: "held", bookingId: "held-1" });
    // No new owner member is created on the map path.
    expect(prisma.member.create).not.toHaveBeenCalled();
    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(bookingArgs.memberId).toBe("existing-contact");
  });

  it("persists each guest's rate-membership-type snapshot on the held booking (#1930, E4)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        guests: [
          { firstName: "Linked", lastName: "Member", ageTier: AgeTier.ADULT },
          { firstName: "Uma", lastName: "Unlinked", ageTier: AgeTier.ADULT },
        ],
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-42" }],
      }) as never
    );
    // The admin-linked member carries a CUSTOM MEMBER_RATE type via its
    // seasonal assignment; its snapshot must record that type's id.
    armMemberFindMany(async () => [
      {
        id: "member-42",
        firstName: "Linked",
        lastName: "Member",
        email: "linked@example.test",
        role: "MEMBER",
        ageTier: AgeTier.ADULT,
      },
    ]);
    vi.mocked(prisma.seasonalMembershipAssignment.findMany).mockResolvedValue([
      {
        memberId: "member-42",
        seasonYear: 2026,
        membershipType: {
          id: "type-club",
          key: "CLUB",
          name: "Club",
          isActive: true,
          isBuiltIn: false,
          bookingBehavior: "MEMBER_RATE",
          subscriptionBehavior: "REQUIRED",
        },
      },
    ] as never);

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0]
      .data as Record<string, unknown>;
    const created = (bookingArgs.guests as { create: Array<Record<string, unknown>> })
      .create;
    // Snapshot-only: the quoted per-guest price split is untouched.
    expect(created[0]).toMatchObject({
      memberId: "member-42",
      isMember: true,
      rateMembershipTypeId: "type-club",
      priceCents: 6000,
    });
    expect(created[1]).toMatchObject({
      isMember: false,
      rateMembershipTypeId: "type-nonmember",
      priceCents: 6000,
    });

    // Restore the suite defaults (clearAllMocks does not reset implementations).
    armMemberFindMany();
    vi.mocked(prisma.seasonalMembershipAssignment.findMany).mockResolvedValue([] as never);
  });

  // #3167 (epic #2797). The hold used to write `guestPriceCents[index] ?? 0`
  // into `BookingGuest.priceCents`. The #3167 census found that fallback
  // unreachable — and unreachable by TAUTOLOGY, the strongest of the three
  // verdicts: the split is taken over `guests.length` and the loop that reads it
  // iterates that same `guests` const fourteen lines later, with nothing in
  // between that mutates it. Its sibling writer on the same pipeline
  // (`buildApprovalGuestCreates`) has never carried a fallback at all.
  //
  // So this pair does not defend against a caller that exists. It pins that the
  // prohibited construct is gone and that the writer still puts the officer's
  // real split on the rows — the control being the half that matters, since a
  // refusal test alone would pass against a writer that had simply broken.
  it("CONTROL: writes the officer's real per-guest split onto the held guests (#3167)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12_001,
        quotes: [],
        guests: [
          { firstName: "Ann", lastName: "One", ageTier: AgeTier.ADULT },
          { firstName: "Bo", lastName: "Two", ageTier: AgeTier.ADULT },
        ],
        linkedGuestMembers: [],
      }) as never
    );

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0]
      .data as Record<string, unknown>;
    const created = (bookingArgs.guests as { create: Array<Record<string, unknown>> })
      .create;
    // The odd cent lands on the first guest and the rows sum to the total
    // exactly — no zero anywhere, and nothing rounded away.
    expect(created.map((guest) => guest.priceCents)).toEqual([6_001, 6_000]);
  });

  it("REFUSAL: throws rather than writing a zero when the split is shorter than the guest list (#3167)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12_000,
        quotes: [],
        guests: [
          { firstName: "Ann", lastName: "One", ageTier: AgeTier.ADULT },
          { firstName: "Bo", lastName: "Two", ageTier: AgeTier.ADULT },
        ],
        linkedGuestMembers: [],
      }) as never
    );
    // One entry for two guests: the shape only a caller defect could produce.
    mocks.shortPriceSplit.value = [12_000];

    await expect(
      holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" })
    ).rejects.toThrow(
      "No priced amount for guest 2 in the booking-request capacity hold (#3167)"
    );

    // And it refused BEFORE the write, so no held booking carries the zero.
    expect(vi.mocked(prisma.booking.create)).not.toHaveBeenCalled();
  });

  it("rejects holding onto a login-capable member (#1255 guard)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
      }) as never
    );
    vi.mocked(prisma.member.findUnique).mockResolvedValue({
      id: "real-member",
      canLogin: true,
      role: "USER",
      archivedAt: null,
    } as never);

    await expect(
      holdBookingRequestSlots({
        requestId: "req-1",
        adminMemberId: "admin-1",
        ownerContactMemberId: "real-member",
      })
    ).rejects.toMatchObject({ status: 422 });
    expect(prisma.booking.create).not.toHaveBeenCalled();
  });

  it("runs the member-night conflict guard with linked guests and no exclusion before creating the hold (issue #1158)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-42" }],
      }) as never
    );

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    expect(mockedAssertNoConflicts).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        actorMemberId: "admin-1",
        actorRole: "ADMIN",
        checkIn: new Date("2026-08-01T00:00:00.000Z"),
        checkOut: new Date("2026-08-03T00:00:00.000Z"),
      }),
      CLUB_FORMAT_TEST,
    );
    const guardArgs = mockedAssertNoConflicts.mock.calls[0][1];
    // A brand-new held booking is created, so nothing is excluded.
    expect(guardArgs).not.toHaveProperty("excludeBookingId");
    expect(guardArgs.guests).toHaveLength(2);
    expect(guardArgs.guests[0]).toMatchObject({
      memberId: "member-42",
      stayStart: new Date("2026-08-01T00:00:00.000Z"),
      stayEnd: new Date("2026-08-03T00:00:00.000Z"),
    });
  });

  it("gives every held guest their canonical night set (#2739)", async () => {
    // A hold is a capacity-holding booking an officer can already place beds on,
    // so a hold whose guests carry no BookingGuestNight rows shows on the board
    // as a booking with nobody on it (INV-CAP-032).
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
      }) as never
    );

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0].data as {
      guests: { create: Array<Record<string, unknown>> };
    };
    const guestCreates = bookingArgs.guests.create;
    expect(guestCreates.length).toBeGreaterThan(0);
    for (const guest of guestCreates) {
      const nights = (guest.nights as { create: Array<{ stayDate: Date; priceCents: number }> })
        .create;
      // Two nights for 1 Aug → 3 Aug; the check-out morning is not one
      // (INV-DATE-003).
      expect(nights.map((night) => night.stayDate)).toEqual([
        new Date("2026-08-01T00:00:00.000Z"),
        new Date("2026-08-02T00:00:00.000Z"),
      ]);
      // Money does not move: the nights sum to the quoted split exactly.
      expect(nights.reduce((sum, night) => sum + night.priceCents, 0)).toBe(
        guest.priceCents,
      );
    }
  });

  it("blocks the hold and creates nothing when a linked member double-books (issue #1158)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        linkedGuestMembers: [{ guestIndex: 0, memberId: "member-42" }],
      }) as never
    );
    mockedAssertNoConflicts.mockRejectedValueOnce(memberNightConflictError());

    await expect(
      holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" })
    ).rejects.toBeInstanceOf(BookingMemberNightConflictError);

    expect(prisma.member.create).not.toHaveBeenCalled();
    expect(prisma.booking.create).not.toHaveBeenCalled();
  });

  it("reuses the existing hold when the held booking is still AWAITING_REVIEW (issue #1254)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        heldBookingId: "held-live",
      }) as never
    );
    serveBooking({ status: "AWAITING_REVIEW" });

    const result = await holdBookingRequestSlots({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    expect(result).toEqual({
      type: "held",
      bookingId: "held-live",
      reused: true,
    });
    // A live hold is reused verbatim — nothing detached, nothing recreated.
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
    expect(prisma.booking.create).not.toHaveBeenCalled();
  });

  it("refuses to reuse a live school hold when its unnamed beds have no reservation rows", async () => {
    vi.stubEnv("PENDING_SCHOOL_ADULTS_ENABLED", "1");
    vi.stubEnv("BLUE_GREEN_OLD_APP_AND_WORKERS_STOPPED", "1");
    try {
      vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(baseRequest({
        type: BookingRequestType.SCHOOL,
        pendingAdultCount: 1,
        heldBookingId: "held-live",
      }) as never);
      serveBooking({
        id: "held-live",
        lodgeId: "lodge-1",
        status: BookingStatus.AWAITING_REVIEW,
        checkIn: new Date("2026-08-01T00:00:00.000Z"),
        checkOut: new Date("2026-08-03T00:00:00.000Z"),
      });
      vi.mocked(prisma.bookingRequestPendingAdultReservationNight.findMany).mockResolvedValue([] as never);

      await expect(holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" }))
        .rejects.toThrow(/unnamed bed reservations changed/);
      expect(prisma.booking.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("detaches a dead heldBookingId and creates a fresh hold when the pointed-to booking is no longer AWAITING_REVIEW (issue #1254)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        heldBookingId: "dead-hold",
      }) as never
    );
    // The pointed-to hold was cancelled (e.g. an admin cancelled it on the
    // bed board), so the pointer is stale — while the fresh hold created in its
    // place is a live row of its own, owned by the contact minted moments
    // earlier. A real database answers per id, and the reconciliation on the
    // fresh hold re-reads ITS owner and lodge, so the double has to tell the
    // two bookings apart rather than serving the dead one for every query.
    serveBooking(async (args) => {
      const { id } = (args as { where: { id: string } }).where;
      return id === "dead-hold"
        ? {
            id: "dead-hold",
            memberId: "owner-1",
            lodgeId: "lodge-1",
            status: BookingStatus.CANCELLED,
          }
        : {
            id,
            memberId: "owner-1",
            lodgeId: "lodge-1",
            status: BookingStatus.AWAITING_REVIEW,
          };
    });

    const result = await holdBookingRequestSlots({
      requestId: "req-1",
      adminMemberId: "admin-1",
    });

    // The dangling pointer is detached...
    expect(prisma.bookingRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "req-1", heldBookingId: "dead-hold" },
        data: { heldBookingId: null, version: { increment: 1 } },
      })
    );
    // ...and a brand-new hold is created rather than reusing the dead row.
    expect(prisma.booking.create).toHaveBeenCalled();
    expect(result).toEqual({
      type: "held",
      bookingId: "held-1",
      reused: false,
    });
  });
});

describe("quote context lodge presentation (ADR-002)", () => {
  function sentQuote(bookingRequestOverrides: Record<string, unknown>) {
    return {
      id: "quote-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest(bookingRequestOverrides),
    };
  }

  it("exposes the lodge name when the request names a lodge at a multi-lodge club", async () => {
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue(
      sentQuote({
        lodgeId: "lodge-2",
        lodge: { name: "Whakapapa Lodge" },
      }) as never
    );
    vi.mocked(prisma.lodge.count).mockResolvedValue(2 as never);

    const context = await getBookingRequestQuoteContext("a".repeat(64));

    expect(context.lodgeName).toBe("Whakapapa Lodge");
  });

  it("suppresses the lodge name for a single-lodge club", async () => {
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue(
      sentQuote({
        lodgeId: "lodge-2",
        lodge: { name: "Whakapapa Lodge" },
      }) as never
    );
    vi.mocked(prisma.lodge.count).mockResolvedValue(1 as never);

    const context = await getBookingRequestQuoteContext("a".repeat(64));

    expect(context.lodgeName).toBeNull();
  });

  it("returns a null lodge name for requests without an explicit lodge", async () => {
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue(
      sentQuote({ lodgeId: null, lodge: null }) as never
    );

    const context = await getBookingRequestQuoteContext("a".repeat(64));

    expect(context.lodgeName).toBeNull();
    expect(vi.mocked(prisma.lodge.count)).not.toHaveBeenCalled();
  });
});

describe("findLinkedGuestMemberNightConflicts (advisory pre-check #1226)", () => {
  function overlappingGuestRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "existing-guest",
      memberId: "member-42",
      firstName: "Linked",
      lastName: "Member",
      stayStart: null,
      stayEnd: null,
      nights: [],
      member: { firstName: "Linked", lastName: "Member" },
      booking: {
        id: "existing-booking",
        memberId: "other-owner",
        status: BookingStatus.CONFIRMED,
        checkIn: new Date("2026-08-01T00:00:00.000Z"),
        checkOut: new Date("2026-08-03T00:00:00.000Z"),
        member: { firstName: "Other", lastName: "Owner" },
        guests: [{ id: "existing-guest", memberId: "member-42" }],
      },
      ...overrides,
    };
  }

  it("reports an overlap for a linked member without throwing (advisory only)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ guests: GUESTS, heldBookingId: null }) as never
    );
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([
      overlappingGuestRow(),
    ] as never);

    // The real findBookingMemberNightConflicts runs here; only the higher-level
    // assertNoBookingMemberNightConflicts assertion is spied elsewhere. The
    // advisory RESOLVES with the overlap rather than throwing — proving it does
    // not block linking the way the approve/hold guard's 409 does.
    const conflicts = await findLinkedGuestMemberNightConflicts({
      today: FIXTURE_CLUB_TODAY,
      requestId: "req-1",
      adminMemberId: "admin-1",
      links: [{ guestIndex: 0, memberId: "member-42" }],
    });

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      memberId: "member-42",
      memberName: "Linked Member",
      bookingId: "existing-booking",
      bookingOwnerName: "Other Owner",
      conflictingNights: ["2026-08-01", "2026-08-02"],
    });
  });

  it("reports no conflict when the linked member is clear", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ guests: GUESTS, heldBookingId: null }) as never
    );
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([] as never);

    const conflicts = await findLinkedGuestMemberNightConflicts({
      today: FIXTURE_CLUB_TODAY,
      requestId: "req-1",
      adminMemberId: "admin-1",
      links: [{ guestIndex: 0, memberId: "member-42" }],
    });

    expect(conflicts).toEqual([]);
  });

  it("excludes the request's own held booking so it never flags itself", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ guests: GUESTS, heldBookingId: "own-hold" }) as never
    );
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([] as never);

    await findLinkedGuestMemberNightConflicts({
      today: FIXTURE_CLUB_TODAY,
      requestId: "req-1",
      adminMemberId: "admin-1",
      links: [{ guestIndex: 0, memberId: "member-42" }],
    });

    // The self-hold carries these same linked members on an AWAITING_REVIEW
    // booking (a conflict-eligible status), so the query MUST exclude it or the
    // advisory would report a false conflict against the request's own hold.
    const call = vi.mocked(prisma.bookingGuest.findMany).mock.calls[0][0] as {
      where: { booking: { id?: unknown } };
    };
    expect(call.where.booking.id).toEqual({ not: "own-hold" });
  });

  it("returns no conflict when there are no links and never queries", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({ guests: GUESTS, heldBookingId: null }) as never
    );

    const conflicts = await findLinkedGuestMemberNightConflicts({
      today: FIXTURE_CLUB_TODAY,
      requestId: "req-1",
      adminMemberId: "admin-1",
      links: [],
    });

    expect(conflicts).toEqual([]);
    expect(prisma.bookingGuest.findMany).not.toHaveBeenCalled();
  });

  it("throws 404 for a missing request (an error the route renders, not a block)", async () => {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(null);

    await expect(
      findLinkedGuestMemberNightConflicts({
        today: FIXTURE_CLUB_TODAY,
        requestId: "missing",
        adminMemberId: "admin-1",
        links: [{ guestIndex: 0, memberId: "member-42" }],
      })
    ).rejects.toMatchObject({ status: 404 });
  });
});

/**
 * MG4-D-b (#2309): a capacity hold that links real members to a stranger's
 * booking.
 *
 * The pipeline was the last write path that could do this silently. These pin
 * the two halves of the decision: the row carries a consent record naming the
 * officer who stood behind it, and the member is actually told.
 */
describe("holdBookingRequestSlots — member-guest consent (MG4-D-b)", () => {
  beforeEach(() => {
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 1,
    } as never);
    vi.mocked(prisma.member.create).mockResolvedValue({ id: "owner-1" } as never);
    vi.mocked(prisma.bookingRequest.update).mockResolvedValue({} as never);
    mockedAssertNoConflicts.mockResolvedValue(undefined);
  });

  function heldWithGuests() {
    vi.mocked(prisma.booking.create).mockResolvedValue({
      id: "held-1",
      guests: [
        { id: "bg-1", memberId: null },
        { id: "bg-2", memberId: "m-sam" },
      ],
    } as never);
  }

  function requestLinking(memberId: string) {
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        // The officer linked the SECOND guest row to a real member account at
        // quote time — the only way this data ever appears.
        linkedGuestMembers: [{ guestIndex: 1, memberId }],
      }) as never,
    );
  }

  it("stamps a linked member CONFIRMED against the holding officer, never PENDING", async () => {
    // MG4-D-b is explicit: the pipeline follows the ADMIN rule. A PENDING row
    // here would hold a bed on a booking nobody has agreed to and would need an
    // answer from somebody who never asked for the enquiry in the first place.
    heldWithGuests();
    requestLinking("m-sam");

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0]
      .data as { guests: { create: Array<Record<string, unknown>> } };
    const rows = bookingArgs.guests.create;
    const linked = rows.find((row) => row.memberId === "m-sam");
    expect(linked).toMatchObject({
      consentStatus: "CONFIRMED",
      consentRequestedAt: null,
      consentRespondedByMemberId: "admin-1",
      consentExpiresAt: null,
    });
    // The unlinked guest is a free-text name with no member behind it, so it
    // carries no consent record at all — unchanged from before MG4.
    const unlinked = rows.find((row) => !row.memberId);
    expect(unlinked).not.toHaveProperty("consentStatus");
    // Neither planning field is ever a database column.
    expect(linked).not.toHaveProperty("memberGuestConsent");
    expect(linked).not.toHaveProperty("crossFamilyMemberGuest");
  });

  it("computes the boundary against the HELD BOOKING'S OWNER, not the acting officer", async () => {
    // The owner is the non-login contact created moments earlier. Computing it
    // against the officer instead would classify by the officer's household,
    // which has nothing to do with this booking.
    heldWithGuests();
    requestLinking("m-sam");

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    expect(vi.mocked(prisma.familyGroupMember.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({ where: { memberId: "owner-1" } }),
    );
  });

  it("writes no consent record while the club has the module off", async () => {
    // MG1's promise: a club that never opted in sees no change whatsoever. The
    // linked member still lands on the booking exactly as they always did.
    mockedModuleEnabled.mockResolvedValue(false);
    heldWithGuests();
    requestLinking("m-sam");

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0]
      .data as { guests: { create: Array<Record<string, unknown>> } };
    for (const row of bookingArgs.guests.create) {
      expect(row).not.toHaveProperty("consentStatus");
    }
  });

  it("owes nobody anything when no guest row names a member", async () => {
    // The overwhelming majority of booking requests. Nothing is planned, so the
    // dispatcher is never even imported.
    vi.mocked(prisma.booking.create).mockResolvedValue({
      id: "held-1",
      guests: [{ id: "bg-1", memberId: null }],
    } as never);
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
      }) as never,
    );

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0]
      .data as { guests: { create: Array<Record<string, unknown>> } };
    for (const row of bookingArgs.guests.create) {
      expect(row).not.toHaveProperty("consentStatus");
    }
  });
});

/**
 * MG4 (#2309): the hold's notifications, in BOTH directions.
 *
 * The column matrix above proves a consent record is written. These prove the
 * two things a column cannot: that the member is actually told they are on the
 * booking, and — the half the first cut was missing entirely — that they are
 * told again when the hold that put them there is released.
 */
describe("holdBookingRequestSlots — who gets told (MG4-D-b)", () => {
  beforeEach(() => {
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 1,
    } as never);
    vi.mocked(prisma.member.create).mockResolvedValue({ id: "owner-1" } as never);
    vi.mocked(prisma.bookingRequest.update).mockResolvedValue({} as never);
    mockedAssertNoConflicts.mockResolvedValue(undefined);
    vi.mocked(prisma.booking.create).mockResolvedValue({
      id: "held-1",
      guests: [
        { id: "bg-1", memberId: null },
        { id: "bg-2", memberId: "m-sam" },
      ],
    } as never);
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        linkedGuestMembers: [{ guestIndex: 1, memberId: "m-sam" }],
      }) as never,
    );
  });

  it("tells the linked member the club has put them on a booking", async () => {
    // Without this dispatch the whole of MG4-D-b is a database change nobody
    // outside the club can see: a member holds a person-night on a stranger's
    // stay and is never told.
    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    expect(mocks.sendMemberGuestAddNotifications).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "held-1",
        // The actor decides which of the added notice's three sentences they
        // read: "created from X's booking request", not the notify-only one.
        actor: { kind: "BOOKING_REQUEST", adminMemberId: "admin-1" },
      }),
    );
    const [call] = mocks.sendMemberGuestAddNotifications.mock.calls;
    expect(call[0].rows).toEqual([
      expect.objectContaining({
        bookingGuestId: "bg-2",
        targetMemberId: "m-sam",
        notification: "ADDED_NOTICE",
      }),
    ]);
  });

  // ALP-1099. Mutation: move the notice above `logAudit`, or load the notifier
  // outside the notice's `try`, and one of these goes red.
  it("answers for the saved hold, audited, when the notifier cannot be loaded", async () => {
    mocks.notifierLoads.mockImplementationOnce(() => {
      throw new Error("module could not be loaded");
    });

    await expect(
      holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" }),
    ).resolves.toMatchObject({ bookingId: "held-1" });

    expect(mocks.mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "booking_request.capacity_held" }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      { err: expect.any(Error), bookingId: "held-1", bookingRequestId: "req-1" },
      "Failed to dispatch member-guest add notifications for a held booking",
    );
  });

  it("audits the hold before it tells anybody", async () => {
    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    const audited = mocks.mockLogAudit.mock.calls.findIndex(
      ([entry]) => entry.action === "booking_request.capacity_held",
    );
    expect(mocks.mockLogAudit.mock.invocationCallOrder[audited]).toBeLessThan(
      mocks.sendMemberGuestAddNotifications.mock.invocationCallOrder[0],
    );
  });

  it("does NOT tell them a second time when a stale hold is replaced", async () => {
    // A dead hold over the same request is detached and a fresh one created —
    // same nights, same lodge, same guest list, because all three come from the
    // BookingRequest row. The member was already told; a second "the club has
    // put you on a lodge booking" for one request reads as a duplicate booking.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        heldBookingId: "held-old",
        linkedGuestMembers: [{ guestIndex: 1, memberId: "m-sam" }],
      }) as never,
    );
    // The old hold is no longer live, so it is detached rather than reused.
    // Per id, as a real database answers: the old hold is dead, the fresh one
    // created in its place is live and owned by the contact minted moments
    // earlier — which is the owner the reconciliation on the fresh hold locks
    // and re-reads.
    serveBooking(async (args) => {
      const { id } = (args as { where: { id: string } }).where;
      return id === "held-old"
        ? {
            id: "held-old",
            memberId: "owner-1",
            lodgeId: "lodge-1",
            status: BookingStatus.CANCELLED,
          }
        : {
            id,
            memberId: "owner-1",
            lodgeId: "lodge-1",
            status: BookingStatus.AWAITING_REVIEW,
          };
    });
    // ...and it had already told this member.
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([
      { memberId: "m-sam" },
    ] as never);

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    // The fresh rows still carry their consent columns — only the MAIL is
    // suppressed, so the booking's record of who stood behind the add is intact.
    const bookingArgs = vi.mocked(prisma.booking.create).mock.calls[0][0]
      .data as { guests: { create: Array<Record<string, unknown>> } };
    expect(
      bookingArgs.guests.create.find((row) => row.memberId === "m-sam"),
    ).toMatchObject({ consentStatus: "CONFIRMED" });
    expect(mocks.sendMemberGuestAddNotifications).not.toHaveBeenCalled();
  });

  it("still tells a member the stale hold had NOT told", async () => {
    // The suppression is per member, not per hold: somebody linked for the
    // first time on the fresh hold is owed the notice even though a previous
    // hold existed.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        type: BookingRequestType.GENERAL,
        priceCents: 12000,
        quotes: [],
        heldBookingId: "held-old",
        linkedGuestMembers: [{ guestIndex: 1, memberId: "m-sam" }],
      }) as never,
    );
    // Per id, as a real database answers: the old hold is dead, the fresh one
    // created in its place is live and owned by the contact minted moments
    // earlier — which is the owner the reconciliation on the fresh hold locks
    // and re-reads.
    serveBooking(async (args) => {
      const { id } = (args as { where: { id: string } }).where;
      return id === "held-old"
        ? {
            id: "held-old",
            memberId: "owner-1",
            lodgeId: "lodge-1",
            status: BookingStatus.CANCELLED,
          }
        : {
            id,
            memberId: "owner-1",
            lodgeId: "lodge-1",
            status: BookingStatus.AWAITING_REVIEW,
          };
    });
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([
      { memberId: "m-someone-else" },
    ] as never);

    await holdBookingRequestSlots({ requestId: "req-1", adminMemberId: "admin-1" });

    expect(mocks.sendMemberGuestAddNotifications).toHaveBeenCalled();
  });
});

describe("respondToBookingRequestQuote CANCEL — retracting the hold's notice (MG4 #2309)", () => {
  function sentQuoteWithHold() {
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest({ heldBookingId: "held-1" }),
    } as never);
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 1,
    } as never);
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      baseRequest({
        status: BookingRequestStatus.QUOTE_SENT,
        heldBookingId: "held-1",
        heldBooking: { id: "held-1", lodgeId: "quote-lodge" },
        acceptedQuoteId: null,
      }) as never,
    );
  }

  it("tells the member guests the hold had told, once the hold is gone", async () => {
    // THE GAP THIS CLOSES. The hold emails "the club has put you on a lodge
    // booking"; the requester then cancels the quote and the hold is cancelled
    // and detached — and until now, in complete silence. The member was left
    // holding an email that had stopped being true about a booking that no
    // longer existed, and a person-night they did not know they had back.
    sentQuoteWithHold();
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([
      { memberId: "m-sam" },
      // De-duplicated, and free-text rows are excluded by the query itself.
      { memberId: "m-sam" },
    ] as never);

    await respondToBookingRequestQuote({ token: "c".repeat(64), action: "CANCEL" });

    expect(mockedAcquireLodgeCapacityLock).toHaveBeenCalledWith(prisma, "quote-lodge");
    expect(prisma.$executeRaw).toHaveBeenCalledBefore(mockedAcquireLodgeCapacityLock);
    expect(mockedAcquireLodgeCapacityLock).toHaveBeenCalledBefore(vi.mocked(prisma.bookingRequest.updateMany));
    expect(mocks.sendMemberGuestWithdrawnNotifications).toHaveBeenCalledWith({
      bookingId: "held-1",
      targetMemberIds: ["m-sam"],
      // Names nobody: the booking's owner is a non-login contact the reader has
      // never dealt with, so naming them would introduce a stranger.
      context: "BOOKING_REQUEST_REPLACED",
    });
  });

  // ALP-1099. Mutation: move the notice above `logAudit`, or load the notifier
  // outside the notice's `try`, and one of these goes red.
  it("answers for the saved cancellation, audited, when the notifier cannot be loaded", async () => {
    sentQuoteWithHold();
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([
      { memberId: "m-sam" },
    ] as never);
    mocks.notifierLoads.mockImplementationOnce(() => {
      throw new Error("module could not be loaded");
    });

    await expect(
      respondToBookingRequestQuote({ token: "c".repeat(64), action: "CANCEL" }),
    ).resolves.toMatchObject({ outcome: "cancelled" });

    expect(mocks.mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "booking_request.quote_cancelled" }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      {
        err: expect.any(Error),
        bookingId: "held-1",
        bookingRequestId: "req-1",
        quoteId: "quote-1",
      },
      "Failed to dispatch member-guest withdrawal notifications for a released hold",
    );
  });

  it("audits the cancellation before it tells anybody", async () => {
    sentQuoteWithHold();
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([
      { memberId: "m-sam" },
    ] as never);

    await respondToBookingRequestQuote({ token: "c".repeat(64), action: "CANCEL" });

    const audited = mocks.mockLogAudit.mock.calls.findIndex(
      ([entry]) => entry.action === "booking_request.quote_cancelled",
    );
    expect(mocks.mockLogAudit.mock.invocationCallOrder[audited]).toBeLessThan(
      mocks.sendMemberGuestWithdrawnNotifications.mock.invocationCallOrder[0],
    );
  });

  it("reads the population BEFORE the hold is cancelled", async () => {
    // Ordering matters and is not incidental: read after, and a cancel path
    // that ever starts clearing guest rows would silently begin telling nobody.
    sentQuoteWithHold();
    const order: string[] = [];
    vi.mocked(prisma.bookingGuest.findMany).mockImplementation((async () => {
      order.push("read");
      return [{ memberId: "m-sam" }];
    }) as never);
    vi.mocked(prisma.booking.update).mockImplementation((async () => {
      order.push("cancel");
      return {};
    }) as never);

    await respondToBookingRequestQuote({ token: "c".repeat(64), action: "CANCEL" });

    expect(order).toEqual(["read", "cancel"]);
  });

  it("tells nobody when the request held nothing", async () => {
    // A quote cancelled before any hold was taken. No booking, nobody told.
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.SENT,
      createdByMemberId: "admin-1",
      responseTokenExpiresAt: new Date(Date.now() + 60_000),
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      bookingRequest: baseRequest({ heldBookingId: null }),
    } as never);
    vi.mocked(prisma.bookingRequest.updateMany).mockResolvedValue({
      count: 1,
    } as never);

    await respondToBookingRequestQuote({ token: "c".repeat(64), action: "CANCEL" });

    expect(mocks.sendMemberGuestWithdrawnNotifications).not.toHaveBeenCalled();
  });

  it("tells nobody when the hold's guests were all free-text names", async () => {
    // The ordinary booking request. A row with no consent record was never the
    // subject of any message, so releasing it owes no email.
    sentQuoteWithHold();
    vi.mocked(prisma.bookingGuest.findMany).mockResolvedValue([] as never);

    await respondToBookingRequestQuote({ token: "c".repeat(64), action: "CANCEL" });

    expect(mocks.sendMemberGuestWithdrawnNotifications).not.toHaveBeenCalled();
  });
});

/**
 * #2936 — A CORRECTION LANDING WHILE A QUOTE WRITER IS IN FLIGHT.
 *
 * These are interleaving tests, not call-shape assertions. Each one runs the
 * real writer against a small store and commits a correction at the moment the
 * writer is between its read and its write, then asserts what the writer did
 * with the corrected row.
 *
 * The one mistake they all catch is the same mistake. A DECLINE sets a TERMINAL
 * status, so every one of these writers fenced on "not declined, not cancelled"
 * and was complete. A CORRECTION sets a LIVE one — `VERIFIED`, which is
 * quoteable, acceptable and correctable — so that fence sees nothing at all.
 */
describe("#2936: a correction landing mid-flight", () => {
  /** The request and quote as they stand, mutated by `commitCorrection`. */
  let row: {
    request: ReturnType<typeof baseRequest>;
    quote: { id: string; status: BookingRequestQuoteStatus };
  };

  /**
   * What `correctBookingRequest`'s claim transaction does, in one step: bump
   * the version, re-open the request to VERIFIED, retire every DRAFT/SENT
   * quote, and store the corrected envelope.
   */
  function commitCorrection() {
    row.request = baseRequest({
      status: BookingRequestStatus.VERIFIED,
      version: (row.request.version as number) + 1,
      checkIn: new Date("2026-09-01T00:00:00.000Z"),
      checkOut: new Date("2026-09-03T00:00:00.000Z"),
      priceCents: null,
      heldBookingId: row.request.heldBookingId,
    });
    row.quote = { ...row.quote, status: BookingRequestQuoteStatus.SUPERSEDED };
  }

  /** Does this `where` still describe the row? The fences under test. */
  function requestMatches(where: Record<string, unknown>) {
    const request = row.request as Record<string, unknown>;
    if (where.version != null && where.version !== request.version) return false;
    const status = where.status as
      | { in?: string[]; notIn?: string[] }
      | undefined;
    if (status?.in && !status.in.includes(request.status as string)) return false;
    if (status?.notIn && status.notIn.includes(request.status as string)) {
      return false;
    }
    return true;
  }

  beforeEach(() => {
    row = {
      request: baseRequest(),
      quote: { id: "quote-1", status: BookingRequestQuoteStatus.DRAFT },
    };
    vi.mocked(prisma.bookingRequest.updateMany).mockImplementation((async (
      args: { where: Record<string, unknown> },
    ) => (requestMatches(args.where) ? { count: 1 } : { count: 0 })) as never);
    vi.mocked(prisma.bookingRequestQuote.updateMany).mockImplementation((async (
      args: { where: { status?: { in?: string[] } } },
    ) => {
      const allowed = args.where.status?.in;
      if (allowed && !allowed.includes(row.quote.status)) return { count: 0 };
      return { count: 1 };
    }) as never);
  });

  it("a quote SAVE refuses rather than restoring the retired price over a correction", async () => {
    // The interleaving: the save read the request, then the officer's
    // correction committed, then the save wrote. A plain update would have put
    // the retired price, the retired option totals and the STALE positional
    // member links back on the corrected row — and those links are what decide
    // who is billed at member rates.
    vi.mocked(prisma.bookingRequest.findUnique).mockResolvedValue(
      row.request as never,
    );
    armMemberFindMany(async () => [{ id: "member-1" }]);
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.$transaction).mockImplementation((async (
      callback: never,
    ) => {
      commitCorrection();
      return (callback as (tx: typeof prisma) => Promise<unknown>)(prisma);
    }) as never);

    await expect(
      createBookingRequestQuote({
        requestId: "req-1",
        adminMemberId: "admin-1",
        quote: {
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          linkedGuestMembers: [{ guestIndex: 0, memberId: "member-1" }],
          options: [{ id: "STANDARD", totalCents: 12345 }],
        },
      }),
    ).rejects.toThrow(/changed while the quote was being saved/i);

    // And it stopped BEFORE the quote rows: no quote was created, so the
    // corrected request is exactly as the correction left it.
    expect(prisma.bookingRequestQuote.create).not.toHaveBeenCalled();
  });

  it("a quote SEND refuses rather than resurrecting the quote the correction retired", async () => {
    // The interleaving: the send placed its hold, then the correction committed
    // — superseding this quote and dropping the request to VERIFIED — and then
    // the send reached its transaction. `VERIFIED` is in `quoteableStatuses`,
    // so the REQUEST claim passes; only the claim on the quote row catches it.
    // Without that, the requester would hold a live SENT quote with a fresh
    // response token, priced on the party BEFORE the correction, against the
    // dates AFTER it, with no beds held — the correction releases the hold
    // after this.
    row.request = baseRequest({ heldBookingId: "held-1" });
    vi.mocked(prisma.bookingRequestQuote.findFirst).mockResolvedValue({
      id: "quote-1",
      bookingRequestId: "req-1",
      version: 1,
      status: BookingRequestQuoteStatus.DRAFT,
      options: [
        {
          id: "STANDARD",
          label: "Quote",
          cateringOption: null,
          totalCents: 1000,
          pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
          guestBreakdown: [],
        },
      ],
      message: null,
      createdByMemberId: "admin-1",
      bookingRequest: row.request,
    } as never);
    vi.mocked(prisma.bookingRequest.findUnique).mockImplementation((async () => ({
      ...row.request,
      quotes: [],
    })) as never);
    serveBooking({ status: "AWAITING_REVIEW" });
    vi.mocked(prisma.$transaction).mockImplementation((async (
      callback: never,
    ) => {
      commitCorrection();
      return (callback as (tx: typeof prisma) => Promise<unknown>)(prisma);
    }) as never);

    await expect(
      sendBookingRequestQuote({ requestId: "req-1", adminMemberId: "admin-1" }),
    ).rejects.toThrow(/withdrawn while it was being sent/i);

    // The email is dispatched outside the transaction, so a refused claim means
    // the requester is never handed a link to a retired quote.
    expect(mockSendQuoteEmail).not.toHaveBeenCalled();
    // And the request-status claim ALONE would have let this through, which is
    // exactly why the quote row had to be claimed too.
    expect(
      requestMatches({ status: { in: [BookingRequestStatus.VERIFIED] } }),
    ).toBe(true);
  });

  it("an ACCEPT refuses rather than converting the corrected request at the retired price", async () => {
    // The interleaving with money and the provider at the end of it: the
    // requester's accept loaded the quote as SENT, the correction committed,
    // and the accept then re-armed. The re-arm's own guard is "not declined,
    // not cancelled" and the correction leaves VERIFIED, so it passed — writing
    // the RETIRED option's price and snapshot onto the CORRECTED envelope and
    // converting it. That conversion resolves the corrected school to an
    // organisation and queues that organisation's invoice.
    const token = "c".repeat(64);
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockImplementation((async (
      args: { where: { id?: string; responseTokenHash?: string } },
    ) => {
      // The re-read INSIDE the re-arm transaction, under the global key.
      if (args.where.id) return { status: row.quote.status };
      // The requester's token load, which happened before the correction.
      return {
        id: "quote-1",
        bookingRequestId: "req-1",
        version: 1,
        status: BookingRequestQuoteStatus.SENT,
        createdByMemberId: "admin-1",
        responseTokenExpiresAt: new Date(Date.now() + 60_000),
        options: [
          {
            id: "STANDARD",
            label: "Quote",
            cateringOption: null,
            totalCents: 2500,
            pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
            guestBreakdown: [],
          },
        ],
        bookingRequest: baseRequest(),
      };
    }) as never);
    row.quote = { id: "quote-1", status: BookingRequestQuoteStatus.SENT };
    vi.mocked(prisma.$transaction).mockImplementation((async (
      callback: never,
    ) => {
      // The correction held the global key and has committed; this transaction
      // takes it next.
      commitCorrection();
      return (callback as (tx: typeof prisma) => Promise<unknown>)(prisma);
    }) as never);

    await expect(
      respondToBookingRequestQuote({
        token,
        action: "ACCEPT",
        optionId: "STANDARD",
      }),
    ).rejects.toThrow(/changed this request and withdrew it/i);

    // Nothing was converted, so no booking, no payment link and no Xero
    // invoice were minted off a price nobody is offering any more.
    expect(mockApproveBookingRequest).not.toHaveBeenCalled();
    expect(prisma.bookingRequest.updateMany).not.toHaveBeenCalled();
  });

  it("still lets a double-accept re-arm, so #1232's replay keeps its one booking", async () => {
    // The guard is "not retired", not "still SENT", and the difference matters:
    // the second of two in-flight accepts finds the quote already ACCEPTED and
    // must STILL re-arm, so approve's idempotency replay returns the booking the
    // first one made rather than 409ing the requester.
    const token = "d".repeat(64);
    row.quote = { id: "quote-1", status: BookingRequestQuoteStatus.ACCEPTED };
    vi.mocked(prisma.bookingRequestQuote.findUnique).mockImplementation((async (
      args: { where: { id?: string } },
    ) => {
      if (args.where.id) return { status: row.quote.status };
      return {
        id: "quote-1",
        bookingRequestId: "req-1",
        version: 1,
        status: BookingRequestQuoteStatus.ACCEPTED,
        createdByMemberId: "admin-1",
        responseTokenExpiresAt: new Date(Date.now() + 60_000),
        options: [
          {
            id: "STANDARD",
            label: "Quote",
            cateringOption: null,
            totalCents: 2500,
            pricingMode: BookingRequestPricingMode.OVERALL_TOTAL,
            guestBreakdown: [],
          },
        ],
        bookingRequest: baseRequest({
          status: BookingRequestStatus.ACCEPTED,
          acceptedQuoteId: "quote-1",
          acceptedQuoteOptionId: "STANDARD",
          acceptedPriceCents: 2500,
        }),
      };
    }) as never);
    const result = await respondToBookingRequestQuote({
      token,
      action: "ACCEPT",
      optionId: "STANDARD",
    });

    expect(result).toMatchObject({ outcome: "accepted", priceCents: 2500 });
    expect(mockApproveBookingRequest).not.toHaveBeenCalled();
  });
});
