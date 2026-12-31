import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// #2266 (HIGH-1 defence in depth) — the review invariant is enforced at the
// DOORS, not only at the writers. A DRAFT carrying an unresolved admin review
// (requiresAdminReview with a non-APPROVED adminReviewStatus) must be refused
// by BOTH ways a draft becomes real money:
//
//  1. POST /api/bookings/[id]/confirm-draft   (the $0 confirm)
//  2. POST /api/payments/create-payment-intent (the pay step's DRAFT arm)
//
// The writers now park review-flagged drafts to AWAITING_REVIEW (create
// parity), so this state should no longer be creatable — these tests pin the
// fail-closed behaviour for any writer bug or legacy row, completing the lens
// scenario: own-guest removal leaves the booking minors-only, and neither the
// $0 confirm nor the pay attempt may land it PAID with review PENDING.

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  hasAdminAccess: vi.fn(),
  prismaBookingFindUnique: vi.fn(),
  prismaTransaction: vi.fn(),
  txBookingFindUnique: vi.fn(),
  txBookingUpdateMany: vi.fn(),
  txBookingUpdate: vi.fn(),
  txPaymentCreate: vi.fn(),
  checkCapacityForGuestRanges: vi.fn(),
  consumeStoredCreditElection: vi.fn(),
}));

const tx = {
  $executeRaw: vi.fn().mockResolvedValue(1),
  booking: {
    findUnique: mocks.txBookingFindUnique,
    updateMany: mocks.txBookingUpdateMany,
    update: mocks.txBookingUpdate,
  },
  // #3638: the pay route's mint attach re-reads the payment's source under
  // lock(1) before writing on this handle.
  payment: {
    create: mocks.txPaymentCreate,
    upsert: vi.fn().mockResolvedValue({ id: "payment-1" }),
    findUnique: vi.fn().mockResolvedValue(null),
  },
};

// The children's rule (`INV-HOST-058`): the real one, with the club's built-in choice and no split half.
vi.mock("@/lib/adult-supervision-party", async (importOriginal) =>
  (await import("./support/adult-supervision-double")).builtInSupervision(await importOriginal()));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));
// #2576 §9 widened this module's import graph: the path under test now reaches the
// hosting coverage drain, which pulls in the incident and email modules. Exports this
// partial mock never had to provide became reachable, so it spreads `importOriginal`
// over the real module and overrides only what it actually stubs — which is the shape
// that cannot break again the next time an edge is added.
vi.mock("@/lib/access-roles", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/access-roles")),
  hasAdminAccess: mocks.hasAdminAccess,
}));

// #2576 §9. Confirming a draft IS a confirmation, so the route now runs the shared
// hosting evaluator immediately before the PAID claim — and the evaluator reads the
// lodge policy through the claim's transaction client, which this suite drives with a
// fake carrying only the draft-review delegates. Mocked at the module boundary rather
// than widened, because this file's subject is the #2266 review doors; the hosting
// refusal on this route is pinned by `adult-member-hosting-call-sites.test.ts` (which
// asserts the route both uses the seam and catches its refusal above the generic
// branch) and by the hosting suites themselves.
vi.mock("@/lib/adult-member-hosting-review", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/adult-member-hosting-review");
  return {
    ...actual,
    reconcileAdultMemberHostingReviewWithSiblings: vi.fn(async () => ({
      action: "none" as const,
      violation: null,
      mode: null,
    })),
    // A pass-through spy, so a test can read which actor role the route hands
    // the hosting evaluator (#3603).
    hostingCoverageActorOptions: vi.fn(actual.hostingCoverageActorOptions),
  };
});

vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: vi.fn(async () => undefined),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findUnique: mocks.prismaBookingFindUnique },
    payment: { upsert: vi.fn().mockResolvedValue({ id: "payment-1" }) },
    promoRedemption: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    $transaction: mocks.prismaTransaction,
  },
}));
vi.mock("@/lib/lodges", () => ({
  getDefaultLodgeId: vi.fn().mockResolvedValue("lodge-1"),
}));
vi.mock("@/lib/capacity", () => ({
  acquireLodgeCapacityLock: vi.fn().mockResolvedValue(undefined),
  checkCapacityForGuestRanges: mocks.checkCapacityForGuestRanges,
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: vi
    .fn()
    .mockResolvedValue({ queueOperationId: null }),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/email", () => ({
  sendBookingConfirmedEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/membership-type-policy", () => ({
  assertMembershipTypeBookingAllowed: vi.fn().mockResolvedValue(undefined),
  getMembershipTypeBookingPolicyErrorBody: vi.fn(),
  MembershipTypeBookingPolicyError: class extends Error {},
  requiresPaidSubscriptionForMemberForBooking: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithGlobalLockHeld: vi.fn().mockResolvedValue(undefined),
  reconcileBedAllocationsForBookingWithLodgeLockHeld: vi.fn().mockResolvedValue(undefined),
}));
// create-payment-intent extras
vi.mock("@/lib/stripe", () => ({
  createPaymentIntent: vi.fn(),
  findOrCreateCustomer: vi.fn().mockResolvedValue({ id: "cus_test" }),
  getPaymentIntent: vi.fn(),
}));
vi.mock("@/lib/payment-reconciliation", () => ({
  markBookingPaymentSucceeded: vi.fn(),
}));
vi.mock("@/lib/booking-payment-flow", () => ({
  canCreateImmediatePaymentIntent: vi.fn().mockReturnValue(true),
}));
vi.mock("@/lib/payment-transactions", () => ({
  findPaymentTransactionByIntentId: vi.fn(),
  upsertPaymentIntentTransaction: vi.fn(),
}));
vi.mock("@/lib/booking-status", async (importOriginal) => ({
  // #3638: the mint attach reads the real payable-status rule.
  ...((await importOriginal()) as typeof import("@/lib/booking-status")),
  bookingHasCapacityOverride: vi.fn().mockReturnValue(false),
}));
vi.mock("@/lib/booking-payment-cleanup", () => ({
  queueSupersededPrimaryIntentCancellations: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/booking-modification-settlement", () => ({
  drainSupersededPrimaryIntents: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-booking-invoice-queue", () => ({
  queueXeroInvoiceForPaidBooking: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/member-credit", () => ({
  deriveBookingAppliedCreditCents: vi.fn().mockResolvedValue(0),
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  requireMemberCreditRecipient: (memberId: string | null) => {
    if (!memberId) throw new Error("no account to credit (#3369)");
    return memberId;
  },
}));
vi.mock("@/lib/booking-credit-election", () => ({
  consumeStoredCreditElection: mocks.consumeStoredCreditElection,
  settleFullyCreditCoveredBooking: vi.fn(),
  CreditCoveredSettlementConflictError: class extends Error {},
}));
vi.mock("@/lib/booking-events", () => ({
  recordBookingEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/booking-split-summary", () => ({
  getProvisionalNonMemberChildSummary: vi.fn().mockResolvedValue(null),
}));

import { POST as confirmDraftRoute } from "@/app/api/bookings/[id]/confirm-draft/route";
import { hostingCoverageActorOptions } from "@/lib/adult-member-hosting-review";
import { POST as createPaymentIntentRoute } from "@/app/api/payments/create-payment-intent/route";
import { bookingWrite } from "@/components/booking-control-refusals";
import { sendWrite, type RefusalAudience } from "@/hooks/refused-write";
import { sendBookingConfirmedEmail } from "@/lib/email";
import { enqueueXeroBookingInvoiceOperation } from "@/lib/xero-operation-outbox";

const MEMBER_ID = "member-1";
const BOOKING_ID = "draft-2266";

