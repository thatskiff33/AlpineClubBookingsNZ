import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BookingEventType, BookingStatus, PaymentStatus } from "@prisma/client";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    paymentLink: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
    },
    payment: {
      upsert: vi.fn(),
      // #3638: the attach re-reads the payment's source under lock(1).
      findUnique: vi.fn(),
      // #4145: a card refund closed "Paid another way" reads what its payment's refunds made.
      findMany: vi.fn().mockResolvedValue([]),
    },
    booking: {
      findUnique: vi.fn(),
    },
    // #3750: the link charges what the booking owes, net of applied credit.
    memberCredit: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: null } }),
    },
    // #2258: the withheld-send audit row (written at most once per booking).
    emailLog: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "emaillog-1" }),
    },
    bookingEvent: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    lodge: {
      findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }),
    },
    // #4097: a cancelled booking's card refund shortfall tasks, and #4516: a still-owed rest's close record; none here.
    refundRequest: { findFirst: vi.fn(async () => null) }, // ALP-1230: no refund on hold
    manualRefundTask: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      // #4145: a card refund row's "Paid another way" close record.
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // #4300: the superseded-intent check reads the intent's own ledger row; none by default.
    paymentTransaction: {
      findUnique: vi.fn().mockResolvedValue(null),
      // #5470: the clear of an officer's "do not notify" when the payer takes an intent over.
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    paymentRecoveryOperation: {
      // #4300: the superseded-intent check before a succeeded intent settles; none by default.
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      // #4125: a cancelled booking's card refund rows; none here.
      findMany: vi.fn().mockResolvedValue([]),
    },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  },
}));

vi.mock("@/lib/stripe", () => ({
  createPaymentIntent: vi.fn(),
  findOrCreateCustomer: vi.fn(),
  getPaymentIntent: vi.fn(),
  // #3638: a refused attach cancels the intent it minted.
  cancelPaymentIntentIfCancellableWithResult: vi.fn().mockResolvedValue({
    paymentIntent: { id: "pi_orphan", status: "canceled" },
    canceled: true,
  }),
}));

vi.mock("@/lib/email", () => ({
  // #2265 (#2319 door 1): the operator alert raised when a link refuses a
  // booking that still carries an unconsumed credit election.
  sendAdminPaymentFailureAlert: vi.fn().mockResolvedValue(undefined),
  sendBookingRequestApprovedEmail: vi
    .fn()
    .mockResolvedValue({ status: "sent", emailLogId: "log-1", messageId: null }),
  sendSplitGuestPaymentLinkEmail: vi
    .fn()
    .mockResolvedValue({ status: "sent", emailLogId: "log-2", messageId: null }),
}));

vi.mock("@/lib/payment-reconciliation", () => ({
  markBookingPaymentSucceeded: vi.fn(),
}));

// #5433: the payment-link recovery asks the settle for the confirmation's owed
// marker and delivers it through the owed notice (proved in
// paid-booking-confirmation-notice.test.ts and paid-booking-confirmation.realdb.test.ts).
const confirmation = vi.hoisted(() => ({
  deliver: vi.fn(), sendUnrecorded: vi.fn(),
  marker: { id: "booking-confirmed:booking-1:1782864000000", kind: "booking-confirmed", subjectId: "booking-1", eventAt: new Date("2026-07-01T00:00:00.000Z"), variant: null, payload: null },
}));
vi.mock("@/lib/paid-booking-confirmation-notice", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/paid-booking-confirmation-notice")),
  deliverPaidBookingConfirmation: confirmation.deliver,
  sendUnrecordedPaidBookingConfirmation: confirmation.sendUnrecorded,
}));

vi.mock("@/lib/booking-payment-cleanup", () => ({
  queueSupersededPrimaryIntentCancellations: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/payment-transactions", () => ({
  findPaymentTransactionByIntentId: vi.fn().mockResolvedValue(null),
  upsertPaymentIntentTransaction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/capacity", () => ({
  checkCapacityForGuestRanges: vi.fn(),
  acquireLodgeCapacityLock: vi.fn().mockResolvedValue(undefined),
}));

const { loadEffectiveModuleFlagsMock, queueXeroInvoiceForPaidBookingMock } = vi.hoisted(() => ({
  loadEffectiveModuleFlagsMock: vi.fn(),
  queueXeroInvoiceForPaidBookingMock: vi.fn(),
}));
// Partial-mock so the module's other exports stay intact for transitive imports.
vi.mock("@/lib/module-settings", async () => {
  const actual = (await vi.importActual("@/lib/module-settings")) as typeof import("@/lib/module-settings");
  return { ...actual, loadEffectiveModuleFlags: loadEffectiveModuleFlagsMock };
});

vi.mock("@/lib/xero-booking-invoice-queue", () => ({
  queueXeroInvoiceForPaidBooking: queueXeroInvoiceForPaidBookingMock,
}));

// #4069 stage 2: the pay link reads the one cash-cover answer in its snapshot.
vi.mock("@/lib/booking-cash-evidence", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-cash-evidence")),
  readBookingCashCover: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// #3567: the club's format is resolved through this double so a test can make
// the club's currency one no card can be charged in. Its default (beforeEach
// below) is the house fixture, so every other case reads the format it always did.
const clubFormatMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/club-format-server", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-format-server")),
  clubFormatValues: (...a: unknown[]) => clubFormatMock(...a),
}));

import { prisma } from "@/lib/prisma";
import {
  cancelPaymentIntentIfCancellableWithResult,
  createPaymentIntent,
  findOrCreateCustomer,
  getPaymentIntent,
} from "@/lib/stripe";
import { markBookingPaymentSucceeded } from "@/lib/payment-reconciliation";
import {
  BELOW_STRIPE_MINIMUM_CODE,
  BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE,
  STRIPE_MINIMUM_AMOUNT_CENTS,
} from "@/lib/stripe-charge-currency";
import {
  findPaymentTransactionByIntentId,
  upsertPaymentIntentTransaction,
} from "@/lib/payment-transactions";
import { checkCapacityForGuestRanges } from "@/lib/capacity";
import { hashActionToken, issueActionToken } from "@/lib/action-tokens";
import {
  sendAdminPaymentFailureAlert,
  sendBookingRequestApprovedEmail,
  sendSplitGuestPaymentLinkEmail,
} from "@/lib/email";
import { requireClubTimeZone } from "@/lib/club-time";
import {
  resolvePaymentLink,
  revokePaymentLinkById,
  revokePaymentLinksForBooking,
} from "@/lib/payment-link";
import { getPaymentLinkContext } from "@/lib/payment-link-context";
import { readBookingCashCover } from "@/lib/booking-cash-evidence";
import { fixtureCashCover } from "./support/narrative-snapshot-double";
import { cancellationCreditRestoreWhere } from "@/lib/member-credit-booking-rows";
import { netCollectedCaptureEvidenceSelect } from "@/lib/additional-ledger-gap";
import { givenCardRefundPaidInPart, type CardRefundReadFakes } from "./support/card-refund-paid-in-part";
import { reissuePaymentLinkForToken } from "@/lib/payment-link-reissue";
import { createPaymentIntentForPaymentLink } from "@/lib/payment-link-intent";
import {
  issueSplitGuestPaymentLink,
  mintSplitGuestPaymentLinkIfAbsent,
  prepareSplitGuestPaymentLinkReissue,
} from "@/lib/payment-link-split-guest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";
import { BOOKING_ALREADY_PAID_CODE, PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY, SWITCHED_TO_INTERNET_BANKING_BODY } from "@/lib/payment-recovery-contract";
import { OPEN_REVIEW_BLOCKS_PAYMENT_BODY } from "@/lib/open-review-payment-refusal";
import { UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE } from "@/lib/stripe-charge-currency";

const mockedFindUnique = vi.mocked(prisma.paymentLink.findUnique);
const mockedUpdate = vi.mocked(prisma.paymentLink.update);
const mockedUpdateMany = vi.mocked(prisma.paymentLink.updateMany);
const mockedBookingEventFindMany = vi.mocked(prisma.bookingEvent.findMany);
const mockedTransaction = vi.mocked(prisma.$transaction);
const mockedCashCover = vi.mocked(readBookingCashCover);
const mockedGetPaymentIntent = vi.mocked(getPaymentIntent);
const mockedCreatePaymentIntent = vi.mocked(createPaymentIntent);
const mockedFindOrCreateCustomer = vi.mocked(findOrCreateCustomer);
const mockedMarkSucceeded = vi.mocked(markBookingPaymentSucceeded);
const mockedFindPaymentTransaction = vi.mocked(
  findPaymentTransactionByIntentId,
);
const mockedUpsertPaymentIntentTransaction = vi.mocked(
  upsertPaymentIntentTransaction,
);
const mockedCheckCapacity = vi.mocked(checkCapacityForGuestRanges);

const RAW_TOKEN = issueActionToken().token;

function baseLink(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "link-1",
    bookingId: "booking-1",
    bookingRequestId: "req-1",
    tokenHash: hashActionToken(RAW_TOKEN),
    revokedAt: null,
    usedAt: null,
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    booking: baseBooking(),
    ...overrides,
  };
}

/**
 * This suite's bookings check in on 2026-08-01, and `reissuePaymentLinkForToken`
 * refuses a stay whose dates have already passed — read from the REAL clock. Left
 * unpinned the whole file went red on 2 August 2026 with nothing in any diff to
 * blame, which is the signature that gets written off as an environment flake
 * (#2426, #2401, #2443 are the same class; this is the fourth instance).
 *
 * Pin the clock a comfortable distance before the fixtures so "these dates are
 * still in the future" stays the intended scenario for good. Only `Date` is
 * faked, so real timers still drive any awaited promise. 2026-07-01T00:00:00Z
 * reads as 1 July in NZ (12:00 NZST) and in UTC alike, so the pinned "today"
 * does not depend on the runner's own zone.
 */
const FIXED_NOW = new Date("2026-07-01T00:00:00.000Z");

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
});

afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  clubFormatMock.mockResolvedValue(CLUB_FORMAT_TEST);
});

function baseBooking(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "booking-1",
    memberId: "member-1",
    status: BookingStatus.PENDING,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    finalPriceCents: 12000,
    deletedAt: null,
    member: { id: "member-1", email: "tara@example.com", firstName: "Tara", lastName: "Tester" },
    guests: [{ id: "guest-1" }],
    payment: null,
    parentBookingId: null,
    groupBookingJoin: null,
    // #2919: the pay page names the booking's own lodge, so the record the
    // narrative context is built from carries it.
    lodgeId: "lodge-1",
    lodge: { name: "Default Lodge" },
    ...overrides,
  };
}

describe("resolvePaymentLink", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects tokens that are not 64-char hex without a DB lookup", async () => {
    await expect(resolvePaymentLink("not-a-token")).rejects.toMatchObject({ status: 404 });
    expect(mockedFindUnique).not.toHaveBeenCalled();
  });

  it("returns a generic 404 for an unknown token", async () => {
    mockedFindUnique.mockResolvedValue(null);
    await expect(resolvePaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 404 });
  });

  it("returns a generic 404 when the booking has been soft-deleted", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: baseBooking({ deletedAt: new Date() }) }) as never
    );
    await expect(resolvePaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 404 });
  });

  it("returns 410 for a revoked link", async () => {
    mockedFindUnique.mockResolvedValue(baseLink({ revokedAt: new Date() }) as never);
    await expect(resolvePaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 410 });
  });

  it("returns 410 for a used link on a booking that isn't PAID", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ usedAt: new Date(), booking: baseBooking({ status: BookingStatus.PENDING }) }) as never
    );
    await expect(resolvePaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 410 });
  });

  it("returns 410 for an expired link on a booking that isn't PAID", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ expiresAt: new Date("2000-01-01T00:00:00.000Z") }) as never
    );
    await expect(resolvePaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 410 });
  });

  it("allows a used/expired link through when the booking is already PAID (idempotent paid view)", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        usedAt: new Date(),
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({ status: BookingStatus.PAID }),
      }) as never
    );
    const link = await resolvePaymentLink(RAW_TOKEN);
    expect(link.booking.status).toBe(BookingStatus.PAID);
  });

  it("looks up the link by the hash of the supplied token, not the raw token", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    await resolvePaymentLink(RAW_TOKEN);
    expect(mockedFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: hashActionToken(RAW_TOKEN) } })
    );
  });
});

/**
 * #4069 stage 2: a card payment captured in full, as the real settle leaves it -
 * the mirror and its one captured ledger row agree - so the cash cover reads
 * `covered`. A paid status with no such payment is not paid.
 */
const CAPTURED_CARD_PAYMENT = {
  id: "pay-1",
  source: "STRIPE",
  status: PaymentStatus.SUCCEEDED,
  amountCents: 12000,
  refundedAmountCents: 0,
  changeFeeCents: null,
  _count: { transactions: 1 },
  transactions: [
    { id: "tx-1", stripePaymentIntentId: "pi_1", kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: 12000, refundedAmountCents: 0, reason: null },
  ],
  dashboardRefundAnswers: [],
  recoveryOperations: [],
  refunds: [],
};

