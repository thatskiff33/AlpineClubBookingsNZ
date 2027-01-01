import { describe, expect, it, vi } from "vitest";
import type { BookingInvoiceSyncFault } from "@/lib/booking-invoice-sync-status";
import type { BookingProviderMismatchDependencies } from "@/lib/booking-provider-mismatches";
import { getBookingProviderMismatches } from "@/lib/booking-provider-mismatches";
import { adminAnchorHref, adminHref, servedAdminPathname } from "@/lib/admin-hubs";
import { refundCreditNoteGap } from "@/lib/__tests__/helpers/refund-credit-note-gap";
import type { CardRefundVoidShares } from "@/lib/card-refund-void-hold";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const baseModules = {
  xeroIntegration: true,
  waitlist: true,
} as Awaited<ReturnType<BookingProviderMismatchDependencies["loadEffectiveModuleFlags"]>>;

function bookingRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "booking-1",
    status: "PAID",
    deletedAt: null,
    waitlistOfferedAt: null,
    // #2258: switch off by default in fixtures.
    noEmails: false,
    member: { email: "member@example.org" },
    payment: {
      id: "payment-1",
      source: "STRIPE",
      refundedAmountCents: 0,
      xeroInvoiceId: null,
    },
    ...overrides,
  };
}

function makeDeps(overrides: {
  booking?: Record<string, unknown> | null;
  invoiceExists?: boolean;
  modules?: Record<string, unknown>;
  needsOperatorAction?: boolean;
  /**
   * #3001: the booking's current Xero invoice-create fault, injected rather than
   * queried. Defaults to "nothing wrong", so every test written before #3001
   * keeps asserting exactly what it always did.
   */
  invoiceSyncFault?: BookingInvoiceSyncFault | null;
  /** #3635: an officer resolved the create in Xero. Defaults to none. */
  resolvedInvoiceCreate?: boolean;
  /** #3635 round 4: the refund-note gap; defaults to "nothing resolved". */
  refundGap?: {
    cashRefundCents?: number;
    coveredCents?: number;
    uncoveredCents: number;
    resolvedInXeroCents: number;
    /** #6010: what a voided note holds back. */
    cardHold?: CardRefundVoidShares;
  };
}) {
  const booking =
    overrides.booking === null ? null : bookingRecord(overrides.booking ?? {});
  const deliveries = new Map<
    string,
    { needsOperatorAction: boolean }
  >();
  if (booking) {
    deliveries.set(booking.id as string, {
      needsOperatorAction: overrides.needsOperatorAction ?? false,
    });
  }

  return {
    db: {
      booking: { findUnique: vi.fn().mockResolvedValue(booking) },
    },
    // #3467: the row reads the one invoice-evidence rule, not an operation count.
    readBookingInvoiceEvidence: vi.fn().mockResolvedValue({
      exists: overrides.invoiceExists ?? true,
      invoiceNumber: null,
    }),
    loadEffectiveModuleFlags: vi
      .fn()
      .mockResolvedValue({ ...baseModules, ...overrides.modules }),
    getWaitlistOfferEmailDeliveries: vi.fn().mockResolvedValue(deliveries),
    getBookingInvoiceSyncFault: vi
      .fn()
      .mockResolvedValue(overrides.invoiceSyncFault ?? null),
    findResolvedBookingInvoiceCreate: vi
      .fn()
      .mockResolvedValue(overrides.resolvedInvoiceCreate ? { id: "op-invoice" } : null),
    readRefundCreditNoteGap: vi.fn().mockResolvedValue(refundCreditNoteGap({
      cashRefundCents: 4500,
      coveredCents: 0,
      uncoveredCents: 4500,
      resolvedInXeroCents: 0,
      ...overrides.refundGap,
    })),
  } as unknown as BookingProviderMismatchDependencies;
}

