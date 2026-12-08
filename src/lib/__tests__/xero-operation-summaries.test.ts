import { describe, expect, it } from "vitest";
import {
  summarizeXeroOperation,
  type XeroOperationSummary,
} from "@/lib/xero-operation-summaries";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

function factValue(summary: XeroOperationSummary, label: string): string | undefined {
  return summary.facts.find((fact) => fact.label === label)?.value;
}

describe("summarizeXeroOperation — queued outbox payloads", () => {
  it("summarizes a queued booking invoice", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "CREATE",
      requestPayload: { queueType: "BOOKING_INVOICE", bookingId: "booking-abcdefghijklmno" },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: create booking invoice");
    // shortId truncates ids longer than 12 chars.
    expect(factValue(summary!, "Booking")).toBe("booking-abcd...");
  });

  it("summarizes a queued entrance-fee invoice with cents money", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "CREATE",
      requestPayload: {
        queueType: "ENTRANCE_FEE_INVOICE",
        category: "ADULT",
        itemCode: "ENTRANCE",
        feeAmountCents: 5000,
        description: "Joining fee",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: create entrance-fee invoice");
    expect(factValue(summary!, "Category")).toBe("ADULT");
    expect(factValue(summary!, "Fee")).toBe("$50.00");
    expect(factValue(summary!, "Item code")).toBe("ENTRANCE");
    expect(factValue(summary!, "Description")).toBe("Joining fee");
  });

  it("summarizes a queued supplementary invoice and computes the net", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "CREATE",
      requestPayload: {
        queueType: "SUPPLEMENTARY_INVOICE",
        bookingId: "booking-1",
        priceDiffCents: 4000,
        changeFeeCents: 1000,
        waitForConfirmedAdditionalPayment: true,
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(factValue(summary!, "Price difference")).toBe("$40.00");
    expect(factValue(summary!, "Change fee")).toBe("$10.00");
    expect(factValue(summary!, "Net to bill")).toBe("$50.00");
    expect(factValue(summary!, "Status")).toBe(
      "Waiting for confirmed additional payment"
    );
  });

  it("summarizes a queued invoice for a failed card refund back in Stripe (#4369)", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "CREATE",
      requestPayload: {
        queueType: "CARD_REFUND_REVERSAL_INVOICE",
        bookingId: "booking-abcdefghijklmno",
        paymentId: "payment-abcdefghijklmno",
        closeTaskId: "task-abcdefghijklmno",
        amountCents: 8000,
        closedOn: "2026-07-01",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: record a failed card refund back in Stripe");
    expect(factValue(summary!, "Amount")).toBe("$80.00");
    expect(factValue(summary!, "Closed on")).toBe("2026-07-01");
  });

  it("summarizes a queued invoice for a kept late payment (#3635)", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "CREATE",
      requestPayload: {
        queueType: "KEPT_LATE_CAPTURE_INVOICE",
        bookingId: "booking-abcdefghijklmno",
        manualRefundTaskId: "task-abcdefghijklmno",
        paymentIntentId: "pi_kept",
        capturedCents: 24000,
        capturedOn: "2026-06-10",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: invoice a kept late payment");
    expect(factValue(summary!, "Captured")).toBe("$240.00");
    expect(factValue(summary!, "Captured on")).toBe("2026-06-10");
    expect(factValue(summary!, "Payment intent")).toBe("pi_kept");
  });

  it("summarizes a change capture's receipt, and the invoice its stored decision names (#3953)", () => {
    const queued = {
      queueType: "ADDITIONAL_CAPTURE_RECEIPT",
      bookingId: "booking-abcdefghijklmno",
      paymentId: "payment-1",
      paymentTransactionId: "ptx-1",
      paymentIntentId: "pi_change",
    };
    const before = summarizeXeroOperation(
      { entityType: "PAYMENT", operationType: "CREATE", requestPayload: queued, responsePayload: null },
      CLUB_FORMAT_TEST,
    );
    expect(before?.title).toBe("Queued: record a booking change's card payment");
    expect(factValue(before!, "Payment intent")).toBe("pi_change");
    const planned = summarizeXeroOperation(
      {
        entityType: "PAYMENT",
        operationType: "CREATE",
        requestPayload: {
          ...queued,
          plan: { target: "GAP_INVOICE", invoiceId: "inv-abcdefghijklmno", amountCents: 8000, capturedCents: 8000, date: "2026-06-30" },
        },
        responsePayload: null,
      },
      CLUB_FORMAT_TEST,
    );
    expect(factValue(planned!, "Recorded against")).toBe("Supplementary invoice for the change");
    expect(factValue(planned!, "Amount")).toBe("$80.00");
    expect(factValue(planned!, "Payment date")).toBe("2026-06-30");
  });

  it("summarizes a queued group-settlement invoice void", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "UPDATE",
      requestPayload: {
        queueType: "GROUP_SETTLEMENT_INVOICE_VOID",
        settlementId: "settlement-abcdefghijklmno",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: void cancelled group-settlement invoice");
    expect(factValue(summary!, "Settlement")).toBe("settlement-a...");
  });

  it("summarizes a queued VOID of an abandoned group-settlement invoice (#3642)", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "UPDATE",
      requestPayload: {
        queueType: "GROUP_SETTLEMENT_INVOICE_VOID",
        settlementId: "settlement-abcdefghijklmno",
        xeroInvoiceId: "invoice-abcdefghijklmno",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: void abandoned group-settlement invoice");
    expect(factValue(summary!, "Xero invoice")).toBe("invoice-abcd...");
  });

  it("summarizes a queued refund credit note with a watermark", () => {
    const summary = summarizeXeroOperation({
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      requestPayload: {
        queueType: "REFUND_CREDIT_NOTE",
        refundAmountCents: 2500,
        watermarkCents: 7500,
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: create refund credit note");
    expect(factValue(summary!, "Refund amount")).toBe("$25.00");
    expect(factValue(summary!, "Covers refunds up to")).toBe("$75.00");
  });

  it.each([
    { purpose: "waive", title: "Queued: waive an organiser's extra invoice", label: "Waive the unpaid extra" },
    { purpose: "refund", title: "Queued: record an organiser bank-transfer refund", label: "Refund the organiser by bank transfer" },
  ])("summarizes an organiser extra adjustment: $purpose (#4299)", ({ purpose, title, label }) => {
    const summary = summarizeXeroOperation({
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      requestPayload: {
        queueType: "ORGANISER_EXTRA_ADJUSTMENT", purpose, bookingId: "booking_place", scopeId: "cancel",
        modificationId: "change_1", invoiceId: "extra_invoice", amountCents: 4000, cashAtPlanCents: 2000, refundPercentage: 50, handBackTaskId: "task_1",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe(title);
    expect(factValue(summary!, "Purpose")).toBe(label);
    expect(factValue(summary!, "Booking")).toBe("booking_plac...");
    expect(factValue(summary!, "Xero invoice")).toBe("extra_invoic...");
    expect(factValue(summary!, "Amount")).toBe("$40.00");
    expect(factValue(summary!, "Hand-back task")).toBe("task_1");
  });

  it("summarizes a queued credit-note allocation", () => {
    const summary = summarizeXeroOperation({
      entityType: "ALLOCATION",
      operationType: "ALLOCATE",
      requestPayload: {
        queueType: "CREDIT_NOTE_ALLOCATION",
        creditNoteId: "cn-1",
        invoiceId: "inv-1",
        amountCents: 12345,
        role: "REPAIR",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: allocate credit note to invoice");
    expect(factValue(summary!, "Amount")).toBe("$123.45");
    expect(factValue(summary!, "Role")).toBe("REPAIR");
  });

  it("summarizes a checkpointed applied-credit deallocation", () => {
    const summary = summarizeXeroOperation({
      entityType: "ALLOCATION",
      operationType: "UPDATE",
      requestPayload: {
        queueType: "APPLIED_CREDIT_DEALLOCATION",
        bookingId: "booking-abcdefghijklmno",
        checkpoint: {
          creditNoteId: "credit-note-abcdefghijklmno",
          currentCents: 4000,
          targetCents: 2500,
          phase: "PROVIDER_VERIFIED",
        },
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: reduce applied credit on Xero invoice");
    expect(factValue(summary!, "Current allocation")).toBe("$40.00");
    expect(factValue(summary!, "Target allocation")).toBe("$25.00");
    expect(factValue(summary!, "Recovery phase")).toBe("PROVIDER_VERIFIED");
  });

  it("summarizes a queued overpayment return (#5204)", () => {
    const summary = summarizeXeroOperation({
      entityType: "ALLOCATION",
      operationType: "DELETE",
      requestPayload: {
        queueType: "APPLIED_CREDIT_CASH_RETURN",
        bookingId: "booking-abcdefghijklmno",
        restorationCreditId: "credit-abcdefghijklmno",
        clearReturnedCents: false,
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: return overpayment credit from Xero invoice");
    expect(factValue(summary!, "Booking")).toBeTruthy();
  });

  it("summarizes a queued membership-cancellation contact", () => {
    const summary = summarizeXeroOperation({
      entityType: "CONTACT",
      operationType: "UPDATE",
      requestPayload: {
        queueType: "MEMBERSHIP_CANCELLATION_CONTACT",
        memberId: "member-1",
        requestId: "req-1",
        participantId: "participant-1",
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Queued: archive membership-cancellation contact");
    expect(factValue(summary!, "Member")).toBe("member-1");
  });
});

describe("summarizeXeroOperation — persisted Xero API shapes", () => {
  it("summarizes a created invoice from request + response (dollars → cents)", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "CREATE",
      requestPayload: {
        invoices: [
          {
            type: "ACCREC",
            contact: { contactID: "contact-abcdefghijklmnop" },
            reference: "Booking abcdef12",
            status: "AUTHORISED",
            lineItems: [
              { description: "Adult - 2 nights", quantity: 2, unitAmount: 25 },
              { description: "Child - 2 nights", quantity: 2, unitAmount: 10 },
            ],
          },
        ],
      },
      responsePayload: {
        invoice: {
          invoices: [
            {
              invoiceID: "xero-inv-1",
              invoiceNumber: "INV-0042",
              total: 70,
              amountDue: 0,
              status: "PAID",
            },
          ],
        },
      },
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Create invoice in Xero");
    expect(factValue(summary!, "Reference")).toBe("Booking abcdef12");
    expect(factValue(summary!, "Invoice number")).toBe("INV-0042");
    expect(factValue(summary!, "Contact")).toBe("contact-abcd...");
    expect(factValue(summary!, "Line items")).toBe("2");
    expect(factValue(summary!, "Lines")).toBe("Adult - 2 nights; Child - 2 nights");
    expect(factValue(summary!, "Total")).toBe("$70.00");
    expect(factValue(summary!, "Amount due")).toBe("$0.00");
    expect(factValue(summary!, "Status")).toBe("PAID");
  });

  it("titles an updated invoice differently", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "UPDATE",
      requestPayload: { invoices: [{ reference: "Booking abcdef12", lineItems: [] }], bookingId: "b1", invoiceId: "i1" },
      responsePayload: { invoice: { invoices: [{ invoiceNumber: "INV-0042", total: 90 }] } },
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Update invoice in Xero");
    expect(factValue(summary!, "Total")).toBe("$90.00");
  });

  it("summarizes a created credit note with its allocation", () => {
    const summary = summarizeXeroOperation({
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      requestPayload: {
        creditNotes: [{ reference: "Refund booking", lineItems: [{ description: "Refund" }] }],
        allocation: { invoiceId: "inv-99", amount: 30 },
      },
      responsePayload: {
        creditNote: {
          creditNotes: [
            { creditNoteID: "cn-1", creditNoteNumber: "CN-0007", total: 30, status: "PAID" },
          ],
        },
      },
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Create credit note in Xero");
    expect(factValue(summary!, "Credit note number")).toBe("CN-0007");
    expect(factValue(summary!, "Total")).toBe("$30.00");
    expect(factValue(summary!, "Allocated")).toBe("$30.00");
    expect(factValue(summary!, "Allocated to invoice")).toBe("inv-99");
  });

  it("recognizes a reused existing credit note", () => {
    const summary = summarizeXeroOperation({
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      requestPayload: { creditNotes: [{ reference: "x" }] },
      responsePayload: { existingCreditNoteId: "cn-exist-1" },
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Reused existing credit note");
    expect(factValue(summary!, "Credit note")).toBe("cn-exist-1");
  });

  it("summarizes a persisted allocation (no queueType)", () => {
    const summary = summarizeXeroOperation({
      entityType: "ALLOCATION",
      operationType: "ALLOCATE",
      requestPayload: { creditNoteId: "cn-1", invoiceId: "inv-1", amountCents: 5000 },
      responsePayload: { allocations: [{ amount: 50 }] },
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Allocate credit note to invoice");
    expect(factValue(summary!, "Amount")).toBe("$50.00");
    expect(factValue(summary!, "Credit note")).toBe("cn-1");
  });

  it("summarizes a managed contact-group sync", () => {
    const summary = summarizeXeroOperation({
      entityType: "CONTACT_GROUP",
      operationType: "SYNC_MANAGED_MEMBERSHIP",
      requestPayload: {
        memberId: "m1",
        // No `memberName`: the writer stopped storing a composed person name
        // in the payload (INV-PRIV-011, #2683), and the panel labels the row
        // with the member id it already stores.
        ageTier: "ADULT",
        xeroContactId: "xc1",
        defaultGroup: { id: "g1", name: "Adult Members" },
        acceptedGroups: [{ id: "g1", name: "Adult Members" }],
        currentManagedGroups: [{ id: "g0", name: "Youth Members" }],
      },
      responsePayload: {
        addedGroupIds: ["g1"],
        removedGroupIds: ["g0"],
        resultingGroups: [{ id: "g1", name: "Adult Members" }],
      },
    }, CLUB_FORMAT_TEST);
    expect(summary?.title).toBe("Sync managed Xero contact groups");
    expect(factValue(summary!, "Member")).toBe("m1");
    expect(factValue(summary!, "Age tier")).toBe("ADULT");
    expect(factValue(summary!, "Default group")).toBe("Adult Members");
    expect(factValue(summary!, "Groups added")).toBe("1");
    expect(factValue(summary!, "Groups removed")).toBe("1");
    expect(factValue(summary!, "Resulting groups")).toBe("Adult Members");
  });

  it("names the subscription-category group when the sync carried one (#5476)", () => {
    const summary = summarizeXeroOperation({
      entityType: "CONTACT_GROUP",
      operationType: "SYNC_MANAGED_MEMBERSHIP",
      requestPayload: {
        memberId: "m1",
        ageTier: "ADULT",
        managedGroup: null,
        categoryGroup: { id: "g2", name: "Couples" },
        plannedCategoryAddGroupId: "g2",
      },
      responsePayload: { addedGroupIds: ["g2"], removedGroupIds: [], resultingGroups: [{ id: "g2", name: "Couples" }] },
    }, CLUB_FORMAT_TEST);
    expect(factValue(summary!, "Category group")).toBe("Couples");
  });
});

describe("summarizeXeroOperation — redaction and fallback", () => {
  it("returns null for unmapped shapes so the panel shows raw JSON", () => {
    expect(
      summarizeXeroOperation({
        entityType: "PAYMENT",
        operationType: "CREATE",
        requestPayload: { some: "thing" },
        responsePayload: null,
      }, CLUB_FORMAT_TEST)
    ).toBeNull();

    expect(
      summarizeXeroOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        requestPayload: { unexpected: true },
        responsePayload: null,
      }, CLUB_FORMAT_TEST)
    ).toBeNull();
  });

  it("builds facts from redacted data — never echoes a value redaction would mask", () => {
    const summary = summarizeXeroOperation({
      entityType: "INVOICE",
      operationType: "CREATE",
      requestPayload: {
        invoices: [
          {
            reference: "Booking abcdef12",
            contact: { contactID: "c1", emailAddress: "secret@example.com" },
            lineItems: [{ description: "contact guest@example.com about this" }],
          },
        ],
      },
      responsePayload: null,
    }, CLUB_FORMAT_TEST);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("secret@example.com");
    expect(serialized).not.toContain("guest@example.com");
    // The redacted line description surfaces as the redaction sentinel.
    expect(factValue(summary!, "Lines")).toBe("[REDACTED]");
  });
});
