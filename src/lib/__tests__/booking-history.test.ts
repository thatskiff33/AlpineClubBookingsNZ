import { describe, expect, it } from "vitest";
import { buildBookingHistoryItems, type BookingHistoryAudience } from "@/lib/booking-history";
import { latestRefundAppealSummary } from "@/lib/refund-appeal-summary";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

describe("buildBookingHistoryItems", () => {
  it("shows the stored money source and a classified compatibility fallback on modification history", () => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [
        {
          id: "mod-stored",
          modificationType: "PRICE_REBASE",
          previousData: { finalPriceCents: 12_000 },
          newData: {
            finalPriceCents: 10_000,
            moneyBuildUpOperation: "REVIEW_REBASE",
            moneyBuildUpSource: "STORED",
            moneyBuildUpReason: "STORED_MATCHES_DERIVED",
            moneyBuildUpStoredCents: 10_000,
            moneyBuildUpDerivedCents: 10_000,
            moneyBuildUpFallbackClassification: null,
          },
          priceDiffCents: -2_000,
          changeFeeCents: 0,
          createdAt: new Date("2026-04-03T12:00:00Z"),
        },
        {
          id: "mod-fallback",
          modificationType: "GUEST_REMOVE",
          previousData: { guestCount: 3, removedGuest: { firstName: "Jo" } },
          newData: {
            guestCount: 2,
            moneyBuildUpOperation: "GUEST_REMOVAL",
            moneyBuildUpSource: "DERIVED_COMPATIBILITY_FALLBACK",
            moneyBuildUpReason: "STORED_DERIVED_MISMATCH",
            moneyBuildUpStoredCents: -4_500,
            moneyBuildUpDerivedCents: -4_000,
            moneyBuildUpFallbackClassification: "STORED_SIDE_DEFECT",
          },
          priceDiffCents: -4_000,
          changeFeeCents: 0,
          createdAt: new Date("2026-04-04T12:00:00Z"),
        },
      ],
      refundRequests: [],
      auditLogs: [],
    }, CLUB_FORMAT_TEST);

    expect(items.find((item) => item.id === "modification-mod-stored")?.detail).toContain(
      "stored booking build-up ($100.00), confirmed",
    );
    const fallback = items.find((item) => item.id === "modification-mod-fallback")?.detail;
    expect(fallback).toContain("current calculation (-$40.00) retained");
    expect(fallback).toContain("stored build-up was -$45.00");
    expect(fallback).toContain("stored evidence is incomplete or inconsistent");
    expect(fallback).not.toContain("STORED_SIDE_DEFECT");
  });

  it("says what a modification's figure is made of when the edit stored its lines (#3530)", () => {
    const line = {
      v: 1,
      kind: "GUEST_NIGHTS",
      sign: -1,
      ageTier: "ADULT",
      isMember: false,
      rateMembershipTypeId: "rt-non-member",
      unitCents: 8000,
      nightCount: 2,
      guestCount: 2,
      quantity: 4,
      startDate: "2026-08-14",
      endExclusive: "2026-08-16",
      guestNames: ["A Guest", "B Guest"],
      amountCents: -32000,
    };
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [
        {
          id: "mod-lines",
          modificationType: "GUEST_REMOVE",
          previousData: { guestCount: 3, removedGuest: { firstName: "A", lastName: "Guest" } },
          newData: { guestCount: 1 },
          priceDiffCents: -32000,
          changeFeeCents: 0,
          priceLines: [line],
          createdAt: new Date("2026-04-04T12:00:00Z"),
        },
        {
          id: "mod-legacy",
          modificationType: "GUEST_REMOVE",
          previousData: { guestCount: 2, removedGuest: { firstName: "C", lastName: "Guest" } },
          newData: { guestCount: 1 },
          priceDiffCents: -8000,
          changeFeeCents: 0,
          priceLines: null,
          createdAt: new Date("2026-04-03T12:00:00Z"),
        },
      ],
      refundRequests: [],
      auditLogs: [],
    }, CLUB_FORMAT_TEST);

    const withLines = items.find((item) => item.id === "modification-mod-lines")?.detail ?? "";
    expect(withLines).toContain(
      "Made up of: 2 x Non-member Adult removed - 2 nights - 14 Aug 2026 - 16 Aug 2026 (-$320.00).",
    );
    // A row with no lines reads exactly as it always did.
    const legacy = items.find((item) => item.id === "modification-mod-legacy")?.detail ?? "";
    expect(legacy).toContain("Removed C Guest");
    expect(legacy).not.toContain("Made up of");
  });

  it("shows unknown sold-price evidence without inventing a stored amount", () => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [
        {
          id: "mod-unknown",
          modificationType: "GUEST_REMOVE",
          previousData: { guestCount: 2 },
          newData: {
            guestCount: 1,
            moneyBuildUpOperation: "GUEST_REMOVAL",
            moneyBuildUpSource: "BASE_EVIDENCE_UNKNOWN",
            moneyBuildUpReason: "INEXACT_STORED_NIGHT_PRICES",
            moneyBuildUpStoredCents: null,
            moneyBuildUpDerivedCents: 0,
            moneyBuildUpFallbackClassification: null,
          },
          priceDiffCents: 0,
          changeFeeCents: 0,
          createdAt: new Date("2026-04-04T12:00:00Z"),
        },
      ],
      refundRequests: [],
      auditLogs: [],
    }, CLUB_FORMAT_TEST);

    const detail = items.find((item) => item.id === "modification-mod-unknown")?.detail;
    expect(detail).toContain("stored sold-price evidence was not exact enough to use");
    expect(detail).toContain("source is recorded as unknown");
    expect(detail).not.toContain("$0.00");
  });

  it.each([
    [
      "DERIVATION_DEFECT",
      "the current calculation needs investigation",
    ],
    [
      "LEGITIMATE_DIVERGENCE",
      "the two methods legitimately describe different states",
    ],
  ] as const)("renders the %s fallback classification in booking history", (classification, words) => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [
        {
          id: `mod-${classification}`,
          modificationType: "GUEST_REMOVE",
          previousData: { guestCount: 2 },
          newData: {
            guestCount: 1,
            moneyBuildUpOperation: "GUEST_REMOVAL",
            moneyBuildUpSource: "DERIVED_COMPATIBILITY_FALLBACK",
            moneyBuildUpReason: "STORED_DERIVED_MISMATCH",
            moneyBuildUpStoredCents: -4_500,
            moneyBuildUpDerivedCents: -4_000,
            moneyBuildUpFallbackClassification: classification,
          },
          priceDiffCents: -4_000,
          changeFeeCents: 0,
          createdAt: new Date("2026-04-04T12:00:00Z"),
        },
      ],
      refundRequests: [],
      auditLogs: [],
    }, CLUB_FORMAT_TEST);

    const detail = items.find(
      (item) => item.id === `modification-mod-${classification}`,
    )?.detail;
    expect(detail).toContain(words);
    expect(detail).not.toContain(classification);
  });

  it("builds a unified history sorted newest-first", () => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: {
        status: "PARTIALLY_REFUNDED",
        amountCents: 12000,
        refundedAmountCents: 3000,
        additionalAmountCents: 2500,
        additionalPaymentStatus: "SUCCEEDED",
        createdAt: new Date("2026-04-01T09:00:00Z"),
      },
      paymentTaken: { amountCents: 12000, paidAt: null },
      modifications: [
        {
          id: "mod-1",
          modificationType: "DATE_CHANGE",
          previousData: {
            checkIn: "2026-07-01",
            checkOut: "2026-07-03",
          },
          newData: {
            checkIn: "2026-07-02",
            checkOut: "2026-07-04",
          },
          priceDiffCents: 2500,
          changeFeeCents: 1000,
          createdAt: new Date("2026-04-03T12:00:00Z"),
        },
      ],
      refundRequests: [
        {
          id: "refund-1",
          status: "APPROVED",
          reason: "Travel disruption.",
          requestedAmountCents: 3000,
          approvedAmountCents: 3000,
          adminNotes: "Approved after committee review.",
          createdAt: new Date("2026-04-05T10:00:00Z"),
          reviewedAt: new Date("2026-04-06T11:00:00Z"),
        },
      ],
      auditLogs: [
        {
          id: "audit-payment",
          action: "booking.payment.confirmed",
          details: JSON.stringify({
            paymentIntentId: "pi_123",
            amountCents: 12000,
          }),
          createdAt: new Date("2026-04-02T10:00:00Z"),
        },
        {
          id: "audit-cancel",
          action: "booking.cancel",
          details: "Refund 50% = 3000 cents",
          createdAt: new Date("2026-04-07T12:00:00Z"),
        },
      ],
    }, CLUB_FORMAT_TEST);

    // ALP-941: nothing stored says when the extra was collected, so its row
    // says so and takes the payment's creation as its place - no longer the
    // payment's last edit (4 Apr 13:00 here), which put it above the change
    // that raised it.
    expect(items.map((item) => item.title)).toEqual([
      "Booking cancelled",
      "Refund appeal approved",
      "Refund appeal submitted",
      "Dates Changed",
      "Payment successful",
      "Additional payment recorded (date unknown)",
      "Booking created",
    ]);

    expect(items[0].category).toBe("Booking");
    expect(items[1].amountDisplay).toBe("$30.00");
    expect(items[3].amountDisplay).toBe("+$25.00");
    expect(items[3].detail).toContain("Change fee applied: $10.00.");
  });

  /*
    ALP-941. A booking can hold a payment that took money and have no
    `booking.payment.confirmed` audit row: the Stripe webhook and a
    hand-recorded settle write none. The timeline then shows one fallback row
    for the payment. It was dated by the payment record's last edit, so every
    later touch (a refund, a Xero link, a reminder stamp) marched it to the top,
    above the cancellation that came after it.

    Whether to show the row is the one rule's answer (`bookingPaymentTaken`),
    handed in as `paymentTaken` - never this builder's own reading of the
    payment's status. Its time is the booking's payment event when there is
    one; with none, nothing stored says when the money was taken, and the row
    says exactly that.
  */
  describe("the fallback payment row (ALP-941)", () => {
    const CREATED = new Date("2026-04-10T01:00:00Z");
    const LAST_EDIT_FREE_PAYMENT = {
      status: "REFUNDED",
      amountCents: 100,
      refundedAmountCents: 100,
      additionalAmountCents: 0,
      additionalPaymentStatus: null,
      // Created in the same instant as the booking: the tie the row must win.
      createdAt: CREATED,
    };
    const CANCELLED_AND_APPEALED = {
      refundRequests: [
        {
          id: "refund-1",
          status: "APPROVED" as const,
          reason: "Asked for the rest back.",
          requestedAmountCents: 10,
          approvedAmountCents: 10,
          adminNotes: null,
          createdAt: new Date("2026-04-13T00:00:00Z"),
          reviewedAt: new Date("2026-04-14T00:00:00Z"),
        },
      ],
      auditLogs: [
        { id: "audit-cancel", action: "booking.cancel", details: null, createdAt: new Date("2026-04-12T00:00:00Z") },
      ],
    };

    it("with no stored payment time, says the date is unknown and sits below the cancellation", () => {
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        payment: LAST_EDIT_FREE_PAYMENT,
        paymentTaken: { amountCents: 100, paidAt: null },
        modifications: [],
        ...CANCELLED_AND_APPEALED,
      }, CLUB_FORMAT_TEST);

      expect(items.map((item) => item.title)).toEqual([
        "Refund appeal approved",
        "Refund appeal submitted",
        "Booking cancelled",
        "Payment on record (date unknown)",
        "Booking created",
      ]);
      expect(items[3]).toMatchObject({
        id: "payment-fallback-success",
        dateUnknown: true,
        amountDisplay: "$1.00",
        tone: "success",
      });
      // Every other row has a real time.
      expect(items.filter((item) => item.dateUnknown).map((item) => item.id)).toEqual(["payment-fallback-success"]);
    });

    // An officer's hand-recorded payment stores when it was recorded.
    it("with no payment event but a hand-recorded time, is dated by that, not 'date unknown'", () => {
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        payment: { ...LAST_EDIT_FREE_PAYMENT, manuallyMarkedPaidAt: new Date("2026-04-11T05:00:00Z") },
        paymentTaken: { amountCents: 100, paidAt: null },
        modifications: [],
        ...CANCELLED_AND_APPEALED,
      }, CLUB_FORMAT_TEST);

      const row = items.find((item) => item.id === "payment-fallback-success");
      expect(row).toMatchObject({ title: "Payment recorded", amountDisplay: "$1.00" });
      expect(row?.dateUnknown).toBeUndefined();
      expect(row?.occurredAt.toISOString()).toBe("2026-04-11T05:00:00.000Z");
      expect(items.filter((item) => item.dateUnknown)).toEqual([]);
    });

    it("prefers the payment event's time, the day the headline names, to the hand-recorded one", () => {
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        payment: { ...LAST_EDIT_FREE_PAYMENT, manuallyMarkedPaidAt: new Date("2026-04-11T05:00:00Z") },
        paymentTaken: { amountCents: 100, paidAt: new Date("2026-04-11T03:00:00Z") },
        modifications: [],
        ...CANCELLED_AND_APPEALED,
      }, CLUB_FORMAT_TEST);

      expect(items.find((item) => item.id === "payment-fallback-success")?.occurredAt.toISOString())
        .toBe("2026-04-11T03:00:00.000Z");
    });

    it("a hand-recorded time dates nothing when no payment was taken", () => {
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        payment: { ...LAST_EDIT_FREE_PAYMENT, manuallyMarkedPaidAt: new Date("2026-04-11T05:00:00Z") },
        paymentTaken: null,
        modifications: [],
        ...CANCELLED_AND_APPEALED,
      }, CLUB_FORMAT_TEST);

      expect(items.find((item) => item.id === "payment-fallback-success")).toBeUndefined();
    });

    it("with the booking's payment event, is dated by it and keeps its title", () => {
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        // The payment record was created with the booking; the money came later.
        payment: LAST_EDIT_FREE_PAYMENT,
        paymentTaken: { amountCents: 100, paidAt: new Date("2026-04-11T03:00:00Z") },
        modifications: [],
        ...CANCELLED_AND_APPEALED,
      }, CLUB_FORMAT_TEST);

      const row = items.find((item) => item.id === "payment-fallback-success");
      expect(row).toMatchObject({ title: "Payment recorded", amountDisplay: "$1.00" });
      expect(row?.dateUnknown).toBeUndefined();
      expect(row?.occurredAt.toISOString()).toBe("2026-04-11T03:00:00.000Z");
      expect(items.map((item) => item.title)).toEqual([
        "Refund appeal approved",
        "Refund appeal submitted",
        "Booking cancelled",
        "Payment recorded",
        "Booking created",
      ]);
    });

    it("shows no row when the rule says no payment was taken, whatever the payment's status", () => {
      // #3924: a never-paid Internet Banking payment a Xero credit note folded
      // to PARTIALLY_REFUNDED. Its status alone used to earn it a row.
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        payment: { ...LAST_EDIT_FREE_PAYMENT, status: "PARTIALLY_REFUNDED", refundedAmountCents: 40 },
        paymentTaken: null,
        modifications: [],
        refundRequests: [],
        auditLogs: [],
      }, CLUB_FORMAT_TEST);

      expect(items.map((item) => item.title)).toEqual(["Booking created"]);
    });

    it("shows no fallback row beside the audit row that already records the payment", () => {
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        payment: LAST_EDIT_FREE_PAYMENT,
        paymentTaken: { amountCents: 100, paidAt: null },
        modifications: [],
        refundRequests: [],
        auditLogs: [
          { id: "audit-payment", action: "booking.payment.confirmed", details: JSON.stringify({ amountCents: 100 }), createdAt: new Date("2026-04-11T03:00:00Z") },
        ],
      }, CLUB_FORMAT_TEST);

      expect(items.map((item) => item.title)).toEqual(["Payment successful", "Booking created"]);
    });

    // The three sibling rows were dated by the same last edit (owner decision
    // 2, 18 Dec 2026: all four are fixed together).
    it.each([
      ["a failed payment", { status: "FAILED" }, "payment-fallback-failure", "Payment failed (date unknown)", "2026-04-10T01:00:00.000Z"],
      [
        "an extra payment that was collected",
        { status: "SUCCEEDED", additionalAmountCents: 2500, additionalPaymentStatus: "SUCCEEDED", latestAdditionalTransactionCreatedAt: new Date("2026-04-11T00:00:00Z") },
        "payment-fallback-additional-success",
        "Additional payment recorded (date unknown)",
        "2026-04-11T00:00:00.000Z",
      ],
      [
        "an extra payment that failed",
        { status: "SUCCEEDED", additionalAmountCents: 2500, additionalPaymentStatus: "FAILED", latestAdditionalTransactionCreatedAt: new Date("2026-04-11T00:00:00Z") },
        "payment-fallback-additional-failure",
        "Additional payment failed (date unknown)",
        "2026-04-11T00:00:00.000Z",
      ],
      [
        "an extra payment whose request has no ledger row",
        { status: "SUCCEEDED", additionalAmountCents: 2500, additionalPaymentStatus: "FAILED" },
        "payment-fallback-additional-failure",
        "Additional payment failed (date unknown)",
        "2026-04-10T01:00:00.000Z",
      ],
    ] as const)("%s with no audit row says its date is unknown and stays below a later cancellation", (_label, payment, id, title, sortedAt) => {
      const items = buildBookingHistoryItems({
        audience: "member",
        createdAt: CREATED,
        payment: { ...LAST_EDIT_FREE_PAYMENT, refundedAmountCents: 0, ...payment },
        paymentTaken: null,
        modifications: [],
        ...CANCELLED_AND_APPEALED,
      }, CLUB_FORMAT_TEST);

      const row = items.find((item) => item.id === id);
      expect(row).toMatchObject({ title, dateUnknown: true });
      expect(row?.occurredAt.toISOString()).toBe(sortedAt);
      const titles = items.map((item) => item.title);
      expect(titles.indexOf(title)).toBeGreaterThan(titles.indexOf("Booking cancelled"));
      expect(titles.at(-1)).toBe("Booking created");
    });
  });

  /*
    #2350: the timeline had fallbacks for a SUCCEEDED and a FAILED additional
    payment but none for one still awaiting the member — the state an
    outstanding delta spends nearly all of its life in. The moment the price
    went up therefore left no mark on the timeline at all.
  */
  describe("an additional payment still awaiting the member (#2350)", () => {
    function build(
      additionalPaymentStatus: string | null,
      additionalAmountCents = 21_000,
      latestAdditionalTransactionCreatedAt: Date | null = new Date(
        "2026-04-05T11:00:00Z",
      ),
    ) {
      return buildBookingHistoryItems({
        audience: "member",
        createdAt: new Date("2026-04-01T09:00:00Z"),
        payment: {
          status: "SUCCEEDED",
          amountCents: 9000,
          refundedAmountCents: 0,
          additionalAmountCents,
          additionalPaymentStatus,
          latestAdditionalTransactionCreatedAt,
          createdAt: new Date("2026-04-01T09:00:00Z"),
        },
        paymentTaken: { amountCents: 9000, paidAt: null },
        modifications: [],
        refundRequests: [],
        auditLogs: [],
      }, CLUB_FORMAT_TEST);
    }

    /*
      Dated from the obligation, never from the payment row's last touch. The
      #2350 reminder cron stamps this very row each time it chases the member,
      so dating the entry from `updatedAt` marched it up the timeline on every
      nudge, claiming the price had just changed when nothing had.
    */
    it("records the request with its amount and the moment it was raised", () => {
      const item = build("PENDING").find(
        (entry) => entry.id === "payment-additional-pending",
      );

      expect(item).toMatchObject({
        category: "Payment",
        title: "Additional payment requested",
        amountDisplay: "$210.00",
        tone: "warning",
      });
      expect(item?.occurredAt.toISOString()).toBe("2026-04-05T11:00:00.000Z");
      expect(item?.detail).toContain("has not been paid yet");
    });

    it("words the request by its cause (#4253): a change, credit used elsewhere, or both", () => {
      const detailFor = (askCause?: "edit" | "credit-release" | "mixed") =>
        buildBookingHistoryItems({
          audience: "member",
          createdAt: new Date("2026-04-01T09:00:00Z"),
          payment: {
            status: "SUCCEEDED",
            amountCents: 9000,
            refundedAmountCents: 0,
            additionalAmountCents: 21_000,
            additionalPaymentStatus: "PENDING",
            latestAdditionalTransactionCreatedAt: new Date("2026-04-05T11:00:00Z"),
            askCause,
            createdAt: new Date("2026-04-01T09:00:00Z"),
          },
          paymentTaken: { amountCents: 9000, paidAt: null },
          modifications: [],
          refundRequests: [],
          auditLogs: [],
        }, CLUB_FORMAT_TEST).find((entry) => entry.id === "payment-additional-pending")?.detail;

      expect(detailFor()).toBe("A booking change increased the total. This extra amount has not been paid yet.");
      expect(detailFor("edit")).toBe(detailFor());
      expect(detailFor("credit-release")).toBe(
        "Account credit applied to this booking was used elsewhere in the club's accounts. This amount has not been paid yet.",
      );
      expect(detailFor("mixed")).toMatch(/A booking change increased the total, and account credit/);
    });

    it("falls back to the payment's own creation, not its last touch", () => {
      const item = build("PENDING", 21_000, null).find(
        (entry) => entry.id === "payment-additional-pending",
      );

      expect(item?.occurredAt.toISOString()).toBe("2026-04-01T09:00:00.000Z");
    });

    it("does not claim a request when the extra was collected or failed", () => {
      for (const status of ["SUCCEEDED", "FAILED"]) {
        expect(
          build(status).find(
            (entry) => entry.id === "payment-additional-pending",
          ),
        ).toBeUndefined();
      }
    });

    it("stays silent when there is no additional payment at all", () => {
      expect(
        build("PENDING", 0).find(
          (entry) => entry.id === "payment-additional-pending",
        ),
      ).toBeUndefined();
    });

    /*
      A legacy row written before `additionalPaymentStatus` was populated carries
      a null status, and the owed predicate — every admin queue, the finance
      panel, the reports figure and the chase cron — counts it as owing. Matching
      the literal string "PENDING" left exactly those bookings with no timeline
      entry for the moment their price went up, which is the gap this entry
      exists to close.
    */
    it("records a legacy null-status request the owed predicate counts", () => {
      const item = build(null).find(
        (entry) => entry.id === "payment-additional-pending",
      );

      expect(item).toMatchObject({
        title: "Additional payment requested",
        amountDisplay: "$210.00",
        tone: "warning",
      });
    });
  });

  it("renders a #1992 duplicate-capture auto-refund with honest copy when supplied (admin view, #2008)", () => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: [],
      duplicateCaptureRefunds: [
        {
          id: "event-dup-1",
          occurredAt: new Date("2026-04-05T12:00:00Z"),
          amountCents: 5000,
          duplicatePaymentIntentId: "pi_link_dup",
        },
      ],
    }, CLUB_FORMAT_TEST);

    const dup = items.find(
      (item) => item.title === "Duplicate capture auto-refunded"
    );
    expect(dup).toBeDefined();
    expect(dup?.id).toBe("duplicate-capture-refund-event-dup-1");
    expect(dup?.category).toBe("Payment");
    expect(dup?.tone).toBe("warning");
    expect(dup?.amountDisplay).toBe("$50.00");
    expect(dup?.detail).toContain("settlement is unaffected");
    expect(dup?.detail).toContain("pi_link_dup");
  });

  it("omits duplicate-capture entries entirely when none are supplied (member view sees nothing new, #2008)", () => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: [],
    }, CLUB_FORMAT_TEST);

    expect(
      items.some((item) => item.title === "Duplicate capture auto-refunded")
    ).toBe(false);
    expect(items.map((item) => item.title)).toEqual(["Booking created"]);
  });

  // #3638 review (SSOT F9): the settlement markers were "admin-visible" in the
  // acceptance criterion and visible nowhere. The staff timeline shows them.
  const secondInstrumentMarker = {
    id: "event-marker-1",
    occurredAt: new Date("2026-04-06T12:00:00Z"),
    amountCents: 27000,
    title: "May have been paid twice (card and Xero)",
    detail: "Xero reported this booking's invoice paid after a card payment had already settled it. Xero invoice INV-3638.",
    tone: "danger" as const,
  };

  it("renders a settlement marker on the staff timeline (#3638)", () => {
    const items = buildBookingHistoryItems({
      audience: "staff",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: [],
      settlementMarkers: [secondInstrumentMarker],
    }, CLUB_FORMAT_TEST);

    const marker = items.find((item) => item.id === "settlement-marker-event-marker-1");
    expect(marker).toEqual({
      id: "settlement-marker-event-marker-1",
      occurredAt: secondInstrumentMarker.occurredAt,
      category: "Payment",
      title: "May have been paid twice (card and Xero)",
      detail: secondInstrumentMarker.detail,
      amountDisplay: "$270.00",
      tone: "danger",
    });
  });

  it("never renders a settlement marker for a member, even when handed one (#3638)", () => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: [],
      settlementMarkers: [secondInstrumentMarker],
    }, CLUB_FORMAT_TEST);

    expect(items.map((item) => item.title)).toEqual(["Booking created"]);
  });
});

