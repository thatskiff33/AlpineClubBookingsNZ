import { beforeEach, describe, expect, it, vi } from "vitest";
import { bookingGuestDietarySeeding } from "@/lib/member-dietary-booking-writes";

/** The shipped default: the memberGuests module off, consent required. */
const MEMBER_GUEST_POLICY = {
  wideningEnabled: false,
  approvalRequired: true,
  pendingHoldExpiryDays: 0,
} as const;

// The approval hooks compose the real capacity engine, the real canonical
// booking services and the real hosting reconciler. Each is mocked here so the
// tests assert the CONTRACT this module owes them — which arguments it passes,
// and what it does with each answer — rather than re-testing their internals.
const checkCapacityForGuestRanges = vi.fn();
vi.mock("@/lib/capacity", () => ({
  checkCapacityForGuestRanges: (...args: unknown[]) =>
    checkCapacityForGuestRanges(...args),
  acquireLodgeCapacityLock: vi.fn(async () => undefined),
}));

const createConfirmedBooking = vi.fn();
vi.mock("@/lib/booking-create", () => ({
  createConfirmedBooking: (...args: unknown[]) => createConfirmedBooking(...args),
}));

const modifyBookingBatch = vi.fn();
vi.mock("@/lib/booking-batch-modification-service", () => ({
  modifyBookingBatch: (...args: unknown[]) => modifyBookingBatch(...args),
}));

const recordAdultMemberHostingReviewDecision = vi.fn();
vi.mock("@/lib/adult-member-hosting-review", () => ({
  recordAdultMemberHostingReviewDecision: (...args: unknown[]) =>
    recordAdultMemberHostingReviewDecision(...args),
}));
// #3128 split `evaluateProposedAdultMemberHosting` into its own module. It is
// mocked separately rather than dropped: the stub is what keeps the create-path
// evaluation out of this suite's fake transaction, and a mock on the old module
// would silently stop intercepting.
vi.mock("@/lib/adult-member-hosting-proposed", () => ({
  evaluateProposedAdultMemberHosting: vi.fn(async () => null),
}));

// #2576 §7's third automatic resolution: "the incident should resolve automatically
// if ... a valid policy exception is approved". Mocked at the module boundary like
// every other collaborator here, because the real helper reads
// `tx.hostingCoverageIncident` and this suite's fake transaction carries only the
// delegates the approval itself needs — which is exactly how it caught the change.
const resolveHostingCoverageIncidents = vi.fn(async (...args: unknown[]) => {
  void args;
  return 1;
});
vi.mock("@/lib/adult-member-hosting-coverage-incidents", () => ({
  resolveHostingCoverageIncidents: (...args: unknown[]) =>
    resolveHostingCoverageIncidents(...args),
}));

const getNonMemberHoldPolicy = vi.fn();
vi.mock("@/lib/cancellation", () => ({
  getNonMemberHoldPolicy: (...args: unknown[]) => getNonMemberHoldPolicy(...args),
}));

// The new-booking executor now runs the member-guest authorisation pipeline
// (#2526 review), so each of its three steps is mocked to assert WHICH arguments
// it hands them and how it uses the answers.
const resolveLinkedBookingMembersWithBoundary = vi.fn(async () => ({
  members: new Map(),
  boundary: { scopeByMemberId: new Map(), beyondFamilyMemberIds: [] },
}));
const assertLinkedBookingMembersCanBeBooked = vi.fn(async () => undefined);
const normalizeBookingGuestInputs = vi.fn(
  (guests: Array<Record<string, unknown>>) => guests,
);
vi.mock("@/lib/booking-guests", () => ({
  resolveLinkedBookingMembersWithBoundary: (...args: unknown[]) =>
    resolveLinkedBookingMembersWithBoundary(...(args as [])),
  assertLinkedBookingMembersCanBeBooked: (...args: unknown[]) =>
    assertLinkedBookingMembersCanBeBooked(...(args as [])),
  normalizeBookingGuestInputs: (...args: unknown[]) =>
    normalizeBookingGuestInputs(...(args as [Array<Record<string, unknown>>])),
}));

const planMemberGuestConsentWrites = vi.fn(
  (params: { guests: Array<Record<string, unknown>> }) => ({
    guests: params.guests,
    entriesByMemberId: new Map<string, { targetMemberId: string }>(),
  }),
);
const loadMemberGuestAddPolicy = vi.fn(async () => MEMBER_GUEST_POLICY);
vi.mock("@/lib/member-guest-add-policy", () => ({
  planMemberGuestConsentWrites: (...args: unknown[]) =>
    planMemberGuestConsentWrites(
      ...(args as [{ guests: Array<Record<string, unknown>> }]),
    ),
  loadMemberGuestAddPolicy: () => loadMemberGuestAddPolicy(),
  matchMemberGuestNotificationRows: vi.fn(() => []),
}));

const sendBookingPolicyExceptionApprovedEmail = vi.fn(async () => undefined);
vi.mock("@/lib/email", () => ({
  sendBookingPolicyExceptionApprovedEmail: (...args: unknown[]) =>
    sendBookingPolicyExceptionApprovedEmail(...(args as [])),
}));

// #4069: the cash-cover reader is the email's one source of what is owed. It is
// mocked here so this suite pins what the hook DOES with its answer; the answer
// itself is `booking-cash-evidence.test.ts` and its realdb twin.
type CashCover = import("@/lib/booking-cash-evidence").BookingCashCover | null;
const readBookingCashCover = vi.fn(async (tx: unknown, bookingId: string): Promise<CashCover> => {
  void tx;
  void bookingId;
  return null;
});
vi.mock("@/lib/booking-cash-evidence", () => ({
  readBookingCashCover: (tx: unknown, bookingId: string) => readBookingCashCover(tx, bookingId),
}));

// `prisma.booking` is the root client; `snapshotTx` is the client the read-only
// snapshot hands its callback. They are separate doubles so a read that slips
// outside the snapshot is visible.
const bookingFindUnique = vi.fn();
const snapshotBookingFindUnique = vi.fn();
const snapshotStatements: string[] = [];
const snapshotTx = {
  $executeRaw: async (strings: TemplateStringsArray) => {
    snapshotStatements.push(strings.join("?"));
    return 0;
  },
  booking: { findUnique: (...a: unknown[]) => snapshotBookingFindUnique(...a) },
};
const snapshotTransaction = vi.fn(async (run: (tx: typeof snapshotTx) => Promise<unknown>, options?: unknown) => {
  void options;
  return run(snapshotTx);
});
vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findUnique: (...a: unknown[]) => bookingFindUnique(...a) },
    $transaction: (run: (tx: typeof snapshotTx) => Promise<unknown>, options?: unknown) =>
      snapshotTransaction(run, options),
  },
}));

