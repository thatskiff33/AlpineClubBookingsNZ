import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #2258: a waitlist offer withheld by the per-booking "No emails" switch must
 * get its OWN visibility state. Folding it into "missing" / "undeliverable"
 * would tell an operator the member was not reached because something broke,
 * when in fact an admin chose silence — and would light up the stuck-state
 * dashboard and the booking-provider-mismatch board with a false alarm.
 */

const mocks = vi.hoisted(() => ({
  emailLogFindMany: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { emailLog: { findMany: mocks.emailLogFindMany } },
}));

import { BookingStatus } from "@prisma/client";
import { getWaitlistOfferEmailDeliveries } from "@/lib/waitlist-offer-email-visibility";

const OFFERED_AT = new Date("2026-06-20T10:00:00.000Z");

/**
 * An offer window that closed BEFORE the frozen "today" (2026-07-01, see
 * docs/TESTING.md). These fixtures used to sit in late July 2026 and read as
 * lapsed only because the real calendar had moved past them — the exact
 * dependency #2481 removed. Anchored behind the frozen instant they stay lapsed
 * for good, including under the rollover canary.
 */
const LAPSED_OFFER_EXPIRY = new Date("2026-06-21T10:00:00.000Z");

function booking(
  overrides: {
    id?: string;
    noEmails?: boolean;
    // Default: the offer has already lapsed, so a withhold is benign.
    offerExpiresAt?: Date | null;
  } = {},
) {
  return {
    id: overrides.id ?? "bk_1",
    status: BookingStatus.WAITLIST_OFFERED,
    waitlistOfferedAt: OFFERED_AT,
    waitlistOfferExpiresAt:
      overrides.offerExpiresAt === undefined
        ? LAPSED_OFFER_EXPIRY
        : overrides.offerExpiresAt,
    noEmails: overrides.noEmails ?? false,
    member: { email: "member@example.com" },
    // #3369: a member-owned fixture; the owner projection reads both halves.
    organisation: null,
  };
}

/** An offer that has NOT expired: far enough ahead to stay live in CI. */
function liveOfferExpiry() {
  return new Date(Date.now() + 60 * 60 * 1000);
}

function emailLog(overrides: Record<string, unknown> = {}) {
  return {
    id: "log_1",
    to: "member@example.com",
    bookingId: "bk_1",
    status: "SENT",
    attempts: 1,
    lastAttemptAt: OFFERED_AT,
    handoverState: null,
    errorMessage: null,
    createdAt: OFFERED_AT,
    htmlBody: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.emailLogFindMany.mockResolvedValue([]);
});

describe("waitlist offer email visibility and the No emails switch (#2258)", () => {
  it("reports a withheld offer email as 'suppressed', not as a delivery failure", async () => {
    mocks.emailLogFindMany.mockResolvedValue([
      emailLog({
        status: "SKIPPED_NO_EMAILS",
        errorMessage: 'Withheld: this booking has the "No emails" switch turned on',
      }),
    ]);

    const deliveries = await getWaitlistOfferEmailDeliveries([
      booking({ noEmails: true }),
    ]);

    const delivery = deliveries.get("bk_1")!;
    expect(delivery.retryState).toBe("suppressed");
    expect(delivery.needsOperatorAction).toBe(false);
    expect(delivery.status).toBe("SKIPPED_NO_EMAILS");
  });

  it("reports a suppressed booking with NO log row as 'suppressed', not 'missing'", async () => {
    // The normal shape: candidacy exclusion means no offer email was ever
    // attempted, so there is no EmailLog row at all.
    mocks.emailLogFindMany.mockResolvedValue([]);

    const deliveries = await getWaitlistOfferEmailDeliveries([
      booking({ noEmails: true }),
    ]);

    const delivery = deliveries.get("bk_1")!;
    expect(delivery.retryState).toBe("suppressed");
    expect(delivery.needsOperatorAction).toBe(false);
  });

  it("still reports a genuinely missing offer email on an unsuppressed booking", async () => {
    mocks.emailLogFindMany.mockResolvedValue([]);

    const deliveries = await getWaitlistOfferEmailDeliveries([booking()]);

    const delivery = deliveries.get("bk_1")!;
    expect(delivery.retryState).toBe("missing");
    expect(delivery.needsOperatorAction).toBe(true);
  });

  it("keeps a bounce distinguishable from a deliberate withhold", async () => {
    mocks.emailLogFindMany.mockResolvedValue([
      emailLog({ status: "BOUNCED", errorMessage: "hard bounce" }),
    ]);

    const deliveries = await getWaitlistOfferEmailDeliveries([booking()]);

    const delivery = deliveries.get("bk_1")!;
    expect(delivery.retryState).toBe("undeliverable");
    expect(delivery.needsOperatorAction).toBe(true);
  });

  it("matches the log row to the booking by bookingId", async () => {
    mocks.emailLogFindMany.mockResolvedValue([
      emailLog({ id: "log_other", bookingId: "bk_other", status: "SENT" }),
      emailLog({ id: "log_mine", bookingId: "bk_1", status: "BOUNCED" }),
    ]);

    const deliveries = await getWaitlistOfferEmailDeliveries([booking()]);

    expect(deliveries.get("bk_1")!.emailLogId).toBe("log_mine");
  });
});