describe("getBookingProviderMismatches", () => {
  it("flags a paid booking whose records hold no Xero invoice", async () => {
    const deps = makeDeps({ invoiceExists: false });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches.map((mismatch) => mismatch.id)).toEqual([
      "xero-invoice-pending",
    ]);
    expect(mismatches[0].href).toBe(servedAdminPathname("/admin/xero/records/Payment/payment-1"));
  });

  it("says an officer resolved the invoice in Xero, not that it is pending (#3635)", async () => {
    const deps = makeDeps({ invoiceExists: false, resolvedInvoiceCreate: true });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches.map((mismatch) => mismatch.id)).toEqual(["xero-resolved-in-xero"]);
    expect(mismatches[0].description).toMatch(/resolved in Xero/);
  });

  it.each([
    [{ uncoveredCents: 0, resolvedInXeroCents: 4500 }, "xero-resolved-in-xero"],
    // A later refund beyond the hand-made note: still pending, never hidden.
    [{ uncoveredCents: 3000, resolvedInXeroCents: 5000 }, "xero-credit-note-pending"],
  ])("shows a hand-resolved refund note only while it covers everything (#3635 round 4): %o", async (refundGap, expected) => {
    const deps = makeDeps({
      refundGap,
      booking: {
        status: "CANCELLED",
        payment: {
          id: "payment-1",
          source: "STRIPE",
          refundedAmountCents: 4500,
          xeroInvoiceId: "inv-1",
        },
      },
    });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches.map((mismatch) => mismatch.id)).toEqual([expected]);
  });

  describe("a refund note is pending only for refunded card cash no note covers", () => {
    // The gate the booking page reads before it asks for the gap: a cancelled
    // card payment with an invoice and money handed back.
    const cancelledWithoutRefundNote = {
      status: "CANCELLED",
      payment: {
        id: "payment-1",
        source: "STRIPE",
        refundedAmountCents: 19500,
        xeroInvoiceId: "inv-1",
      },
    };

    it.each([
      [
        // `INV-PAY-050`: the refunded-amount mirror counts account credit too,
        // so the gate passes although no card money went back (#2902).
        "the whole cancellation went to account credit",
        { cashRefundCents: 0, coveredCents: 0, uncoveredCents: 0, resolvedInXeroCents: 0 },
      ],
      [
        "live notes cover the card refund and only the payment's note field is empty",
        { cashRefundCents: 19500, coveredCents: 19500, uncoveredCents: 0, resolvedInXeroCents: 0 },
      ],
    ])("shows nothing when %s", async (_case, refundGap) => {
      const deps = makeDeps({ refundGap, booking: cancelledWithoutRefundNote });

      expect(await getBookingProviderMismatches("booking-1", { deps })).toEqual([]);
    });

    it("still says pending for a part card refund no note covers", async () => {
      const deps = makeDeps({
        refundGap: { cashRefundCents: 5000, coveredCents: 0, uncoveredCents: 5000, resolvedInXeroCents: 0 },
        booking: cancelledWithoutRefundNote,
      });

      const mismatches = await getBookingProviderMismatches("booking-1", { deps });

      expect(mismatches.map((mismatch) => mismatch.id)).toEqual(["xero-credit-note-pending"]);
    });

    // #6010: a voided note is an officer's to answer, never "the app will raise it".
    it.each([
      ["$50 voided", 5000, { awaitingOfficerCents: 5000, noneNeededCents: 0 }, ["xero-credit-note-voided"]],
      ["$50 voided and $30 never raised", 8000, { awaitingOfficerCents: 5000, noneNeededCents: 0 }, ["xero-credit-note-voided", "xero-credit-note-pending"]],
      ["$50 answered none needed", 5000, { awaitingOfficerCents: 0, noneNeededCents: 5000 }, []],
      ["$50 answered none needed and a new $30 refund", 8000, { awaitingOfficerCents: 0, noneNeededCents: 5000 }, ["xero-credit-note-pending"]],
    ])("%s", async (_case, uncoveredCents, cardHold, expected) => {
      const deps = makeDeps({
        refundGap: { cashRefundCents: uncoveredCents, coveredCents: 0, uncoveredCents, resolvedInXeroCents: 0, cardHold },
        booking: cancelledWithoutRefundNote,
      });

      const mismatches = await getBookingProviderMismatches("booking-1", { deps });

      expect(mismatches.map((mismatch) => mismatch.id)).toEqual(expected);
      expect(mismatches.find((mismatch) => mismatch.id === "xero-credit-note-voided")?.href).toBe(
        expected.includes("xero-credit-note-voided") ? adminAnchorHref("stuck-states", "card-refund-voids") : undefined,
      );
    });
  });

  it("stays quiet for a paid booking with invoice evidence", async () => {
    const deps = makeDeps({ invoiceExists: true });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches).toEqual([]);
  });

  it("flags a recorded Stripe refund with no Xero credit note", async () => {
    const deps = makeDeps({
      booking: {
        status: "CANCELLED",
        payment: {
          id: "payment-1",
          source: "STRIPE",
          refundedAmountCents: 4500,
          xeroInvoiceId: "inv-1",
        },
      },
    });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches.map((mismatch) => mismatch.id)).toEqual([
      "xero-credit-note-pending",
    ]);
  });

  describe("a payment that already names a refund note is asked like any other (#1162)", () => {
    // One payment can have several per-refund notes, so the note its field
    // names says nothing about a later refund. The missing-notes list stopped
    // reading that field in #1162; the booking page asks the same payments.
    const namesRefundNote = {
      status: "CANCELLED",
      payment: {
        id: "payment-1",
        source: "STRIPE",
        refundedAmountCents: 8000,
        xeroInvoiceId: "inv-1",
        xeroRefundCreditNoteId: "cn-1",
      },
    };

    it("shows nothing once the gap it read says its notes cover the whole card refund", async () => {
      const deps = makeDeps({
        refundGap: { cashRefundCents: 8000, coveredCents: 8000, uncoveredCents: 0, resolvedInXeroCents: 0 },
        booking: namesRefundNote,
      });

      expect(await getBookingProviderMismatches("booking-1", { deps })).toEqual([]);
      expect(deps.readRefundCreditNoteGap).toHaveBeenCalledWith({
        id: "payment-1",
        bookingId: "booking-1",
        refundedAmountCents: 8000,
      });
    });

    it("says pending for a later card refund whose note never arrived", async () => {
      const deps = makeDeps({
        refundGap: { cashRefundCents: 8000, coveredCents: 5000, uncoveredCents: 3000, resolvedInXeroCents: 0 },
        booking: namesRefundNote,
      });

      const mismatches = await getBookingProviderMismatches("booking-1", { deps });

      expect(mismatches.map((mismatch) => mismatch.id)).toEqual(["xero-credit-note-pending"]);
    });

    it("says resolved by hand where a hand-resolved note covers the rest", async () => {
      const deps = makeDeps({
        refundGap: { cashRefundCents: 8000, coveredCents: 8000, uncoveredCents: 0, resolvedInXeroCents: 3000 },
        booking: namesRefundNote,
      });

      const mismatches = await getBookingProviderMismatches("booking-1", { deps });

      expect(mismatches.map((mismatch) => mismatch.id)).toEqual(["xero-resolved-in-xero"]);
    });
  });

  describe("a hand-resolved refund note says whether a note was ever owed (`INV-INT-025`)", () => {
    const cancelled = {
      status: "CANCELLED",
      payment: {
        id: "payment-1",
        source: "STRIPE",
        refundedAmountCents: 5000,
        xeroInvoiceId: "inv-1",
      },
    };

    it("reports the resolve on a payment with no note-eligible cash, without telling the officer to raise a note", async () => {
      // The refunded money all went to account credit, or was card money the
      // booking's invoice never received (`INV-PAY-050`, `INV-PAY-110`), so
      // there is no note to raise: "raise it by hand" would ask for a
      // fictitious one.
      const deps = makeDeps({
        refundGap: { cashRefundCents: 0, coveredCents: 0, uncoveredCents: 0, resolvedInXeroCents: 5000 },
        booking: cancelled,
      });

      const mismatches = await getBookingProviderMismatches("booking-1", { deps });

      expect(mismatches).toEqual([
        {
          id: "xero-resolved-in-xero",
          label: "Xero refund credit note resolved by hand",
          description: expect.stringContaining("The app owes no Xero refund credit note for it"),
          href: servedAdminPathname("/admin/xero/records/Payment/payment-1"),
          linkLabel: "Review Xero activity",
        },
      ]);
      expect(mismatches[0].description).toMatch(/resolved in Xero/);
      expect(mismatches[0].description).not.toMatch(/raise it by hand/i);
    });

    it("keeps the by-hand remedy where the hand-made note answers real card cash", async () => {
      const deps = makeDeps({
        refundGap: { cashRefundCents: 5000, coveredCents: 5000, uncoveredCents: 0, resolvedInXeroCents: 5000 },
        booking: cancelled,
      });

      const mismatches = await getBookingProviderMismatches("booking-1", { deps });

      expect(mismatches.map((mismatch) => mismatch.label)).toEqual(["Xero refund credit note resolved by hand"]);
      expect(mismatches[0].description).toMatch(/raise it by hand/);
      expect(mismatches[0].description).not.toContain("The app owes no");
    });
  });

  // The stub's default gap is an uncovered refund, so a payment wrongly asked
  // would show "pending" as well as calling the reader.
  it.each([
    ["was not paid by card", { source: "INTERNET_BANKING", refundedAmountCents: 4500, xeroInvoiceId: "inv-1" }],
    ["has nothing handed back", { source: "STRIPE", refundedAmountCents: 0, xeroInvoiceId: "inv-1" }],
    ["was never invoiced in Xero", { source: "STRIPE", refundedAmountCents: 4500, xeroInvoiceId: null }],
  ])("MUTATION: never reads the refund-note gap of a payment that %s", async (_case, payment) => {
    const deps = makeDeps({
      booking: { status: "CANCELLED", payment: { id: "payment-1", ...payment } },
    });

    expect(await getBookingProviderMismatches("booking-1", { deps })).toEqual([]);
    expect(deps.readRefundCreditNoteGap).not.toHaveBeenCalled();
  });

  it("flags an undelivered waitlist offer email needing operator action", async () => {
    const deps = makeDeps({
      booking: {
        status: "WAITLIST_OFFERED",
        waitlistOfferedAt: new Date("2026-07-01T00:00:00.000Z"),
        payment: null,
      },
      needsOperatorAction: true,
    });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches.map((mismatch) => mismatch.id)).toEqual([
      "waitlist-offer-email-failed",
    ]);
    expect(mismatches[0].href).toBe(adminHref("waitlist"));
    // ALP-1124: it need not have failed, and the card says so.
    expect(mismatches[0].label).toBe("Waitlist offer email needs checking");
    expect(mismatches[0].description).toContain("may already have arrived");
  });

  it("stays quiet for a waitlist offer whose email was delivered", async () => {
    const deps = makeDeps({
      booking: {
        status: "WAITLIST_OFFERED",
        waitlistOfferedAt: new Date("2026-07-01T00:00:00.000Z"),
        payment: null,
      },
      needsOperatorAction: false,
    });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches).toEqual([]);
  });

  it("suppresses Xero mismatches when the module is disabled", async () => {
    const deps = makeDeps({
      invoiceExists: false,
      modules: { xeroIntegration: false },
    });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches).toEqual([]);
  });

  it("returns nothing for deleted or missing bookings", async () => {
    const deletedDeps = makeDeps({
      booking: { deletedAt: new Date("2026-07-01T00:00:00.000Z") },
      invoiceExists: false,
    });
    const missingDeps = makeDeps({ booking: null });

    expect(
      await getBookingProviderMismatches("booking-1", { deps: deletedDeps }),
    ).toEqual([]);
    expect(
      await getBookingProviderMismatches("booking-1", { deps: missingDeps }),
    ).toEqual([]);
  });
});