describe("getPaymentLinkContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedBookingEventFindMany.mockResolvedValue([] as never);
    // #4069 stage 2: the money facts are read in one read-only snapshot, of the
    // booking the link loaded; its cash cover is the real pure answer over it.
    mockedTransaction.mockImplementation((async (run: (tx: unknown) => unknown) => run(prisma)) as never);
    vi.mocked(prisma.booking.findUnique).mockImplementation((async () => {
      const loaded = mockedFindUnique.mock.results.at(-1)?.value as Promise<{ booking?: unknown } | null> | undefined;
      return (await loaded)?.booking ?? null;
    }) as never);
    mockedCashCover.mockImplementation(fixtureCashCover);
    // Read twice in the snapshot (the pay step's figure and the cash cover), so a case sets it for the whole call.
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue({ _sum: { amountCents: null } } as never);
    // Internet Banking module on by default.
    loadEffectiveModuleFlagsMock.mockResolvedValue({
      xeroIntegration: true,
      internetBankingPayments: true,
    });
  });

  it("returns a payable context for a PENDING booking without marking the link used", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("payable");
    expect(context.payable?.amountCents).toBe(12000);
    expect(context.payable?.status).toBe(BookingStatus.PENDING);
    // Internet Banking is on, so the bank-transfer reference is offered.
    expect(context.payable?.internetBankingReference).toBe("BOOKING-BOOKING-");
    expect(context.narrative.message).toContain("$120.00");
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  // #3955 round 3 (`INV-PAY-119`): the page quotes what the link's intent
  // charges — price plus a recorded change fee, less applied credit.
  it("quotes the amount owed, not the bare price", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          status: BookingStatus.PAYMENT_PENDING,
          payment: { id: "pay-1", source: "STRIPE", status: PaymentStatus.PENDING, changeFeeCents: 2500 },
        }),
      }) as never
    );
    // $30 of account credit applied: 120.00 + 25.00 - 30.00.
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue({ _sum: { amountCents: -3000 } } as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.payable?.amountCents).toBe(11500);
    expect(context.narrative.message).toContain("$115.00");
  });

  it("says there is nothing to pay, and offers no payment or fresh link, when credit covers what is owed", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        expiresAt: new Date("2026-06-01T00:00:00.000Z"),
        booking: baseBooking({ status: BookingStatus.PAYMENT_PENDING }),
      }) as never
    );
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue({ _sum: { amountCents: -12000 } } as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("nothing_to_pay");
    expect(context.payable).toBeNull();
    expect(context.canRequestFreshLink).toBe(false);
    expect(context.narrative.headline).toBe("Nothing to pay");
    expect(context.narrative.message).toContain("the account credit applied to it covers what it owes");
  });

  // #3955 round 4 (finding 5): the credit is named only where some is applied.
  it("says there is nothing to pay without naming credit when none is applied", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        expiresAt: new Date("2026-06-01T00:00:00.000Z"),
        booking: baseBooking({ status: BookingStatus.PAYMENT_PENDING, finalPriceCents: 0 }),
      }) as never
    );
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue({ _sum: { amountCents: null } } as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("nothing_to_pay");
    expect(context.narrative.message).toMatch(/has nothing left to pay\.$/);
    expect(context.narrative.message).not.toContain("credit");
  });

  // #3638 delta D4: a switched booking's link page offers no card and keeps
  // its bank-transfer details, even if the module has since been turned off.
  it("offers card payment on an ordinary payable booking", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.payable?.cardPaymentAvailable).toBe(true);
  });

  it("offers no card payment on a booking switched to Internet Banking, and still shows its reference", async () => {
    loadEffectiveModuleFlagsMock.mockResolvedValue({
      xeroIntegration: true,
      internetBankingPayments: false,
    });
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          status: BookingStatus.PAYMENT_PENDING,
          payment: {
            id: "pay-1",
            source: "INTERNET_BANKING",
            status: PaymentStatus.PENDING,
            stripePaymentIntentId: null,
          },
        }),
      }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.payable?.cardPaymentAvailable).toBe(false);
    expect(context.payable?.internetBankingReference).toBe("BOOKING-BOOKING-");
  });

  // #2919: the public pay page's confirmation copy used to name the club's
  // DEFAULT lodge because the context carried no lodge at all. A booking at a
  // non-default lodge must come back naming that lodge.
  it("carries the booking's own lodge name, not the club default", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          lodgeId: "lodge-2",
          lodge: { name: "Second Lodge" },
        }),
      }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.lodgeName).toBe("Second Lodge");
  });

  it("asks the database for the booking's lodge name and nothing else about the lodge", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);

    await getPaymentLinkContext(RAW_TOKEN);

    const include = mockedFindUnique.mock.calls[0]?.[0] as unknown as {
      include: { booking: { include: Record<string, unknown> } };
    };
    // Name only — a token-authenticated public surface must never pull the
    // lodge's door code or travel note along with it.
    expect(include.include.booking.include.lodge).toEqual({
      select: { name: true },
    });
  });

  it("omits the internet banking reference when the module is off", async () => {
    loadEffectiveModuleFlagsMock.mockResolvedValue({
      xeroIntegration: false,
      internetBankingPayments: false,
    });
    mockedFindUnique.mockResolvedValue(baseLink() as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("payable");
    expect(context.payable?.internetBankingReference).toBeUndefined();
  });

  it("returns a paid context and marks the link as used for a PAID booking", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: baseBooking({ status: BookingStatus.PAID, payment: CAPTURED_CARD_PAYMENT }) }) as never
    );
    mockedUpdate.mockResolvedValue({} as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("paid");
    expect(context.payable).toBeNull();
    expect(mockedUpdate).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: { usedAt: expect.any(Date) },
    });
  });

  it("treats a COMPLETED booking like PAID (no 'already used' error) and marks the link used", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        usedAt: new Date(),
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({ status: BookingStatus.COMPLETED, payment: CAPTURED_CARD_PAYMENT }),
      }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("paid");
    // Link already marked used — not re-marked.
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it("does not re-mark a PAID booking's link as used if already marked", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        usedAt: new Date(),
        booking: baseBooking({ status: BookingStatus.PAID, payment: CAPTURED_CARD_PAYMENT }),
      }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("paid");
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  // #4069 stage 2 (`INV-PAY-159`): the cash cover, not the status, decides what this page says.
  describe("reads the cash cover, never the status (#4069 stage 2)", () => {
    it("a PAID booking whose payment no captured row proves reads neutrally: no amount, no 'paid', no payment offered", async () => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ status: BookingStatus.PAID, payment: { ...CAPTURED_CARD_PAYMENT, _count: { transactions: 0 }, transactions: [] } }) }) as never,
      );
      mockedUpdate.mockResolvedValue({} as never);

      const context = await getPaymentLinkContext(RAW_TOKEN);

      expect(context.state).toBe("payment_unconfirmed");
      expect(`${context.narrative.headline} ${context.narrative.message}`).not.toMatch(/\$|\bpaid\b|payment received/i);
      expect(context.payable).toBeNull();
      expect(context.canRequestFreshLink).toBe(false);
      // The link burn is cohort G2's, on the status, and unchanged here.
      expect(mockedUpdate).toHaveBeenCalledWith({ where: { id: "link-1" }, data: { usedAt: expect.any(Date) } });
    });

    it("a PAID booking repriced upward quotes only what its cash leaves, and offers no payment of the whole price", async () => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ status: BookingStatus.PAID, finalPriceCents: 15000, payment: CAPTURED_CARD_PAYMENT }) }) as never,
      );
      mockedUpdate.mockResolvedValue({} as never);

      const context = await getPaymentLinkContext(RAW_TOKEN);

      expect(context.state).toBe("balance_owing");
      expect(context.narrative.message).toContain("$30.00 still to pay");
      expect(context.narrative.message).not.toContain("$150.00");
      expect(context.payable).toBeNull();
    });

    it("a CONFIRMED booking its card capture covered before the PAID flip reads paid", async () => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ status: BookingStatus.CONFIRMED, payment: CAPTURED_CARD_PAYMENT }) }) as never,
      );

      const context = await getPaymentLinkContext(RAW_TOKEN);

      expect(context.state).toBe("paid");
      expect(context.payable).toBeNull();
    });

    it("a booking deleted after the link was read is an invalid link (404), never a server error", async () => {
      mockedFindUnique.mockResolvedValue(baseLink() as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(null as never);

      await expect(getPaymentLinkContext(RAW_TOKEN)).rejects.toMatchObject({ name: "PaymentLinkError", status: 404 });
    });

    it("a request rejected after the link was read is told as declined, from the snapshot's status, and offers no payment", async () => {
      // The link's record still says payable; the snapshot read after it does not.
      const linked = baseBooking({ status: BookingStatus.PAYMENT_PENDING });
      // ALP-1318: issued to the booking's owner, who reads the reason given.
      const bookingRequest = { contactEmail: linked.member.email };
      mockedFindUnique.mockResolvedValue(baseLink({ booking: linked, bookingRequest }) as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue({
        ...linked,
        status: BookingStatus.CANCELLED,
        adminReviewStatus: "REJECTED",
        adminReviewNotes: "No adult in the party",
      } as never);

      const context = await getPaymentLinkContext(RAW_TOKEN);

      expect(context.state).toBe("declined");
      expect(context.narrative.message).toBe("This booking request was declined: No adult in the party");
      expect(context.payable).toBeNull();
      expect(context.canRequestFreshLink).toBe(false);
    });

    it("an organiser-paid joiner is never offered a payment for the organiser's money", async () => {
      mockedFindUnique.mockResolvedValue(baseLink({ booking: baseBooking({ status: BookingStatus.PAYMENT_PENDING }) }) as never);
      mockedCashCover.mockResolvedValue({ kind: "organiser_pays" });

      const context = await getPaymentLinkContext(RAW_TOKEN);

      expect(context.state).toBe("organiser_pays");
      expect(context.narrative.message).not.toMatch(/\$/);
      expect(context.payable).toBeNull();
      expect(context.canRequestFreshLink).toBe(false);
    });
  });

  it("shows an expired-but-payable narrative (not an error) when the link has expired", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ expiresAt: new Date("2000-01-01T00:00:00.000Z") }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("expired_payable");
    expect(context.canRequestFreshLink).toBe(true);
    expect(context.payable).toBeNull();
  });

  it("shows a bumped narrative (not an error) once the booking was bumped", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED }) }) as never
    );
    mockedBookingEventFindMany.mockResolvedValue([
      {
        type: "BUMPED",
        occurredAt: new Date("2026-07-01T00:00:00.000Z"),
        amountCents: null,
        reason: null,
        snapshot: { flagged: false },
      },
    ] as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("bumped");
    expect(context.narrative.message).toMatch(/filled up/i);
  });

  it("shows a clear cancelled narrative (not an error) once the booking is CANCELLED", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED }) }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("cancelled_pre_payment");
    expect(context.narrative.message).toMatch(/cancelled/i);
  });

  // ALP-941: a cancelled booking whose payment took money, with no payment
  // event behind it, no longer reads "No payment had been taken". This page
  // shows no cancellation details, so it points to the club instead.
  it("says a payment was recorded on a cancelled booking with no payment event, and points to the club", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          status: BookingStatus.CANCELLED,
          organiserSettled: false,
          payment: { status: "REFUNDED", source: "STRIPE", amountCents: 100, refundedAmountCents: 100, _count: { transactions: 0 } },
        }),
      }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("cancelled_post_payment");
    expect(context.narrative.message).toBe(
      "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled. A payment of $1.00 had been recorded for it. Ask the club if you need to know what happened to it.",
    );
    expect(context.narrative.message).not.toContain("cancellation details");
    expect(context.narrative.message).not.toContain("No payment had been taken");
  });

  // ALP-948: a hand-recorded payment that was reversed is never told here, with
  // its reversal marker or with the marker lost (before ALP-948 it could be).
  describe("a hand-recorded payment that was reversed (ALP-948)", () => {
    const stored = (type: BookingEventType, at: string, amountCents: number | null, reason: string | null = null, snapshot: unknown = null) =>
      ({ id: at, type, occurredAt: new Date(at), amountCents, reason, snapshot });
    const HAND_PAID = stored("MEMBER_PAID", "2026-05-02T00:00:00.000Z", 25000, "manual_mark_paid");
    const REVERSED = stored("CANCELLED", "2026-05-03T00:00:00.000Z", 25000, null, { kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND });
    const CARD_PAID = stored("MEMBER_PAID", "2026-05-04T00:00:00.000Z", 12000);
    const CANCEL = stored("CANCELLED", "2026-05-05T00:00:00.000Z", null);
    const CARD_PAYMENT = { ...CAPTURED_CARD_PAYMENT, manuallyMarkedPaidAt: null };
    async function messageFor(status: BookingStatus, payment: object, events: object[]) {
      mockedFindUnique.mockResolvedValue(baseLink({ booking: baseBooking({ status, organiserSettled: false, payment }) }) as never);
      mockedUpdate.mockResolvedValue({} as never);
      mockedBookingEventFindMany.mockResolvedValue(events as never);
      const { state, narrative } = await getPaymentLinkContext(RAW_TOKEN);
      return { state, message: narrative.message };
    }

    it.each([["with its marker", [REVERSED]], ["with its marker lost", []]])(
      "MUTATION: %s, then cancelled unpaid: no payment had been taken, and no amount is named",
      async (_case, marker) => {
        // What the reversal leaves (PENDING), then the unpaid cancel (FAILED).
        const payment = {
          ...CARD_PAYMENT, source: "INTERNET_BANKING", status: PaymentStatus.FAILED, amountCents: 25000, _count: { transactions: 0 }, transactions: [],
        };
        expect(await messageFor(BookingStatus.CANCELLED, payment, [HAND_PAID, ...marker, CANCEL])).toEqual({
          state: "cancelled_pre_payment",
          message: "This booking for 1 Aug 2026 to 3 Aug 2026 was cancelled on 5 May 2026. No payment had been taken, so there is nothing to refund.",
        });
      },
    );

    it.each([["with its marker", [REVERSED]], ["with its marker lost", []]])(
      "MUTATION: %s, then paid by card for a different amount: only the card payment is told",
      async (_case, marker) => {
        const events = [HAND_PAID, ...marker, CARD_PAID];
        const live = await messageFor(BookingStatus.PAID, CARD_PAYMENT, events);
        expect(live.state).toBe("paid");
        expect(live.message).toContain("we've received your payment of $120.00 on 4 May 2026");
        expect(live.message).not.toContain("$250.00");

        const cancelled = await messageFor(BookingStatus.CANCELLED, CARD_PAYMENT, [...events, CANCEL]);
        expect(cancelled.state).toBe("cancelled_post_payment");
        expect(cancelled.message).toContain("after paying $120.00 on 4 May 2026");
        expect(cancelled.message).not.toContain("$250.00");
      },
    );

    it("CONTROL: MUTATION: a hand-recorded payment that still stands is told", async () => {
      const payment = {
        ...CAPTURED_CARD_PAYMENT, source: "INTERNET_BANKING", manuallyMarkedPaidAt: HAND_PAID.occurredAt,
        transactions: [{ ...CAPTURED_CARD_PAYMENT.transactions[0], stripePaymentIntentId: null, source: "INTERNET_BANKING", reason: "manual_mark_paid" }],
      };
      const { message } = await messageFor(BookingStatus.PAID, payment, [{ ...HAND_PAID, amountCents: 12000 }]);
      expect(message).toContain("we've received your payment of $120.00 on 2 May 2026");
    });
  });

  // #3924: a never-paid Internet Banking invoice a Xero credit note folded to
  // PARTIALLY_REFUNDED took no money, so it needs the captured-row count.
  it("still says no payment was taken for a never-paid Internet Banking payment", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          status: BookingStatus.CANCELLED,
          organiserSettled: false,
          payment: { status: "PARTIALLY_REFUNDED", source: "INTERNET_BANKING", amountCents: 100, refundedAmountCents: 40, _count: { transactions: 0 } },
        }),
      }) as never
    );

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.state).toBe("cancelled_pre_payment");
    expect(context.narrative.message).toContain("No payment had been taken, so there is nothing to refund.");
  });

  // ALP-1001: a cancelled booking that took no payment says what became of
  // the account credit applied to it, read from the cancellation's restore
  // rows. Without that read the page would say credit that came back was not
  // returned.
  describe("a cancelled booking that took no payment says what became of its applied credit (ALP-1001)", () => {
    const restoreWhere = JSON.stringify(cancellationCreditRestoreWhere("booking-1"));
    /** Applied credit is a debit row (negative); a restore is a positive row. */
    function creditLedger(appliedCents: number, restoredCents: number) {
      vi.mocked(prisma.memberCredit.aggregate).mockImplementation((async (args: { where: unknown }) =>
        JSON.stringify(args.where) === restoreWhere
          ? { _sum: { amountCents: restoredCents || null } }
          : { _sum: { amountCents: appliedCents ? -appliedCents : null } }) as never);
    }

    afterEach(() => {
      vi.mocked(prisma.memberCredit.aggregate).mockReset();
      vi.mocked(prisma.memberCredit.aggregate).mockResolvedValue({ _sum: { amountCents: null } } as never);
    });

    it.each([
      ["all of it returned", 12000, 12000, "The account credit used for it was returned to the member's account."],
      ["part of it returned", 12000, 5000, "Part of the account credit used for it was returned to the member's account; the rest was not."],
      ["none of it returned", 12000, 0, "The account credit used for it was not returned to the member's account."],
      ["no credit applied", 0, 0, "No payment had been taken, so there is nothing to refund."],
    ])("credit %s", async (_case, appliedCents, restoredCents, sentence) => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED }) }) as never
      );
      creditLedger(appliedCents, restoredCents);

      const context = await getPaymentLinkContext(RAW_TOKEN);

      expect(context.state).toBe("cancelled_pre_payment");
      expect(context.narrative.message).toContain(sentence);
      // The sentence carries no amount: the page names none of the credit figures.
      expect(context.narrative.message).not.toMatch(/\$\d/);
    });
  });

  it("asks the database for the payment's captured-row count, which the payment-taken rule reads", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);

    await getPaymentLinkContext(RAW_TOKEN);

    const include = mockedFindUnique.mock.calls[0]?.[0] as unknown as {
      include: { booking: { include: { payment: unknown } } };
    };
    expect(include.include.booking.include.payment).toEqual({
      include: { _count: netCollectedCaptureEvidenceSelect._count },
    });
  });

  // #4097 (`INV-PAY-129`): the parts of a card refund shortfall that are done read as done here too.
  it("MUTATION: reads a cancelled booking's card refund shortfall parts, so a part paid back says so", async () => {
    mockedFindUnique.mockResolvedValue(baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED, payment: CAPTURED_CARD_PAYMENT }) }) as never);
    mockedBookingEventFindMany.mockResolvedValue([
      { type: BookingEventType.MEMBER_PAID, occurredAt: new Date("2026-05-02T00:00:00.000Z"), amountCents: 12000, reason: null, snapshot: null },
      {
        type: BookingEventType.CANCELLED,
        occurredAt: new Date("2026-05-05T00:00:00.000Z"),
        amountCents: 12000,
        reason: null,
        snapshot: { refundMethod: "card", refundPercentage: 100, paidAmountCents: 12000, settledAmountCents: 12000, retainedAmountCents: 0, cardShortfall: { cardCents: 8000, bankCents: 4000, checkCents: 0 } },
      },
      { type: BookingEventType.REFUNDED, occurredAt: new Date("2026-05-05T01:00:00.000Z"), amountCents: 8000, reason: null, snapshot: null },
    ] as never);
    vi.mocked(prisma.manualRefundTask.findMany).mockResolvedValueOnce([
      { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "cancel-card-shortfall:booking-1", status: "COMPLETED" },
    ] as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.narrative.message).toContain("$40.00 was refunded to you by bank transfer");
  });

  // #4125: a card refund no REFUNDED event records says where its recovery row
  // stands - a dead capacity-race refund is the club's to follow up, never "on its way".
  it("MUTATION: reads a cancelled booking's card refund row, so a dead refund says the club will be in touch", async () => {
    mockedFindUnique.mockResolvedValue(baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED, payment: CAPTURED_CARD_PAYMENT }) }) as never);
    mockedBookingEventFindMany.mockResolvedValue([
      { type: BookingEventType.MEMBER_PAID, occurredAt: new Date("2026-05-02T00:00:00.000Z"), amountCents: 12000, reason: null, snapshot: null },
      {
        type: BookingEventType.CANCELLED,
        occurredAt: new Date("2026-05-05T00:00:00.000Z"),
        amountCents: 12000,
        reason: null,
        snapshot: { refundMethod: "card", cancelledBecause: "capacity_race", refundPercentage: 100, paidAmountCents: 12000, settledAmountCents: 12000, retainedAmountCents: 0 },
      },
    ] as never);
    vi.mocked(prisma.paymentRecoveryOperation.findMany).mockResolvedValueOnce([
      { id: "op-1", idempotencyKey: "capacity_claim_failed_refund_recovery_booking-1_pi_1", status: "FAILED", attempts: 5, nextRetryAt: null },
    ] as never);

    const context = await getPaymentLinkContext(RAW_TOKEN);

    expect(context.narrative.message).toContain("$120.00 is being refunded to you; the club will be in touch about the card refund.");
    expect(context.narrative.message).not.toContain("on its way");
  });

  // #4516 (round-3 review 1): a dead card refund the treasurer paid back in part, the rest still owed - the page says
  // both parts, never the whole as still owed; once a later close pays the rest, all that was paid back.
  describe("a card refund paid back in part, the rest still owed (#4516)", () => {
    const fakes = {
      rows: vi.mocked(prisma.paymentRecoveryOperation.findMany),
      row: vi.mocked(prisma.paymentRecoveryOperation.findUnique),
      closeRecord: vi.mocked(prisma.manualRefundTask.findFirst),
      record: vi.mocked(prisma.manualRefundTask.findMany),
      payments: vi.mocked(prisma.payment.findMany),
    } as unknown as CardRefundReadFakes;
    afterEach(() => {
      fakes.rows.mockResolvedValue([]);
      fakes.row.mockResolvedValue(null);
      fakes.closeRecord.mockResolvedValue(null);
      fakes.record.mockResolvedValue([]);
    });

    it.each([
      ["while the rest is still owed", false, "$40.00 could not go back to your card and was paid back to you another way and $80.00 is being refunded to you; the club will be in touch about the card refund."],
      ["once a later close paid the rest", true, "$120.00 could not go back to your card and was paid back to you another way."],
    ] as const)("MUTATION: says what was paid back %s", async (_when, restClosed, said) => {
      mockedFindUnique.mockResolvedValue(baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED, payment: CAPTURED_CARD_PAYMENT }) }) as never);
      mockedBookingEventFindMany.mockResolvedValue([
        { type: BookingEventType.MEMBER_PAID, occurredAt: new Date("2026-05-02T00:00:00.000Z"), amountCents: 12000, reason: null, snapshot: null },
        {
          type: BookingEventType.CANCELLED,
          occurredAt: new Date("2026-05-05T00:00:00.000Z"),
          amountCents: 12000,
          reason: null,
          snapshot: { refundMethod: "card", refundPercentage: 100, paidAmountCents: 12000, settledAmountCents: 12000, retainedAmountCents: 0 },
        },
      ] as never);
      givenCardRefundPaidInPart(fakes, { bookingId: "booking-1", refundCents: 12000, paidBackCents: 4000, restClosed });

      const context = await getPaymentLinkContext(RAW_TOKEN);

      expect(context.narrative.message).toContain(`Under the cancellation policy in effect at the time, ${said}`);
    });
  });
});