function flaggedDraft(overrides: Record<string, unknown> = {}) {
  return {
    id: BOOKING_ID,
    memberId: MEMBER_ID,
    lodgeId: "lodge-1",
    status: "DRAFT",
    hasNonMembers: false,
    organiserSettled: false,
    finalPriceCents: 0,
    discountCents: 0,
    promoAdjustmentCents: 0,
    checkIn: new Date("2026-08-14"),
    checkOut: new Date("2026-08-16"),
    creditElectionCents: null,
    draftExpiresAt: new Date("2026-08-01"),
    // The lens state: minors-only edit tripped the rule but a (hypothetical)
    // writer bug left the booking DRAFT instead of parking it.
    requiresAdminReview: true,
    adminReviewStatus: "PENDING",
    member: {
      id: MEMBER_ID,
      email: "aroha@example.com",
      firstName: "Aroha",
      lastName: "Ngata",
      ageTier: "ADULT",
    },
    guests: [{ id: "g1" }],
    payment: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: MEMBER_ID, roles: ["USER"] } });
  mocks.requireActiveSessionUser.mockResolvedValue(null);
  mocks.hasAdminAccess.mockReturnValue(false);
  mocks.checkCapacityForGuestRanges.mockResolvedValue({
    available: true,
    nightDetails: [],
  });
  mocks.prismaTransaction.mockImplementation(
    async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  );
  mocks.txBookingUpdateMany.mockResolvedValue({ count: 1 });
});

function confirmRequest() {
  return new NextRequest(
    `http://localhost/api/bookings/${BOOKING_ID}/confirm-draft`,
    { method: "POST" },
  );
}

function payRequest() {
  return new NextRequest("http://localhost/api/payments/create-payment-intent", {
    method: "POST",
    body: JSON.stringify({ bookingId: BOOKING_ID }),
    headers: { "Content-Type": "application/json" },
  });
}

// #4738: a $0 confirmation's lines and R01 are proved against PostgreSQL
// (zero-price-confirmation.realdb.test.ts); here only the call is observed.
const confirmationLedger = vi.hoisted(() => ({
  postStoredBookingConfirmationLedgerLines: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));
vi.mock("@/lib/booking-ledger-confirmation-sync", () => confirmationLedger);
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ journal: "context" })),
}));

describe("#2266 door 1 — confirm-draft refuses an unresolved review", () => {
  it("refuses a $0 confirm on a review-PENDING draft, writing nothing", async () => {
    mocks.prismaBookingFindUnique.mockResolvedValue(flaggedDraft());

    const res = await confirmDraftRoute(confirmRequest(), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/admin review/i);
    // The refusal happens at the door: no transaction, no payment, no status.
    expect(mocks.prismaTransaction).not.toHaveBeenCalled();
    expect(mocks.txPaymentCreate).not.toHaveBeenCalled();
  });

  it("also refuses a review-REJECTED draft (fail closed on any non-APPROVED state)", async () => {
    mocks.prismaBookingFindUnique.mockResolvedValue(
      flaggedDraft({ adminReviewStatus: "REJECTED" }),
    );

    const res = await confirmDraftRoute(confirmRequest(), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });

    expect(res.status).toBe(409);
  });

  it("still confirms an APPROVED-review $0 draft (the review is resolved)", async () => {
    const draft = flaggedDraft({ adminReviewStatus: "APPROVED" });
    mocks.prismaBookingFindUnique.mockResolvedValue(draft);
    mocks.txBookingFindUnique.mockResolvedValue({
      ...draft,
      guests: [{ id: "g1", nights: [] }],
    });
    mocks.txBookingUpdate.mockResolvedValue(draft);
    mocks.txPaymentCreate.mockResolvedValue({ id: "pay-1" });

    const res = await confirmDraftRoute(confirmRequest(), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });

    expect(res.status).toBe(200);
    // #4738: the $0 draft's confirmation posts once, in the transaction that marks it PAID.
    expect(confirmationLedger.postStoredBookingConfirmationLedgerLines).toHaveBeenCalledTimes(1);
    expect(confirmationLedger.postStoredBookingConfirmationLedgerLines.mock.calls[0]!.slice(1)).toEqual([BOOKING_ID, { journal: "context" }]);
    expect(mocks.txBookingUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PAID" }),
      }),
    );
  });
});