/**
 * #3001: the failed booking-invoice operation, said on the booking that depends
 * on it.
 *
 * The projection itself is tested in `booking-invoice-sync-status.test.ts`.
 * What these assert is the part an officer actually meets: that a real failure
 * reaches the card, that it does not arrive beside a vaguer row contradicting
 * it, and that a failure the recovery engine refuses is never dressed as a
 * Retry.
 */
function syncFault(
  overrides: Partial<BookingInvoiceSyncFault> = {},
): BookingInvoiceSyncFault {
  return {
    kind: "INVOICE_NOT_RAISED",
    operationId: "op-1",
    invoiceReachedXero: false,
    invoiceNumber: null,
    reason: null,
    action: { type: "RETRY" },
    ...overrides,
  } as BookingInvoiceSyncFault;
}

/** The single mismatch row the card renders for a booking's invoice fault. */
async function renderFault(fault: BookingInvoiceSyncFault) {
  const [mismatch] = await getBookingProviderMismatches("booking-1", {
    deps: makeDeps({ invoiceSyncFault: fault }),
  });

  return mismatch;
}

describe("the booking warning explains the failure in plain English (#4278)", () => {
  it("replaces Xero's raw over-allocation wording with the explanation", async () => {
    const mismatch = await renderFault(
      syncFault({
        reasonCode: "400",
        reason:
          "Credit Note cannot be allocated as the allocation amount is greater than the amount remaining on the Credit Note",
      }),
    );

    expect(mismatch.description).toContain("less credit left than the app expected");
    expect(mismatch.description).not.toContain("cannot be allocated as the allocation amount");
  });

  it("uses the app's own code even when the message is generic", async () => {
    const mismatch = await renderFault(syncFault({ reasonCode: "ORPHANED_STALE_RUNNING", reason: "stuck" }));
    expect(mismatch.description).toContain("lost track of this job");
  });

  it("does not invent a reason when the fault has none", async () => {
    const mismatch = await renderFault(syncFault({ reason: null }));
    expect(mismatch.description).not.toContain("Xero said");
    expect(mismatch.description).not.toContain("less credit left");
  });
});