import {
  buildPolicyExceptionApprovalHooks,
  buildOverrideReason,
  proposalGuestToCreateInput,
  reauthorizeBookingOfficerFromDb,
  resolveNewBookingExecutionParams,
  PolicyExceptionDependantIdentityUnresolvedError,
  PolicyExceptionExecutionCapacityError,
  PolicyExceptionUnverifiedExecutionError,
} from "@/lib/booking-exception-approval";
import logger from "@/lib/logger";
import { matchMemberGuestNotificationRows } from "@/lib/member-guest-add-policy";
import { formatPolicyExceptionRequestAge } from "@/lib/booking-exception-request-shared";
import {
  computeProposalHash,
  type ModificationProposalSnapshot,
  type NewBookingProposalSnapshot,
} from "@/lib/booking-exception-requests";
import { buildModificationProposalParties } from "@/lib/booking-exception-request-service";
import type { ConfirmedOverride } from "@/lib/booking-exception-execution";
import { requireCalendarDate } from "@/lib/club-time";
import type { BatchModificationPreTransaction } from "@/lib/booking-batch-modification-service";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { OwnDependantIdentityRefusedError } from "@/lib/booking-dependant-identity";
import { MissingNightlyRateError, missingNightlyRateOfficerMessage } from "@/lib/policies/missing-nightly-rate";

// #3123 (`INV-LOCK-004`) — the CLUB's day, resolved by the caller BEFORE it opens
// its transaction and threaded in. Pinned to the frozen clock's club day, so
// these fixtures answer exactly as they did while the guard read the club's zone
// for itself.
const FIXTURE_CLUB_DAY = requireCalendarDate("2026-07-01");

// #3232 (`INV-LOCK-004`) — and the batch modification's own pre-transaction work,
// threaded in for the same reason and from the same position. `not-applicable` is
// what a club with the Xero module off, or no retroactive check-in, really
// resolves to, which is every fixture here: none of them is about the lock-date
// guard, and a fixture that pretended otherwise would be asserting Xero state
// these tests never set up.
const FIXTURE_PRE_TRANSACTION = {
  memberGuestPolicy: {
    enabled: false,
    requiresConsent: false,
  },
  subscriptionLockoutMode: "off",
  xeroLockDates: { kind: "not-applicable" },
  guestDietarySeeding: { seedFromProfile: false },
} as unknown as BatchModificationPreTransaction;

const LODGE = "lodge-a";
const OFFICER = "officer-1";

const LIVE_GUEST = {
  id: "g-1",
  firstName: "Ada",
  lastName: "Lovelace",
  ageTier: "ADULT",
  isMember: true,
  memberId: "m-1",
  stayStart: new Date("2026-07-01T00:00:00.000Z"),
  stayEnd: new Date("2026-07-03T00:00:00.000Z"),
  // The stored explicit night set (#713). The replay reads it, so a fixture
  // without it would prove nothing about a sparse stay either way.
  nights: [
    { stayDate: new Date("2026-07-01T00:00:00.000Z") },
    { stayDate: new Date("2026-07-02T00:00:00.000Z") },
  ],
};

const DELTA = {
  addGuests: [
    {
      firstName: "Grace",
      lastName: "Hopper",
      ageTier: "ADULT",
      isMember: false,
      // A sparse explicit stay must survive the frozen-delta replay. Dropping
      // this widens the guest back to the whole booking envelope.
      nights: ["2026-07-02"],
    },
  ],
};

/** The MODIFICATION snapshot the member's request would have frozen. */
function frozenModificationSnapshot(): ModificationProposalSnapshot {
  const { base, proposed } = buildModificationProposalParties({
    bookingCheckIn: new Date("2026-07-01T00:00:00.000Z"),
    bookingCheckOut: new Date("2026-07-03T00:00:00.000Z"),
    liveGuests: [LIVE_GUEST],
    delta: DELTA,
  });
  return {
    kind: "MODIFICATION",
    lodgeId: LODGE,
    bookingId: "bk-1",
    base,
    proposed,
  };
}

const NEW_BOOKING_SNAPSHOT: NewBookingProposalSnapshot = {
  kind: "NEW_BOOKING",
  lodgeId: LODGE,
  proposed: {
    checkIn: "2026-07-01",
    checkOut: "2026-07-03",
    guests: [
      {
        firstName: "Ada",
        lastName: "Lovelace",
        ageTier: "ADULT",
        isMember: true,
        memberId: "m-1",
        nights: ["2026-07-01", "2026-07-02"],
      },
    ],
  },
};