/**
 * ALP-1087: each condition is checked before the locks and again under them, and
 * a member who meets it is told the same thing either way. A refusal under the
 * locks used to be a bare `Error`, so it became a 500, which the screen rightly
 * words as an unknown outcome.
 */
describe("ALP-1087 — confirm-draft says why it refused", () => {
  const draft = () => flaggedDraft({ requiresAdminReview: false, adminReviewStatus: null });
  const confirm = () => confirmDraftRoute(confirmRequest(), { params: Promise.resolve({ id: BOOKING_ID }) });

  const CHECKED_TWICE: Array<[string, Record<string, unknown> | null, number, string]> = [
    ["is no longer a draft", { status: "PAID" }, 400, "Booking is not a draft"],
    ["has been deleted", null, 404, "Booking not found"],
    [
      "needs admin review",
      { requiresAdminReview: true, adminReviewStatus: "PENDING" },
      409,
      "This booking needs admin review before it can be confirmed",
    ],
    ["is no longer free", { finalPriceCents: 12_000 }, 400, "Use the payment flow to complete non-zero bookings"],
  ];
  const NO_BEDS = "Not enough beds available for your dates.";

  /** The draft passes the outer checks, and `change` is what the locks then reveal. */
  function changedUnderTheLocks(change: Record<string, unknown> | null) {
    mocks.prismaBookingFindUnique.mockResolvedValue(draft());
    mocks.txBookingFindUnique.mockImplementation(async (args: { select?: unknown }) =>
      args.select
        ? { lodgeId: "lodge-1" }
        : change && { ...draft(), ...change, guests: [{ id: "g1", nights: [] }] },
    );
  }

  async function expectRolledBackWithNothingWritten() {
    expect(mocks.prismaTransaction).toHaveBeenCalledTimes(1);
    await expect(mocks.prismaTransaction.mock.results[0]!.value).rejects.toThrow();
    expect(mocks.txPaymentCreate).not.toHaveBeenCalled();
    expect(mocks.txBookingUpdate).not.toHaveBeenCalled();
    expect(confirmationLedger.postStoredBookingConfirmationLedgerLines).not.toHaveBeenCalled();
    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
    expect(enqueueXeroBookingInvoiceOperation).not.toHaveBeenCalled();
  }

  it.each(CHECKED_TWICE)("before the locks, when the booking %s", async (_label, change, status, sentence) => {
    mocks.prismaBookingFindUnique.mockResolvedValue(change && { ...draft(), ...change });

    const res = await confirm();

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: sentence });
    expect(mocks.prismaTransaction).not.toHaveBeenCalled();
  });

  // The route's real reply, through the screen's real wording.
  describe.each<RefusalAudience>(["member", "admin"])("under the locks, as the %s reads it", (audience) => {
    beforeEach(() => {
      if (audience === "member") return;
      mocks.auth.mockResolvedValue({ user: { id: "officer-1", roles: ["ADMIN"] } });
      mocks.hasAdminAccess.mockReturnValue(true);
    });
    const press = () => sendWrite(confirm, bookingWrite(audience, "confirmDraft"));

    it.each(CHECKED_TWICE)("when the booking %s", async (_label, change, status, sentence) => {
      changedUnderTheLocks(change);

      expect(await press()).toMatchObject({ ok: false, status, message: sentence });
      await expectRolledBackWithNothingWritten();
    });

    it("when the lodge has filled", async () => {
      changedUnderTheLocks({});
      mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: false, nightDetails: [] });

      expect(await press()).toMatchObject({ ok: false, status: 409, message: NO_BEDS });
      await expectRolledBackWithNothingWritten();
    });
  });

  it("leaves an unexpected error to become a 500, never a refusal", async () => {
    changedUnderTheLocks({});
    const fault = new Error("connect ECONNREFUSED 10.0.0.4");
    mocks.txPaymentCreate.mockRejectedValueOnce(fault);

    await expect(confirm()).rejects.toBe(fault);
  });
});