describe("a silenced booking sitting on a LIVE offer needs operator action (#2258)", () => {
  // Candidacy exclusion stops NEW offers, but it is not retroactive and it does
  // not cover the post-commit race, so this state is reachable — and it is the
  // bad one: a bed held for the whole offer window with the member never told,
  // which then simply lapses.
  it("reports suppressed_live_offer with needsOperatorAction when the offer is unexpired", async () => {
    mocks.emailLogFindMany.mockResolvedValue([]);

    const deliveries = await getWaitlistOfferEmailDeliveries([
      booking({ noEmails: true, offerExpiresAt: liveOfferExpiry() }),
    ]);

    const delivery = deliveries.get("bk_1")!;
    expect(delivery.retryState).toBe("suppressed_live_offer");
    expect(delivery.needsOperatorAction).toBe(true);
  });

  it("does the same when a withheld offer-email row exists for a live offer", async () => {
    mocks.emailLogFindMany.mockResolvedValue([
      emailLog({ status: "SKIPPED_NO_EMAILS" }),
    ]);

    const deliveries = await getWaitlistOfferEmailDeliveries([
      booking({ noEmails: true, offerExpiresAt: liveOfferExpiry() }),
    ]);

    const delivery = deliveries.get("bk_1")!;
    expect(delivery.retryState).toBe("suppressed_live_offer");
    expect(delivery.needsOperatorAction).toBe(true);
  });

  it("stays the benign suppressed state once the offer has lapsed", async () => {
    mocks.emailLogFindMany.mockResolvedValue([]);

    const deliveries = await getWaitlistOfferEmailDeliveries([
      booking({ noEmails: true, offerExpiresAt: LAPSED_OFFER_EXPIRY }),
    ]);

    const delivery = deliveries.get("bk_1")!;
    expect(delivery.retryState).toBe("suppressed");
    expect(delivery.needsOperatorAction).toBe(false);
  });

  it("stays benign when no expiry was ever recorded", async () => {
    mocks.emailLogFindMany.mockResolvedValue([]);

    const deliveries = await getWaitlistOfferEmailDeliveries([
      booking({ noEmails: true, offerExpiresAt: null }),
    ]);

    expect(deliveries.get("bk_1")!.retryState).toBe("suppressed");
    expect(deliveries.get("bk_1")!.needsOperatorAction).toBe(false);
  });
});

describe("the board ties an email row to its offer by the shared lookback (#5433 round 5, F2)", () => {
  it.each([
    ["one minute before the offer (inside the clock tolerance)", 60_000, "delivered"],
    ["three minutes before the offer (an earlier offer's)", 3 * 60_000, "missing"],
  ])("reads a row dated %s", async (_case, before, retryState) => {
    mocks.emailLogFindMany.mockResolvedValue([emailLog({ createdAt: new Date(OFFERED_AT.getTime() - before) })]);
    const delivery = (await getWaitlistOfferEmailDeliveries([booking({ offerExpiresAt: liveOfferExpiry() })])).get("bk_1")!;
    expect(delivery.retryState).toBe(retryState);
  });
});