/**
 * #2265 (#2319) — the member's answer to "what happened to my credit?".
 *
 * A settlement that takes the full price cannot honour a stored credit election,
 * so it clears the column. Cleared silently, a member who had chosen to spend
 * $45 and then paid in full could not tell which of two very different things
 * had happened: their balance was debited, or it was not. It was not — a clear
 * never moves money — and this note is where they read that.
 */
describe("buildBookingHistoryItems — unapplied credit election (#2265)", () => {
  function build(details: string | null, audience: BookingHistoryAudience = "member") {
    return buildBookingHistoryItems({
      audience,
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: [
        {
          id: "audit-election",
          action: "booking.credit_election.unapplied",
          details,
          createdAt: new Date("2026-04-02T10:00:00Z"),
        },
      ],
    }, CLUB_FORMAT_TEST);
  }

  it("names the amount that went unapplied and quotes the member's LIVE balance, never the elected figure", () => {
    // #2262 delta MED-2: elected $450 long ago, $50 left today. The old copy
    // said the elected figure "is still available", which overstated the
    // balance ninefold and invited a refund the account could not cover.
    const item = build(
      JSON.stringify({
        source: "xero-inbound-invoice",
        creditElectionCents: 45000,
        paidAmountCents: 12000,
        availableCreditCents: 5000,
        refundableCents: 5000,
      })
    ).find((entry) => entry.id === "audit-audit-election");

    expect(item).toMatchObject({
      category: "Payment",
      title: "Saved account credit was not applied",
      // The amount of the EVENT: how much credit went unapplied.
      amountDisplay: "$450.00",
      tone: "warning",
    });
    // The elected figure appears only as a past choice...
    expect(item?.detail).toContain("You had chosen to put $450.00");
    // ...and the only figure described as available is the live balance.
    expect(item?.detail).toContain("$50.00 of account credit available");
    expect(item?.detail).not.toContain("$450.00 of account credit available");
    // The load-bearing sentence: nothing was spent.
    expect(item?.detail).toContain("balance was not reduced");
    expect(item?.detail).not.toContain("undefined");
  });

  it("a balance of zero is stated plainly rather than dressed up as availability", () => {
    const item = build(
      JSON.stringify({
        source: "manual-mark-paid",
        creditElectionCents: 45000,
        paidAmountCents: 12000,
        availableCreditCents: 0,
        refundableCents: 0,
      })
    ).find((entry) => entry.id === "audit-audit-election");

    expect(item?.detail).toContain("$0.00 of account credit available");
    expect(item?.detail).toContain("balance was not reduced");
  });

  // #3991: the owner's elected credit and balance are not a linked guest's to
  // read — the page's credit-election notice and narrative withhold them too.
  it("is withheld from a linked guest, and shown to the member and staff", () => {
    const details = JSON.stringify({
      source: "manual-mark-paid",
      creditElectionCents: 45000,
      paidAmountCents: 12000,
      availableCreditCents: 5000,
    });
    const find = (audience: BookingHistoryAudience) =>
      build(details, audience).find((entry) => entry.id === "audit-audit-election");

    expect(find("linked_guest")).toBeUndefined();
    expect(find("member")?.detail).toContain("$50.00 of account credit available");
    expect(find("staff")?.detail).toContain("$50.00 of account credit available");
  });

  it("says credit spent and then returned was RETURNED, not 'not reduced' (#3864)", () => {
    const item = build(
      JSON.stringify({
        source: "payment-reconciliation",
        creditElectionCents: 5000,
        paidAmountCents: 20000,
        availableCreditCents: 5000,
        refundableCents: 5000,
        creditReturnedCents: 5000,
      })
    ).find((entry) => entry.id === "audit-audit-election");

    expect(item?.detail).toContain("The credit applied to this booking was returned to your balance");
    expect(item?.detail).toContain("$50.00 of account credit available");
    expect(item?.detail).not.toContain("balance was not reduced");
  });

  it("omits the availability figure entirely on a legacy row that carries no balance", () => {
    // Rows written before the balance was recorded must not fall back to the
    // elected figure — they say only what is certainly true.
    const item = build(
      JSON.stringify({
        source: "xero-inbound-invoice",
        creditElectionCents: 45000,
        paidAmountCents: 12000,
      })
    ).find((entry) => entry.id === "audit-audit-election");

    expect(item?.detail).toContain("You had chosen to put $450.00");
    expect(item?.detail).toContain("balance was not reduced");
    expect(item?.detail).not.toContain("available");
  });

  it("still renders an honest note when the amount cannot be read", () => {
    // A malformed or legacy details payload must not produce "$NaN" or a missing
    // row — the member is told the credit went unused either way.
    const item = build("not json at all").find(
      (entry) => entry.id === "audit-audit-election"
    );

    expect(item).toMatchObject({
      title: "Saved account credit was not applied",
      amountDisplay: null,
      tone: "warning",
    });
    expect(item?.detail).toContain("balance was not reduced");
  });
});