describe("reissuePaymentLinkForToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedTransaction.mockImplementation(
      async (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma)
    );
    mockedUpdateMany.mockResolvedValue({ count: 1 } as never);
    vi.mocked(prisma.paymentLink.create).mockResolvedValue({} as never);
  });

  it("issues a fresh link and emails it for an expired-but-payable booking", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ expiresAt: new Date("2000-01-01T00:00:00.000Z") }) as never
    );

    const result = await reissuePaymentLinkForToken(RAW_TOKEN);

    expect(result.emailed).toBe(true);
    expect(vi.mocked(prisma.paymentLink.create)).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ bookingId: "booking-1" }),
      })
    );
    expect(sendBookingRequestApprovedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ email: "tara@example.com" }), CLUB_FORMAT_TEST
    );
  });

  // #4058 (`INV-PAY-119`): the email is about the page it links to, so it quotes
  // what that page asks - price plus a recorded change fee, less applied credit.
  it("quotes the amount owed in the re-issued booking-request email, matching the pay page", async () => {
    const record = baseLink({
      expiresAt: new Date("2000-01-01T00:00:00.000Z"),
      booking: baseBooking({
        finalPriceCents: 30000,
        payment: { id: "pay-1", source: "STRIPE", status: PaymentStatus.PENDING, changeFeeCents: 2500 },
      }),
    });
    mockedFindUnique.mockResolvedValue(record as never);

    await reissuePaymentLinkForToken(RAW_TOKEN);

    // 300.00 + 25.00 recorded fee = 325.00, never the bare 300.00.
    expect(sendBookingRequestApprovedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ priceCents: 30000, amountDueCents: 32500 }),
      CLUB_FORMAT_TEST,
    );
    // The page for the same booking asks the same figure.
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: { ...record.booking, status: BookingStatus.PAYMENT_PENDING } }) as never,
    );
    const context = await getPaymentLinkContext(RAW_TOKEN);
    expect(context.payable?.amountCents).toBe(32500);
  });

  it("quotes price plus recorded fee less applied credit in the re-issued email", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({
          finalPriceCents: 30000,
          payment: { id: "pay-1", source: "STRIPE", status: PaymentStatus.PENDING, changeFeeCents: 2500 },
        }),
      }) as never
    );
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValueOnce({ _sum: { amountCents: -5000 } } as never);

    await reissuePaymentLinkForToken(RAW_TOKEN);

    expect(sendBookingRequestApprovedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ priceCents: 30000, amountDueCents: 27500 }),
      CLUB_FORMAT_TEST,
    );
  });

  it("quotes the amount owed in the re-issued split-guest email", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        bookingRequestId: null,
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({
          finalPriceCents: 30000,
          parentBookingId: "parent-1",
          groupBookingJoin: null,
          payment: { id: "pay-1", source: "STRIPE", status: PaymentStatus.PENDING, changeFeeCents: 2500 },
        }),
      }) as never
    );

    await reissuePaymentLinkForToken(RAW_TOKEN);

    expect(sendSplitGuestPaymentLinkEmail).toHaveBeenCalledWith(
      expect.objectContaining({ priceCents: 30000, amountDueCents: 32500 }),
      CLUB_FORMAT_TEST,
    );
  });

  // ALP-1276 (`INV-MOD-013`): every pay door refuses it, so no link is sent.
  it.each(["PENDING", "REJECTED", null])("refuses while an officer's review is %s: no link, no email, the old link untouched", async (adminReviewStatus) => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({ status: BookingStatus.PAYMENT_PENDING, requiresAdminReview: true, adminReviewStatus }),
      }) as never
    );

    await expect(reissuePaymentLinkForToken(RAW_TOKEN)).rejects.toMatchObject({
      status: 409,
      code: OPEN_REVIEW_BLOCKS_PAYMENT_BODY.code,
      message: OPEN_REVIEW_BLOCKS_PAYMENT_BODY.error,
    });
    expect(vi.mocked(prisma.paymentLink.create)).not.toHaveBeenCalled();
    expect(mockedUpdateMany).not.toHaveBeenCalled();
    expect(sendBookingRequestApprovedEmail).not.toHaveBeenCalled();
  });

  it("CONTROL: issues a fresh link once an officer has approved", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({ status: BookingStatus.PAYMENT_PENDING, requiresAdminReview: true, adminReviewStatus: "APPROVED" }),
      }) as never
    );

    expect((await reissuePaymentLinkForToken(RAW_TOKEN)).emailed).toBe(true);
  });

  it("returns emailed:false when the requester's address is actively suppressed (F25, #1885)", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ expiresAt: new Date("2000-01-01T00:00:00.000Z") }) as never
    );
    // sendEmail suppressed the delivery (prior SES bounce/complaint): nothing
    // was sent, so the caller must not be told an email is on the way.
    vi.mocked(sendBookingRequestApprovedEmail).mockResolvedValueOnce({
      status: "suppressed",
      emailLogId: "log-1",
      emailSuppressionId: "sup-1",
      reason: "BOUNCE",
    } as never);

    const result = await reissuePaymentLinkForToken(RAW_TOKEN);

    expect(result.emailed).toBe(false);
    // The fresh link itself is still minted; only the email claim changes.
    expect(vi.mocked(prisma.paymentLink.create)).toHaveBeenCalled();
  });

  it("refuses to re-issue a link for a booking that can no longer be paid", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED }) }) as never
    );

    await expect(reissuePaymentLinkForToken(RAW_TOKEN)).rejects.toMatchObject({
      status: 410,
    });
    expect(sendBookingRequestApprovedEmail).not.toHaveBeenCalled();
  });

  it("re-issues a split child's expired link with the split-guest template, never the booking-request one (#1967 FIX-7)", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        // A split-child link has no originating booking request...
        bookingRequestId: null,
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({
          // ...and its booking is a genuine split child (parent-linked, no
          // #796 group-join row).
          parentBookingId: "parent-1",
          groupBookingJoin: null,
        }),
      }) as never
    );

    const result = await reissuePaymentLinkForToken(RAW_TOKEN);

    expect(result.emailed).toBe(true);
    expect(sendSplitGuestPaymentLinkEmail).toHaveBeenCalledWith(
      expect.objectContaining({ email: "tara@example.com", bookingId: "booking-1" }), CLUB_FORMAT_TEST
    );
    expect(sendBookingRequestApprovedEmail).not.toHaveBeenCalled();
  });

  it("keeps the booking-request template for a #796 group joiner's link (pre-existing behaviour)", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        bookingRequestId: null,
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
        booking: baseBooking({
          parentBookingId: "organiser-1",
          groupBookingJoin: { id: "join-1" },
        }),
      }) as never
    );

    await reissuePaymentLinkForToken(RAW_TOKEN);

    expect(sendBookingRequestApprovedEmail).toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
  });
});