describe("a failed Xero invoice operation, on the booking (#3001)", () => {
  it("warns on the booking, and links to that booking's own Xero activity", async () => {
    const mismatch = await renderFault(
      syncFault({ reason: "Xero rejected the invoice: account code missing" }),
    );

    expect(mismatch.id).toBe("xero-invoice-sync-failed");
    expect(mismatch.label).toBe("No Xero invoice for this booking");
    // What the booking's own state is, what the club can see in Xero, and what
    // happens next — in that order, and in a treasurer's words.
    expect(mismatch.description).toContain("no invoice recorded against it");
    expect(mismatch.description).toContain("it has not been cancelled");
    expect(mismatch.description).toContain("account code missing");
    expect(mismatch.description).toContain("You can retry it");
    expect(mismatch.href).toBe(servedAdminPathname("/admin/xero/records/Booking/booking-1"));
    expect(mismatch.linkLabel).toBe("Retry from Xero activity");
  });

  it("replaces the vaguer 'invoice pending' row rather than sitting beside it", async () => {
    // Both would otherwise fire on a PAID booking with no succeeded operation,
    // and the older row says the outbox "normally catches up on its own" — true
    // of a booking still waiting, false of one already failed.
    const deps = makeDeps({
      invoiceExists: false,
      invoiceSyncFault: syncFault(),
    });

    const mismatches = await getBookingProviderMismatches("booking-1", { deps });

    expect(mismatches.map((mismatch) => mismatch.id)).toEqual([
      "xero-invoice-sync-failed",
    ]);
  });

  it("says nothing when the club does not use the Xero integration", async () => {
    const deps = makeDeps({
      modules: { xeroIntegration: false },
      invoiceSyncFault: syncFault(),
    });

    await expect(
      getBookingProviderMismatches("booking-1", { deps }),
    ).resolves.toEqual([]);
    expect(deps.getBookingInvoiceSyncFault).not.toHaveBeenCalled();
  });

  it("says nothing about a deleted booking", async () => {
    const deps = makeDeps({
      booking: { deletedAt: new Date("2026-06-01T00:00:00.000Z") },
      invoiceSyncFault: syncFault(),
    });

    await expect(
      getBookingProviderMismatches("booking-1", { deps }),
    ).resolves.toEqual([]);
  });
});