function makeTx(over: Record<string, unknown> = {}) {
  return {
    member: {
      findUnique: vi.fn(async () => null),
      // #2721: the requester's OWN recorded dependants, re-read at execution.
      // NONE is the neutral default — no collision is possible, so every case
      // written before this guard existed is judged exactly as it was.
      findMany: vi.fn(
        async (): Promise<
          Array<{ id: string; firstName: string; lastName: string }>
        > => [],
      ),
    },
    booking: {
      findUnique: vi.fn(async () => ({
        checkIn: new Date("2026-07-01T00:00:00.000Z"),
        checkOut: new Date("2026-07-03T00:00:00.000Z"),
        guests: [LIVE_GUEST],
      })),
    },
    bookingChangeRequest: {
      findUnique: vi.fn(async () => ({
        requestedChanges: { source: "POLICY_EXCEPTION", delta: DELTA },
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    newBookingPolicyExceptionRequest: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    ...over,
  } as never;
}

/**
 * A `makeTx()` handle whose model stubs are readable as mocks. `makeTx` returns
 * `never` so the module under test accepts it as a Prisma transaction client;
 * this narrows it back for assertions on what the executor wrote.
 */
function txMocks(tx: unknown) {
  return tx as {
    bookingChangeRequest: { updateMany: { mock: { calls: never[][] } } };
    newBookingPolicyExceptionRequest: {
      updateMany: { mock: { calls: Array<[{ data: Record<string, unknown> }]> };
      };
    };
  };
}

function loadedRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    status: "REQUESTED" as const,
    kind: "POLICY_EXCEPTION" as const,
    version: 1,
    bookingId: "bk-1",
    requestedByMemberId: "m-1",
    proposalHash: "hash",
    frozenEvidence: {},
    aggregateCapacityMode: "HOLD" as const,
    ...overrides,
  } as never;
}

const NO_OVERRIDE: ConfirmedOverride = { overridable: [], clearedReviewed: [] };
const MIN_STAY_OVERRIDE: ConfirmedOverride = {
  overridable: [{ reasonCode: "MINIMUM_STAY", policyId: "pol-1" }],
  clearedReviewed: [],
};
const HOSTING_OVERRIDE: ConfirmedOverride = {
  overridable: [
    { reasonCode: "ADULT_MEMBER_HOSTING_REQUIRED", policyId: "host-1" },
  ],
  clearedReviewed: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  checkCapacityForGuestRanges.mockResolvedValue({
    available: true,
    minAvailable: 5,
    nightDetails: [],
  });
  modifyBookingBatch.mockResolvedValue({ deferredPostCommit: vi.fn() });
  createConfirmedBooking.mockResolvedValue({
    type: "created",
    // The guest rows the create service wrote, which the post-commit consent /
    // family-add dispatch matches its plan against.
    booking: { id: "bk-new", guests: [{ id: "bg-1", memberId: "m-1" }] },
    bumpedBookingIds: [],
    isZeroDollarConfirmed: false,
    deferredPostCommit: vi.fn(),
  });
  // #2526: the member-guest authorisation pipeline's defaults — nothing beyond
  // the requester's family, so the ordinary path is unaffected.
  resolveLinkedBookingMembersWithBoundary.mockResolvedValue({
    members: new Map(),
    boundary: { scopeByMemberId: new Map(), beyondFamilyMemberIds: [] },
  });
  assertLinkedBookingMembersCanBeBooked.mockResolvedValue(undefined);
  normalizeBookingGuestInputs.mockImplementation((guests) => guests);
  planMemberGuestConsentWrites.mockImplementation((params) => ({
    guests: params.guests,
    entriesByMemberId: new Map(),
  }));
  recordAdultMemberHostingReviewDecision.mockResolvedValue(true);
  getNonMemberHoldPolicy.mockResolvedValue({
    enabled: true,
    holdDays: 7,
    source: "period",
  });
});

describe("request age", () => {
  const created = new Date("2026-08-01T00:00:00.000Z");

  it("reads as plain English, not a timestamp", () => {
    expect(
      formatPolicyExceptionRequestAge(created, new Date("2026-08-01T00:00:30.000Z")),
    ).toBe("just now");
    expect(
      formatPolicyExceptionRequestAge(created, new Date("2026-08-01T00:40:00.000Z")),
    ).toBe("40 min ago");
    expect(
      formatPolicyExceptionRequestAge(created, new Date("2026-08-01T05:00:00.000Z")),
    ).toBe("5 hours ago");
    expect(
      formatPolicyExceptionRequestAge(created, new Date("2026-08-04T00:00:00.000Z")),
    ).toBe("3 days ago");
    expect(
      formatPolicyExceptionRequestAge(created, new Date("2026-08-22T00:00:00.000Z")),
    ).toBe("3 weeks ago");
  });

  it("never shows a negative age when the clocks disagree", () => {
    expect(
      formatPolicyExceptionRequestAge(created, new Date("2026-07-31T23:00:00.000Z")),
    ).toBe("just now");
  });
});

describe("reauthorizeBookingOfficerFromDb", () => {
  function db(member: unknown) {
    return { member: { findUnique: vi.fn(async () => member) } } as never;
  }

  it("allows an active officer with bookings edit access", async () => {
    await expect(
      reauthorizeBookingOfficerFromDb(
        db({
          active: true,
          canLogin: true,
          forcePasswordChange: false,
          accessRoles: [{ role: "ADMIN" }],
        }),
        OFFICER,
      ),
    ).resolves.toBe(true);
  });

  it("refuses a deactivated account even though the session guard passed", async () => {
    await expect(
      reauthorizeBookingOfficerFromDb(
        db({
          active: false,
          canLogin: true,
          forcePasswordChange: false,
          accessRoles: [{ role: "ADMIN" }],
        }),
        OFFICER,
      ),
    ).resolves.toBe(false);
  });

  it("refuses an account mid password-reset remediation", async () => {
    await expect(
      reauthorizeBookingOfficerFromDb(
        db({
          active: true,
          canLogin: true,
          forcePasswordChange: true,
          accessRoles: [{ role: "ADMIN" }],
        }),
        OFFICER,
      ),
    ).resolves.toBe(false);
  });

  it("refuses an account whose booking access was revoked since the session was issued", async () => {
    await expect(
      reauthorizeBookingOfficerFromDb(
        db({
          active: true,
          canLogin: true,
          forcePasswordChange: false,
          accessRoles: [],
        }),
        OFFICER,
      ),
    ).resolves.toBe(false);
  });

  it("refuses a member row that no longer exists", async () => {
    await expect(reauthorizeBookingOfficerFromDb(db(null), OFFICER)).resolves.toBe(
      false,
    );
  });
});

describe("recheckCapacity — the #2525 handoff contract", () => {
  it("checks the FULL proposed party and EXCLUDES the live booking for a modification", async () => {
    const snapshot = frozenModificationSnapshot();
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    const tx = makeTx();

    await expect(hooks.recheckCapacity(snapshot, tx)).resolves.toEqual({ ok: true });

    const [lodgeId, checkIn, checkOut, ranges, excludeBookingId] =
      checkCapacityForGuestRanges.mock.calls[0];
    expect(lodgeId).toBe(LODGE);
    // The FULL proposed party (both guests), not the delta.
    expect(ranges).toHaveLength(2);
    // Excluding the live booking is what makes the full-party check equivalent
    // to an incremental-headroom check — without it the live base is counted
    // twice and a legitimate approval is falsely kept pending.
    expect(excludeBookingId).toBe("bk-1");
    expect(checkIn.toISOString().slice(0, 10)).toBe("2026-07-01");
    expect(checkOut.toISOString().slice(0, 10)).toBe("2026-07-03");
  });

  it("excludes nothing for a new-booking proposal (there is no live booking)", async () => {
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    await hooks.recheckCapacity(NEW_BOOKING_SNAPSHOT, makeTx());
    expect(checkCapacityForGuestRanges.mock.calls[0][4]).toBeUndefined();
  });

  it("reports a shortfall as not-ok with the kept-pending message", async () => {
    checkCapacityForGuestRanges.mockResolvedValue({
      available: false,
      minAvailable: 0,
      nightDetails: [],
    });
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    const result = await hooks.recheckCapacity(NEW_BOOKING_SNAPSHOT, makeTx());
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/stays pending/i);
  });
});

