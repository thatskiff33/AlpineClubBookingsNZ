import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  xeroSyncOperation: { findFirst: vi.fn(), create: vi.fn() },
  payment: { findUnique: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroSyncOperation: mocks.xeroSyncOperation, payment: mocks.payment } }));
vi.mock("@/lib/club-format-settings", async () => {
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  return { getClubFormat: vi.fn(async () => CLUB_FORMAT_TEST) };
});

import type { Prisma } from "@prisma/client";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { getClubFormat } from "@/lib/club-format-settings";
import {
  primaryInvoiceReviewCorrelationKey,
  primaryInvoiceReviewMessage,
  raisePrimaryInvoiceReviewTask,
} from "@/lib/xero-primary-invoice-review-task";

/**
 * #3980: a gap the primary invoice's check cannot bill automatically becomes a
 * Xero Operations task - a FAILED, non-replayable operation the treasurer
 * resolves in Xero - raised once per invoice and direction.
 */
describe("the primary invoice's Xero Operations task (#3980)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.xeroSyncOperation.findFirst.mockResolvedValue(null);
    mocks.xeroSyncOperation.create.mockResolvedValue({ id: "op_review" });
  });

  it("is a failed, non-replayable operation on the booking, with its own types and key", async () => {
    await expect(
      raisePrimaryInvoiceReviewTask({
        kind: "OVERBILLED",
        bookingId: "booking_12345678",
        xeroInvoiceId: "inv_1",
        gapCents: -5_000,
        figures: { worthCentsAtLink: 25_000 },
        createdByMemberId: "member_1",
      }),
    ).resolves.toEqual({ operationId: "op_review", alreadyRaised: false });
    expect(mocks.xeroSyncOperation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        direction: "OUTBOUND",
        entityType: "REVIEW",
        operationType: "PRIMARY_INVOICE_WORTH_GAP",
        localModel: "Booking",
        localId: "booking_12345678",
        status: "FAILED",
        replayable: false,
        correlationKey: "primary-invoice-review:overbilled:booking_12345678:inv_1",
        lastErrorCode: "PRIMARY_INVOICE_OVERBILLED",
        lastErrorMessage: expect.stringContaining("bills $50.00 more than the booking is worth"),
        createdByMemberId: "member_1",
      }),
      select: { id: true },
    });
    // Never an idempotency key, so it is never counted as an attempt of the create.
    expect(mocks.xeroSyncOperation.create.mock.calls[0][0].data).not.toHaveProperty("idempotencyKey");
  });

  it("is raised once: a re-run finds the first and writes nothing", async () => {
    mocks.xeroSyncOperation.findFirst.mockResolvedValue({ id: "op_first" });
    await expect(
      raisePrimaryInvoiceReviewTask({
        kind: "UNDERBILLED",
        bookingId: "booking_1",
        xeroInvoiceId: "inv_1",
        gapCents: 8_000,
        figures: {},
      }),
    ).resolves.toEqual({ operationId: "op_first", alreadyRaised: true });
    expect(mocks.xeroSyncOperation.findFirst).toHaveBeenCalledWith({
      where: {
        correlationKey: "primary-invoice-review:underbilled:booking_1:inv_1",
        entityType: "REVIEW",
        operationType: "PRIMARY_INVOICE_WORTH_GAP",
      },
      select: { id: true },
    });
    expect(mocks.xeroSyncOperation.create).not.toHaveBeenCalled();
  });

  it("tells the treasurer what to do in each direction, in plain figures", () => {
    expect(primaryInvoiceReviewCorrelationKey({ bookingId: "b", xeroInvoiceId: "i", kind: "UNDERBILLED" })).toBe(
      "primary-invoice-review:underbilled:b:i",
    );
    expect(primaryInvoiceReviewMessage({ kind: "OVERBILLED", bookingId: "abcdefgh-1", gapCents: -5_000 }, CLUB_FORMAT_TEST)).toBe(
      "The primary Xero invoice for Booking abcdefgh bills $50.00 more than the booking is worth: the booking was changed while the invoice was being raised. Check the invoice and raise a credit note for $50.00 in Xero if one is due, then choose Resolve (fixed in Xero).",
    );
    // Review M5: how the reduction behind an overcharge settled, so its refund is accounted for too.
    expect(
      primaryInvoiceReviewMessage(
        {
          kind: "OVERBILLED",
          bookingId: "abcdefgh-1",
          gapCents: -5_000,
          settledBy: { refundAmountCents: 3_000, accountCreditAmountCents: 0, appliedCreditGivenBackCents: 0, unpaidAskOffsetCents: 2_000 },
        },
        CLUB_FORMAT_TEST,
      ),
    ).toContain("The change was settled by a refund of $30.00 paid out, $20.00 taken off an unpaid payment request; account for that too.");
    expect(primaryInvoiceReviewMessage({ kind: "UNDERBILLED", bookingId: "abcdefgh-1", gapCents: 8_000 }, CLUB_FORMAT_TEST)).toContain(
      "bills $80.00 less than the booking is worth",
    );
    // #4324 (`INV-PAY-144`): the change that would carry it is billed by a kept late capture's own invoice.
    expect(
      primaryInvoiceReviewMessage({ kind: "UNDERBILLED", bookingId: "abcdefgh-1", gapCents: 8_000, keptInvoiceBillsChange: true }, CLUB_FORMAT_TEST),
    ).toBe(
      "The primary Xero invoice for Booking abcdefgh bills $80.00 less than the booking is worth: the booking was changed while the invoice was being raised, and the change that would carry the difference is already billed by the Xero invoice for a late card payment the club kept. Check both invoices and bill in Xero whatever part of $80.00 that invoice does not already bill, then choose Resolve (fixed in Xero).",
    );
  });

  describe("an invoice an officer named (ALP-1198)", () => {
    const CANCELLED = { kind: "OVERBILLED", bookingId: "abcdefgh-1", xeroInvoiceId: "inv_1", gapCents: -20_000, figures: {}, cancelledBeforeFound: true } as const;
    const wordsFor = async (payment: object | null) => {
      mocks.payment.findUnique.mockResolvedValue(payment);
      await raisePrimaryInvoiceReviewTask({ ...CANCELLED, cardPaymentWrite: "failed" });
      return mocks.xeroSyncOperation.create.mock.calls.at(-1)![0].data.lastErrorMessage as string;
    };

    it("says to keep the invoice where the club kept some of the card payment", async () => {
      // MUTATION: the kept money left out, so the task says only to void or credit what is not due.
      expect(await wordsFor({ source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 10_000 })).toBe(
        "Xero never answered for the primary invoice of Booking abcdefgh, and an officer has since found it there for $200.00. The booking was cancelled before the app knew of that invoice, so nothing has cleared it. The app's records show the club kept $100.00 of the card payment, and that money belongs on this invoice, so do not void the invoice. Check that Xero shows the card payment on it; if not, press Retry on this invoice's own operation first. Then credit only what is above $100.00 and the member does not owe (keep less if a refund is still on its way), and choose Resolve (fixed in Xero).",
      );
    });

    it.each([
      ["refunded in full", { source: "STRIPE", status: "REFUNDED", amountCents: 20_000, refundedAmountCents: 20_000 }],
      ["not captured", { source: "STRIPE", status: "PENDING", amountCents: 20_000, refundedAmountCents: 0 }],
      ["not by card", { source: "INTERNET_BANKING", status: "SUCCEEDED", amountCents: 20_000, refundedAmountCents: 0 }],
      ["not there", null],
    ])("says to void or credit what is not due where the payment is %s", async (_, payment) => {
      expect(await wordsFor(payment)).toMatch(/for \$200\.00\..*void or credit what is not/);
    });

    it.each([
      ["failed", "Check that the rest is there; if not, press Retry on this invoice's own operation. ", "; if not, press Retry on this invoice's own operation first. "],
      [undefined, "recorded no additional card payment. ", "; if not, put the payments right in Xero by hand first. "],
      ["recorded", "recorded only the rest. ", "shows the card payment on it. "],
    ] as const)("says what to do about the card payment where its write was %s", (cardPaymentWrite, cashStep, keptStep) => {
      expect(primaryInvoiceReviewMessage({ kind: "UNMATCHED_CASH", bookingId: "abcdefgh-1", gapCents: 4_000, cardPaymentWrite }, CLUB_FORMAT_TEST)).toContain(cashStep);
      const kept = primaryInvoiceReviewMessage({ kind: "OVERBILLED", bookingId: "abcdefgh-1", gapCents: -20_000, cancelledBeforeFound: true, keptCardCents: 10_000, cardPaymentWrite }, CLUB_FORMAT_TEST);
      expect(kept).toContain(keptStep);
      // Retry sends a card payment only where the app's own did not go through.
      expect(kept.includes("Retry")).toBe(cardPaymentWrite === "failed");
    });

    it("names the money on it that is not the card payment, as something to check", () => {
      expect(primaryInvoiceReviewMessage({ kind: "UNMATCHED_CASH", bookingId: "abcdefgh-1", gapCents: 4_000, cardPaymentWrite: "recorded" }, CLUB_FORMAT_TEST)).toBe(
        "Please check a payment on the primary Xero invoice of Booking abcdefgh. When the app linked the invoice it already held $40.00 that the app could not match to the booking's card payment by its reference. The app counted that $40.00 as part of the card payment and recorded only the rest. The $40.00 may be the same card payment typed in by hand, and then nothing is wrong. If it is separate money, such as a bank transfer, the member paid that $40.00 on top of the card payment: put the payments right in Xero, and refund the $40.00 or keep it as the member's credit if it is not owed. Then choose Resolve (fixed in Xero).",
      );
    });

    it("does not say money was counted as a card payment the club no longer holds", () => {
      // MUTATION: the ordinary words, which say the rest of the card payment was recorded.
      expect(primaryInvoiceReviewMessage({ kind: "UNMATCHED_CASH", bookingId: "abcdefgh-1", gapCents: 4_000, notCountedAsCardMoney: true }, CLUB_FORMAT_TEST)).toBe(
        "Please check a payment on the primary Xero invoice of Booking abcdefgh. When the app linked the invoice it already held $40.00 that the app could not match to the booking's card payment by its reference. The app's records show the club holds no card payment for this booking now, so it recorded none on the invoice. If that $40.00 is a card payment typed in by hand and refunded since, make sure Xero shows the refund. If it is separate money, such as a bank transfer, the club still holds it: put the payments right in Xero, and refund the $40.00 or keep it as the member's credit if it is not owed. Then choose Resolve (fixed in Xero).",
      );
    });

    it("is written with its caller's transaction, in the club format that caller read", async () => {
      // MUTATION: written on the shared client, so it outlives a link that is undone.
      const tx = { xeroSyncOperation: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ id: "op_in_tx" })) }, payment: { findUnique: vi.fn(async () => null) } };
      await expect(raisePrimaryInvoiceReviewTask(CANCELLED, { tx: tx as unknown as Prisma.TransactionClient, format: CLUB_FORMAT_TEST })).resolves.toEqual({ operationId: "op_in_tx", alreadyRaised: false });
      expect(tx.payment.findUnique).toHaveBeenCalledTimes(1);
      for (const shared of [mocks.xeroSyncOperation.findFirst, mocks.xeroSyncOperation.create, mocks.payment.findUnique, vi.mocked(getClubFormat)]) expect(shared).not.toHaveBeenCalled();
    });
  });

  it("MUTATION ALP-1125: where another invoice for one of the changes is out, asks for only what that one does not bill", () => {
    const text = primaryInvoiceReviewMessage(
      { kind: "UNDERBILLED", bookingId: "abcdefgh-1", gapCents: 8_000, anotherInvoiceForChange: true },
      CLUB_FORMAT_TEST,
    );
    expect(text).toBe(
      "The primary Xero invoice for Booking abcdefgh bills $80.00 less than the booking is worth: the booking was changed while the invoice was being raised, and another Xero invoice for one of those changes is on its way, was already sent, may be in Xero from an attempt Xero never answered, or was marked by an officer resolved or non-replayable because that part is theirs to bill. Look in Xero first for what was billed by hand. If one is on its way, wait for it to finish. Before you raise anything by hand, press Mark non-replayable on every failed operation for those booking changes in Xero Operations, so that none of them can be sent again beside yours. Leave a PARTIAL one: its invoice is already in Xero. An amount settled after that on one of them is billed on an invoice of its own or left to an officer in the booking's history, never added to the part you marked. Check Xero for what the app sent. Then check Xero for that invoice and bill by hand only whatever part of $80.00 it does not cover. Once that is billed, mark every failed operation for those changes resolved, then choose Resolve (fixed in Xero).",
    );
    expect(text).not.toContain("no change could carry the difference");
  });
});