describe("revokePaymentLinksForBooking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("revokes only active, unused links for the booking", async () => {
    mockedUpdateMany.mockResolvedValue({ count: 1 } as never);

    const count = await revokePaymentLinksForBooking("booking-1");

    expect(count).toBe(1);
    expect(mockedUpdateMany).toHaveBeenCalledWith({
      where: { bookingId: "booking-1", revokedAt: null, usedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });
});

describe("createPaymentIntentForPaymentLink", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queueXeroInvoiceForPaidBookingMock.mockResolvedValue({
      queueOperationId: "xero-op-1",
      message: "queued",
    });
    mockedTransaction.mockImplementation(async (fn: (tx: typeof prisma) => Promise<unknown>) =>
      fn(prisma)
    );
    mockedCheckCapacity.mockResolvedValue({ available: true, minAvailable: 5, nightDetails: [] } as never);
  });

  it("throws USED_LINK_MESSAGE when the booking is already PAID", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: baseBooking({ status: BookingStatus.PAID }) }) as never
    );

    // #4955: coded, so the pay page reads it as the server saying "paid".
    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 410, code: BOOKING_ALREADY_PAID_CODE });
    expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
  });

  it("#99: refuses an amount below the card minimum with a coded 409, before any customer lookup or mint", async () => {
    const booking = baseBooking({ finalPriceCents: STRIPE_MINIMUM_AMOUNT_CENTS - 1 });
    mockedFindUnique.mockResolvedValue(baseLink({ booking }) as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(booking as never);

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
      status: 409,
      code: BELOW_STRIPE_MINIMUM_CODE,
      message: BELOW_STRIPE_MINIMUM_MEMBER_MESSAGE,
    });
    expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
  });

  // ALP-1276 (`INV-MOD-013`): a booking left payable with its review still open.
  describe("a booking whose review is still open", () => {
    const REFUSED = { status: 409, message: "An officer needs to look at this booking before it can be paid. No money was taken." };
    const underReview = (overrides: Record<string, unknown> = {}) =>
      baseBooking({ status: BookingStatus.PAYMENT_PENDING, requiresAdminReview: true, adminReviewStatus: "PENDING", ...overrides });
    const withIntent = (status: string) => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: underReview({ payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: PaymentStatus.PENDING } }) }) as never,
      );
      mockedGetPaymentIntent.mockResolvedValue({ id: "pi_old", status, client_secret: "secret_old", currency: "nzd", amount: 12000, payment_method: null } as never);
    };

    it.each([["a live link", {}], ["an expired link", { expiresAt: new Date("2000-01-01T00:00:00.000Z") }]])("tells %s that payment waits, and offers none", async (_name, link) => {
      mockedFindUnique.mockResolvedValue(baseLink({ booking: underReview(), ...link }) as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(underReview() as never);
      expect(await getPaymentLinkContext(RAW_TOKEN)).toMatchObject({ state: "under_review", payable: null, canRequestFreshLink: false });
    });

    it("is refused before the lock, a customer or a card payment", async () => {
      mockedFindUnique.mockResolvedValue(baseLink({ booking: underReview() }) as never);
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject(REFUSED);
      expect(mockedTransaction).not.toHaveBeenCalled();
      expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
    });

    it("is refused on the read under the lock when the review opened just before", async () => {
      mockedFindUnique.mockResolvedValue(baseLink({ booking: baseBooking({ status: BookingStatus.PAYMENT_PENDING }) }) as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(underReview() as never);
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject(REFUSED);
      expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
    });

    it("does not hand out its earlier unpaid card payment", async () => {
      withIntent("requires_payment_method");
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject(REFUSED);
    });

    it("says an earlier card payment is still going through", async () => {
      withIntent("processing");
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 409, code: "PAYMENT_PROCESSING" });
    });

    it("still records an earlier card payment that went through", async () => {
      withIntent("succeeded");
      mockedMarkSucceeded.mockResolvedValue({ outcome: "paid" } as never);
      expect(await createPaymentIntentForPaymentLink(RAW_TOKEN)).toEqual({ type: "alreadyPaid" });
      expect(mockedMarkSucceeded).toHaveBeenCalledWith(expect.objectContaining({ paymentIntentId: "pi_old" }));
    });
  });

  // `INV-HOST-060`: a joiner with no login, on hold from before the rule was asked.
  describe("a group joiner nobody has judged", () => {
    const night = (iso: string) => ({ stayDate: new Date(`${iso}T00:00:00.000Z`) });
    const guest = (id: string, ageTier: string) => ({
      id, firstName: "Mia", lastName: "Reid", ageTier, consentStatus: null, stayStart: new Date("2026-08-01T00:00:00.000Z"), stayEnd: new Date("2026-08-03T00:00:00.000Z"),
      nights: [night("2026-08-01"), night("2026-08-02")],
    });
    const joiner = (tiers: string[], overrides: Record<string, unknown> = {}) =>
      baseBooking({
        parentBookingId: "organiser", groupBookingJoin: { id: "join-1" }, requiresAdminReview: false, adminReviewStatus: null, adminReviewReason: null,
        memberReviewJustification: null, adminReviewNotes: null, adminReviewedById: null, adminReviewedAt: null, adultSupervisionEvidence: null,
        guests: tiers.map((tier, index) => guest(`guest-${index}`, tier)), ...overrides,
      });
    const reviewsOpened = vi.fn();
    const owed = vi.fn();
    const REFUSED = { status: 409, code: OPEN_REVIEW_BLOCKS_PAYMENT_BODY.code };
    const open = (booking: ReturnType<typeof joiner>, mode: "DISABLED" | "ADMIN_REVIEW_REQUIRED" = "ADMIN_REVIEW_REQUIRED", underLock: unknown = booking) => {
      mockedFindUnique.mockResolvedValue(baseLink({ booking }) as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(underLock as never);
      mockedTransaction.mockImplementation(async (fn: (tx: never) => Promise<unknown>) => fn({
        ...prisma,
        booking: { ...prisma.booking, findMany: vi.fn().mockResolvedValue([]), updateMany: reviewsOpened },
        adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([{ scopeKey: "club-wide", lodgeId: null, mode: "DISABLED", supervisionMode: mode }]) },
        owedNotice: { createMany: owed.mockResolvedValue({ count: 1 }), createManyAndReturn: owed, findMany: vi.fn().mockResolvedValue([]) },
      } as never));
      mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_1" } as never);
      mockedCreatePaymentIntent.mockResolvedValue({ id: "pi_new", client_secret: "secret_new", currency: "nzd" } as never);
      vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);
      return createPaymentIntentForPaymentLink(RAW_TOKEN);
    };
    const paying = (status: string) => {
      mockedGetPaymentIntent.mockResolvedValue({ id: "pi_old", status, client_secret: "secret_old", currency: "nzd", amount: 12000, payment_method: null } as never);
      return joiner(["CHILD"], { payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: PaymentStatus.PENDING } });
    };

    it("is refused with a child's night and no adult: the review opens, and no payment is made", async () => {
      await expect(open(joiner(["CHILD"]))).rejects.toMatchObject(REFUSED);
      expect(reviewsOpened).toHaveBeenCalledWith({
        where: { id: "booking-1", deletedAt: null },
        data: expect.objectContaining({ requiresAdminReview: true, adminReviewStatus: "PENDING", memberReviewJustification: expect.stringMatching(/^Automatic: /) }),
      });
      expect(owed).toHaveBeenCalledTimes(1);
      expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
    });

    it("is not handed back a card payment it had started", async () => {
      await expect(open(paying("requires_payment_method"))).rejects.toMatchObject(REFUSED);
      expect(vi.mocked(cancelPaymentIntentIfCancellableWithResult)).not.toHaveBeenCalled();
    });

    it("whose card payment went through has it recorded, and no review opened", async () => {
      mockedMarkSucceeded.mockResolvedValue({ outcome: "paid" } as never);
      expect(await open(paying("succeeded"))).toEqual({ type: "alreadyPaid" });
      expect(reviewsOpened).not.toHaveBeenCalled();
    });

    it("whose card payment is still going through is not judged", async () => {
      await expect(open(paying("processing"))).resolves.toMatchObject({ paymentIntentId: "pi_old" });
      expect(reviewsOpened).not.toHaveBeenCalled();
    });

    it.each([
      ["an adult stays every night", joiner(["ADULT", "CHILD"]), "ADMIN_REVIEW_REQUIRED"],
      ["the lodge allows it", joiner(["CHILD"]), "DISABLED"],
      ["it is no group join", joiner(["CHILD"], { groupBookingJoin: null }), "ADMIN_REVIEW_REQUIRED"],
      ["it already waits for payment", joiner(["CHILD"], { status: BookingStatus.PAYMENT_PENDING }), "ADMIN_REVIEW_REQUIRED"],
      ["an officer approved it", joiner(["CHILD"], { requiresAdminReview: true, adminReviewStatus: "APPROVED" }), "ADMIN_REVIEW_REQUIRED"],
    ] as const)("pays as before when %s", async (_why, booking, mode) => {
      await expect(open(booking, mode)).resolves.toMatchObject({ paymentIntentId: "pi_new" });
      expect(reviewsOpened).not.toHaveBeenCalled();
    });

    it("whose review the hold job opened between the link and the locks gets no second one, and no second email", async () => {
      await expect(open(joiner(["CHILD"]), "ADMIN_REVIEW_REQUIRED", joiner(["CHILD"], { requiresAdminReview: true, adminReviewStatus: "PENDING" }))).rejects.toMatchObject(REFUSED);
      expect(reviewsOpened).not.toHaveBeenCalled();
      expect(owed).not.toHaveBeenCalled();
    });

    it("cancelled between the link and the locks is told so, and no review opens", async () => {
      await expect(open(joiner(["CHILD"]), "ADMIN_REVIEW_REQUIRED", joiner(["CHILD"], { status: BookingStatus.CANCELLED }))).rejects.toMatchObject({ status: 410 });
      expect(reviewsOpened).not.toHaveBeenCalled();
    });
  });

  it("throws NOT_PAYABLE_MESSAGE for a CANCELLED booking", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({ booking: baseBooking({ status: BookingStatus.CANCELLED }) }) as never
    );

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 410 });
    expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
  });

  it.each([
    ["requires_payment_method", "mints a fresh intent"],
    ["processing", "answers PAYMENT_PROCESSING"],
  ])("#4300: a superseded intent at the matching amount (%s) is never handed out again: %s", async (status) => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_superseded", status: PaymentStatus.PENDING },
        }),
      }) as never,
    );
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_superseded",
      status,
      client_secret: "secret_superseded", currency: "nzd",
      amount: 12000,
      payment_method: null,
    } as never);
    // Its cancel row is still live: Stripe was down for the edit's cancel.
    vi.mocked(prisma.paymentRecoveryOperation.findFirst).mockResolvedValueOnce({ id: "op-cancel" } as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(baseBooking({ guests: [{ id: "guest-1" }] }) as never);
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({ id: "pi_fresh", client_secret: "secret_fresh", currency: "nzd" } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    try {
      if (status === "processing") {
        await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
          status: 409,
          code: "PAYMENT_PROCESSING",
          message: expect.stringMatching(/out-of-date amount is still processing/),
        });
        expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
      } else {
        await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).resolves.toEqual({
          type: "clientSecret",
          clientSecret: "secret_fresh",
          paymentIntentId: "pi_fresh",
        });
      }
    } finally {
      // A queued once-answer a mutant never consumes must not leak into later cases.
      vi.mocked(prisma.paymentRecoveryOperation.findFirst).mockReset().mockResolvedValue(null);
    }
  });

  it("#4300: the payer's just-paid intent, the pointer since moved past it, is said to be going back - this booking's only", async () => {
    const primeMovedPointer = (metadataBookingId: string) => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ payment: { id: "pay-1", stripePaymentIntentId: "pi_fresh", status: PaymentStatus.PENDING } }) }) as never,
      );
      mockedGetPaymentIntent.mockImplementation(async (id: string) =>
        (id === "pi_fresh"
          ? { id: "pi_fresh", status: "requires_payment_method", client_secret: "secret_fresh", currency: "nzd", amount: 12000, payment_method: null }
          : { id: "pi_paid", status: "succeeded", amount: 12000, payment_method: "pm_1", metadata: { bookingId: metadataBookingId } }) as never,
      );
      // The paid intent's superseded refund row owns it (the fresh one has none).
      vi.mocked(prisma.paymentRecoveryOperation.findFirst).mockImplementation((async (args: { where: { paymentIntentId?: string; type?: unknown } }) =>
        args.where.paymentIntentId === "pi_paid" && typeof args.where.type === "object" ? { id: "op-refund" } : null) as never);
    };
    try {
      primeMovedPointer("booking-1");
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN, { paidPaymentIntentId: "pi_paid" })).resolves.toEqual({
        type: "clientSecret",
        clientSecret: "secret_fresh",
        paymentIntentId: "pi_fresh",
        previousPaymentRefunding: true,
      });
      primeMovedPointer("booking-2");
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN, { paidPaymentIntentId: "pi_paid" })).resolves.toEqual({
        type: "clientSecret",
        clientSecret: "secret_fresh",
        paymentIntentId: "pi_fresh",
      });
    } finally {
      vi.mocked(prisma.paymentRecoveryOperation.findFirst).mockReset().mockResolvedValue(null);
      mockedGetPaymentIntent.mockReset();
    }
  });

  it("#4300: a capture the settle refuses as superseded is reported as refunding, never as paid", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_raced", status: PaymentStatus.PENDING },
        }),
      }) as never,
    );
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_raced", status: "succeeded", client_secret: "secret_raced", currency: "nzd", amount: 12000, payment_method: "pm_1",
    } as never);
    mockedMarkSucceeded.mockResolvedValue({ outcome: "superseded_capture", bookingId: "booking-1", bumpedBookingIds: [] } as never);

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({ kind: "superseded_capture_refunding" });
    expect(queueXeroInvoiceForPaidBookingMock).not.toHaveBeenCalled();
  });

  it("reuses an existing PaymentIntent's client secret instead of creating a new one", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_existing", status: PaymentStatus.PENDING },
        }),
      }) as never
    );
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_existing",
      status: "requires_payment_method",
      client_secret: "secret_existing", currency: "nzd",
      amount: 12000,
      payment_method: null,
    } as never);

    const result = await createPaymentIntentForPaymentLink(RAW_TOKEN);

    expect(result).toEqual({ type: "clientSecret", clientSecret: "secret_existing", paymentIntentId: "pi_existing" });
    expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
  });

  // #5470 case (b): the payer completes an intent that waits on them, so an
  // officer's "do not notify" on it is cleared; one still processing keeps it.
  it("#5470: handing back an intent that waits on the payer clears an officer's \"do not notify\" on it; a processing one keeps it", async () => {
    const link = baseLink({ booking: baseBooking({ payment: { id: "pay-1", stripePaymentIntentId: "pi_existing", status: PaymentStatus.PENDING } }) });
    mockedFindUnique.mockResolvedValue(link as never);
    mockedGetPaymentIntent.mockResolvedValue({ id: "pi_existing", status: "requires_action", client_secret: "secret_existing", currency: "nzd", amount: 12000, payment_method: null } as never);

    await createPaymentIntentForPaymentLink(RAW_TOKEN);

    expect(vi.mocked(prisma.paymentTransaction.updateMany)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prisma.paymentTransaction.updateMany)).toHaveBeenCalledWith({
      where: { stripePaymentIntentId: "pi_existing", paidConfirmationWithheld: true },
      data: { paidConfirmationWithheld: false },
    });

    vi.mocked(prisma.paymentTransaction.updateMany).mockClear();
    mockedFindUnique.mockResolvedValue(link as never);
    mockedGetPaymentIntent.mockResolvedValue({ id: "pi_existing", status: "processing", client_secret: "secret_existing", currency: "nzd", amount: 12000, payment_method: null } as never);

    expect(await createPaymentIntentForPaymentLink(RAW_TOKEN)).toMatchObject({ type: "clientSecret", paymentIntentId: "pi_existing" });
    expect(vi.mocked(prisma.paymentTransaction.updateMany)).not.toHaveBeenCalled();
  });

  it("supersedes a stale-amount intent and mints a fresh one at the current price (#1161)", async () => {
    const { queueSupersededPrimaryIntentCancellations } = await import(
      "@/lib/booking-payment-cleanup"
    );
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_stale", status: PaymentStatus.PENDING },
        }),
      }) as never
    );
    // Minted at $100 before the unpaid booking was edited to $120.
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_stale",
      status: "requires_payment_method",
      client_secret: "secret_stale", currency: "nzd",
      amount: 10000,
      payment_method: null,
    } as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }] }) as never
    );
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_new",
      client_secret: "secret_new", currency: "nzd",
      amount: 12000,
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    const result = await createPaymentIntentForPaymentLink(RAW_TOKEN);

    // The stale secret is never disclosed; a fresh intent carries the
    // current price and the stale one is queued for cancellation.
    expect(result).toEqual({
      type: "clientSecret",
      clientSecret: "secret_new",
      paymentIntentId: "pi_new",
    });
    expect(vi.mocked(queueSupersededPrimaryIntentCancellations)).toHaveBeenCalledWith(
      expect.anything(),
      {
        bookingId: "booking-1",
        paymentId: "pay-1",
        newFinalPriceCents: 12000,
      },
    );
    expect(mockedCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12000 }),
    );
  });

  it("supersedes a same-amount intent minted in another currency and mints a fresh one (#3567)", async () => {
    const { queueSupersededPrimaryIntentCancellations } = await import(
      "@/lib/booking-payment-cleanup"
    );
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_aud", status: PaymentStatus.PENDING },
        }),
      }) as never
    );
    // The right amount, but minted in AUD before the club moved to NZD.
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_aud",
      status: "requires_payment_method",
      client_secret: "secret_aud", currency: "aud",
      amount: 12000,
      payment_method: null,
    } as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }] }) as never
    );
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_nzd",
      client_secret: "secret_nzd", currency: "nzd",
      amount: 12000,
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    const result = await createPaymentIntentForPaymentLink(RAW_TOKEN);

    expect(result).toEqual({
      type: "clientSecret",
      clientSecret: "secret_nzd",
      paymentIntentId: "pi_nzd",
    });
    expect(vi.mocked(queueSupersededPrimaryIntentCancellations)).toHaveBeenCalledWith(
      expect.anything(),
      {
        bookingId: "booking-1",
        paymentId: "pay-1",
        newFinalPriceCents: 12000,
        wrongCurrencyPaymentIntentId: "pi_aud",
      },
    );
    expect(mockedCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12000 }),
    );
  });

  it("answers 409 for an old-currency intent still processing, and neither supersedes it nor mints (#3567 final check)", async () => {
    const { queueSupersededPrimaryIntentCancellations } = await import(
      "@/lib/booking-payment-cleanup"
    );
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_aud", status: PaymentStatus.PENDING },
        }),
      }) as never
    );
    // A bank debit in AUD, submitted before the club moved to NZD, not yet settled.
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_aud",
      status: "processing",
      client_secret: "secret_aud", currency: "aud",
      amount: 12000,
      payment_method: null,
    } as never);

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
      name: "PaymentLinkError",
      status: 409,
      code: "PAYMENT_PROCESSING",
      message: "This payment is being processed. Refresh the page in a minute to see it confirmed.",
    });
    expect(vi.mocked(queueSupersededPrimaryIntentCancellations)).not.toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("refuses a club currency without two decimal places with a 409 before resolving the link (#3567)", async () => {
    clubFormatMock.mockResolvedValue({ currencyCode: "JPY", locale: "ja-JP" });

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
      status: 409,
      message: UNSUPPORTED_CHARGE_CURRENCY_MEMBER_MESSAGE,
    });
    expect(mockedFindUnique).not.toHaveBeenCalled();
    expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("reports alreadyPaid and reconciles when the existing PaymentIntent already succeeded", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_existing", status: PaymentStatus.PENDING },
        }),
      }) as never
    );
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_existing",
      status: "succeeded",
      client_secret: "secret_existing", currency: "nzd",
      amount: 12000,
      payment_method: "pm_123",
    } as never);
    mockedMarkSucceeded.mockResolvedValue({ outcome: "confirmed" } as never);

    const result = await createPaymentIntentForPaymentLink(RAW_TOKEN);

    expect(result).toEqual({ type: "alreadyPaid" });
    expect(mockedMarkSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking-1", paymentIntentId: "pi_existing" })
    );
    expect(queueXeroInvoiceForPaidBookingMock).toHaveBeenCalledWith({
      bookingId: "booking-1",
    });
  });

  // #5433 (the card recovery doors): the recovery of a capture whose webhook was
  // missed owes the confirmation, as the webhook would have; the webhook arriving
  // later reads already_paid and sends nothing (paid-booking-confirmation.realdb.test.ts).
  describe("#5433: the payment-link recovery owes the booking confirmation", () => {
    function recover(paymentStatus: PaymentStatus = PaymentStatus.PENDING) {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ payment: { id: "pay-1", stripePaymentIntentId: "pi_existing", status: paymentStatus } }) }) as never,
      );
      mockedGetPaymentIntent.mockResolvedValue({ id: "pi_existing", status: "succeeded", client_secret: "secret_existing", currency: "nzd", amount: 12000, payment_method: "pm_123" } as never);
      return createPaymentIntentForPaymentLink(RAW_TOKEN);
    }

    it("asks the settle to record the confirmation as owed, and delivers the marker once after the invoice is queued", async () => {
      mockedMarkSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: confirmation.marker } as never);

      await expect(recover()).resolves.toEqual({ type: "alreadyPaid" });
      expect(mockedMarkSucceeded).toHaveBeenCalledWith(expect.objectContaining({ owesPaidConfirmation: true }));
      expect(confirmation.deliver).toHaveBeenCalledTimes(1);
      expect(confirmation.deliver).toHaveBeenCalledWith(confirmation.marker, CLUB_FORMAT_TEST, "payment-link");
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
      expect(confirmation.deliver.mock.invocationCallOrder[0]).toBeGreaterThan(queueXeroInvoiceForPaidBookingMock.mock.invocationCallOrder[0]!);
    });

    it("a fresh paid settle whose marker could not be keyed sends the confirmation unkeyed", async () => {
      mockedMarkSucceeded.mockResolvedValue({ outcome: "paid", bookingId: "booking-1", bumpedBookingIds: [], paidConfirmation: null } as never);

      await expect(recover()).resolves.toEqual({ type: "alreadyPaid" });
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).toHaveBeenCalledWith("booking-1", CLUB_FORMAT_TEST, "payment-link");
    });

    it.each(["already_paid", "duplicate_capture_refunded", "duplicate_capture_kept"] as const)(
      "a settle another payment already made (%s) sends nothing; the invoice queue is unchanged",
      async (outcome) => {
        mockedMarkSucceeded.mockResolvedValue({ outcome, bookingId: "booking-1", bumpedBookingIds: [] } as never);

        await expect(recover()).resolves.toEqual({ type: "alreadyPaid" });
        expect(queueXeroInvoiceForPaidBookingMock).toHaveBeenCalledTimes(1);
        expect(confirmation.deliver).not.toHaveBeenCalled();
        expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
      },
    );

    it("a payment already recorded as succeeded settles nothing here and sends nothing", async () => {
      mockedFindPaymentTransaction.mockResolvedValueOnce({ status: PaymentStatus.SUCCEEDED } as never);

      await expect(recover(PaymentStatus.SUCCEEDED)).resolves.toEqual({ type: "alreadyPaid" });
      expect(mockedMarkSucceeded).not.toHaveBeenCalled();
      expect(queueXeroInvoiceForPaidBookingMock).toHaveBeenCalledTimes(1);
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
    });

    it("a capacity-race cancellation sends no confirmation", async () => {
      mockedMarkSucceeded.mockResolvedValue({ outcome: "cancelled_refunded", bookingId: "booking-1", bumpedBookingIds: [] } as never);

      await expect(recover()).rejects.toMatchObject({ kind: "cancelled_refunded" });
      expect(confirmation.deliver).not.toHaveBeenCalled();
      expect(confirmation.sendUnrecorded).not.toHaveBeenCalled();
    });
  });

  it.each([PaymentStatus.REFUNDED, PaymentStatus.PARTIALLY_REFUNDED])(
    "never reuses an equal-amount succeeded intent's client secret when its transaction is %s",
    async (refundedStatus) => {
      mockedFindUnique.mockResolvedValue(
        baseLink({
          booking: baseBooking({
            payment: {
              id: "pay-1",
              stripePaymentIntentId: "pi_refunded",
              status: PaymentStatus.SUCCEEDED,
            },
          }),
        }) as never,
      );
      mockedGetPaymentIntent.mockResolvedValue({
        id: "pi_refunded",
        status: "succeeded",
        // Stripe retains the client secret after success/refund. Keeping this
        // production-shaped is the mutation proof: removing the explicit repay
        // bypass would return this old secret before the fresh mint below.
        client_secret: "secret_refunded_must_not_be_reused", currency: "nzd",
        amount: 12000,
        payment_method: "pm_old",
      } as never);
      mockedFindPaymentTransaction.mockResolvedValueOnce({
        status: refundedStatus,
      } as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(
        baseBooking({ guests: [{ id: "guest-1" }] }) as never,
      );
      mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
      mockedCreatePaymentIntent.mockResolvedValue({
        id: "pi_repay",
        client_secret: "secret_repay", currency: "nzd",
      } as never);
      vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

      await expect(
        createPaymentIntentForPaymentLink(RAW_TOKEN),
      ).resolves.toEqual({
        type: "clientSecret",
        clientSecret: "secret_repay",
        paymentIntentId: "pi_repay",
      });
      expect(mockedMarkSucceeded).not.toHaveBeenCalled();
      expect(mockedCreatePaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          amountCents: 12000,
          idempotencyKey: "pl_pi_booking-1_repay_pi_refunded_12000_nzd",
        }),
      );
      expect(mockedUpsertPaymentIntentTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentIntentId: "pi_repay",
          reason: "payment_link_repay_after_refund",
        }),
      );
    },
  );

  it("#4300: repays, never reconciles, a capture on an intent the superseded machinery is refunding", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", stripePaymentIntentId: "pi_superseded", status: PaymentStatus.PENDING },
        }),
      }) as never,
    );
    // An edit superseded it and the price came back to its amount.
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_superseded",
      status: "succeeded",
      client_secret: "secret_superseded_must_not_be_reused", currency: "nzd",
      amount: 12000,
      payment_method: "pm_old",
    } as never);
    mockedFindPaymentTransaction.mockResolvedValueOnce({ status: PaymentStatus.SUCCEEDED } as never);
    // Its cancel row already handed the capture off; its refund row still owns it.
    vi.mocked(prisma.paymentRecoveryOperation.findFirst)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "op-superseded-refund" } as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(baseBooking({ guests: [{ id: "guest-1" }] }) as never);
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({ id: "pi_repay", client_secret: "secret_repay", currency: "nzd" } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).resolves.toEqual({
      type: "clientSecret",
      clientSecret: "secret_repay",
      paymentIntentId: "pi_repay",
      // The payer is told the earlier payment is going back.
      previousPaymentRefunding: true,
    });
    expect(mockedMarkSucceeded).not.toHaveBeenCalled();
    expect(queueXeroInvoiceForPaidBookingMock).not.toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12000, idempotencyKey: "pl_pi_booking-1_repay_pi_superseded_12000_nzd" }),
    );
  });

  it("does not claim receipt when the succeeded prior intent cannot be classified", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: {
            id: "pay-1",
            stripePaymentIntentId: "pi_unknown",
            status: PaymentStatus.PENDING,
          },
        }),
      }) as never,
    );
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_unknown",
      status: "succeeded",
      amount: 12000,
      payment_method: "pm_old",
    } as never);
    mockedFindPaymentTransaction.mockRejectedValueOnce(
      new Error("database detail must stay private"),
    );

    await expect(
      createPaymentIntentForPaymentLink(RAW_TOKEN),
    ).rejects.toMatchObject({ kind: "existing_card_status_unconfirmed" });
    expect(mockedMarkSucceeded).not.toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("classifies an ordinary post-capture failure without exposing provider detail", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: {
            id: "pay-1",
            stripePaymentIntentId: "pi_captured",
            status: PaymentStatus.PENDING,
          },
        }),
      }) as never,
    );
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_captured",
      status: "succeeded",
      amount: 12000,
      payment_method: "pm_old",
    } as never);
    mockedMarkSucceeded.mockRejectedValueOnce(
      new Error("sk_test_private provider detail"),
    );

    await expect(
      createPaymentIntentForPaymentLink(RAW_TOKEN),
    ).rejects.toMatchObject({ kind: "payment_received_status_unconfirmed" });
  });

  it("classifies participant contention after capture as finalisation pending", async () => {
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: {
            id: "pay-1",
            stripePaymentIntentId: "pi_captured",
            status: PaymentStatus.PENDING,
          },
        }),
      }) as never,
    );
    mockedGetPaymentIntent.mockResolvedValue({
      id: "pi_captured",
      status: "succeeded",
      amount: 12000,
      payment_method: "pm_old",
    } as never);
    mockedMarkSucceeded.mockRejectedValueOnce({
      code: "HOSTING_COVERAGE_PARTICIPANT_RETRY",
      message: "private contention detail",
    });

    await expect(
      createPaymentIntentForPaymentLink(RAW_TOKEN),
    ).rejects.toMatchObject({
      kind: "payment_received_finalisation_pending",
      message: "Payment-link card status requires recovery",
    });
  });

  /**
   * #2265 (#2319 door 1). A stored credit election is a member's standing request
   * to spend their own account-credit balance. This route is authenticated by a
   * bearer token routinely held by SOMEONE ELSE — a booking requester, a group
   * joiner, a non-member guest — with no member session and no surface on which
   * to show the member that their election was clamped. So it refuses, rather
   * than either charging the pre-credit price (which would ignore the choice) or
   * consuming the credit (which would spend a member's balance on a third
   * party's token). Refusing loses nothing: the member's own pay step still
   * honours the election.
   *
   * No mint path in the app attaches a link to a booking that can carry an
   * election, so this is an assertion of that invariant rather than a routine
   * branch — which is exactly why it must alert loudly instead of failing quietly.
   */
  it("refuses to mint an intent for a booking carrying an unconsumed credit election (#2265)", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }], creditElectionCents: 4500 }) as never
    );

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
      status: 409,
    });

    // Nothing was charged and no Stripe object was even created.
    expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.payment.upsert)).not.toHaveBeenCalled();
    // The election is left exactly where it was: this route never writes the
    // Booking row, so the member can still pay from their own bookings page and
    // have the credit applied there. (The prisma double has no booking.update at
    // all, so any attempt to clear it would have thrown.)
    expect(prisma.booking).not.toHaveProperty("update");
    // Loud: an officer is told, with the figure, because this state is not
    // supposed to be reachable.
    expect(vi.mocked(sendAdminPaymentFailureAlert)).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 4500,
        paymentIntentId: "booking-1",
        errorMessage: expect.stringContaining("$45.00"),
      }), CLUB_FORMAT_TEST
    );
  });

  it("mints normally for a booking whose election is explicitly NULL (#2265)", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }], creditElectionCents: null }) as never
    );
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_1" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_new",
      client_secret: "secret_new", currency: "nzd",
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    const result = await createPaymentIntentForPaymentLink(RAW_TOKEN);

    // NULL is the column's "nothing outstanding" state, which every pre-#2265
    // row is already in — so the guard must be a no-op here, with the full price
    // charged exactly as before.
    expect(result).toEqual({
      type: "clientSecret",
      clientSecret: "secret_new",
      paymentIntentId: "pi_new",
    });
    expect(mockedCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12000 })
    );
    expect(vi.mocked(sendAdminPaymentFailureAlert)).not.toHaveBeenCalled();
  });

  it("revalidates capacity under the advisory lock and refuses when beds are gone", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }] }) as never
    );
    mockedCheckCapacity.mockResolvedValue({ available: false, minAvailable: -1, nightDetails: [] } as never);

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 409 });
    expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
  });

  // #1771, ALP-1288 — someone else was overbooked onto its nights, but its beds
  // are its own, so the link takes the payment.
  it.each([
    ["an officer let in over capacity", { capacityOverriddenAt: new Date("2026-06-01T00:00:00.000Z"), capacityOverriddenByMemberId: "admin-1" }],
    ["whose beds an officer is holding", { status: "PAYMENT_PENDING", adminCapacityHoldAt: new Date("2026-06-01T00:00:00.000Z") }],
    ["holding its beds as an approved request", { status: "PENDING", originBookingRequest: { id: "request-1" } }],
  ])("takes the payment on a full lodge for a booking %s", async (_which, keepsBeds) => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({
        guests: [{ id: "guest-1" }],
        ...keepsBeds,
      }) as never
    );
    mockedCheckCapacity.mockResolvedValue({ available: false, minAvailable: -1, nightDetails: [] } as never);
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_new",
      client_secret: "secret_new", currency: "nzd",
      amount: 12000,
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    const result = await createPaymentIntentForPaymentLink(RAW_TOKEN);

    expect(result).toMatchObject({ type: "clientSecret", paymentIntentId: "pi_new" });
    // The payment proceeded rather than 409ing.
    expect(mockedFindOrCreateCustomer).toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).toHaveBeenCalled();
  });

  // ALP-1378: a card payment the payer started and has not finished is offered
  // again only while the booking may still pay.
  describe("a card payment already started, opened again", () => {
    const SET = new Date("2026-06-01T00:00:00.000Z");
    const opened = (status: string, underLock: unknown, booking = {}) => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: PaymentStatus.PENDING }, ...booking }) }) as never,
      );
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(underLock as never);
      mockedGetPaymentIntent.mockResolvedValue({ id: "pi_old", status, client_secret: "secret_old", currency: "nzd", amount: 12000, payment_method: null } as never);
      return createPaymentIntentForPaymentLink(RAW_TOKEN);
    };
    const leftAlone = () => {
      expect(vi.mocked(prisma.paymentTransaction.updateMany)).not.toHaveBeenCalled();
      expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
      expect(vi.mocked(cancelPaymentIntentIfCancellableWithResult)).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      mockedCheckCapacity.mockResolvedValue({ available: false, minAvailable: -1, nightDetails: [] } as never);
    });

    it("is refused when no beds are left, and left as it is", async () => {
      await expect(opened("requires_payment_method", baseBooking())).rejects.toMatchObject({
        status: 409, message: "Not enough beds remain available for these dates. Please contact the club.",
      });
      expect(mockedTransaction).toHaveBeenCalledTimes(1);
      leftAlone();
    });

    it.each([
      ["cancelled", baseBooking({ status: BookingStatus.CANCELLED })],
      ["gone", null],
    ])("is refused when the booking read under the lock is %s", async (_what, underLock) => {
      await expect(opened("requires_payment_method", underLock)).rejects.toMatchObject({ status: 410 });
      leftAlone();
    });

    it("is refused when the link was withdrawn just before", async () => {
      const link = baseLink({ booking: baseBooking({ payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: PaymentStatus.PENDING } }) });
      mockedFindUnique.mockResolvedValueOnce(link as never);
      mockedFindUnique.mockResolvedValue({ revokedAt: SET } as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(baseBooking() as never);
      mockedGetPaymentIntent.mockResolvedValue({ id: "pi_old", status: "requires_payment_method", client_secret: "secret_old", currency: "nzd", amount: 12000 } as never);
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 410 });
      leftAlone();
    });

    it("is refused, and the officers told, when saved credit is still to be spent", async () => {
      await expect(opened("requires_payment_method", baseBooking({ creditElectionCents: 5000 }))).rejects.toMatchObject({ status: 409 });
      expect(vi.mocked(sendAdminPaymentFailureAlert)).toHaveBeenCalledTimes(1);
      leftAlone();
    });

    it.each([
      ["an officer let it in over capacity", { capacityOverriddenAt: SET }],
      ["an officer holds its beds", { status: "PAYMENT_PENDING", adminCapacityHoldAt: SET }],
      ["it is an approved request", { originBookingRequest: { id: "request-1" } }],
    ])("is offered on a full lodge when %s", async (_why, right) => {
      await expect(opened("requires_payment_method", baseBooking(right))).resolves.toMatchObject({ paymentIntentId: "pi_old" });
    });

    // #4300: a later change replaced the payment, and the payer paid it anyway.
    it.each([
      ["the booking's own", undefined, "pi_old", "succeeded"],
      ["one the booking has moved past", "pi_paid", "pi_paid", "requires_payment_method"],
      ["one the booking has moved past, with a new payment to make", "pi_paid", "pi_paid", "canceled"],
    ])("says the earlier payment is going back as well as no beds: %s", async (_which, paidPaymentIntentId, goingBack, pointedStatus) => {
      mockedFindUnique.mockResolvedValue(
        baseLink({ booking: baseBooking({ payment: { id: "pay-1", stripePaymentIntentId: "pi_old", status: PaymentStatus.PENDING } }) }) as never,
      );
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(baseBooking() as never);
      mockedGetPaymentIntent.mockImplementation(async (id: string) => ({
        id, status: id === "pi_old" ? pointedStatus : "succeeded", client_secret: `secret_${id}`, currency: "nzd", amount: 12000, payment_method: null, metadata: { bookingId: "booking-1" },
      }) as never);
      vi.mocked(prisma.paymentRecoveryOperation.findFirst).mockImplementation((async (args: { where: { paymentIntentId?: string; type?: unknown } }) =>
        args.where.paymentIntentId === goingBack && typeof args.where.type === "object" ? { id: "op-refund" } : null) as never);
      try {
        await expect(createPaymentIntentForPaymentLink(RAW_TOKEN, { paidPaymentIntentId })).rejects.toMatchObject({
          status: 409, code: PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY.code, message: PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY.error,
        });
        expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
      } finally {
        vi.mocked(prisma.paymentRecoveryOperation.findFirst).mockReset().mockResolvedValue(null);
        mockedGetPaymentIntent.mockReset();
      }
    });

    it("is handed back uncounted while the bank is processing it, and recorded once it went through", async () => {
      await expect(opened("processing", baseBooking())).resolves.toMatchObject({ paymentIntentId: "pi_old" });
      mockedMarkSucceeded.mockResolvedValue({ outcome: "paid" } as never);
      await expect(opened("succeeded", baseBooking())).resolves.toEqual({ type: "alreadyPaid" });
      expect(mockedCheckCapacity).not.toHaveBeenCalled();
    });
  });

  it("consumes the POST-lock re-read (not the pre-lock read) for the capacity check (H3)", async () => {
    // Pre-lock read is a lodgeId-only key select; the buggy order consumed its
    // stale dates/guests. Make the two in-transaction reads differ and prove
    // the capacity check ran against the POST-lock snapshot.
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    let readCount = 0;
    vi.mocked(prisma.booking.findUnique).mockImplementation((async () =>
      readCount++ === 0
        ? {
            lodgeId: "lodge-1",
            checkIn: new Date("2026-01-01T00:00:00.000Z"),
            checkOut: new Date("2026-01-03T00:00:00.000Z"),
          }
        : baseBooking({
            checkIn: new Date("2026-05-20T00:00:00.000Z"),
            checkOut: new Date("2026-05-22T00:00:00.000Z"),
            guests: [{ id: "g-post" }],
          })) as never);
    mockedCheckCapacity.mockResolvedValue({ available: true, minAvailable: 5, nightDetails: [] } as never);
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_new",
      client_secret: "secret_new", currency: "nzd",
      amount: 12000,
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    await createPaymentIntentForPaymentLink(RAW_TOKEN);

    // Pre-lock read selects only the lock key.
    expect(vi.mocked(prisma.booking.findUnique)).toHaveBeenNthCalledWith(1, {
      where: { id: "booking-1" },
      select: { lodgeId: true },
    });
    // The capacity check ran against the POST-lock (May) dates + guest set.
    expect(mockedCheckCapacity).toHaveBeenCalledWith(
      "lodge-1",
      new Date("2026-05-20T00:00:00.000Z"),
      new Date("2026-05-22T00:00:00.000Z"),
      [{ id: "g-post" }],
      "booking-1",
      expect.anything()
    );
  });

  it("creates a new PaymentIntent for a fresh payable booking", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }] }) as never
    );
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_new",
      client_secret: "secret_new", currency: "nzd",
      amount: 12000,
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    const result = await createPaymentIntentForPaymentLink(RAW_TOKEN);

    expect(result).toEqual({ type: "clientSecret", clientSecret: "secret_new", paymentIntentId: "pi_new" });
    expect(mockedFindOrCreateCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ email: "tara@example.com", memberId: "member-1" })
    );
    expect(mockedCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 12000,
        metadata: expect.objectContaining({ bookingId: "booking-1", paymentLinkId: "link-1" }),
      })
    );
  });

  it("#3955 F2: sizes the intent, its payment row and its transaction at what the booking owes", async () => {
    // Price 12000, a 2500 fee recorded on the payment by a finished-stay
    // correction, 1500 of account credit applied: the link charges 13000.
    mockedFindUnique.mockResolvedValue(
      baseLink({
        booking: baseBooking({
          payment: { id: "pay-1", status: PaymentStatus.PENDING, changeFeeCents: 2500, stripePaymentIntentId: null },
        }),
      }) as never,
    );
    vi.mocked(prisma.memberCredit.aggregate).mockResolvedValueOnce({ _sum: { amountCents: -1500 } } as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(baseBooking({ guests: [{ id: "guest-1" }] }) as never);
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_new",
      client_secret: "secret_new", currency: "nzd",
      amount: 13000,
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    await createPaymentIntentForPaymentLink(RAW_TOKEN);

    expect(mockedCreatePaymentIntent).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 13000 }));
  });

  // #3638 (`INV-PAY-102`): the link is the third card door. A booking switched
  // to Internet Banking has an emailed invoice, and a card intent recorded
  // beside it also flips the payment's source back to STRIPE, hiding a later
  // bank payment from the inbound loop — so the link refuses before minting,
  // and again under lock(1) where it attaches.
  describe("a booking being paid by Internet Banking (#3638)", () => {
    // clearAllMocks keeps implementations; do not leak a "switched" payment
    // into the rest of the suite.
    afterEach(() => {
      vi.mocked(prisma.payment.findUnique).mockReset();
    });

    it("refuses before any Stripe call when the booking has already switched", async () => {
      mockedFindUnique.mockResolvedValue(
        baseLink({
          booking: baseBooking({
            status: BookingStatus.PAYMENT_PENDING,
            payment: {
              id: "pay-1",
              source: "INTERNET_BANKING",
              status: PaymentStatus.PENDING,
              stripePaymentIntentId: null,
            },
          }),
        }) as never
      );

      // The shared body's message AND code (delta D4: one definition).
      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
        status: 409,
        message: SWITCHED_TO_INTERNET_BANKING_BODY.error,
        code: SWITCHED_TO_INTERNET_BANKING_BODY.code,
      });
      expect(mockedGetPaymentIntent).not.toHaveBeenCalled();
      expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
      expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
      expect(mockedTransaction).not.toHaveBeenCalled();
    });

    it("refuses, attaches nothing and cancels the new intent when the switch committed during the mint", async () => {
      mockedFindUnique.mockResolvedValue(baseLink() as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(
        baseBooking({ guests: [{ id: "guest-1" }] }) as never
      );
      // Under the attach lock the payment now reads as switched.
      vi.mocked(prisma.payment.findUnique).mockResolvedValue({
        source: "INTERNET_BANKING",
      } as never);
      mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
      mockedCreatePaymentIntent.mockResolvedValue({
        id: "pi_new",
        client_secret: "secret_new",
        amount: 12000,
      } as never);

      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
        status: 409,
        message: SWITCHED_TO_INTERNET_BANKING_BODY.error,
        code: SWITCHED_TO_INTERNET_BANKING_BODY.code,
      });
      expect(prisma.payment.upsert).not.toHaveBeenCalled();
      expect(mockedUpsertPaymentIntentTransaction).not.toHaveBeenCalled();
      expect(vi.mocked(cancelPaymentIntentIfCancellableWithResult)).toHaveBeenCalledWith("pi_new");
    });

    it("refuses with 410 and cancels the new intent when the booking stopped being payable during the mint", async () => {
      mockedFindUnique.mockResolvedValue(baseLink() as never);
      const payable = baseBooking({ guests: [{ id: "guest-1" }] });
      vi.mocked(prisma.booking.findUnique)
        // The revalidation transaction's lock-key read and post-lock re-read.
        .mockResolvedValueOnce(payable as never)
        .mockResolvedValueOnce(payable as never)
        // The attach's re-read: cancelled while Stripe was minting.
        .mockResolvedValueOnce({ status: BookingStatus.CANCELLED } as never);
      vi.mocked(prisma.payment.findUnique).mockResolvedValue(null as never);
      mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
      mockedCreatePaymentIntent.mockResolvedValue({
        id: "pi_new",
        client_secret: "secret_new",
        amount: 12000,
      } as never);

      await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
        status: 410,
      });
      expect(mockedUpsertPaymentIntentTransaction).not.toHaveBeenCalled();
      expect(vi.mocked(cancelPaymentIntentIfCancellableWithResult)).toHaveBeenCalledWith("pi_new");
    });

    it("attaches a card intent under lock(1), on the locked transaction's handle", async () => {
      mockedFindUnique.mockResolvedValue(baseLink() as never);
      vi.mocked(prisma.booking.findUnique).mockResolvedValue(
        baseBooking({ guests: [{ id: "guest-1" }] }) as never
      );
      vi.mocked(prisma.payment.findUnique).mockResolvedValue({ source: "STRIPE" } as never);
      mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
      mockedCreatePaymentIntent.mockResolvedValue({
        id: "pi_new",
        client_secret: "secret_new",
        amount: 12000,
      } as never);
      vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);
      const txHandles: unknown[] = [];
      mockedTransaction.mockImplementation(
        async (fn: (tx: typeof prisma) => Promise<unknown>) => {
          txHandles.push(prisma);
          return fn(prisma);
        }
      );

      await createPaymentIntentForPaymentLink(RAW_TOKEN);

      // The attach is its own transaction, after the lodge-lock revalidation.
      expect(txHandles).toHaveLength(2);
      const lockCall = vi
        .mocked(prisma.$executeRaw)
        .mock.calls.findIndex(([sql]) =>
          (sql as unknown as string[]).join("?").includes("pg_advisory_xact_lock(1)")
        );
      expect(lockCall).toBeGreaterThanOrEqual(0);
      expect(
        vi.mocked(prisma.$executeRaw).mock.invocationCallOrder[lockCall]
      ).toBeLessThan(vi.mocked(prisma.payment.findUnique).mock.invocationCallOrder[0]);
      expect(mockedUpsertPaymentIntentTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: "pay-1",
          paymentIntentId: "pi_new",
          store: prisma,
        })
      );
      expect(vi.mocked(cancelPaymentIntentIfCancellableWithResult)).not.toHaveBeenCalled();
    });
  });

  it("throws when the booking has no client secret available", async () => {
    mockedFindUnique.mockResolvedValue(baseLink() as never);
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }] }) as never
    );
    mockedFindOrCreateCustomer.mockResolvedValue({ id: "cus_123" } as never);
    mockedCreatePaymentIntent.mockResolvedValue({
      id: "pi_new",
      client_secret: null, currency: "nzd",
      amount: 12000,
    } as never);
    vi.mocked(prisma.payment.upsert).mockResolvedValue({ id: "pay-1" } as never);

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({ status: 500 });
  });

  it("refuses with 410 when the link was revoked between resolution and the under-lock re-read (#1967 FIX-6)", async () => {
    // The cron's auto-charge claim revokes links under the lodge lock just
    // before charging a saved card; a /pay request that resolved the link a
    // moment earlier must see the revocation in its own locked re-read and
    // never mint a competing PaymentIntent.
    mockedFindUnique.mockImplementation((async ({
      where,
    }: {
      where: { tokenHash?: string; id?: string };
    }) =>
      where.tokenHash
        ? baseLink() // initial token resolution: still active
        : { revokedAt: new Date() }) as never); // under-lock re-read: revoked
    vi.mocked(prisma.booking.findUnique).mockResolvedValue(
      baseBooking({ guests: [{ id: "guest-1" }] }) as never
    );

    await expect(createPaymentIntentForPaymentLink(RAW_TOKEN)).rejects.toMatchObject({
      status: 410,
    });
    expect(mockedFindOrCreateCustomer).not.toHaveBeenCalled();
    expect(mockedCreatePaymentIntent).not.toHaveBeenCalled();
  });
});