describe("verifyLiveProposalIntegrity", () => {
  it("passes when the stored delta still replays to the reviewed proposal", async () => {
    const snapshot = frozenModificationSnapshot();
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    await expect(
      hooks.verifyLiveProposalIntegrity?.(snapshot, makeTx()),
    ).resolves.toEqual({ intact: true });
  });

  it("FAILS when the live booking drifted since the request was made", async () => {
    const snapshot = frozenModificationSnapshot();
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    // Somebody added a guest to the live booking after the request was frozen.
    const tx = makeTx({
      booking: {
        findUnique: vi.fn(async () => ({
          checkIn: new Date("2026-07-01T00:00:00.000Z"),
          checkOut: new Date("2026-07-03T00:00:00.000Z"),
          guests: [
            LIVE_GUEST,
            { ...LIVE_GUEST, id: "g-2", firstName: "Alan", lastName: "Turing" },
          ],
        })),
      },
    });
    await expect(
      hooks.verifyLiveProposalIntegrity?.(snapshot, tx),
    ).resolves.toEqual({ intact: false, reason: "drift" });
  });

  it("FAILS when the stored delta was tampered with", async () => {
    const snapshot = frozenModificationSnapshot();
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    const tx = makeTx({
      bookingChangeRequest: {
        findUnique: vi.fn(async () => ({
          requestedChanges: {
            delta: {
              addGuests: [
                {
                  firstName: "Grace",
                  lastName: "Hopper",
                  ageTier: "ADULT",
                  isMember: false,
                },
                {
                  firstName: "Smuggled",
                  lastName: "Guest",
                  ageTier: "ADULT",
                  isMember: false,
                },
              ],
            },
          },
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    });
    await expect(
      hooks.verifyLiveProposalIntegrity?.(snapshot, tx),
    ).resolves.toEqual({ intact: false, reason: "drift" });
  });

  it("FAILS when the request carries no replayable delta at all", async () => {
    const snapshot = frozenModificationSnapshot();
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    const tx = makeTx({
      bookingChangeRequest: {
        findUnique: vi.fn(async () => ({ requestedChanges: { requested: {} } })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    });
    // #2526 review: NOT reported as drift. A row that predates the replayable
    // delta format is unexecutable, but nothing about the booking moved, and
    // telling the officer it did sends them looking for an edit that never
    // happened.
    await expect(
      hooks.verifyLiveProposalIntegrity?.(snapshot, tx),
    ).resolves.toEqual({ intact: false, reason: "unreplayable" });
  });

  it("FAILS when the live booking has vanished", async () => {
    const snapshot = frozenModificationSnapshot();
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    const tx = makeTx({ booking: { findUnique: vi.fn(async () => null) } });
    await expect(
      hooks.verifyLiveProposalIntegrity?.(snapshot, tx),
    ).resolves.toEqual({ intact: false, reason: "drift" });
  });

  it("passes a new-booking proposal through — it has no live base to drift", async () => {
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    await expect(
      hooks.verifyLiveProposalIntegrity?.(NEW_BOOKING_SNAPSHOT, makeTx()),
    ).resolves.toEqual({ intact: true });
  });
});

describe("executeApprovedProposal — modification", () => {
  async function runExecution(
    override: ConfirmedOverride,
    contextOverrides: {
      hostingCoverageOverride?: {
        acknowledged: true;
        reason: string;
        strandedStateKey: string;
      };
    } = {},
    txOverrides: Record<string, unknown> = {},
  ) {
    const snapshot = frozenModificationSnapshot();
    const { hooks, outcome } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
      adminNotes: "Long-standing member, one-off.",
      ...contextOverrides,
    });
    const tx = makeTx(txOverrides);
    // The engine always runs the integrity hook first; it is what seeds the
    // verified delta the executor replays.
    await hooks.verifyLiveProposalIntegrity?.(snapshot, tx);
    const result = await hooks.executeApprovedProposal({
      tx,
      request: loadedRequest({ proposalHash: computeProposalHash(snapshot) }),
      snapshot,
      override,
    });
    return { result, outcome, tx };
  }

  it("refuses in the officer's words when a night has no rate, so the approval rolls back (ALP-1138)", async () => {
    modifyBookingBatch.mockRejectedValueOnce(
      new MissingNightlyRateError("ADULT", "type-full", new Date("2026-07-01T00:00:00.000Z")),
    );
    await expect(runExecution(MIN_STAY_OVERRIDE)).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      message: missingNightlyRateOfficerMessage(),
    });
  });

  it("runs the canonical service on the approval transaction with a HARD capacity refusal", async () => {
    await runExecution(MIN_STAY_OVERRIDE);
    const call = modifyBookingBatch.mock.calls[0][0];
    expect(call.bookingId).toBe("bk-1");
    // ADMIN is what applies the reviewed minimum-stay override.
    expect(call.actor).toEqual({ id: OFFICER, role: "ADMIN" });
    // The two capacity-widening switches are NEVER set by an approval.
    expect(call.input.confirmOverCapacity).toBeUndefined();
    expect(call.input.adminOverride).toBeUndefined();
    // It runs INSIDE the approval transaction — no mark-approved-then-call gap.
    expect(call.tx).toBeDefined();
  });

  it("replays exactly the verified delta", async () => {
    await runExecution(MIN_STAY_OVERRIDE);
    const { input } = modifyBookingBatch.mock.calls[0][0];
    expect(input.addGuests).toEqual([
      {
        firstName: "Grace",
        lastName: "Hopper",
        ageTier: "ADULT",
        isMember: false,
        stayStart: null,
        stayEnd: null,
        nights: ["2026-07-02"],
      },
    ]);
  });

  // #3451 (`INV-GUEST-019`): the edit's exception door freezes the member's
  // own-dependant answers beside the delta, and the replay hands them back to
  // the planner, which re-checks the added guests against the owner's records.
  it("replays the frozen own-dependant answers with the delta", async () => {
    const declaration = {
      kind: "different_person_same_name",
      dependantMemberId: "dep-grace",
      normalizedName: "grace hopper",
    };
    await runExecution(MIN_STAY_OVERRIDE, {}, {
      bookingChangeRequest: {
        findUnique: vi.fn(async () => ({
          requestedChanges: {
            source: "POLICY_EXCEPTION",
            delta: DELTA,
            dependantIdentityDeclarations: [declaration],
          },
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    });
    const { input } = modifyBookingBatch.mock.calls[0][0];
    expect(input.dependantIdentityDeclarations).toEqual([declaration]);
    // Still the member's reviewed proposal: the planner is NOT told to skip.
    expect(input.reviewedMemberProposal).toBe(true);
  });

  it("carries no answers when none were frozen", async () => {
    await runExecution(MIN_STAY_OVERRIDE);
    const { input } = modifyBookingBatch.mock.calls[0][0];
    expect(input.dependantIdentityDeclarations).toBeUndefined();
  });

  it("turns the planner's own-dependant refusal into the officer's send-it-back refusal", async () => {
    modifyBookingBatch.mockRejectedValueOnce(
      new OwnDependantIdentityRefusedError(
        {
          code: "DEPENDANT_IDENTITY_UNRESOLVED",
          status: 409,
          error: "member sentence",
          collisions: [],
        },
        "member-1",
      ),
    );
    await expect(runExecution(MIN_STAY_OVERRIDE)).rejects.toBeInstanceOf(
      PolicyExceptionDependantIdentityUnresolvedError,
    );
  });

  it("records the officer's hosting decision when that rule was overridden", async () => {
    const { outcome } = await runExecution(HOSTING_OVERRIDE);
    expect(recordAdultMemberHostingReviewDecision).toHaveBeenCalledTimes(1);
    const [bookingId, , decision] =
      recordAdultMemberHostingReviewDecision.mock.calls[0];
    expect(bookingId).toBe("bk-1");
    expect(decision.byMemberId).toBe(OFFICER);
    // D-R4: attributable, and it says which rule and which request.
    expect(decision.reason).toContain("ADULT_MEMBER_HOSTING_REQUIRED");
    expect(decision.reason).toContain("req-1");
    expect(outcome.hostingDecisionRecorded).toBe(true);
    expect(modifyBookingBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        approvedExceptionAdultMemberHostingDecision: {
          byMemberId: OFFICER,
          reason: expect.stringContaining("ADULT_MEMBER_HOSTING_REQUIRED"),
        },
      }),
    );

    // #2576 §7. AND THE APPROVAL CLOSES THE INCIDENT, in this same transaction.
    // Without it the approval was undone on the next pass: the drain's reconciliation
    // tests only whether the hazard is GONE, and an approved exception AUTHORISES the
    // hazard rather than removing it — so an officer who had just decided these exact
    // uncovered nights, with a reason, had a `critical` incident re-affirmed against
    // their own decision, permanently, with no route or UI able to clear it.
    expect(resolveHostingCoverageIncidents).toHaveBeenCalledTimes(1);
    const resolution = resolveHostingCoverageIncidents.mock.calls[0]?.[0];
    expect(resolution).toMatchObject({
      bookingId: "bk-1",
      resolution: "EXCEPTION_APPROVED",
      actorMemberId: OFFICER,
    });
  });

  it("passes the private same-owner coverage override separately from member-facing notes", async () => {
    const hostingCoverageOverride = {
      acknowledged: true as const,
      reason: "Officer confirmed alternative supervision.",
      strandedStateKey: `v1:${"a".repeat(64)}`,
    };
    await runExecution(HOSTING_OVERRIDE, { hostingCoverageOverride });

    expect(modifyBookingBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        hostingCoverageOverride,
        approvedExceptionAdultMemberHostingDecision: expect.any(Object),
      }),
    );
  });

  it("does NOT touch the hosting review when that rule was not overridden", async () => {
    await runExecution(MIN_STAY_OVERRIDE);
    expect(recordAdultMemberHostingReviewDecision).not.toHaveBeenCalled();
    // Nor the incident: nothing was authorised, so there is nothing to close.
    expect(resolveHostingCoverageIncidents).not.toHaveBeenCalled();
  });

  it("refuses to execute without a verified delta (fails loudly, never silently)", async () => {
    const snapshot = frozenModificationSnapshot();
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    await expect(
      hooks.executeApprovedProposal({
        tx: makeTx(),
        request: loadedRequest(),
        snapshot,
        override: NO_OVERRIDE,
      }),
    ).rejects.toBeInstanceOf(PolicyExceptionUnverifiedExecutionError);
    expect(modifyBookingBatch).not.toHaveBeenCalled();
  });
});

describe("executeApprovedProposal — new booking", () => {
  function hooksFor(adminNotes?: string) {
    return buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
      adminNotes,
      newBookingExecution: {
        status: "PAYMENT_PENDING" as never,
        shouldBePending: false,
        holdDays: 0,
        paymentMethod: "stripe",
        memberGuestPolicy: MEMBER_GUEST_POLICY,
        guestDietarySeeding: bookingGuestDietarySeeding(false),
      },
    });
  }

  it("creates the reviewed booking on the approval transaction, with capacity HARD", async () => {
    const { hooks, outcome } = hooksFor();
    const tx = makeTx();
    await hooks.executeApprovedProposal({
      tx,
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot: NEW_BOOKING_SNAPSHOT,
      override: MIN_STAY_OVERRIDE,
    });
    const input = createConfirmedBooking.mock.calls[0][0];
    expect(input.effectiveMemberId).toBe("m-1");
    expect(input.lodgeId).toBe(LODGE);
    expect(input.sessionUserId).toBe(OFFICER);
    expect(input.isOnBehalf).toBe(true);
    expect(input.confirmOverCapacity).toBeUndefined();
    expect(input.waitlistIntent).toBeUndefined();
    expect(input.tx).toBeDefined();
    // The frozen night set survives the round-trip explicitly (#713).
    expect(input.guests[0].nights).toEqual(["2026-07-01", "2026-07-02"]);
    expect(outcome.createdBookingId).toBe("bk-new");
    // The executed booking is linked back onto the request row in the same tx.
    expect(
      txMocks(tx).newBookingPolicyExceptionRequest.updateMany.mock.calls[0][0]
        .data.createdBookingId,
    ).toBe("bk-new");
  });

  it("executes at the lodge the proposal FROZE, never the club's default", async () => {
    // The multi-lodge leak this guards is the one that costs a real oversell: an
    // exception raised at a second lodge executing at whichever lodge a missing
    // `lodgeId` falls back to (the club default). Both lodge-bearing steps of the
    // execution must follow the FROZEN lodge — the capacity recheck and the
    // canonical create — so both are asserted against a lodge that is NOT the
    // one every other case in this file uses. `e2e/multi-lodge/
    // policy-exception-second-lodge.spec.ts` is the same guarantee end to end.
    const SECOND_LODGE = "lodge-b";
    expect(SECOND_LODGE).not.toBe(LODGE);
    const snapshot = { ...NEW_BOOKING_SNAPSHOT, lodgeId: SECOND_LODGE };
    const { hooks } = hooksFor();
    const tx = makeTx();

    await expect(hooks.recheckCapacity(snapshot, tx)).resolves.toEqual({ ok: true });
    expect(checkCapacityForGuestRanges.mock.calls[0][0]).toBe(SECOND_LODGE);

    await hooks.executeApprovedProposal({
      tx,
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot,
      override: MIN_STAY_OVERRIDE,
    });
    expect(createConfirmedBooking.mock.calls[0][0].lodgeId).toBe(SECOND_LODGE);
  });

  it("runs the member-guest authorisation pipeline as the REQUESTING MEMBER", async () => {
    // #2526 review. `createConfirmedBooking` does NOT validate guest member links
    // — every other caller runs this sequence itself first. Skipping it let a
    // member name any active member's id in an exception request and have an
    // approval attach them: no beyond-family refusal, no consent row, no
    // profile/bookability gate, and the guest row keeping the REQUESTER's declared
    // age tier and membership (which also priced them at the member rate).
    const { hooks } = hooksFor();
    await hooks.executeApprovedProposal({
      tx: makeTx(),
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot: NEW_BOOKING_SNAPSHOT,
      override: MIN_STAY_OVERRIDE,
    });

    // Resolved against the REQUESTER's family, with authorization ENFORCED — the
    // officer reviewed minimum stay, not the family boundary.
    const [, bookingMemberId, memberIds, options] =
      resolveLinkedBookingMembersWithBoundary.mock.calls[0] as unknown as [
        unknown,
        string,
        unknown[],
        { skipAuthorization: boolean; memberGuestWideningEnabled: boolean },
      ];
    expect(bookingMemberId).toBe("m-1");
    expect(memberIds).toEqual(["m-1"]);
    expect(options.skipAuthorization).toBe(false);
    expect(options.memberGuestWideningEnabled).toBe(false);

    // The D-8 profile/bookability gate runs, judged as the member, never as an
    // admin acting on behalf (which would return early and skip it).
    const [, , currentUserId, context] =
      assertLinkedBookingMembersCanBeBooked.mock.calls[0] as unknown as [
        unknown,
        unknown,
        string,
        { actorRole: string; onBehalfOfMemberId: string | null },
      ];
    expect(currentUserId).toBe("m-1");
    expect(context.actorRole).toBe("MEMBER");
    expect(context.onBehalfOfMemberId).toBeNull();

    // Consent is planned with the MEMBER as actor, so a beyond-family add opens a
    // PENDING consent request instead of being stamped consent-free by the admin.
    const consentArgs = planMemberGuestConsentWrites.mock
      .calls[0][0] as unknown as { actor: { kind: string } };
    expect(consentArgs.actor.kind).toBe("MEMBER");

    // The member record is authoritative for the guest's identity fields.
    expect(normalizeBookingGuestInputs).toHaveBeenCalledTimes(1);
  });

  it("rolls the approval back when the pipeline refuses a member guest", async () => {
    // With the memberGuests module off — the shipped default — a beyond-family
    // member id is refused, exactly as the member's own booking path refuses it.
    // The refusal has to abort the approval, not be swallowed.
    resolveLinkedBookingMembersWithBoundary.mockRejectedValueOnce(
      new Error("Invalid guest member reference"),
    );
    const { hooks, outcome } = hooksFor();
    await expect(
      hooks.executeApprovedProposal({
        tx: makeTx(),
        request: loadedRequest({ bookingId: null, kind: null }),
        snapshot: NEW_BOOKING_SNAPSHOT,
        override: MIN_STAY_OVERRIDE,
      }),
    ).rejects.toThrow(/Invalid guest member reference/);
    // Nothing was created, and nothing was recorded as executed.
    expect(createConfirmedBooking).not.toHaveBeenCalled();
    expect(outcome.createdBookingId).toBeNull();
  });

  it("executes as a reviewed member proposal, so the supervision review is not auto-approved", async () => {
    const { hooks } = hooksFor();
    await hooks.executeApprovedProposal({
      tx: makeTx(),
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot: NEW_BOOKING_SNAPSHOT,
      override: MIN_STAY_OVERRIDE,
    });
    const input = createConfirmedBooking.mock.calls[0][0];
    expect(input.reviewedMemberProposal).toBe(true);
  });

  it("carries the member's own words as the review justification", async () => {
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
      memberMessage: "  My sister is bringing her kids and I will be there.  ",
      newBookingExecution: {
        status: "PAYMENT_PENDING" as never,
        shouldBePending: false,
        holdDays: 0,
        paymentMethod: "stripe",
        memberGuestPolicy: MEMBER_GUEST_POLICY,
        guestDietarySeeding: bookingGuestDietarySeeding(false),
      },
    });
    await hooks.executeApprovedProposal({
      tx: makeTx(),
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot: NEW_BOOKING_SNAPSHOT,
      override: MIN_STAY_OVERRIDE,
    });
    expect(
      createConfirmedBooking.mock.calls[0][0].memberReviewJustification,
    ).toBe("My sister is bringing her kids and I will be there.");
  });

  it("dispatches the consent and family-add notices after the commit, not inside it", async () => {
    // A consent row nobody is told about is a bed held for a member who was never
    // asked, which only the nightly sweep clears (#2526 review).
    // Typed as taking their one argument object, so the assertions below can read
    // it (a zero-arg `vi.fn` gives `.mock.calls[0]` the empty-tuple type).
    const sendMemberGuestAddNotifications = vi.fn(
      async (_args: Record<string, unknown>) => undefined,
    );
    const sendFamilyMemberBookingAddNotifications = vi.fn(
      async (_args: Record<string, unknown>) => undefined,
    );
    vi.doMock("@/lib/member-guest-consent-notifications", () => ({
      sendMemberGuestAddNotifications,
    }));
    vi.doMock("@/lib/family-booking-add-notifications", () => ({
      sendFamilyMemberBookingAddNotifications,
    }));

    const { hooks } = hooksFor();
    const executed = await hooks.executeApprovedProposal({
      tx: makeTx(),
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot: NEW_BOOKING_SNAPSHOT,
      override: MIN_STAY_OVERRIDE,
    });
    // Nothing has been dispatched yet: the caller still owns the commit.
    expect(sendFamilyMemberBookingAddNotifications).not.toHaveBeenCalled();

    await executed.deferredPostCommit();
    // The created booking's member guest gets the family-add notice.
    expect(sendFamilyMemberBookingAddNotifications).toHaveBeenCalledTimes(1);
    const args = sendFamilyMemberBookingAddNotifications.mock
      .calls[0][0] as unknown as {
      bookingId: string;
      bookerMemberId: string;
      actorMemberId: string;
      addedMemberIds: string[];
    };
    expect(args.bookingId).toBe("bk-new");
    expect(args.bookerMemberId).toBe("m-1");
    expect(args.actorMemberId).toBe(OFFICER);
    expect(args.addedMemberIds).toEqual(["m-1"]);

    vi.doUnmock("@/lib/member-guest-consent-notifications");
    vi.doUnmock("@/lib/family-booking-add-notifications");
  });

  /*
    ALP-1099: the booking is saved before either notice, so none may fail the
    approval. Mutation: match the rows outside the notice's `try` and this goes red.
  */
  it("completes the approval when no notice can be prepared, and logs each", async () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    vi.mocked(matchMemberGuestNotificationRows).mockImplementationOnce(() => {
      throw new Error("a planned guest has no saved row");
    });
    planMemberGuestConsentWrites.mockImplementationOnce((params) => ({
      guests: params.guests,
      entriesByMemberId: new Map([["m-1", { targetMemberId: "m-1" }]]),
    }));
    vi.doMock("@/lib/family-booking-add-notifications", () => ({
      get sendFamilyMemberBookingAddNotifications() {
        throw new Error("module could not be loaded");
      },
    }));

    try {
      const { hooks } = hooksFor();
      const executed = await hooks.executeApprovedProposal({
        tx: makeTx(),
        request: loadedRequest({ bookingId: null, kind: null }),
        snapshot: NEW_BOOKING_SNAPSHOT,
        override: MIN_STAY_OVERRIDE,
      });

      await expect(executed.deferredPostCommit()).resolves.toBeUndefined();

      const line = { err: expect.any(Error), bookingId: "bk-new" };
      expect(loggerError.mock.calls).toEqual([
        [line, "Failed to dispatch member-guest add notifications for an approved policy exception"],
        [line, "Failed to dispatch family booking-add notifications for an approved policy exception"],
      ]);
    } finally {
      vi.doUnmock("@/lib/family-booking-add-notifications");
      loggerError.mockRestore();
    }
  });

  it("THROWS on capacityExceeded so the whole approval rolls back", async () => {
    createConfirmedBooking.mockResolvedValue({
      type: "capacityExceeded",
      fullNights: ["2026-07-01"],
    });
    const { hooks, outcome } = hooksFor();
    await expect(
      hooks.executeApprovedProposal({
        tx: makeTx(),
        request: loadedRequest({ bookingId: null, kind: null }),
        snapshot: NEW_BOOKING_SNAPSHOT,
        override: MIN_STAY_OVERRIDE,
      }),
    ).rejects.toBeInstanceOf(PolicyExceptionExecutionCapacityError);
    // Nothing was recorded as executed: the request must not look approved.
    expect(outcome.createdBookingId).toBeNull();
  });

  it("refuses in the officer's words when a night has no rate, so the approval rolls back (ALP-1101)", async () => {
    createConfirmedBooking.mockRejectedValue(
      new MissingNightlyRateError("ADULT", "type-full", new Date("2026-07-01T00:00:00.000Z")),
    );
    const { hooks, outcome } = hooksFor();
    await expect(
      hooks.executeApprovedProposal({
        tx: makeTx(),
        request: loadedRequest({ bookingId: null, kind: null }),
        snapshot: NEW_BOOKING_SNAPSHOT,
        override: MIN_STAY_OVERRIDE,
      }),
    ).rejects.toMatchObject({ name: "ApiError", status: 400, message: missingNightlyRateOfficerMessage() });
    expect(outcome.createdBookingId).toBeNull();
  });

  it("passes the hosting reason only when that rule was actually overridden", async () => {
    const { hooks } = hooksFor("Parents are staying in the next room.");
    await hooks.executeApprovedProposal({
      tx: makeTx(),
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot: NEW_BOOKING_SNAPSHOT,
      override: HOSTING_OVERRIDE,
    });
    expect(createConfirmedBooking.mock.calls[0][0].adultMemberHostingReason).toContain(
      "Parents are staying in the next room.",
    );

    createConfirmedBooking.mockClear();
    const second = hooksFor("note");
    await second.hooks.executeApprovedProposal({
      tx: makeTx(),
      request: loadedRequest({ bookingId: null, kind: null }),
      snapshot: NEW_BOOKING_SNAPSHOT,
      override: MIN_STAY_OVERRIDE,
    });
    expect(
      createConfirmedBooking.mock.calls[0][0].adultMemberHostingReason,
    ).toBeUndefined();
  });

  /*
    #2721 — THE GUARD RE-RUNS AT EXECUTION (`INV-GUEST-019`).

    This is the moment the booking is actually created, and the submit-time
    guard cannot cover the window between them: a dependant recorded or renamed
    after the request was raised, and every request already in the queue from
    before the guard existed. It is also NOT a moment the question can be
    answered — the requester is not here, and the officer cannot answer it for
    them — so it fails closed and sends the request back.
  */
  describe("own-dependant identity at execution (#2721)", () => {
    /** A frozen party carrying the requester's own dependant as free text. */
    const SNAPSHOT_WITH_FREE_TEXT_DEPENDANT: NewBookingProposalSnapshot = {
      ...NEW_BOOKING_SNAPSHOT,
      proposed: {
        ...NEW_BOOKING_SNAPSHOT.proposed,
        guests: [
          ...NEW_BOOKING_SNAPSHOT.proposed.guests,
          {
            firstName: "Sam",
            lastName: "Smith",
            ageTier: "CHILD",
            isMember: false,
            memberId: null,
            nights: ["2026-07-01", "2026-07-02"],
          },
        ],
      },
    };
    const OWN_DEPENDANTS = [
      { id: "dep-sam", firstName: "Sam", lastName: "Smith" },
    ];
    const DECLARATION = {
      kind: "different_person_same_name",
      dependantMemberId: "dep-sam",
      normalizedName: "sam smith",
    };

    function txWithDependants(
      dependants: Array<{ id: string; firstName: string; lastName: string }>,
    ) {
      return makeTx({
        member: {
          findUnique: vi.fn(async () => null),
          findMany: vi.fn(async () => dependants),
        },
      });
    }

    it("REFUSES, and creates no booking, when the party names an own dependant", async () => {
      const { hooks } = hooksFor();
      await expect(
        hooks.executeApprovedProposal({
          tx: txWithDependants(OWN_DEPENDANTS),
          request: loadedRequest({ bookingId: null, kind: null }),
          snapshot: SNAPSHOT_WITH_FREE_TEXT_DEPENDANT,
          override: MIN_STAY_OVERRIDE,
        }),
      ).rejects.toBeInstanceOf(
        PolicyExceptionDependantIdentityUnresolvedError,
      );
      expect(createConfirmedBooking).not.toHaveBeenCalled();
    });

    it("catches the STALE window the submit-time guard cannot", async () => {
      // The request was clean when it was made — nobody was recorded as a
      // dependant then — and the child was recorded while it sat in the queue.
      const { hooks } = hooksFor();
      await expect(
        hooks.executeApprovedProposal({
          tx: txWithDependants(OWN_DEPENDANTS),
          request: loadedRequest({ bookingId: null, kind: null }),
          // No frozen declarations at all: this request predates the answer.
          snapshot: SNAPSHOT_WITH_FREE_TEXT_DEPENDANT,
          override: MIN_STAY_OVERRIDE,
        }),
      ).rejects.toBeInstanceOf(
        PolicyExceptionDependantIdentityUnresolvedError,
      );
    });

    it("executes when the frozen answer still matches the booker's records", async () => {
      const { hooks } = hooksFor();
      await hooks.executeApprovedProposal({
        tx: txWithDependants(OWN_DEPENDANTS),
        request: loadedRequest({ bookingId: null, kind: null }),
        snapshot: {
          ...SNAPSHOT_WITH_FREE_TEXT_DEPENDANT,
          dependantIdentityDeclarations: [DECLARATION],
        } as NewBookingProposalSnapshot,
        override: MIN_STAY_OVERRIDE,
      });
      expect(createConfirmedBooking).toHaveBeenCalledTimes(1);
    });

    it("REFUSES a frozen answer the booker's records no longer support", async () => {
      // The dependant was renamed after the request was answered, so the
      // collision the booker resolved is not the one the party now has. The
      // declaration is re-verified here rather than trusted, which is why it is
      // safe for it to sit outside the hashed proposal.
      const { hooks } = hooksFor();
      await expect(
        hooks.executeApprovedProposal({
          tx: txWithDependants([
            { id: "dep-sam", firstName: "Sam", lastName: "Smith-Ngata" },
          ]),
          request: loadedRequest({ bookingId: null, kind: null }),
          snapshot: {
            ...SNAPSHOT_WITH_FREE_TEXT_DEPENDANT,
            dependantIdentityDeclarations: [DECLARATION],
          } as NewBookingProposalSnapshot,
          override: MIN_STAY_OVERRIDE,
        }),
      ).rejects.toBeInstanceOf(
        PolicyExceptionDependantIdentityUnresolvedError,
      );
      expect(createConfirmedBooking).not.toHaveBeenCalled();
    });

    it("tells the OFFICER what they can do, not the member's sentence", async () => {
      const { hooks } = hooksFor();
      const error = await hooks
        .executeApprovedProposal({
          tx: txWithDependants(OWN_DEPENDANTS),
          request: loadedRequest({ bookingId: null, kind: null }),
          snapshot: SNAPSHOT_WITH_FREE_TEXT_DEPENDANT,
          override: MIN_STAY_OVERRIDE,
        })
        .then(
          () => null,
          (caught: unknown) => caught as Error,
        );
      // The officer cannot answer "which person do you mean?" for somebody
      // else, so the message names the action that is actually theirs.
      expect(error?.message).toContain("Decline it and ask them to submit it again");
    });
  });

  it("refuses to execute without resolved execution parameters", async () => {
    const { hooks } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    await expect(
      hooks.executeApprovedProposal({
        tx: makeTx(),
        request: loadedRequest({ bookingId: null, kind: null }),
        snapshot: NEW_BOOKING_SNAPSHOT,
        override: NO_OVERRIDE,
      }),
    ).rejects.toBeInstanceOf(PolicyExceptionUnverifiedExecutionError);
    expect(createConfirmedBooking).not.toHaveBeenCalled();
  });
});