/**
 * #2397 — an admin recorded a cash / off-Xero payment on a booking that still
 * carried an uncollected price increase, and confirmed the money covered that
 * increase too. The extra moved, so the timeline has to say so.
 */
describe("buildBookingHistoryItems — a manually settled extra (#2397)", () => {
  function build(auditLogs: Parameters<typeof buildBookingHistoryItems>[0]["auditLogs"]) {
    return buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-07-01T09:00:00Z"),
      payment: {
        status: "SUCCEEDED",
        amountCents: 12100,
        refundedAmountCents: 0,
        additionalAmountCents: 2100,
        additionalPaymentStatus: "SUCCEEDED",
        createdAt: new Date("2026-07-01T09:00:00Z"),
      },
      paymentTaken: { amountCents: 12100, paidAt: null },
      modifications: [],
      refundRequests: [],
      auditLogs,
    }, CLUB_FORMAT_TEST);
  }

  it("renders the manual settlement of the extra, naming the amount", () => {
    const items = build([
      {
        id: "audit-additional",
        action: "booking-payment.manual-payment.additional-settled",
        details: JSON.stringify({ additionalAmountCents: 2100 }),
        createdAt: new Date("2026-07-05T09:00:00Z"),
      },
    ]);

    const item = items.find((entry) => entry.id === "audit-audit-additional");
    expect(item).toMatchObject({
      title: "Additional payment recorded manually",
      category: "Payment",
      amountDisplay: "$21.00",
      tone: "success",
    });
    expect(item?.detail).toContain("also covered the extra owing");
  });

  it("replaces the generic fallback rather than doubling it up", () => {
    // Without the flag the payment-row fallback would add a second, vaguer
    // "Additional payment recorded" entry for the same money.
    const titles = build([
      {
        id: "audit-additional",
        action: "booking-payment.manual-payment.additional-settled",
        details: JSON.stringify({ additionalAmountCents: 2100 }),
        createdAt: new Date("2026-07-05T09:00:00Z"),
      },
    ]).map((entry) => entry.title);

    expect(titles.filter((title) => title.startsWith("Additional payment"))).toEqual([
      "Additional payment recorded manually",
    ]);
  });
});