describe("issueSplitGuestPaymentLink (#1967)", () => {
  const mockedBookingFindUnique = vi.mocked(prisma.booking.findUnique);
  const mockedPaymentLinkFindFirst = vi.mocked(prisma.paymentLink.findFirst);
  const mockedPaymentLinkCreate = vi.mocked(prisma.paymentLink.create);

  function splitChild(overrides: Record<string, unknown> = {}) {
    return {
      id: "child-1",
      memberId: "member-1",
      status: BookingStatus.PENDING,
      checkIn: new Date("2026-08-01T00:00:00.000Z"),
      checkOut: new Date("2026-08-03T00:00:00.000Z"),
      finalPriceCents: 12000,
      deletedAt: null,
      parentBookingId: "parent-1",
      hasNonMembers: true,
      lodgeId: "lodge-1",
      member: {
        id: "member-1",
        email: "tara@example.com",
        firstName: "Tara",
        lastName: "Tester",
      },
      guests: [{ id: "g1" }, { id: "g2" }],
      // No saved card anywhere (FIX-5) and not a #796 group joiner (FIX-2).
      payment: null,
      parentBooking: { id: "parent-1", payment: null },
      groupBookingJoin: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.emailLog.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.emailLog.create).mockResolvedValue({ id: "emaillog-1" } as never);
    // The helper mints under the shared booking advisory lock: invoke the
    // transaction callback with a tx exposing only what it touches.
    mockedTransaction.mockImplementation(async (arg: unknown) => {
      if (typeof arg === "function") {
        return (arg as (tx: unknown) => unknown)({
          booking: { findUnique: mockedBookingFindUnique },
          paymentLink: {
            findFirst: mockedPaymentLinkFindFirst,
            create: mockedPaymentLinkCreate,
            updateMany: mockedUpdateMany,
          },
        });
      }
      return arg;
    });
    mockedUpdateMany.mockResolvedValue({ count: 0 } as never);
  });

  it("returns not_payable for a non-child booking without minting or emailing", async () => {
    mockedBookingFindUnique.mockResolvedValue(
      splitChild({ parentBookingId: null }) as never
    );

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "not_payable" });
    expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
  });

  it("returns not_payable for a #796 group joiner, which must never enter the split-guest flow (#1967 FIX-2)", async () => {
    mockedBookingFindUnique.mockResolvedValue(
      splitChild({ groupBookingJoin: { id: "join-1" } }) as never
    );

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "not_payable" });
    expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["is not PENDING", { status: BookingStatus.CONFIRMED }],
    ["carries no non-members", { hasNonMembers: false }],
  ])(
    "returns not_payable when the child %s, through the shared split-guest child rule (INV-SSOT)",
    async (_label, overrides) => {
      mockedBookingFindUnique.mockResolvedValue(splitChild(overrides) as never);

      const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

      expect(result).toEqual({ outcome: "not_payable" });
      expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
      expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
    }
  );

  it("returns not_payable when the parent payment carries a saved card — the cron will auto-charge (#1967 FIX-5)", async () => {
    mockedBookingFindUnique.mockResolvedValue(
      splitChild({
        parentBooking: {
          id: "parent-1",
          payment: {
            id: "pay-parent",
            stripeCustomerId: "cus_parent",
            stripePaymentMethodId: "pm_parent",
            // #3269: a saved card is one a SetupIntent saved.
            stripeSetupIntentId: "seti_parent",
          },
        },
      }) as never
    );

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "not_payable" });
    expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
  });

  it("returns not_payable when the child's own payment carries a saved card (#1967 FIX-5)", async () => {
    mockedBookingFindUnique.mockResolvedValue(
      splitChild({
        payment: {
          id: "pay-child",
          stripeCustomerId: "cus_child",
          stripePaymentMethodId: "pm_child",
          stripeSetupIntentId: "seti_child",
        },
      }) as never
    );

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "not_payable" });
    expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
  });

  it("#4357: a $0 child still owing a recorded change fee gets its link; a $0 child owing nothing does not", async () => {
    const owingFee = splitChild({
      finalPriceCents: 0,
      payment: { id: "pay-child", changeFeeCents: 2500, stripeCustomerId: null, stripePaymentMethodId: null, stripeSetupIntentId: null },
    });
    mockedBookingFindUnique
      .mockResolvedValueOnce(owingFee as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-1" } as never);

    expect(await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST)).toMatchObject({ outcome: "sent" });

    mockedBookingFindUnique.mockResolvedValueOnce(splitChild({ finalPriceCents: 0 }) as never);
    expect(await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST)).toEqual({ outcome: "not_payable" });
  });

  it("mints the link when the parent's card came from a one-off checkout (no SetupIntent): the cron will not charge it, so the link is the only settlement path (#3269)", async () => {
    // Pre-#3269 this read as "has a saved card" and refused the link, while the
    // cron's charge on the same card was refused by Stripe — nothing settled.
    mockedBookingFindUnique
      .mockResolvedValueOnce(
        splitChild({
          parentBooking: {
            id: "parent-1",
            payment: {
              id: "pay-parent",
              stripeCustomerId: "cus_parent",
              stripePaymentMethodId: "pm_parent",
              stripeSetupIntentId: null,
            },
          },
        }) as never
      )
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-1" } as never);

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toMatchObject({
      outcome: "sent",
      emailLogId: "log-2",
      recipientMemberId: "member-1",
      sentTo: "tara@example.com",
    });
    expect(mockedPaymentLinkCreate).toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).toHaveBeenCalled();
  });

  it("returns not_payable when the under-lock re-read finds the booking has left PENDING (#1967)", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never) // outer load
      .mockResolvedValueOnce({ status: BookingStatus.CANCELLED } as never); // under-lock re-read

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "not_payable" });
    expect(mockedPaymentLinkFindFirst).not.toHaveBeenCalled();
    expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
  });

  // #2258 review finding: discovering the withhold only at SEND time meant the
  // link was minted, the send withheld, and the link revoked — every single run.
  it("mints nothing at all when the booking has No emails on, and records the withhold once", async () => {
    mockedBookingFindUnique.mockResolvedValue(
      splitChild({ noEmails: true }) as never
    );

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "withheld" });
    // The whole point: no mint, so no revoke, so no churn.
    expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
    expect(mockedPaymentLinkFindFirst).not.toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
    // Recorded idempotently, so repeat attempts do not flood the withheld list.
    expect(vi.mocked(prisma.emailLog.findFirst)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingId: "child-1",
          templateName: "split-guest-payment-link",
        }),
      })
    );
  });

  it("writes no second withheld row when one already exists", async () => {
    mockedBookingFindUnique.mockResolvedValue(
      splitChild({ noEmails: true }) as never
    );
    vi.mocked(prisma.emailLog.findFirst).mockResolvedValue({
      id: "log-existing",
    } as never);

    await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(vi.mocked(prisma.emailLog.create)).not.toHaveBeenCalled();
  });

  it("mints a link and emails the member's guest portion on the first request", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never) // outer load
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never); // under-lock re-read
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-1" } as never);

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toMatchObject({ outcome: "sent" });
    expect(mockedPaymentLinkCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ bookingId: "child-1" }),
      })
    );
    expect(sendSplitGuestPaymentLinkEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "tara@example.com",
        priceCents: 12000,
        amountDueCents: 12000,
        guestCount: 2,
        bookingId: "child-1",
      }), CLUB_FORMAT_TEST
    );
  });

  it("quotes the amount owed, not the bare price, in the guest-portion email (#4058)", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(
        splitChild({
          finalPriceCents: 30000,
          payment: { id: "pay-1", source: "STRIPE", status: PaymentStatus.PENDING, changeFeeCents: 2500 },
        }) as never,
      )
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-1" } as never);

    await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(sendSplitGuestPaymentLinkEmail).toHaveBeenCalledWith(
      expect.objectContaining({ priceCents: 30000, amountDueCents: 32500 }),
      CLUB_FORMAT_TEST,
    );
  });

  it("short-circuits to just_sent when an active link was minted moments ago (double-click guard)", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue({
      id: "pl-existing",
      createdAt: new Date(Date.now() - 10_000), // 10s old — inside cooldown
    } as never);

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "just_sent" });
    expect(mockedPaymentLinkCreate).not.toHaveBeenCalled();
    expect(mockedUpdateMany).not.toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
  });

  it("revokes and re-mints past the cooldown: a true re-send replaces the unrecoverable token (#1967 FIX-3b)", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue({
      id: "pl-existing",
      createdAt: new Date(Date.now() - 10 * 60_000), // 10 min old
    } as never);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-fresh" } as never);

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toMatchObject({ outcome: "sent" });
    // Revocation and mint are one atomic step under the lodge lock:
    // exactly-one-active-link is preserved.
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingId: "child-1",
          revokedAt: null,
          usedAt: null,
        }),
        data: expect.objectContaining({ revokedAt: expect.any(Date) }),
      })
    );
    expect(mockedPaymentLinkCreate).toHaveBeenCalled();
    expect(sendSplitGuestPaymentLinkEmail).toHaveBeenCalled();
  });

  it("revokes the just-minted link when the email is suppressed, so nothing unreachable stays active (#1967 FIX-3)", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-fresh" } as never);
    vi.mocked(sendSplitGuestPaymentLinkEmail).mockResolvedValueOnce({
      status: "suppressed",
      emailLogId: null,
      emailSuppressionId: "sup-1",
      reason: "BOUNCE",
    } as never);

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    expect(result).toEqual({ outcome: "suppressed" });
    // Post-commit revocation targets exactly the minted row by id.
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "pl-fresh",
          revokedAt: null,
          usedAt: null,
        }),
      })
    );
  });

  /*
    #3035 review: AN ENVIRONMENT WITHHOLD IS NOT AN UNDELIVERABLE ADDRESS.

    Every non-sent outcome used to fall into `suppressed`, and the route turns
    that into a 502 reading "your email address is undeliverable" — shown to a
    MEMBER. On the epic's headline case (a live club upgraded without the
    declaration) the member's mailbox is perfectly fine and the club has simply
    not told the software what the installation is. The same file already states
    that rule for the unreadable-switch case: telling somebody their address is
    undeliverable when it is not is misinformation, and it points an officer at
    the wrong diagnosis.
  */
  it("reports an undeclared installation as a TRANSIENT failure, not an undeliverable address", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-fresh" } as never);
    vi.mocked(sendSplitGuestPaymentLinkEmail).mockResolvedValueOnce({
      status: "withheld_for_environment",
      emailLogId: "log-1",
      reason: "environment_unknown",
    } as never);

    const result = await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST);

    // 503 "try again shortly" rather than 502 "your address is undeliverable".
    expect(result).toEqual({ outcome: "transient_failure" });
    // The unreachable link is still revoked, exactly as for every other
    // non-send: nothing minted may stay active.
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "pl-fresh", revokedAt: null }),
      })
    );
  });

  it("reports a live site wrongly declaring a capture mailbox as transient too", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-fresh" } as never);
    vi.mocked(sendSplitGuestPaymentLinkEmail).mockResolvedValueOnce({
      status: "withheld_for_environment",
      emailLogId: "log-1",
      reason: "capture_transport_in_production",
    } as never);

    expect(await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST)).toEqual({
      outcome: "transient_failure",
    });
  });

  it("reports a lost email hand-over (#5298) as transient, not an undeliverable address", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-fresh" } as never);
    vi.mocked(sendSplitGuestPaymentLinkEmail).mockResolvedValueOnce({
      status: "handover_lost",
      emailLogId: "log-1",
    } as never);

    expect(await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST)).toEqual({
      outcome: "transient_failure",
    });
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "pl-fresh", revokedAt: null }),
      })
    );
  });

  it("reports a confirmed COPY as withheld, which is the deliberate bucket", async () => {
    /*
      Not transient: a copy is a copy until somebody re-declares it, so "try again
      shortly" would be false. `withheld` is the non-transient, no-cause-disclosed
      bucket the per-booking "No emails" switch already uses.
    */
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-fresh" } as never);
    vi.mocked(sendSplitGuestPaymentLinkEmail).mockResolvedValueOnce({
      status: "withheld_for_environment",
      emailLogId: "log-1",
      reason: "environment_non_production",
    } as never);

    expect(await issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST)).toEqual({
      outcome: "withheld",
    });
  });

  it("revokes the just-minted link and rethrows when the email send throws (#1967 FIX-3)", async () => {
    mockedBookingFindUnique
      .mockResolvedValueOnce(splitChild() as never)
      .mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
    mockedPaymentLinkFindFirst.mockResolvedValue(null);
    mockedPaymentLinkCreate.mockResolvedValue({ id: "pl-fresh" } as never);
    vi.mocked(sendSplitGuestPaymentLinkEmail).mockRejectedValueOnce(
      new Error("SES unavailable")
    );

    await expect(issueSplitGuestPaymentLink("child-1", CLUB_FORMAT_TEST)).rejects.toThrow(
      "SES unavailable"
    );
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "pl-fresh" }),
      })
    );
  });
  // #5433 PR 4, round 2, item 4: the owed link's recovery passes `recordOwed`,
  // which runs inside the re-issue's own transaction. The double stages the
  // transaction's writes and applies them only when the callback resolves, as
  // PostgreSQL commits or rolls back.
  describe("prepareSplitGuestPaymentLinkReissue with recordOwed (#5433)", () => {
    function stagingTransaction() {
      const committed: string[] = [];
      const order: string[] = [];
      mockedTransaction.mockImplementation(async (arg: unknown) => {
        const staged: string[] = [];
        const tx = {
          booking: { findUnique: mockedBookingFindUnique },
          paymentLink: {
            findFirst: mockedPaymentLinkFindFirst,
            create: vi.fn(async () => {
              staged.push("mint");
              order.push("mint");
              return { id: "pl-new" };
            }),
            updateMany: vi.fn(async () => {
              staged.push("revoke");
              order.push("revoke");
              return { count: 1 };
            }),
          },
          owedNotice: { createMany: vi.fn(async () => (staged.push("marker"), order.push("marker"), { count: 1 })) },
        };
        const value = await (arg as (t: typeof tx) => Promise<unknown>)(tx);
        committed.push(...staged);
        return value;
      });
      return { committed, order };
    }

    it("runs recordOwed as the transaction's last write, after the revoke and the mint, and hands back what it recorded", async () => {
      const { committed, order } = stagingTransaction();
      mockedBookingFindUnique.mockResolvedValueOnce(splitChild() as never).mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
      mockedPaymentLinkFindFirst.mockResolvedValue(null);
      const recordOwed = vi.fn(async (tx: { owedNotice: { createMany: () => Promise<unknown> } }, minted: { paymentLinkId: string }) => {
        await tx.owedNotice.createMany();
        return `marker-for-${minted.paymentLinkId}`;
      });

      const prepared = await prepareSplitGuestPaymentLinkReissue("child-1", recordOwed as never);

      expect(prepared).toMatchObject({ kind: "minted", minted: { paymentLinkId: "pl-new" }, owed: "marker-for-pl-new" });
      expect(order).toEqual(["revoke", "mint", "marker"]);
      expect(committed).toEqual(["revoke", "mint", "marker"]);
      expect(sendSplitGuestPaymentLinkEmail).not.toHaveBeenCalled();
    });

    it("rolls back the revoke and the mint when the marker insert fails", async () => {
      const { committed } = stagingTransaction();
      mockedBookingFindUnique.mockResolvedValueOnce(splitChild() as never).mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
      mockedPaymentLinkFindFirst.mockResolvedValue(null);
      const recordOwed = vi.fn(async () => {
        throw new Error("OwedNotice insert failed");
      });

      await expect(prepareSplitGuestPaymentLinkReissue("child-1", recordOwed)).rejects.toThrow("OwedNotice insert failed");

      expect(committed).toEqual([]);
    });

    it.each([
      ["just_sent", () => {
        mockedBookingFindUnique.mockResolvedValueOnce(splitChild() as never).mockResolvedValueOnce({ status: BookingStatus.PENDING } as never);
        mockedPaymentLinkFindFirst.mockResolvedValue({ id: "pl-active", createdAt: new Date() } as never);
      }],
      ["not_payable", () => {
        mockedBookingFindUnique.mockResolvedValueOnce(splitChild() as never).mockResolvedValueOnce({ status: BookingStatus.CANCELLED } as never);
      }],
      ["withheld", () => {
        mockedBookingFindUnique.mockResolvedValueOnce(splitChild({ noEmails: true }) as never);
      }],
    ])("never calls recordOwed when the re-issue answers %s", async (kind, arrange) => {
      const { committed } = stagingTransaction();
      arrange();
      const recordOwed = vi.fn();

      const prepared = await prepareSplitGuestPaymentLinkReissue("child-1", recordOwed);

      expect(prepared).toEqual({ kind });
      expect(recordOwed).not.toHaveBeenCalled();
      expect(committed).toEqual([]);
    });
  });
});