describe("proposalGuestToCreateInput", () => {
  it("keeps a non-contiguous stay intact and derives its envelope", () => {
    const guest = proposalGuestToCreateInput({
      firstName: "Ada",
      lastName: "Lovelace",
      ageTier: "ADULT",
      isMember: true,
      memberId: "m-1",
      nights: ["2026-07-04", "2026-07-01"],
    });
    expect(guest.nights).toEqual(["2026-07-01", "2026-07-04"]);
    expect(guest.stayStart.toISOString().slice(0, 10)).toBe("2026-07-01");
    expect(guest.stayEnd.toISOString().slice(0, 10)).toBe("2026-07-05");
  });

  it("refuses a non-bookable age tier rather than coercing it", () => {
    expect(() =>
      proposalGuestToCreateInput({
        firstName: "Ada",
        lastName: "Lovelace",
        ageTier: "NOT_A_TIER",
        isMember: true,
        memberId: null,
        nights: ["2026-07-01"],
      }),
    ).toThrow(/non-bookable age tier/);
  });

  it("refuses a guest who occupies no nights", () => {
    expect(() =>
      proposalGuestToCreateInput({
        firstName: "Ada",
        lastName: "Lovelace",
        ageTier: "ADULT",
        isMember: true,
        memberId: null,
        nights: [],
      }),
    ).toThrow(/no nights/);
  });
});