describe("a hosting-coverage incident on the booking timeline (#3232)", () => {
  /**
   * #3232 D3: WHY THIS BOOKING IS FLAGGED, on the booking, in words.
   *
   * The guide promised an officer that "the booking's history says, in words,
   * that the member was asked about the other booking and chose to move only this
   * one". Three things stopped that being true: the incident writer set no
   * `targetId`, so the page's `targetId = booking.id` query never saw the row;
   * this switch had no case for it; and the page's action allowlist did not name
   * it. The officer clicked through from the queue, saw the generic cause and
   * nothing else, and did exactly what the guide said they would not — guess.
   *
   * The page feeds these two actions only to admin viewers, because `details` can
   * be an officer's PRIVATE override reason.
   */
  const incidentRows = [
    {
      id: "audit-incident",
      action: "booking.hostingCoverage.incidentOpened",
      details:
        "The member was asked whether to move this booking to the same new " +
        "nights as the booking they were editing, and chose to move only " +
        "that one.",
      createdAt: new Date("2026-04-09T12:00:00Z"),
    },
    {
      id: "audit-incident-again",
      action: "booking.hostingCoverage.incidentUpdated",
      details: "A later change moved which nights are uncovered.",
      createdAt: new Date("2026-04-10T12:00:00Z"),
    },
  ];

  it("renders a hosting-coverage incident's own recorded explanation (#3232)", () => {
    const items = buildBookingHistoryItems({
      audience: "staff",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: incidentRows,
    }, CLUB_FORMAT_TEST);

    const opened = items.find((item) => item.id === "audit-audit-incident");
    expect(opened?.title).toBe("Adult member cover flagged");
    expect(opened?.detail).toMatch(/chose to move only that one/);
    expect(opened?.tone).toBe("warning");

    const updated = items.find(
      (item) => item.id === "audit-audit-incident-again",
    );
    expect(updated?.title).toBe("Adult member cover flag updated");
    expect(updated?.detail).toMatch(/which nights are uncovered/);
  });

  /**
   * AND A MEMBER READING THEIR OWN BOOKING GETS NEITHER (#3232 D3, fix round).
   *
   * `details` on these two rows is whoever's explanation applies — the member's
   * own recorded decision, or an OFFICER'S PRIVATE OVERRIDE REASON. The owner's
   * decision of 4 September 2026 is that it is readable by anyone with
   * booking-edit access and by nobody else.
   *
   * Before the audience argument existed, the only thing standing between a
   * member and that text was a conditional array a hundred and seventy lines away
   * in the page — and the guard on it was satisfiable by a comment, which was
   * measured. This is the assertion no source scan can be fooled about: the rows
   * are handed in, and the member's timeline does not contain them.
   */
  it("withholds the incident rows from the booking's own member (#3232 D3)", () => {
    const items = buildBookingHistoryItems({
      audience: "member",
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: incidentRows,
    }, CLUB_FORMAT_TEST);

    // NOT "the list is empty" — the booking-created row is always there, so an
    // empty list would mean the builder had failed rather than withheld anything.
    expect(items.some((item) => item.id === "booking-created")).toBe(true);
    expect(items.map((item) => item.id)).not.toContain("audit-audit-incident");
    expect(items.map((item) => item.id)).not.toContain(
      "audit-audit-incident-again",
    );
    // And no row anywhere carries the text, whatever it might have been titled.
    for (const item of items) {
      expect(item.detail ?? "").not.toMatch(/chose to move only that one/);
    }
  });
});