describe("the screen never contradicts the guidance printed beside it (#3001)", () => {
  /*
    THE REVIEW BLOCKER THIS PINS. The partly-completed wording says *do not
    repeat the action*, and the retry sentence and the link label used to be
    appended independently of the kind — so an officer read "do not repeat the
    action … you can retry it" under a button labelled Retry, while the guide
    this change calls authoritative says do not repeat. The sentence and the
    label now come from ONE field, decided once in the projection.
  */
  it("offers no Retry for a part-finished invoice, and says what to do instead", async () => {
    const mismatch = await renderFault(
      syncFault({
        kind: "PARTLY_COMPLETED",
        invoiceReachedXero: true,
        invoiceNumber: "INV-0050",
        reason: "Could not settle the applied credit allocation",
        action: { type: "RESOLVE", engineReason: null },
      }),
    );

    expect(mismatch.label).toBe("The Xero invoice completed only in part");
    expect(mismatch.description).toContain("Invoice INV-0050 reached Xero");
    expect(mismatch.description).toContain("Do not repeat the action");
    expect(mismatch.description).toContain("Resolve it from this booking");
    expect(mismatch.description).not.toContain("retry");
    expect(mismatch.linkLabel).toBe("Resolve from Xero activity");
  });

  it("tells an officer to check Xero first when nobody can tell what happened", async () => {
    // A worker killed mid-invoice. Raising another invoice on a guess is the one
    // thing that cannot be undone from here.
    const mismatch = await renderFault(
      syncFault({
        kind: "INVOICE_STATE_UNKNOWN",
        action: { type: "RESOLVE", engineReason: null },
      }),
    );

    expect(mismatch.label).toBe(
      "Check Xero: this booking's invoice was left mid-flight",
    );
    expect(mismatch.description).toContain("cannot tell from here");
    expect(mismatch.description).toContain("BEFORE doing anything else");
    expect(mismatch.description).not.toContain("retry");
    expect(mismatch.linkLabel).toBe("Resolve from Xero activity");
  });

  it.each(["XERO_WRITE_UNANSWERED", "ORPHANED_STALE_RUNNING"])("ALP-1198, ALP-1270: says what to do for either answer when Xero never answered the invoice (%s)", async (reasonCode) => {
    const mismatch = await renderFault(
      syncFault({
        kind: "INVOICE_STATE_UNKNOWN",
        reasonCode,
        action: { type: "RESOLVE", engineReason: null },
      }),
    );

    expect(mismatch.description).not.toContain("nothing is asking the member to pay");
    expect(mismatch.description).toContain("If the invoice is in Xero, resolve it from this booking's Xero activity. If it is not, retry it there.");
  });

  it("keeps the one retry that legitimately coexists with 'do not raise another'", async () => {
    // The payment leg: the retry records the club's payment against the invoice
    // that already exists, and raises nothing.
    const mismatch = await renderFault(
      syncFault({
        kind: "PAYMENT_NOT_RECORDED",
        invoiceReachedXero: true,
        invoiceNumber: "INV-0043",
        action: { type: "RETRY" },
      }),
    );

    expect(mismatch.description).toContain("Do not raise a second invoice");
    // ALP-1198: Xero may hold a payment it never confirmed, so it is looked for before a retry.
    expect(mismatch.description).toContain("Check the invoice in Xero first: if the payment is on it, resolve the operation instead of retrying it");
    expect(mismatch.description).toContain("You can retry it");
    expect(mismatch.linkLabel).toBe("Retry from Xero activity");
  });

  it("prints the recovery engine's own refusal when the engine is what refuses", async () => {
    const mismatch = await renderFault(
      syncFault({
        kind: "MEMBER_NOT_SENT_INVOICE",
        emailFailureCause: "PROVIDER",
        invoiceReachedXero: true,
        invoiceNumber: "INV-0043",
        action: {
          type: "RESOLVE",
          engineReason:
            "This invoice is partial because it was not emailed, not because its payment failed.",
        },
      }),
    );

    expect(mismatch.linkLabel).toBe("Resolve from Xero activity");
    expect(mismatch.description).toContain("Invoice INV-0043 was raised in Xero");
    expect(mismatch.description).toContain("Do not raise a second invoice");
    expect(mismatch.description).toContain("not because its payment failed");
    expect(mismatch.description).not.toContain("You can retry");
  });
});