describe("resolveNewBookingExecutionParams", () => {
  it("uses the club's hold policy for a party with non-members", async () => {
    const snapshot: NewBookingProposalSnapshot = {
      ...NEW_BOOKING_SNAPSHOT,
      proposed: {
        ...NEW_BOOKING_SNAPSHOT.proposed,
        guests: [
          { ...NEW_BOOKING_SNAPSHOT.proposed.guests[0], isMember: false, memberId: null },
        ],
      },
    };
    const params = await resolveNewBookingExecutionParams(snapshot);
    expect(getNonMemberHoldPolicy).toHaveBeenCalled();
    expect(params.holdDays).toBe(7);
    expect(params.paymentMethod).toBe("stripe");
  });

  it("does not read the hold policy for an all-member party", async () => {
    const params = await resolveNewBookingExecutionParams(NEW_BOOKING_SNAPSHOT);
    expect(getNonMemberHoldPolicy).not.toHaveBeenCalled();
    expect(params.shouldBePending).toBe(false);
    expect(params.holdDays).toBe(0);
  });
});

describe("buildOverrideReason", () => {
  it("names the request and every rule still being overridden", () => {
    expect(
      buildOverrideReason({
        requestId: "req-9",
        override: MIN_STAY_OVERRIDE,
        adminNotes: "Agreed at committee.",
      }),
    ).toBe(
      "Booking-policy exception approved (request req-9): MINIMUM_STAY. Agreed at committee.",
    );
  });

  it("is still attributable when the officer left no note", () => {
    expect(
      buildOverrideReason({ requestId: "req-9", override: MIN_STAY_OVERRIDE }),
    ).toContain("request req-9");
  });
});