// #3991: the cancel row replays its stored audit text, which can name the
// account credit the cancellation issued — the owner's money, not a linked
// guest's. They read only the fact.
describe("buildBookingHistoryItems — the cancel row for a linked guest (#3991)", () => {
  const cancelRow = (audience: BookingHistoryAudience) =>
    buildBookingHistoryItems({
      audience,
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: [],
      auditLogs: [
        {
          id: "audit-cancel",
          action: "booking.cancel",
          details: "Cancelled by member. Credit 50% = $60.00 as account credit.",
          createdAt: new Date("2026-04-02T10:00:00Z"),
        },
      ],
    }, CLUB_FORMAT_TEST).find((entry) => entry.id === "audit-audit-cancel");

  it("reads only that the booking was cancelled", () => {
    const row = cancelRow("linked_guest");
    expect(row?.title).toBe("Booking cancelled");
    expect(row?.detail).toBe("This booking was cancelled.");
  });

  it("CONTROL: the member and staff read the stored text", () => {
    expect(cancelRow("member")?.detail).toContain("$60.00 as account credit");
    expect(cancelRow("staff")?.detail).toContain("$60.00 as account credit");
  });
});

// #3991: a credit-choice edit names the owner's credit ("$X of account credit
// will be applied at payment"); a linked guest's history drops the row, as it
// drops the "Saved account credit was not applied" entry.
describe("buildBookingHistoryItems — a credit-choice edit for a linked guest (#3991)", () => {
  const rows = (audience: BookingHistoryAudience) =>
    buildBookingHistoryItems({
      audience,
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [
        {
          id: "mod-credit",
          modificationType: "CREDIT_ELECTION",
          previousData: { creditElectionCents: 0 },
          newData: { creditElectionCents: 4500 },
          priceDiffCents: 0,
          changeFeeCents: 0,
          createdAt: new Date("2026-04-03T10:00:00Z"),
        },
        {
          id: "mod-guests",
          modificationType: "GUEST_ADD",
          previousData: { guestCount: 2 },
          newData: { guestCount: 3 },
          priceDiffCents: 6000,
          changeFeeCents: 0,
          createdAt: new Date("2026-04-04T10:00:00Z"),
        },
      ],
      refundRequests: [],
      auditLogs: [],
    }, CLUB_FORMAT_TEST);

  it("drops the credit-choice row and keeps the other edits", () => {
    const items = rows("linked_guest");
    expect(items.find((item) => item.id === "modification-mod-credit")).toBeUndefined();
    expect(items.find((item) => item.id === "modification-mod-guests")).toBeDefined();
    expect(JSON.stringify(items)).not.toMatch(/credit/i);
  });

  it("CONTROL: the member and staff read it with its amount", () => {
    for (const audience of ["member", "staff"] as const) {
      const row = rows(audience).find((item) => item.id === "modification-mod-credit");
      expect(row?.title).toBe("Credit Choice Updated");
      expect(row?.detail).toContain("$45.00 of account credit will be applied at payment");
    }
  });
});

