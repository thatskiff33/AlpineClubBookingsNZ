import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  complete: vi.fn(),
  defer: vi.fn(),
  fail: vi.fn(),
  loadClaimed: vi.fn(),
  storyPending: vi.fn(),
  releaseContention: vi.fn(),
  renew: vi.fn(),
  tryPolicySet: vi.fn(),
  lockMember: vi.fn(),
  loadPolicy: vi.fn(),
  sourceBookingIsTerminal: vi.fn(),
  loadDependents: vi.fn(),
  loadSplitSiblings: vi.fn(),
  loadGroupDependents: vi.fn(),
  reconcile: vi.fn(),
  claimNotification: vi.fn(),
  loadNotificationDelivery: vi.fn(),
  completeNotification: vi.fn(),
  pendingNotification: vi.fn(),
  releaseNotification: vi.fn(),
  resolveIncidents: vi.fn(),
  sendEmail: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  yearEndMonth: vi.fn(),
  providerFreeYearEnd: vi.fn(),
}));

vi.mock("@/lib/adult-member-hosting-coverage-queue", () => ({
  claimHostingCoverageReevaluations: mocks.claim,
  completeHostingCoverageReevaluation: mocks.complete,
  deferHostingCoverageReevaluation: mocks.defer,
  failHostingCoverageReevaluation: mocks.fail,
  loadClaimedHostingCoverageReevaluation: mocks.loadClaimed,
  releaseHostingCoverageReevaluationContention: mocks.releaseContention,
  renewHostingCoverageReevaluationClaim: mocks.renew,
  // #3241: the drain's remit module reads this one, so the factory owes it —
  // a mock short of an export the widened graph reads throws at import and
  // takes the whole file down before a test runs (`docs/TESTING.md`).
  bookingsWithTheirOwnStoryPending: mocks.storyPending,
}));

vi.mock("@/lib/adult-member-hosting-policy-set", () => ({
  tryLockAdultMemberHostingPolicySet: mocks.tryPolicySet,
}));

vi.mock("@/lib/adult-member-hosting-coverage-incidents", () => ({
  claimHostingCoverageOwnerNotification: mocks.claimNotification,
  isHostingCoverageOwnerNotificationPending: mocks.pendingNotification,
  loadHostingCoverageOwnerNotificationDelivery: mocks.loadNotificationDelivery,
  completeHostingCoverageOwnerNotification: mocks.completeNotification,
  releaseHostingCoverageOwnerNotification: mocks.releaseNotification,
  resolveHostingCoverageIncidents: mocks.resolveIncidents,
}));

vi.mock("@/lib/adult-member-hosting-review", () => ({
  isHostingCoverageSourceBookingTerminal: mocks.sourceBookingIsTerminal,
  loadAdultMemberHostingPolicy: mocks.loadPolicy,
  loadSameOwnerCoverageDependentIds: mocks.loadDependents,
  // #3039. Both are reached from this module now, so both belong in the factory: a
  // vi.mock factory that is short of one export the widened graph reads throws at
  // import and kills the whole file before a test runs.
  loadGroupTripCoverageDependentBookingIds: mocks.loadGroupDependents,
  GROUP_TRIP_COVERAGE_SOURCE_SELECT: { id: true, memberId: true, lodgeId: true },
  // #3480: the drain narrows the written booking through the participant
  // decision before it plans a Group Trip fan-out from it. The real function
  // is one line — a row with a member owner is a participant, a row without
  // one is not — and it is spelled here rather than left out for the same
  // reason as the two above: a factory short of it makes the drain's
  // try/catch swallow a TypeError and report an empty settle, which fails
  // the assertions below for a reason that has nothing to do with claims.
  coverageParticipantFacts: (row: { memberId: string | null }) =>
    row.memberId === null ? null : row,
  loadHostingCoverageSplitSiblingIds: mocks.loadSplitSiblings,
  reconcileSameOwnerCoverageIncident: mocks.reconcile,
}));

vi.mock("@/lib/email/booking", () => ({
  sendHostingCoverageLostEmail: mocks.sendEmail,
}));