/**
 * #3603: the confirm route hands the hosting evaluator an actor role, and "ADMIN"
 * there is officer authority. It must be the role derived from access roles and
 * `canLogin`, never the legacy `Member.role` claim, which neither reflects the
 * access-role rows nor clears when login is switched off.
 */
describe("confirm-draft derives the hosting actor role from access roles (#3603)", () => {
  async function confirmAs(user: Record<string, unknown>) {
    const draft = flaggedDraft({ adminReviewStatus: "APPROVED" });
    mocks.prismaBookingFindUnique.mockResolvedValue(draft);
    mocks.txBookingFindUnique.mockResolvedValue({
      ...draft,
      guests: [{ id: "g1", nights: [] }],
    });
    mocks.txBookingUpdate.mockResolvedValue(draft);
    mocks.txPaymentCreate.mockResolvedValue({ id: "pay-1" });
    mocks.auth.mockResolvedValue({ user: { id: MEMBER_ID, ...user } });

    const res = await confirmDraftRoute(confirmRequest(), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });
    expect(res.status).toBe(200);
    return vi.mocked(hostingCoverageActorOptions).mock.calls.at(-1)?.[0]?.actorRole;
  }

  it("ignores a legacy ADMIN claim that the access roles do not carry", async () => {
    await expect(
      confirmAs({ role: "ADMIN", accessRoles: ["USER"], canLogin: true }),
    ).resolves.toBe("USER");
  });

  it("grants no officer role to a claim that says login is switched off", async () => {
    await expect(
      confirmAs({ role: "ADMIN", accessRoles: ["ADMIN"], canLogin: false }),
    ).resolves.toBe("USER");
  });

  it("passes ADMIN for a Full Admin with login enabled", async () => {
    await expect(
      confirmAs({ role: "USER", accessRoles: ["ADMIN"], canLogin: true }),
    ).resolves.toBe("ADMIN");
  });
});

describe("#2266 door 2 — create-payment-intent's DRAFT arm refuses an unresolved review", () => {
  it("refuses the pay attempt with a 409 and advances nothing", async () => {
    const draft = flaggedDraft({ finalPriceCents: 10_000 });
    mocks.prismaBookingFindUnique.mockResolvedValue(draft);
    mocks.txBookingFindUnique.mockResolvedValue({
      ...draft,
      guests: [{ id: "g1", nights: [] }],
    });

    const res = await createPaymentIntentRoute(payRequest());

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe(
      "An officer needs to look at this booking before it can be paid. No money was taken.",
    );
    // The DRAFT -> PAYMENT_PENDING claim never ran and no election was
    // consumed: the member's credit stays untouched behind the refusal.
    expect(mocks.txBookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.consumeStoredCreditElection).not.toHaveBeenCalled();
  });

  it("lets an APPROVED-review draft proceed to the DRAFT -> PAYMENT_PENDING claim", async () => {
    const draft = flaggedDraft({
      finalPriceCents: 10_000,
      adminReviewStatus: "APPROVED",
    });
    mocks.prismaBookingFindUnique.mockResolvedValue(draft);
    mocks.txBookingFindUnique.mockResolvedValue({
      ...draft,
      guests: [{ id: "g1", nights: [] }],
    });
    mocks.consumeStoredCreditElection.mockResolvedValue(null);
    const { createPaymentIntent } = await import("@/lib/stripe");
    (createPaymentIntent as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "pi_test",
      client_secret: "secret_test",
    });

    const res = await createPaymentIntentRoute(payRequest());

    expect(res.status).toBe(200);
    expect(mocks.txBookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: BOOKING_ID, status: "DRAFT" },
        data: expect.objectContaining({ status: "PAYMENT_PENDING" }),
      }),
    );
  });
});