// ALP-1239 (owner decision, 28 Dec 2026, #4480): a linked guest reads that a
// refund was asked for and its result, never the owner's reason or the
// officer's note, and only the amounts the Cancellation Outcome card shows them.
describe("buildBookingHistoryItems: a refund appeal for a linked guest (ALP-1239)", () => {
  // Newest first, as the page loads them.
  const refundRequests = [
    {
      id: "refund-new",
      status: "APPROVED" as const,
      reason: "OWNER REASON new",
      requestedAmountCents: 5000,
      approvedAmountCents: 4000,
      adminNotes: "OFFICER NOTE new",
      createdAt: new Date("2026-04-07T10:00:00Z"),
      reviewedAt: new Date("2026-04-08T10:00:00Z"),
    },
    {
      id: "refund-old",
      status: "REJECTED" as const,
      reason: "OWNER REASON old",
      requestedAmountCents: 9900,
      approvedAmountCents: 0,
      adminNotes: "OFFICER NOTE old",
      createdAt: new Date("2026-04-05T10:00:00Z"),
      reviewedAt: new Date("2026-04-06T10:00:00Z"),
    },
  ];
  const rows = (audience: BookingHistoryAudience, appeals: typeof refundRequests = refundRequests) =>
    buildBookingHistoryItems({
      audience,
      createdAt: new Date("2026-04-01T09:00:00Z"),
      payment: null,
      paymentTaken: null,
      modifications: [],
      refundRequests: appeals,
      auditLogs: [],
    }, CLUB_FORMAT_TEST).filter((item) => item.category === "Refund");

  it("carries neither the owner's reason nor the officer's note, on any appeal", () => {
    expect(JSON.stringify(rows("linked_guest"))).not.toMatch(/OWNER REASON|OFFICER NOTE/);
  });

  it("still says each appeal was made and what was decided, with the card's amounts on the latest one only", () => {
    const card = latestRefundAppealSummary(refundRequests);
    expect(card).toEqual({ id: "refund-new", status: "APPROVED", requestedAmountCents: 5000, approvedAmountCents: 4000 });
    expect(rows("linked_guest").map(({ id, title, detail, amountDisplay }) => ({ id, title, detail, amountDisplay }))).toEqual([
      { id: "refund-request-reviewed-refund-new", title: "Refund appeal approved", detail: "An admin approved this refund appeal.", amountDisplay: "$40.00" },
      { id: "refund-request-created-refund-new", title: "Refund appeal submitted", detail: null, amountDisplay: "$50.00" },
      { id: "refund-request-reviewed-refund-old", title: "Refund appeal rejected", detail: "An admin rejected this refund appeal.", amountDisplay: null },
      { id: "refund-request-created-refund-old", title: "Refund appeal submitted", detail: null, amountDisplay: null },
    ]);
  });

  it("shows no amount where the card shows none: nothing asked for, or $0.00", () => {
    const noFigures = { ...refundRequests[0]!, requestedAmountCents: 0, approvedAmountCents: 0 };
    expect(latestRefundAppealSummary([noFigures])).toMatchObject({ requestedAmountCents: null, approvedAmountCents: null });
    expect(rows("linked_guest", [noFigures]).map((item) => item.amountDisplay)).toEqual([null, null]);
  });

  it("CONTROL: the member and staff read both texts and every amount", () => {
    for (const audience of ["member", "staff"] as const) {
      expect(rows(audience).map(({ detail, amountDisplay }) => [detail, amountDisplay])).toEqual([
        ["OFFICER NOTE new", "$40.00"],
        ["OWNER REASON new", "$50.00"],
        ["OFFICER NOTE old", null],
        ["OWNER REASON old", "$99.00"],
      ]);
    }
  });
});