describe("mintSplitGuestPaymentLinkIfAbsent (#1967) — real helper against a stateful store", () => {
  type StoredLink = {
    id: string;
    bookingId: string;
    tokenHash: string;
    expiresAt: Date;
    usedAt: Date | null;
    revokedAt: Date | null;
  };

  // A minimal in-memory PaymentLink table honouring exactly the query shapes
  // the helper issues, so consecutive calls exercise the REAL cross-run
  // idempotency sentinel rather than a mocked return value.
  function makeStatefulTx(seed: StoredLink[] = []) {
    const links: StoredLink[] = [...seed];
    let nextId = seed.length + 1;
    const tx = {
      paymentLink: {
        findFirst: async ({
          where,
        }: {
          where: { bookingId: string; expiresAt: { gt: Date } };
        }) =>
          links.find(
            (l) =>
              l.bookingId === where.bookingId &&
              l.revokedAt === null &&
              l.usedAt === null &&
              l.expiresAt.getTime() > where.expiresAt.gt.getTime()
          ) ?? null,
        updateMany: async ({
          where,
          data,
        }: {
          where: { bookingId: string };
          data: { revokedAt: Date };
        }) => {
          let count = 0;
          for (const l of links) {
            if (
              l.bookingId === where.bookingId &&
              l.revokedAt === null &&
              l.usedAt === null
            ) {
              l.revokedAt = data.revokedAt;
              count += 1;
            }
          }
          return { count };
        },
        create: async ({
          data,
        }: {
          data: { bookingId: string; tokenHash: string; expiresAt: Date };
        }) => {
          const row: StoredLink = {
            id: `pl-${nextId++}`,
            usedAt: null,
            revokedAt: null,
            ...data,
          };
          links.push(row);
          return row;
        },
      },
    };
    return { tx: tx as never, links };
  }

  const FUTURE_CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
  /**
   * The zone the caller supplies. These tests are about the idempotency
   * sentinel rather than the boundary, so they pass the zone this deployment's
   * `APP_TIME_ZONE` already resolves to and their expected instants do not
   * move. The boundary itself — that it is the club's PERSISTED zone and not
   * the environment's — is
   * `payment-link-expiry-club-zone.test.ts`, which is where a divergent zone
   * belongs; asserting it here as well would only re-pin Auckland.
   */
  const CLUB_ZONE = requireClubTimeZone("Pacific/Auckland");

  it("mints on the first run and returns null on every later run while the link stays active (real cross-run idempotency)", async () => {
    const { tx, links } = makeStatefulTx();

    const first = await mintSplitGuestPaymentLinkIfAbsent(
      tx,
      { id: "child-1", checkIn: FUTURE_CHECK_IN },
      CLUB_ZONE
    );
    const second = await mintSplitGuestPaymentLinkIfAbsent(
      tx,
      { id: "child-1", checkIn: FUTURE_CHECK_IN },
      CLUB_ZONE
    );
    const third = await mintSplitGuestPaymentLinkIfAbsent(
      tx,
      { id: "child-1", checkIn: FUTURE_CHECK_IN },
      CLUB_ZONE
    );

    expect(first).toEqual({
      token: expect.any(String),
      paymentLinkId: "pl-1",
      // The stored instant, returned so the caller's email cannot derive a
      // different one.
      expiresAt: links[0].expiresAt,
    });
    expect(second).toBeNull();
    expect(third).toBeNull();
    // Exactly one live link exists.
    expect(links.filter((l) => l.revokedAt === null)).toHaveLength(1);
  });

  it("treats an expired unused link as NOT active: revokes it and mints a fresh one (#1967 FIX-3c)", async () => {
    // e.g. the booking's dates were pushed out after the first link lapsed.
    const { tx, links } = makeStatefulTx([
      {
        id: "pl-stale",
        bookingId: "child-1",
        tokenHash: "stale-hash",
        expiresAt: new Date("2026-01-01T00:00:00.000Z"), // long past
        usedAt: null,
        revokedAt: null,
      },
    ]);

    const minted = await mintSplitGuestPaymentLinkIfAbsent(
      tx,
      { id: "child-1", checkIn: FUTURE_CHECK_IN },
      CLUB_ZONE
    );

    expect(minted).toEqual({
      token: expect.any(String),
      paymentLinkId: expect.any(String),
      expiresAt: expect.any(Date),
    });
    // The stale link was revoked in the same locked step, so at most one
    // usable token exists.
    expect(links.find((l) => l.id === "pl-stale")?.revokedAt).toBeInstanceOf(
      Date
    );
    expect(links.filter((l) => l.revokedAt === null)).toHaveLength(1);
  });

  it("never mints a link that would be born expired (check-in day already over)", async () => {
    const { tx, links } = makeStatefulTx();

    const minted = await mintSplitGuestPaymentLinkIfAbsent(
      tx,
      { id: "child-1", checkIn: new Date("2020-01-01T00:00:00.000Z") },
      CLUB_ZONE
    );

    expect(minted).toBeNull();
    expect(links).toHaveLength(0);
  });
});

describe("revokePaymentLinkById (#1967)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("revokes exactly the given link, only while unused and unrevoked", async () => {
    mockedUpdateMany.mockResolvedValue({ count: 1 } as never);

    const count = await revokePaymentLinkById("pl-1");

    expect(count).toBe(1);
    expect(mockedUpdateMany).toHaveBeenCalledWith({
      where: { id: "pl-1", revokedAt: null, usedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