describe("the board reads the offer email's row by the owed notices' rule (#5433 round 2, item 5c)", () => {
  it.each([
    ["a non-production copy's withheld email is held back, needing nothing", { status: "SKIPPED_NON_PRODUCTION", attempts: 1 }, "withheld_non_production", false],
    ["a FAILED row with no body to replay is exhausted, not retrying", { status: "FAILED", attempts: 1, htmlBody: null, bookingRetryHtmlBody: null }, "exhausted", true],
    ["a FAILED row that keeps its body is retrying", { status: "FAILED", attempts: 1, bookingRetryHtmlBody: "<p>offer</p>" }, "retrying", false],
    ["a QUEUED row past its first attempt, claimed just now, is the retry cron's", { status: "QUEUED", attempts: 2, lastAttemptAt: new Date(), bookingRetryHtmlBody: "<p>offer</p>" }, "retrying", false],
    ["a QUEUED replay left long ago reads as queued, the provider may have it (round 3, item 1)", { status: "QUEUED", attempts: 2, bookingRetryHtmlBody: "<p>offer</p>" }, "queued", false],
    ["a QUEUED row on its first attempt is queued", { status: "QUEUED", attempts: 1, bookingRetryHtmlBody: "<p>offer</p>" }, "queued", false],
  ])("%s", async (_case, row, retryState, needsOperatorAction) => {
    mocks.emailLogFindMany.mockResolvedValue([emailLog(row)]);

    const delivery = (await getWaitlistOfferEmailDeliveries([booking({ offerExpiresAt: liveOfferExpiry() })])).get("bk_1")!;

    expect(delivery.retryState).toBe(retryState);
    expect(delivery.needsOperatorAction).toBe(needsOperatorAction);
  });
});

describe("an offer email that may already have arrived is not shown as one that never went (ALP-1124)", () => {
  /** The database's own behaviour: a column the reader does not select is not in the row it gets. */
  const answerSelectedColumnsOf = (row: Record<string, unknown>) =>
    mocks.emailLogFindMany.mockImplementation(async ({ select }: { select: Record<string, boolean> }) => [
      Object.fromEntries(Object.entries(row).filter(([column]) => select[column])),
    ]);
  const read = async () =>
    (await getWaitlistOfferEmailDeliveries([booking({ offerExpiresAt: liveOfferExpiry() })])).get("bk_1")!;

  it.each([
    ["flagged by the stranded-email sweep", "Delivery not confirmed: the app stopped while sending this email (#5298)."],
    ["flagged again after an officer's Try again failed (ALP-1121)", "421 try later"],
  ])("reads a row %s as unconfirmed, and still asks an officer to check", async (_case, errorMessage) => {
    answerSelectedColumnsOf(emailLog({ status: "FAILED", attempts: 3, handoverState: "UNCONFIRMED", errorMessage }));

    expect(await read()).toMatchObject({ status: "FAILED", retryState: "unconfirmed", needsOperatorAction: true });
  });

  it.each([
    ["\"No emails\" withheld", "SKIPPED_NO_EMAILS"],
    ["a blocked address stopped", "BOUNCED"],
  ])("MUTATION: still reads a row as unconfirmed when %s the second copy, keeping the status that says why (ALP-1141)", async (_case, status) => {
    answerSelectedColumnsOf(emailLog({ status, attempts: 2, handoverState: "UNCONFIRMED", bookingRetryHtmlBody: null }));

    expect(await read()).toMatchObject({ status, retryState: "unconfirmed", needsOperatorAction: true });
  });

  it("still reads a first attempt in progress as queued", async () => {
    answerSelectedColumnsOf(emailLog({ status: "QUEUED", attempts: 1, handoverState: "STARTED" }));

    expect(await read()).toMatchObject({ retryState: "queued", needsOperatorAction: false });
  });

  it.each([
    ["once an officer's Try again has requeued it, as retrying", { attempts: 2, handoverState: "UNCONFIRMED", bookingRetryHtmlBody: "<p>offer</p>" }, "retrying", false],
    ["that ran out of retries having never reached the mail server, as exhausted", { attempts: 3, handoverState: "PENDING" }, "exhausted", true],
  ])("reads a row %s", async (_case, row, retryState, needsOperatorAction) => {
    answerSelectedColumnsOf(emailLog({ status: "FAILED", bookingRetryHtmlBody: null, ...row }));

    expect(await read()).toMatchObject({ retryState, needsOperatorAction });
  });
});