// #4069 (`INV-PAY-159`): the approved-exception email takes what is owed from the
// cash-cover reader and the held-bed answer from `bookingHoldsCapacity`, both
// read in ONE read-only snapshot - never from the booking's status.
describe("notifyApproved reads the cash cover and the held beds in one snapshot (#4069)", () => {
  const approvedBooking = (over: Record<string, unknown> = {}) => ({
    id: "bk-new",
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    lodgeId: LODGE,
    status: "PAYMENT_PENDING",
    adminCapacityHoldAt: null,
    originBookingRequest: null,
    member: { id: "m-1", email: "member@example.test", firstName: "Mia" },
    organisation: null,
    guests: [{ id: "g-1" }],
    ...over,
  });
  type Cover = Awaited<ReturnType<typeof readBookingCashCover>>;

  function hooksFor(createdBookingId: string | null) {
    const { hooks, outcome } = buildPolicyExceptionApprovalHooks({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      batchPreTransaction: FIXTURE_PRE_TRANSACTION,
      requestId: "req-1",
      actorMemberId: OFFICER,
      ipAddress: "1.2.3.4",
    });
    outcome.createdBookingId = createdBookingId;
    return hooks;
  }

  async function notify(booking: ReturnType<typeof approvedBooking>, cover: Cover) {
    snapshotBookingFindUnique.mockResolvedValue(booking);
    readBookingCashCover.mockResolvedValue(cover);
    await hooksFor("bk-new").notifyApproved?.({} as never);
    return sendBookingPolicyExceptionApprovedEmail.mock.calls[0] as unknown as [
      unknown,
      string,
      { cover: Cover; bedsHeld: boolean },
    ];
  }

  beforeEach(() => {
    sendBookingPolicyExceptionApprovedEmail.mockClear();
    readBookingCashCover.mockReset();
    snapshotBookingFindUnique.mockReset();
    bookingFindUnique.mockReset();
    snapshotTransaction.mockClear();
    snapshotStatements.length = 0;
  });

  it("hands the email the reader's answer, whatever the booking's status says", async () => {
    // The #4069 defect: CONFIRMED (a bed-holding bank switch) and PAID were
    // each read as "nothing owed". The status never overrides the cash answer.
    for (const status of ["PAYMENT_PENDING", "CONFIRMED", "PAID"]) {
      sendBookingPolicyExceptionApprovedEmail.mockClear();
      const [, , args] = await notify(approvedBooking({ status }), { kind: "owes", cents: 18_000 });
      expect(args.cover, status).toEqual({ kind: "owes", cents: 18_000 });
    }
  });

  it.each<[string, NonNullable<Cover>]>([
    ["covered", { kind: "covered" }],
    ["organiser pays", { kind: "organiser_pays" }],
    ["unknown", { kind: "unknown", reason: "legacy-history" }],
  ])("passes %s through untouched", async (_label, cover) => {
    const [, , args] = await notify(approvedBooking(), cover);
    expect(args.cover).toEqual(cover);
  });

  it("says the beds are held exactly when the booking holds capacity", async () => {
    const held = async (over: Record<string, unknown>) => {
      sendBookingPolicyExceptionApprovedEmail.mockClear();
      return (await notify(approvedBooking(over), { kind: "owes", cents: 1 }))[2].bedsHeld;
    };
    expect(await held({ status: "PAYMENT_PENDING" })).toBe(false);
    expect(await held({ status: "CONFIRMED" })).toBe(true);
    expect(await held({ status: "PAYMENT_PENDING", adminCapacityHoldAt: new Date("2026-07-01T00:00:00.000Z") })).toBe(true);
    expect(await held({ status: "PENDING", originBookingRequest: { id: "br-1" } })).toBe(true);
    expect(await held({ status: "PENDING" })).toBe(false);
  });

  it("reads the booking and the cover through the one read-only snapshot's client", async () => {
    await notify(approvedBooking(), { kind: "covered" });
    expect(snapshotTransaction).toHaveBeenCalledTimes(1);
    expect(snapshotTransaction.mock.calls[0][1]).toMatchObject({ isolationLevel: "RepeatableRead" });
    expect(snapshotStatements).toEqual(["SET TRANSACTION READ ONLY"]);
    expect(readBookingCashCover).toHaveBeenCalledWith(snapshotTx, "bk-new");
    expect(snapshotBookingFindUnique).toHaveBeenCalledTimes(1);
    // Nothing is read outside it.
    expect(bookingFindUnique).not.toHaveBeenCalled();
  });

  it("still sends, with no cover and no held-bed claim, when the snapshot cannot be read", async () => {
    snapshotBookingFindUnique.mockRejectedValue(new Error("connection lost"));
    bookingFindUnique.mockResolvedValue(approvedBooking({ status: "CONFIRMED" }));
    await hooksFor("bk-new").notifyApproved?.({} as never);
    expect(sendBookingPolicyExceptionApprovedEmail).toHaveBeenCalledTimes(1);
    const [, to, args] = sendBookingPolicyExceptionApprovedEmail.mock.calls[0] as unknown as [
      unknown,
      string,
      { cover: Cover; bedsHeld: boolean },
    ];
    expect(to).toBe("member@example.test");
    expect(args).toMatchObject({ cover: null, bedsHeld: false });
  });

  it("sends nothing, and reads nothing outside the snapshot, when the snapshot finds no booking", async () => {
    // Only a snapshot that throws falls back to a read outside it; one that
    // read fine and found no booking has answered.
    snapshotBookingFindUnique.mockResolvedValue(null);
    bookingFindUnique.mockResolvedValue(approvedBooking({ status: "CONFIRMED" }));
    await hooksFor("bk-new").notifyApproved?.({} as never);
    expect(snapshotTransaction).toHaveBeenCalledTimes(1);
    expect(bookingFindUnique).not.toHaveBeenCalled();
    expect(sendBookingPolicyExceptionApprovedEmail).not.toHaveBeenCalled();
  });

  it("sends nothing for an approved change to an existing booking", async () => {
    // A MODIFICATION sets no created booking: `modifyBookingBatch` sends the
    // canonical change notice itself, and a second notice would compete with it.
    await hooksFor(null).notifyApproved?.({} as never);
    expect(snapshotTransaction).not.toHaveBeenCalled();
    expect(bookingFindUnique).not.toHaveBeenCalled();
    expect(sendBookingPolicyExceptionApprovedEmail).not.toHaveBeenCalled();
  });
});