vi.mock("@/lib/logger", () => ({
  default: { warn: mocks.warn, error: mocks.error },
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

// #5604: the drain resolves the club's year-end once per run, outside every
// item's transaction. A June club, so a reconcile handed the cache's March fails.
vi.mock("@/lib/financial-year-server", () => ({
  clubFinancialYearEndMonth: mocks.yearEndMonth,
  financialYearEndMonthWithoutProvider: mocks.providerFreeYearEnd,
}));

import {
  drainHostingCoverageReevaluations,
  settleHostingCoverageAfterCommit,
} from "@/lib/adult-member-hosting-coverage-drain";

const CLAIMED_ITEM = {
  id: "queue-1",
  memberId: "owner-1",
  lodgeId: "lodge-a",
  nights: ["2026-07-03"],
  cause: "SYSTEM_CHANGE" as const,
  sourceBookingId: null,
  actorMemberId: null,
  reason: null,
  attempts: 1,
  claimToken: "claim-current",
};

const DELIVERY = {
  bookingId: "booking-1",
  recipientMemberId: "owner-1",
  email: "owner@example.test",
  firstName: "Owner",
  checkIn: new Date("2026-07-03T00:00:00.000Z"),
  checkOut: new Date("2026-07-04T00:00:00.000Z"),
  lodgeId: "lodge-a",
  uncoveredNights: "2026-07-03",
};

function makeDb() {
  const tx = { $executeRaw: mocks.lockMember };
  return {
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback(tx),
    ),
  } as any;
}

/**
 * The same double plus the one read `settleHostingCoverageAfterCommit` does before
 * it claims: resolving the written booking to its owner and lodge.
 */
function makeCommitDb(booking: { memberId: string; lodgeId: string } | null) {
  return {
    ...makeDb(),
    booking: { findUnique: vi.fn(async () => booking) },
  } as any;
}

describe("hosting coverage drain claim fences (#2596)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.yearEndMonth.mockResolvedValue(6);
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([{ ...CLAIMED_ITEM }]).mockResolvedValue([]);
    mocks.complete.mockResolvedValue(true);
    mocks.defer.mockResolvedValue(true);
    mocks.fail.mockResolvedValue(true);
    mocks.loadClaimed.mockResolvedValue({ ...CLAIMED_ITEM });
    mocks.releaseContention.mockResolvedValue(true);
    mocks.tryPolicySet.mockResolvedValue(true);
    mocks.lockMember.mockResolvedValue(1);
    mocks.renew.mockResolvedValue(true);
    mocks.loadPolicy.mockResolvedValue({
      hostScopes: { sameBookingOwner: true },
    });
    mocks.sourceBookingIsTerminal.mockResolvedValue(false);
    mocks.loadDependents.mockResolvedValue([]);
    mocks.loadSplitSiblings.mockResolvedValue([]);
    mocks.storyPending.mockResolvedValue(new Set<string>());
    mocks.loadGroupDependents.mockResolvedValue([]);
    mocks.resolveIncidents.mockResolvedValue(0);
    mocks.loadNotificationDelivery.mockResolvedValue({ ...DELIVERY });
    mocks.completeNotification.mockResolvedValue(true);
    mocks.pendingNotification.mockResolvedValue(false);
    mocks.releaseNotification.mockResolvedValue(true);
  });

  it("releases repeated policy-lock contention without exhausting attempts, then succeeds", async () => {
    let attempts = 0;
    let processed = false;
    let claimSerial = 0;
    let mergeHoldsPolicyLock = true;
    mocks.claim.mockReset().mockImplementation(
      async ({ maxAttempts = 5 }: { maxAttempts?: number }) => {
        if (processed || attempts >= maxAttempts) return [];
        attempts += 1;
        claimSerial += 1;
        return [
          {
            ...CLAIMED_ITEM,
            attempts,
            claimToken: `claim-${claimSerial}`,
          },
        ];
      },
    );
    mocks.tryPolicySet.mockImplementation(async () => !mergeHoldsPolicyLock);
    mocks.releaseContention.mockImplementation(async () => {
      attempts -= 1;
      return true;
    });
    mocks.loadClaimed.mockImplementation(async (claim) => ({
      ...CLAIMED_ITEM,
      attempts,
      claimToken: claim.claimToken,
    }));
    mocks.complete.mockImplementation(async () => {
      processed = true;
      return true;
    });

    // More contended drains than maxAttempts still leave the durable item at zero
    // consumed attempts. These model separate inline/cron invocations while one
    // long merge owns the policy-set key.
    for (let invocation = 0; invocation < 7; invocation += 1) {
      const contended = await drainHostingCoverageReevaluations(
        { limit: 1, maxAttempts: 5 },
        makeDb(),
      );
      expect(contended).toMatchObject({
        claimed: 1,
        processed: 0,
        failed: 0,
      });
      expect(attempts).toBe(0);
    }

    // Merge commit releases the key. Its post-commit drain can claim immediately
    // because contention release cleared the old token and expiry.
    mergeHoldsPolicyLock = false;
    const afterMerge = await drainHostingCoverageReevaluations(
      { limit: 1, maxAttempts: 5 },
      makeDb(),
    );

    expect(afterMerge).toMatchObject({ claimed: 1, processed: 1, failed: 0 });
    expect(processed).toBe(true);
    expect(attempts).toBe(1);
    expect(mocks.releaseContention).toHaveBeenCalledTimes(7);
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.loadPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("stabilises through chained merges before using refreshed owner and actor", async () => {
    const claimed = {
      ...CLAIMED_ITEM,
      memberId: "owner-loser",
      actorMemberId: "actor-loser",
      lodgeId: "lodge-before",
      nights: ["2026-07-01"],
      sourceBookingId: "source-before",
      reason: "stale reason",
    };
    const firstMerge = {
      ...claimed,
      memberId: "owner-master-1",
      actorMemberId: "actor-master-1",
      lodgeId: "lodge-after",
      nights: ["2026-07-03", "2026-07-04"],
      cause: "OFFICER_OVERRIDE" as const,
      sourceBookingId: "source-after",
      reason: "authoritative reason",
    };
    const stable = {
      ...firstMerge,
      memberId: "owner-master-2",
      actorMemberId: "actor-master-2",
    };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([claimed]).mockResolvedValue([]);
    mocks.lockMember.mockResolvedValue(0);
    mocks.loadClaimed
      .mockResolvedValueOnce(firstMerge)
      .mockResolvedValue(stable);
    mocks.loadDependents.mockResolvedValue(["dependent-after"]);
    mocks.reconcile.mockResolvedValue({ action: "none" });

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, incidentsResolved: 0 });
    expect(mocks.lockMember.mock.calls.map((call) => call[1])).toEqual([
      "member-lifecycle:actor-loser",
      "member-lifecycle:owner-loser",
      "actor-loser",
      "owner-loser",
      "member-lifecycle:actor-master-1",
      "member-lifecycle:owner-master-1",
      "actor-master-1",
      "owner-master-1",
      "member-lifecycle:actor-master-2",
      "member-lifecycle:owner-master-2",
      "actor-master-2",
      "owner-master-2",
    ]);
    expect(mocks.tryPolicySet.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.lockMember.mock.invocationCallOrder[0],
    );
    expect(mocks.lockMember.mock.invocationCallOrder[3]).toBeLessThan(
      mocks.loadClaimed.mock.invocationCallOrder[0],
    );
    expect(mocks.loadPolicy).toHaveBeenCalledWith("lodge-after", expect.anything());
    expect(mocks.loadDependents).toHaveBeenCalledWith(
      {
        memberId: "owner-master-2",
        lodgeId: "lodge-after",
        nights: ["2026-07-03", "2026-07-04"],
      },
      expect.anything(),
    );
    // THE REFRESHED ACTOR, AND DELIBERATELY NOT THE OFFICER'S STORY (#3241,
    // `INV-HOST-053`). This row is about `source-after`; `dependent-after` is a
    // different booking the sweep reached because it shares the nights. It used
    // to be handed `OFFICER_OVERRIDE` and the officer's own private reason —
    // words about a stranding they authorised on a booking that is not this one.
    // What survives is the actor, because "who did the thing that revealed this"
    // is true of every booking in the sweep.
    expect(
      mocks.reconcile,
      "INV-HOST-053: an officer's private reason belongs to the booking they acted on",
    ).toHaveBeenCalledWith(
      {
        bookingId: "dependent-after",
        cause: "SYSTEM_CHANGE",
        actorMemberId: "actor-master-2",
        reason: null,
        yearEndMonth: 6,
      },
      expect.anything(),
    );
    expect(mocks.sourceBookingIsTerminal).toHaveBeenCalledWith(
      "source-after",
      expect.anything(),
    );
    expect(mocks.resolveIncidents).not.toHaveBeenCalled();
  });

  it("gives a declined move's story to the booking it is about and to no other", async () => {
    // #3241, `INV-HOST-053`. One row reaches every same-owner booking on its
    // nights, and §14 asks "is this booking covered NOW" rather than "did this
    // change uncover it" — so the sweep also finds bookings that were already
    // uncovered for reasons of their own. Handing them this row's cause told an
    // officer that a member had been asked about a booking nobody mentioned, and
    // corrupted the one count `INV-HOST-052` exists to keep honest: a club
    // counting declines would have counted this.
    const declined = {
      ...CLAIMED_ITEM,
      cause: "OWNER_DECLINED_LINKED_MOVE" as const,
      sourceBookingId: "booking-asked-about",
      actorMemberId: "owner-1",
      reason: "The member was asked whether to move this booking",
    };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([declined]).mockResolvedValue([]);
    mocks.lockMember.mockResolvedValue(0);
    mocks.loadClaimed.mockResolvedValue(declined);
    // The booking the offer named, and one of the member's own that merely shares
    // the nights.
    mocks.loadDependents.mockResolvedValue([
      "booking-asked-about",
      "booking-nobody-mentioned",
    ]);
    mocks.reconcile.mockResolvedValue({ action: "none" });

    await drainHostingCoverageReevaluations({}, makeDb());

    expect(mocks.reconcile).toHaveBeenCalledWith(
      {
        bookingId: "booking-asked-about",
        cause: "OWNER_DECLINED_LINKED_MOVE",
        actorMemberId: "owner-1",
        reason: "The member was asked whether to move this booking",
        yearEndMonth: 6,
      },
      expect.anything(),
    );
    expect(
      mocks.reconcile,
      "INV-HOST-053: a booking the offer never named must not be told a member declined it",
    ).toHaveBeenCalledWith(
      {
        bookingId: "booking-nobody-mentioned",
        cause: "SYSTEM_CHANGE",
        actorMemberId: "owner-1",
        reason: null,
        yearEndMonth: 6,
      },
      expect.anything(),
    );
  });

  it("treats a split pair as one booking, so §7's reason is not lost with it", async () => {
    // #3241, `INV-HOST-053`. A #738 split half never equals `sourceBookingId` —
    // `loadHostingCoverageSplitSiblingIds` excludes its own input — so confining a
    // row's story to that one id would hand the half a bare `SYSTEM_CHANGE`. That
    // matters most for an officer: the mandatory reason is stored ONLY on the
    // incident, the half carrying the non-member guests is often the uncovered
    // one, and its parent may have no violation to record anything against. So
    // the officer's reason would exist nowhere durable at all.
    const override = {
      ...CLAIMED_ITEM,
      cause: "OFFICER_OVERRIDE" as const,
      sourceBookingId: "booking-officer-acted-on",
      actorMemberId: "officer-1",
      reason: "Approved after speaking with the family",
    };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([override]).mockResolvedValue([]);
    mocks.lockMember.mockResolvedValue(0);
    mocks.loadClaimed.mockResolvedValue(override);
    mocks.loadDependents.mockResolvedValue(["booking-officer-acted-on"]);
    mocks.loadSplitSiblings.mockResolvedValue(["booking-split-half"]);
    mocks.reconcile.mockResolvedValue({ action: "none" });

    await drainHostingCoverageReevaluations({}, makeDb());

    expect(
      mocks.reconcile,
      "INV-HOST-053: the officer acted on the pair, so the half keeps the reason",
    ).toHaveBeenCalledWith(
      {
        bookingId: "booking-split-half",
        cause: "OFFICER_OVERRIDE",
        actorMemberId: "officer-1",
        reason: "Approved after speaking with the family",
        yearEndMonth: 6,
      },
      expect.anything(),
    );
  });

  it("leaves the opening to the row that owns the story", async () => {
    // #3241, `INV-HOST-053`. Both rows are written in ONE transaction, and
    // PostgreSQL gives every row in a transaction the same `now()` — so the claim
    // ordering by `enqueuedAt` cannot separate them and either can arrive first.
    // If this sweep opens the acknowledged booking's incident, the row that HAS
    // the officer's reason can only promote it afterwards, which moves §7's
    // mandatory reason off the OPENING event and onto an update. An officer
    // filtering the audit log for "incident opened" would then never see why.
    const sweep = {
      ...CLAIMED_ITEM,
      cause: "OFFICER_OVERRIDE" as const,
      sourceBookingId: "booking-officer-acted-on",
      actorMemberId: "officer-1",
      reason: "Spoke with the family",
    };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([sweep]).mockResolvedValue([]);
    mocks.lockMember.mockResolvedValue(0);
    mocks.loadClaimed.mockResolvedValue(sweep);
    mocks.loadDependents.mockResolvedValue([
      "booking-officer-acted-on",
      "booking-with-its-own-row",
    ]);
    mocks.storyPending.mockResolvedValue(new Set(["booking-with-its-own-row"]));
    mocks.reconcile.mockResolvedValue({ action: "none" });

    await drainHostingCoverageReevaluations({}, makeDb());

    const touched = mocks.reconcile.mock.calls.map(
      (call: unknown[]) => (call[0] as { bookingId: string }).bookingId,
    );
    expect(touched).toContain("booking-officer-acted-on");
    expect(
      touched,
      "INV-HOST-053: the booking with its own story row is left to that row",
    ).not.toContain("booking-with-its-own-row");
  });

  it("does NOT hand a split half a decision nobody asked its owner about", async () => {
    // The other side of the pair rule (#3241, `INV-HOST-053`). An override names
    // no set of bookings — the officer confirmed a change to one booking, and its
    // two halves are that booking — but a DECLINE is an answer about an exact set,
    // and every booking in that set already holds a row of its own. A half that
    // was not in the set is a booking the member was never shown, so inheriting
    // the decision through the pair would be this invariant's own defect wearing
    // a different hat, and would count as a decline nobody made.
    const declined = {
      ...CLAIMED_ITEM,
      cause: "OWNER_DECLINED_LINKED_MOVE" as const,
      sourceBookingId: "booking-asked-about",
      actorMemberId: "owner-1",
      reason: "The member was asked whether to move this booking",
    };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([declined]).mockResolvedValue([]);
    mocks.lockMember.mockResolvedValue(0);
    mocks.loadClaimed.mockResolvedValue(declined);
    mocks.loadDependents.mockResolvedValue(["booking-asked-about"]);
    mocks.loadSplitSiblings.mockResolvedValue(["booking-split-half"]);
    mocks.reconcile.mockResolvedValue({ action: "none" });

    await drainHostingCoverageReevaluations({}, makeDb());

    expect(
      mocks.reconcile,
      "INV-HOST-053: a half outside the asked-about set must not inherit the decision",
    ).toHaveBeenCalledWith(
      {
        bookingId: "booking-split-half",
        cause: "SYSTEM_CHANGE",
        actorMemberId: "owner-1",
        reason: null,
        yearEndMonth: 6,
      },
      expect.anything(),
    );
  });

  it("resolves a directly verified terminal source even when the bounded list omits it", async () => {
    const item = {
      ...CLAIMED_ITEM,
      sourceBookingId: "source-cancelled",
      actorMemberId: "officer-1",
    };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([item]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(item);
    mocks.loadPolicy.mockResolvedValue({
      hostScopes: { sameBookingOwner: false },
    });
    mocks.sourceBookingIsTerminal.mockResolvedValue(true);
    mocks.resolveIncidents.mockResolvedValue(1);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, incidentsResolved: 1 });
    expect(mocks.resolveIncidents).toHaveBeenCalledWith(
      {
        bookingId: "source-cancelled",
        resolution: "BOOKING_CANCELLED",
        actorMemberId: "officer-1",
      },
      expect.anything(),
    );
    expect(mocks.loadDependents).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("re-checks, never resolves, an active source the capped dependent list omitted (#5239)", async () => {
    const item = { ...CLAIMED_ITEM, sourceBookingId: "source-after-cap" };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([item]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(item);
    mocks.loadDependents.mockResolvedValue(
      Array.from({ length: 25 }, (_, index) => `dependent-${index + 1}`),
    );
    mocks.reconcile.mockResolvedValue({ action: "none" });
    mocks.sourceBookingIsTerminal.mockResolvedValue(false);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, incidentsResolved: 0 });
    // The row's own booking is re-checked even past the cap: a Group Trip
    // fan-out queued this row for it, and the kiosk trusts that it ran.
    expect(mocks.reconcile).toHaveBeenCalledTimes(26);
    expect(mocks.reconcile.mock.calls.at(-1)?.[0]).toMatchObject({
      bookingId: "source-after-cap",
    });
    expect(mocks.resolveIncidents).not.toHaveBeenCalled();
  });

  it("reconciles the bounded scope-on cohort and resolves its verified terminal source", async () => {
    const item = { ...CLAIMED_ITEM, sourceBookingId: "source-cancelled" };
    const dependents = Array.from(
      { length: 25 },
      (_, index) => `dependent-${index + 1}`,
    );
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([item]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(item);
    mocks.loadPolicy.mockResolvedValue({
      hostScopes: { sameBookingOwner: true },
    });
    mocks.loadDependents.mockResolvedValue(dependents);
    mocks.reconcile.mockResolvedValue({ action: "none" });
    mocks.sourceBookingIsTerminal.mockResolvedValue(true);
    mocks.resolveIncidents.mockResolvedValue(1);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, incidentsResolved: 1 });
    expect(mocks.reconcile).toHaveBeenCalledTimes(25);
    expect(mocks.reconcile.mock.calls.map(([input]) => input.bookingId)).toEqual(
      dependents,
    );
    expect(mocks.resolveIncidents).toHaveBeenCalledTimes(1);
    expect(mocks.resolveIncidents).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "source-cancelled",
        resolution: "BOOKING_CANCELLED",
      }),
      expect.anything(),
    );
  });

  it("leaves manual settlement work unclaimed for cron when only a live Xero read knows the year-end", async () => {
    mocks.providerFreeYearEnd.mockResolvedValueOnce(null);
    const result = await settleHostingCoverageAfterCommit({ yearEndMonth: "provider-free" }, makeDb());
    expect(result.claimed).toBe(0);
    expect(mocks.providerFreeYearEnd).toHaveBeenCalledOnce();
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.yearEndMonth).not.toHaveBeenCalled();
  });

  it("drains manual settlement at once under a June year-end known without reaching Xero", async () => {
    mocks.providerFreeYearEnd.mockResolvedValueOnce(6);
    mocks.loadPolicy.mockResolvedValue({ hostScopes: { sameBookingOwner: false } });
    mocks.reconcile.mockResolvedValue({ action: "none" });
    mocks.claim.mockReset().mockResolvedValueOnce([{ ...CLAIMED_ITEM, sourceBookingId: "source-1" }]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue({ ...CLAIMED_ITEM, sourceBookingId: "source-1" });
    const db = makeDb();
    const result = await settleHostingCoverageAfterCommit({ yearEndMonth: "provider-free" }, db);
    expect(mocks.providerFreeYearEnd).toHaveBeenCalledWith(db);
    expect(result.processed).toBe(1);
    expect(mocks.yearEndMonth).not.toHaveBeenCalled();
    expect(mocks.reconcile.mock.calls[0]?.[0]).toMatchObject({ yearEndMonth: 6 });
  });

  it("resolves the year-end once per drain, outside the items, and not for an empty queue (#5604)", async () => {
    // A cold worker's process cache says March. The drain must hand every item
    // the club's RESOLVED month, resolve it once for the run rather than per row,
    // and pay nothing for it when there is no work.
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValue([]);
    await drainHostingCoverageReevaluations({}, makeDb());
    expect(mocks.yearEndMonth).not.toHaveBeenCalled();

    const first = { ...CLAIMED_ITEM, sourceBookingId: "source-1" };
    const second = { ...CLAIMED_ITEM, id: "queue-2", sourceBookingId: "source-2" };
    mocks.claim.mockReset();
    mocks.claim
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second])
      .mockResolvedValue([]);
    mocks.loadClaimed.mockImplementation(async (claim: { id: string }) =>
      claim.id === second.id ? second : first,
    );
    mocks.loadPolicy.mockResolvedValue({ hostScopes: { sameBookingOwner: false } });
    mocks.reconcile.mockResolvedValue({ action: "none" });

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 2, processed: 2 });
    expect(mocks.yearEndMonth).toHaveBeenCalledTimes(1);
    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    for (const [params] of mocks.reconcile.mock.calls) {
      expect(params).toMatchObject({ yearEndMonth: 6 });
    }
  });

  it("reconciles exactly an active scope-off source without calling the fan-out or cancelling it", async () => {
    const item = { ...CLAIMED_ITEM, sourceBookingId: "source-active" };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([item]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(item);
    mocks.loadPolicy.mockResolvedValue({
      hostScopes: { sameBookingOwner: false },
    });
    mocks.sourceBookingIsTerminal.mockResolvedValue(false);
    mocks.reconcile.mockResolvedValue({ action: "none" });

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, incidentsResolved: 0 });
    expect(mocks.loadDependents).not.toHaveBeenCalled();
    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
    expect(mocks.reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "source-active" }),
      expect.anything(),
    );
    expect(mocks.resolveIncidents).not.toHaveBeenCalled();
  });

  it("claims the Group Trip sibling owners' items inline, not only the writer's (#3039)", async () => {
    // TWO DEFECTS, ONE PREDICATE, and both are behavioural rather than structural
    // because a source-text assertion cannot see either.
    //
    // THE FIRST: `settleHostingCoverageAfterCommit` resolved the written booking to ONE
    // owner and narrowed the claim to it, so every item the Group Trip fan-out had just
    // written for ANOTHER account was skipped and waited up to three hours for the
    // cron. Removing the widening leaves the file's own `const` line in place, so a
    // test that merely greps for a name passes — which is exactly what happened before
    // this test existed.
    //
    // THE SECOND WAS INTRODUCED BY THE OBVIOUS FIX. Widening to the sibling OWNERS put
    // no lower bound on the claim, and the claim is oldest-first, so a sibling owner
    // sitting on a dozen unrelated stale items filled every inline slot with THEIR
    // backlog — each fanning out again and each able to send a synchronous email —
    // inside the actor's request, while the actor's own fresh items went undrained.
    // That is the hazard the single-owner filter existed to prevent, reintroduced
    // across accounts. So the claim is keyed on the trip's dependent BOOKINGS: the only
    // cross-account items it can reach are items about bookings in this very trip.
    // The drain claims one row at a time, so the caller's bound shows up as HOW MANY
    // claims it makes rather than as a `limit` on any single call. An endless supply
    // of distinct items makes that observable.
    let serial = 0;
    mocks.claim.mockReset().mockImplementation(async () => {
      serial += 1;
      return [{ ...CLAIMED_ITEM, id: `queue-${serial}`, claimToken: `token-${serial}` }];
    });
    mocks.loadClaimed.mockImplementation(async (claim: { id: string; claimToken: string }) => ({
      ...CLAIMED_ITEM,
      ...claim,
    }));
    mocks.loadGroupDependents.mockResolvedValue(["joiner-a", "joiner-b"]);

    const result = await settleHostingCoverageAfterCommit(
      { bookingId: "booking-1" },
      makeCommitDb({ memberId: "owner-1", lodgeId: "lodge-a" }),
    );

    expect(mocks.claim).toHaveBeenCalled();
    const [options] = mocks.claim.mock.calls[0] as [Record<string, unknown>];
    expect(
      [...((options.sourceBookingIds as string[] | undefined) ?? [])].sort(),
      "INV-HOST-046 (docs/invariants/adult-member-hosting.md): the inline drain must claim the trip's own items, not only the written booking's owner",
    ).toEqual(["joiner-a", "joiner-b"]);
    // The writer's own owner arm SURVIVES beside it — the claim is "this owner's items,
    // or an item about one of these bookings" — so the booking's own item is still
    // drained inline exactly as it was.
    expect(options.memberId).toBe("owner-1");
    expect(
      options.memberIds,
      "INV-HOST-046: an OWNER-keyed cross-account claim lets a sibling's unrelated backlog starve the items this transaction just wrote",
    ).toBeUndefined();
    expect(options.lodgeId).toBe("lodge-a");
    // The larger inline bound, because this commit legitimately created more than one
    // item. A trip larger than this leaves its tail to the cron.
    expect(result.claimed).toBe(10);
  });

  it("leaves the single-owner claim exactly as it was when no trip is involved", async () => {
    // The ordinary case at every club, including one that HAS enabled the scope for a
    // booking in no trip: one owner, one lodge, the original small bound. This is the
    // half that says the widening is not a behaviour change for anybody else.
    let serial = 0;
    mocks.claim.mockReset().mockImplementation(async () => {
      serial += 1;
      return [{ ...CLAIMED_ITEM, id: `queue-${serial}`, claimToken: `token-${serial}` }];
    });
    mocks.loadClaimed.mockImplementation(async (claim: { id: string; claimToken: string }) => ({
      ...CLAIMED_ITEM,
      ...claim,
    }));
    mocks.loadGroupDependents.mockResolvedValue([]);

    const result = await settleHostingCoverageAfterCommit(
      { bookingId: "booking-1" },
      makeCommitDb({ memberId: "owner-1", lodgeId: "lodge-a" }),
    );

    const [options] = mocks.claim.mock.calls[0] as [Record<string, unknown>];
    expect(options.sourceBookingIds).toBeUndefined();
    expect(options.memberIds).toBeUndefined();
    expect(options.memberId).toBe("owner-1");
    expect(result.claimed).toBe(5);
  });

  // ALP-1092. Mutation: drop `bookingId` from the log and this goes red.
  it("names the booking when the drain itself fails, and still does not throw", async () => {
    const fault = new Error("claim failed");
    mocks.claim.mockReset().mockRejectedValue(fault);

    await expect(
      settleHostingCoverageAfterCommit(
        { bookingId: "booking-1" },
        makeCommitDb({ memberId: "owner-1", lodgeId: "lodge-a" }),
      ),
    ).resolves.toMatchObject({ claimed: 0 });

    expect(mocks.error).toHaveBeenCalledTimes(1);
    expect(mocks.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: fault, bookingId: "booking-1" }),
      "Inline same-owner hosting coverage drain failed; leaving it to the cron sweep",
    );
  });

  it("reconciles the source's #738 split half too, on the scope-off branch (#3039)", async () => {
    // INV-HOST-043's obligation to #3039, and the only place the drain can honour
    // it. A split child has NEITHER canonical Group Trip relation, so the group
    // dependent read matches its PARENT and not the child — and the child is the
    // half that carries the non-member guests, the rows the rule exists to judge.
    // Without this expansion the fan-out re-evaluates the one half with nothing to
    // judge and leaves the stranded half untouched.
    //
    // Scope-off is where the gap lives: with `SAME_BOOKING_OWNER` on, the
    // same-owner dependent predicate (owner + lodge + overlapping nights) already
    // matches a split half by construction, so nothing is owed there.
    const item = { ...CLAIMED_ITEM, sourceBookingId: "source-parent" };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([item]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(item);
    mocks.loadPolicy.mockResolvedValue({
      hostScopes: { sameBookingOwner: false, sameGroupTrip: true },
    });
    mocks.sourceBookingIsTerminal.mockResolvedValue(false);
    mocks.loadSplitSiblings.mockResolvedValue(["source-split-child"]);
    mocks.reconcile.mockResolvedValue({ action: "none" });

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1 });
    expect(mocks.loadDependents).not.toHaveBeenCalled();
    expect(mocks.loadSplitSiblings).toHaveBeenCalledWith(
      ["source-parent"],
      expect.anything(),
    );
    expect(mocks.reconcile.mock.calls.map(([input]) => input.bookingId)).toEqual([
      "source-parent",
      "source-split-child",
    ]);
  });

  it("does not expand split halves for a terminal scope-off source", async () => {
    // A cancelled or missing source is not happening, so nobody can restore cover
    // for it and neither half is a dependent. The expansion must stay on the
    // non-terminal arm, or the drain would reconcile the split halves of a stay that
    // has gone and then also resolve its incident as BOOKING_CANCELLED.
    const item = { ...CLAIMED_ITEM, sourceBookingId: "source-gone" };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([item]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(item);
    mocks.loadPolicy.mockResolvedValue({
      hostScopes: { sameBookingOwner: false, sameGroupTrip: true },
    });
    mocks.sourceBookingIsTerminal.mockResolvedValue(true);
    mocks.resolveIncidents.mockResolvedValue(1);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, incidentsResolved: 1 });
    expect(mocks.loadSplitSiblings).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("locks the sorted claimed identities before refresh when the drain wins", async () => {
    const claimed = {
      ...CLAIMED_ITEM,
      memberId: "member-z",
      actorMemberId: "member-a",
    };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([claimed]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(claimed);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, failed: 0 });
    expect(mocks.lockMember.mock.calls.map((call) => call[1])).toEqual([
      "member-lifecycle:member-a",
      "member-lifecycle:member-z",
      "member-a",
      "member-z",
    ]);
    expect(mocks.loadDependents).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: "member-z" }),
      expect.anything(),
    );
  });

  it("does no work when the exact claimed payload disappeared", async () => {
    mocks.loadClaimed.mockResolvedValue(null);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, failed: 0 });
    expect(mocks.loadPolicy).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("fails the exact claim when identities never stabilise", async () => {
    mocks.loadClaimed
      .mockResolvedValueOnce({
        ...CLAIMED_ITEM,
        memberId: "owner-2",
      })
      .mockResolvedValueOnce({
        ...CLAIMED_ITEM,
        memberId: "owner-3",
      })
      .mockResolvedValueOnce({
        ...CLAIMED_ITEM,
        memberId: "owner-4",
      });

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, failed: 1 });
    expect(mocks.loadClaimed).toHaveBeenCalledTimes(3);
    expect(mocks.loadPolicy).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue-1", claimToken: "claim-current" }),
      expect.stringContaining("did not stabilise"),
      expect.anything(),
    );
  });

  it("does not count work as processed when completion loses the exact claim", async () => {
    mocks.complete.mockResolvedValue(false);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, failed: 0 });
    expect(mocks.complete).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue-1", claimToken: "claim-current" }),
      expect.anything(),
    );
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: "queue-1" }),
      expect.stringContaining("claim was replaced"),
    );
  });

  it("rejects a replaced queue claimant before provider delivery and releases its notice", async () => {
    mocks.loadDependents.mockResolvedValue(["booking-1"]);
    mocks.reconcile.mockResolvedValue({
      action: "opened",
      incidentId: "incident-1",
      stateKey: "v1:state-a",
    });
    mocks.claimNotification.mockResolvedValue({
      incidentId: "incident-1",
      stateKey: "v1:state-a",
      claimToken: "notification-current",
    });
    mocks.renew.mockResolvedValue(false);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, notified: 0, failed: 0 });
    expect(mocks.renew).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue-1", claimToken: "claim-current" }),
      expect.anything(),
    );
    expect(mocks.loadNotificationDelivery).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.releaseNotification).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "notification-current" }),
      expect.anything(),
    );
  });

  it("parks a successor behind a crashed sender without burning an attempt, then retries", async () => {
    mocks.loadDependents.mockResolvedValue(["booking-1"]);
    mocks.reconcile.mockResolvedValue({
      action: "unchanged",
      incidentId: "incident-1",
      stateKey: "v1:state-a",
    });
    mocks.claimNotification.mockResolvedValue(null);
    mocks.pendingNotification.mockResolvedValue(true);

    const successor = await drainHostingCoverageReevaluations({}, makeDb());

    expect(successor).toMatchObject({ claimed: 1, processed: 0, notified: 0, failed: 0 });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.defer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue-1", claimToken: "claim-current" }),
      expect.anything(),
    );

    const retryItem = { ...CLAIMED_ITEM, claimToken: "claim-retry" };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([retryItem]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(retryItem);
    mocks.claimNotification.mockResolvedValue({
      incidentId: "incident-1",
      stateKey: "v1:state-a",
      claimToken: "notification-retry",
    });
    mocks.pendingNotification.mockResolvedValue(false);
    mocks.sendEmail.mockResolvedValue({
      status: "sent",
      emailLogId: "mail-retry",
      bookingId: "booking-1",
      messageId: "provider-retry",
    });

    const retry = await drainHostingCoverageReevaluations({}, makeDb());

    expect(retry).toMatchObject({ claimed: 1, processed: 1, notified: 1, failed: 0 });
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.completeNotification).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "notification-retry" }),
      expect.anything(),
    );
    expect(mocks.complete).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "claim-retry" }),
      expect.anything(),
    );
  });

  it("does not attribute a failure to a worker after its claim was replaced", async () => {
    mocks.loadPolicy.mockRejectedValue(new Error("reconciliation failed"));
    mocks.fail.mockResolvedValue(false);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, failed: 0 });
    expect(mocks.fail).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue-1", claimToken: "claim-current" }),
      "reconciliation failed",
      expect.anything(),
    );
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: "queue-1" }),
      expect.stringContaining("claim was replaced"),
    );
  });

  it.each([
    ["resolved incident", null],
    ["superseded or already-notified state", null],
  ])("calls no provider for a stale %s claim", async (_label, delivery) => {
    mocks.loadDependents.mockResolvedValue(["booking-1"]);
    mocks.reconcile.mockResolvedValue({
      action: "opened",
      incidentId: "incident-1",
      stateKey: "v1:state-a",
    });
    mocks.claimNotification.mockResolvedValue({
      incidentId: "incident-1",
      stateKey: "v1:state-a",
      claimToken: "notification-current",
    });
    mocks.loadNotificationDelivery.mockResolvedValue(delivery);
    mocks.releaseNotification.mockResolvedValue(false);
    mocks.pendingNotification.mockResolvedValue(false);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, notified: 0, failed: 0 });
    expect(mocks.loadNotificationDelivery).toHaveBeenCalledWith(
      {
        bookingId: "booking-1",
        incidentId: "incident-1",
        stateKey: "v1:state-a",
        claimToken: "notification-current",
      },
      expect.anything(),
    );
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.completeNotification).not.toHaveBeenCalled();
    expect(mocks.releaseNotification).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "notification-current" }),
      expect.anything(),
    );
    expect(mocks.pendingNotification).toHaveBeenCalledWith(
      expect.objectContaining({ incidentId: "incident-1", stateKey: "v1:state-a" }),
      expect.anything(),
    );
  });

  it("defers when a null delivery proves its notification token was replaced, then retries", async () => {
    mocks.loadDependents.mockResolvedValue(["booking-1"]);
    mocks.reconcile.mockResolvedValue({
      action: "unchanged",
      incidentId: "incident-1",
      stateKey: "v1:state-a",
    });
    mocks.claimNotification.mockResolvedValue({
      incidentId: "incident-1",
      stateKey: "v1:state-a",
      claimToken: "notification-stale",
    });
    mocks.loadNotificationDelivery.mockResolvedValue(null);
    // Worker B replaced N while A still owns Q. A cannot release B's token, and
    // B then crashes before success-stamping the still-pending exact state.
    mocks.releaseNotification.mockResolvedValue(false);
    mocks.pendingNotification.mockResolvedValue(true);

    const stale = await drainHostingCoverageReevaluations({}, makeDb());

    expect(stale).toMatchObject({ claimed: 1, processed: 0, notified: 0, failed: 0 });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(mocks.defer).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "claim-current" }),
      expect.anything(),
    );

    const retryItem = { ...CLAIMED_ITEM, claimToken: "claim-after-crash" };
    mocks.claim.mockReset();
    mocks.claim.mockResolvedValueOnce([retryItem]).mockResolvedValue([]);
    mocks.loadClaimed.mockResolvedValue(retryItem);
    mocks.claimNotification.mockResolvedValue({
      incidentId: "incident-1",
      stateKey: "v1:state-a",
      claimToken: "notification-after-crash",
    });
    mocks.loadNotificationDelivery.mockResolvedValue(DELIVERY);
    mocks.releaseNotification.mockResolvedValue(true);
    mocks.pendingNotification.mockResolvedValue(false);
    mocks.sendEmail.mockResolvedValue({
      status: "sent",
      emailLogId: "mail-after-crash",
      bookingId: "booking-1",
      messageId: "provider-after-crash",
    });

    const retry = await drainHostingCoverageReevaluations({}, makeDb());

    expect(retry).toMatchObject({ claimed: 1, processed: 1, notified: 1, failed: 0 });
    expect(mocks.completeNotification).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "notification-after-crash" }),
      expect.anything(),
    );
    expect(mocks.complete).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "claim-after-crash" }),
      expect.anything(),
    );
  });

  it("fails and releases the exact claims when the No-emails flag is unreadable", async () => {
    mocks.loadDependents.mockResolvedValue(["booking-1"]);
    mocks.reconcile.mockResolvedValue({
      action: "opened",
      incidentId: "incident-1",
      stateKey: "v1:state-a",
    });
    mocks.claimNotification.mockResolvedValue({
      incidentId: "incident-1",
      stateKey: "v1:state-a",
      claimToken: "notification-current",
    });
    mocks.sendEmail.mockResolvedValue({
      status: "withheld_for_booking",
      emailLogId: "mail-1",
      bookingId: "booking-1",
      reason: "booking_flag_unreadable",
    });

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, notified: 0, failed: 1 });
    expect(mocks.releaseNotification).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "notification-current" }),
      expect.anything(),
    );
    expect(mocks.fail).toHaveBeenCalledWith(
      expect.objectContaining({ id: "queue-1", claimToken: "claim-current" }),
      expect.stringContaining("could not be read"),
      expect.anything(),
    );
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  // #5298: a lost hand-over sent nothing, and this template keeps no copy for
  // the stranded-email sweep, so the outbox owns the retry.
  it("fails and releases the exact claims when the email's hand-over was lost", async () => {
    mocks.loadDependents.mockResolvedValue(["booking-1"]);
    mocks.reconcile.mockResolvedValue({ action: "opened", incidentId: "incident-1", stateKey: "v1:state-a" });
    mocks.claimNotification.mockResolvedValue({ incidentId: "incident-1", stateKey: "v1:state-a", claimToken: "notification-current" });
    mocks.sendEmail.mockResolvedValue({ status: "handover_lost", emailLogId: "mail-1" });

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, notified: 0, failed: 1 });
    expect(mocks.releaseNotification).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "notification-current" }),
      expect.anything(),
    );
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it.each([
    ["missing email", { ...DELIVERY, email: "" }, undefined],
    [
      "intentional No-emails suppression",
      DELIVERY,
      {
        status: "withheld_for_booking",
        emailLogId: "mail-1",
        bookingId: "booking-1",
        reason: "booking_no_emails",
      },
    ],
    [
      "recipient suppression",
      DELIVERY,
      {
        status: "suppressed",
        emailLogId: "mail-1",
        emailSuppressionId: "suppression-1",
        reason: "BOUNCE",
      },
    ],
  ])("keeps %s terminal while leaving the officer incident open", async (_label, delivery, emailOutcome) => {
    mocks.loadDependents.mockResolvedValue(["booking-1"]);
    mocks.reconcile.mockResolvedValue({
      action: "opened",
      incidentId: "incident-1",
      stateKey: "v1:state-a",
    });
    mocks.claimNotification.mockResolvedValue({
      incidentId: "incident-1",
      stateKey: "v1:state-a",
      claimToken: "notification-current",
    });
    mocks.loadNotificationDelivery.mockResolvedValue(delivery);
    if (emailOutcome) mocks.sendEmail.mockResolvedValue(emailOutcome);

    const result = await drainHostingCoverageReevaluations({}, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 1, notified: 0, failed: 0 });
    expect(mocks.releaseNotification).toHaveBeenCalledWith(
      expect.objectContaining({ claimToken: "notification-current" }),
      expect.anything(),
    );
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("claims serial work just in time instead of pre-leasing later rows", async () => {
    const later = {
      ...CLAIMED_ITEM,
      id: "queue-2",
      claimToken: "claim-later",
    };
    mocks.claim.mockReset();
    mocks.claim
      .mockResolvedValueOnce([{ ...CLAIMED_ITEM }])
      .mockResolvedValueOnce([later])
      .mockResolvedValue([]);

    const result = await drainHostingCoverageReevaluations({ limit: 2 }, makeDb());

    expect(result).toMatchObject({ claimed: 2, processed: 2, failed: 0 });
    expect(mocks.claim).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ limit: 1, excludeIds: [] }),
      expect.anything(),
    );
    expect(mocks.claim).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ limit: 1, excludeIds: ["queue-1"] }),
      expect.anything(),
    );
    expect(mocks.claim.mock.invocationCallOrder[1]).toBeGreaterThan(
      mocks.complete.mock.invocationCallOrder[0],
    );
  });

  it("excludes a released failure so one drain cannot burn it again", async () => {
    mocks.loadPolicy.mockRejectedValue(new Error("temporary failure"));

    const result = await drainHostingCoverageReevaluations({ limit: 5 }, makeDb());

    expect(result).toMatchObject({ claimed: 1, processed: 0, failed: 1 });
    expect(mocks.claim).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ limit: 1, excludeIds: ["queue-1"] }),
      expect.anything(),
    );
    expect(mocks.fail).toHaveBeenCalledTimes(1);
  });
});