describe("an unsent invoice has three causes and three remedies (#3001)", () => {
  /*
    One kind, three unrelated events. The middle one INVERTS the remedy: when the
    booking's "No emails" switch could not be READ, "send it from Xero yourself"
    can email a booking the club deliberately silenced — the conflation this
    codebase calls money-adjacent. The reason text is null on every partial row,
    so without the cause this is the one kind that always withheld its
    distinguishing detail.
  */
  it("says to read the switch first when the switch could not be read", async () => {
    const mismatch = await renderFault(
      syncFault({
        kind: "MEMBER_NOT_SENT_INVOICE",
        emailFailureCause: "NO_EMAILS_UNREADABLE",
        invoiceReachedXero: true,
        invoiceNumber: "INV-0045",
        action: { type: "RESOLVE", engineReason: null },
      }),
    );

    expect(mismatch.description).toContain(
      '"No emails" switch could not be read',
    );
    expect(mismatch.description).toContain("CHECK THAT SWITCH FIRST");
    // The remedy that fits the OTHER two causes, and would be wrong here.
    expect(mismatch.description).not.toContain("Send it from Xero by hand");
  });

  it("names the environment role when that is what stopped the send", async () => {
    const mismatch = await renderFault(
      syncFault({
        kind: "MEMBER_NOT_SENT_INVOICE",
        emailFailureCause: "ROLE_UNCONFIRMED",
        invoiceReachedXero: true,
        action: { type: "RESOLVE", engineReason: null },
      }),
    );

    expect(mismatch.description).toContain("role is not confirmed");
    expect(mismatch.description).toContain("Confirm the role");
  });

  it("says Xero could not send it when the provider call is what failed", async () => {
    const mismatch = await renderFault(
      syncFault({
        kind: "MEMBER_NOT_SENT_INVOICE",
        emailFailureCause: "PROVIDER",
        invoiceReachedXero: true,
        action: { type: "RESOLVE", engineReason: null },
      }),
    );

    expect(mismatch.description).toContain("Xero could not email it");
    expect(mismatch.description).toContain("Send it from Xero by hand");
  });

  it("does not invent a remedy for a row that never recorded a cause", async () => {
    // Every row written before #3001 is this shape.
    const mismatch = await renderFault(
      syncFault({
        kind: "MEMBER_NOT_SENT_INVOICE",
        emailFailureCause: null,
        invoiceReachedXero: true,
        action: { type: "RESOLVE", engineReason: null },
      }),
    );

    expect(mismatch.description).toContain("did not happen");
    expect(mismatch.description).not.toContain("Send it from Xero by hand");
    expect(mismatch.description).not.toContain("CHECK THAT SWITCH FIRST");
  });
});
