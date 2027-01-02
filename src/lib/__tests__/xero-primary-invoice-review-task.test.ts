import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  booking: { count: vi.fn() },
  xeroSyncOperation: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
  payment: { findUnique: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { booking: mocks.booking, xeroSyncOperation: mocks.xeroSyncOperation, payment: mocks.payment } }));
vi.mock("@/lib/club-format-settings", async () => {
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  return { getClubFormat: vi.fn(async () => CLUB_FORMAT_TEST) };
});

import type { Prisma } from "@prisma/client";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { getClubFormat } from "@/lib/club-format-settings";
import { requireCalendarDate } from "@/lib/club-time";
import { prisma } from "@/lib/prisma";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { PRIMARY_INVOICE_REVIEW_CODES } from "@/lib/xero-operation-error-codes";
import { APP_SENDS_INVOICE_REASON_PREFIX, isClosedByAppSendingInvoice, resolutionLabel } from "@/lib/xero-operation-resolution";
import {
  appMayStillBillShortfall,
  closeShortfallTasksForInvoice,
  PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
  primaryInvoiceReviewCorrelationKey,
  primaryInvoiceReviewMessage,
  raisePrimaryInvoiceReviewTask,
  resolvedByAPerson,
} from "@/lib/xero-primary-invoice-review-task";
import { withCard } from "@/lib/xero-supplementary-invoice-refusals";

/**
 * #3980: a gap the primary invoice's check cannot bill automatically becomes a
 * Xero Operations task - a FAILED, non-replayable operation the treasurer
 * resolves in Xero - raised once per invoice and direction.
 */
describe("the primary invoice's Xero Operations task (#3980)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.xeroSyncOperation.findMany.mockResolvedValue([]);
    mocks.xeroSyncOperation.updateMany.mockResolvedValue({ count: 1 });
    mocks.xeroSyncOperation.create.mockResolvedValue({ id: "op_review" });
  });

  describe("whether the app may still bill the shortfall (ALP-1257)", () => {
    const task = { localId: "booking_1", lastErrorCode: PRIMARY_INVOICE_REVIEW_CODES.UNDERBILLED, requestPayload: { measuredOn: "worth" }, manuallyResolvedAt: null, manuallyResolvedById: null, manuallyResolvedReason: null };
    const asks = (over: object | null, billable = 1) => {
      mocks.xeroSyncOperation.findUnique.mockResolvedValue(over && { ...task, ...over });
      mocks.booking.count.mockResolvedValue(billable);
      return appMayStillBillShortfall("op_review");
    };

    it("may while its task is open, or is closed by the app for the invoice it queued", async () => {
      await expect(asks({})).resolves.toBe(true);
      await expect(asks({ manuallyResolvedAt: new Date(), manuallyResolvedReason: `${APP_SENDS_INVOICE_REASON_PREFIX}, as Xero operation op_gap.` })).resolves.toBe(true);
      expect(mocks.booking.count).toHaveBeenLastCalledWith({ where: { id: "booking_1", status: { not: "CANCELLED" }, deletedAt: null } });
    });

    it.each([
      ["a person resolved its task", { manuallyResolvedAt: new Date(), manuallyResolvedById: "member_1", manuallyResolvedReason: "Billed by hand" }],
      ["no change can carry it", { requestPayload: { noChangeCarriesShortfall: true } }],
      ["it was measured on the worth of the day", { requestPayload: { measuredOn: "worth-now" } }],
      ["the task is an overcharge's", { lastErrorCode: PRIMARY_INVOICE_REVIEW_CODES.OVERBILLED }],
      ["the task is gone", null],
    ])("MUTATION: never where %s", async (_which, over) => {
      await expect(asks(over)).resolves.toBe(false);
    });

    it("MUTATION: never on a cancelled or deleted booking", async () => {
      await expect(asks({}, 0)).resolves.toBe(false);
    });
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

  /** A task as the panel holds it: open, unless `over` closes it. */
  const held = (over: Record<string, unknown> = {}) => ({ id: "op_first", manuallyResolvedAt: null, manuallyResolvedById: null, manuallyResolvedReason: null, lastErrorMessage: "earlier words", responsePayload: null, ...over });
  const AT = new Date("2026-06-30T00:00:00.000Z");
  const BY_A_PERSON = { manuallyResolvedAt: AT, manuallyResolvedById: "officer_1", manuallyResolvedReason: "Billed by hand" };
  const BY_THE_APP = { manuallyResolvedAt: AT, manuallyResolvedReason: `${APP_SENDS_INVOICE_REASON_PREFIX}, as Xero operation op_sent. Do not bill it by hand.`, responsePayload: { queueOperationId: "op_sent" } };
  const NOT_A_PERSONS = { OR: [{ manuallyResolvedAt: null }, { manuallyResolvedById: null, manuallyResolvedReason: { startsWith: APP_SENDS_INVOICE_REASON_PREFIX } }] };
  const raise = (gapCents = 8_000) => raisePrimaryInvoiceReviewTask({ kind: "UNDERBILLED", bookingId: "booking_1", xeroInvoiceId: "inv_1", gapCents, figures: {} });

  it("an open task already saying it is found, and nothing is written", async () => {
    mocks.xeroSyncOperation.findMany.mockResolvedValue([held({ lastErrorMessage: redactSensitiveText(primaryInvoiceReviewMessage({ kind: "UNDERBILLED", bookingId: "booking_1", gapCents: 8_000 }, CLUB_FORMAT_TEST)) })]);
    await expect(raise()).resolves.toEqual({ operationId: "op_first", alreadyRaised: true });
    expect(mocks.xeroSyncOperation.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { correlationKey: "primary-invoice-review:underbilled:booking_1:inv_1", entityType: "REVIEW", operationType: "PRIMARY_INVOICE_WORTH_GAP" },
    }));
    expect(mocks.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    expect(mocks.xeroSyncOperation.create).not.toHaveBeenCalled();
  });

  it.each([
    ["an overcharge, first told of a price drop", "OVERBILLED", { gapCents: -5_000, cancelledBeforeFound: true }],
    ["cash on a named invoice", "UNMATCHED_CASH", { gapCents: 4_000 }],
    ["a payment a Retry closed on by its amount (ALP-1312)", "UNPROVEN_CARD_PAYMENT", { gapCents: 4_000 }],
  ] as const)("MUTATION ALP-1257: %s: an earlier task is answered as it stands, open or resolved, and never sent for by the app", async (_case, kind, over) => {
    for (const earlier of [held(), held(BY_A_PERSON)]) {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([earlier]);
      await expect(raisePrimaryInvoiceReviewTask({ kind, bookingId: "booking_1", xeroInvoiceId: "inv_1", figures: {}, ...over })).resolves.toEqual({ operationId: "op_first", alreadyRaised: true });
    }
    expect(mocks.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    expect(mocks.xeroSyncOperation.create).not.toHaveBeenCalled();
    for (const notCountedAsCardMoney of [false, true]) {
      expect(primaryInvoiceReviewMessage({ kind, bookingId: "booking_1", notCountedAsCardMoney, cardAlreadyTaken: true, ...over }, CLUB_FORMAT_TEST)).not.toMatch(/the app sends|The app cannot send|FIRST|do not ask them to pay/);
    }
  });

  describe("who bills the shortfall (ALP-1257, owner decision 29 Dec 2026)", () => {
    const close = () => closeShortfallTasksForInvoice(prisma, { bookingId: "booking_1", xeroInvoiceId: "inv_1", gapCents: 8_000, queueOperationId: "op_sent" }, CLUB_FORMAT_TEST);

    it("an open task whose words have changed is brought up to date, never raised twice", async () => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held()]);
      await expect(raise(12_000)).resolves.toEqual({ operationId: "op_first", alreadyRaised: true });
      expect(mocks.xeroSyncOperation.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: { in: ["op_first"] }, status: "FAILED", ...NOT_A_PERSONS },
        data: expect.objectContaining({ lastErrorMessage: expect.stringContaining("bills $120.00 less") }),
      });
      expect(mocks.xeroSyncOperation.updateMany.mock.calls[0][0].data).not.toHaveProperty("manuallyResolvedAt");
      expect(mocks.xeroSyncOperation.create).not.toHaveBeenCalled();
    });

    it("MUTATION: one a person resolved is never opened again", async () => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held(), held({ id: "op_second", ...BY_A_PERSON })]);
      await expect(raise()).resolves.toEqual({ operationId: "op_second", alreadyRaised: true });
      expect(mocks.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
      expect(mocks.xeroSyncOperation.create).not.toHaveBeenCalled();
    });

    it("MUTATION: one the app closed is opened again, so the treasurer is told", async () => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held(BY_THE_APP)]);
      await expect(raise()).resolves.toEqual({ operationId: "op_first", alreadyRaised: false });
      expect(mocks.xeroSyncOperation.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: { in: ["op_first"] }, status: "FAILED", ...NOT_A_PERSONS },
        data: expect.objectContaining({ manuallyResolvedAt: null, manuallyResolvedReason: null, lastErrorMessage: expect.stringContaining("FIRST and bill it after that") }),
      });
    });

    it("MUTATION: where two runs each raised a task, both are brought up to date and both opened again", async () => {
      const said = redactSensitiveText(primaryInvoiceReviewMessage({ kind: "UNDERBILLED", bookingId: "booking_1", gapCents: 8_000 }, CLUB_FORMAT_TEST));
      const both = { where: { id: { in: ["op_first", "op_second"] }, status: "FAILED", ...NOT_A_PERSONS }, data: expect.objectContaining({ lastErrorMessage: said }) };
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held({ lastErrorMessage: said }), held({ id: "op_second" })]);
      await expect(raise()).resolves.toEqual({ operationId: "op_first", alreadyRaised: true });
      expect(mocks.xeroSyncOperation.updateMany).toHaveBeenLastCalledWith(both);
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held({ lastErrorMessage: said }), held({ id: "op_second", ...BY_THE_APP, lastErrorMessage: said })]);
      await expect(raise()).resolves.toEqual({ operationId: "op_first", alreadyRaised: true });
      expect(mocks.xeroSyncOperation.updateMany).toHaveBeenLastCalledWith({ ...both, data: expect.objectContaining({ manuallyResolvedAt: null }) });
      expect(mocks.xeroSyncOperation.updateMany).toHaveBeenCalledTimes(2);
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held({ lastErrorMessage: said }), held({ id: "op_second", lastErrorMessage: said })]);
      await raise();
      expect(mocks.xeroSyncOperation.updateMany).toHaveBeenCalledTimes(2);
    });

    it("MUTATION: closing says the app sends it, names the operation, and leaves no person's name on it", async () => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held()]);
      await expect(close()).resolves.toEqual({ resolvedTaskId: null });
      const [{ where, data }] = mocks.xeroSyncOperation.updateMany.mock.calls[0];
      expect(where).toEqual({ id: { in: ["op_first"] }, status: "FAILED", ...NOT_A_PERSONS });
      expect(data).toMatchObject({ manuallyResolvedAt: expect.any(Date), manuallyResolvedById: null, responsePayload: { queueOperationId: "op_sent" } });
      expect(data.manuallyResolvedReason).toBe("The app sends this invoice itself, as Xero operation op_sent. Do not bill it by hand.");
      expect(data.lastErrorMessage).toBe(
        "The primary Xero invoice for Booking booking_ bills $80.00 less than the booking is worth, and the app sends the invoice for that shortfall itself, as Xero operation op_sent. Do not bill it by hand. If that operation fails, retry it in Xero Operations. If it can no longer be sent, this task opens again and says what to do, unless the booking has been cancelled.",
      );
      expect(isClosedByAppSendingInvoice({ manuallyResolvedById: null, manuallyResolvedReason: data.manuallyResolvedReason })).toBe(true);
      expect(resolutionLabel(data.manuallyResolvedReason)).toBe("Closed by the app, not by a person");
      expect(resolutionLabel("Billed by hand")).toBe("Resolved in Xero");
    });

    it("no task was ever raised, or it already names this invoice: nothing is written", async () => {
      await expect(close()).resolves.toEqual({ resolvedTaskId: null });
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held(BY_THE_APP)]);
      await expect(close()).resolves.toEqual({ resolvedTaskId: null });
      expect(mocks.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    });

    it("MUTATION: a task a person resolved, seen or found by the lost claim, is answered so the caller queues nothing", async () => {
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held(BY_A_PERSON)]);
      await expect(close()).resolves.toEqual({ resolvedTaskId: "op_first" });
      expect(mocks.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
      mocks.xeroSyncOperation.findMany.mockResolvedValue([held()]);
      mocks.xeroSyncOperation.updateMany.mockResolvedValue({ count: 0 });
      await expect(close()).resolves.toEqual({ resolvedTaskId: "op_first" });
    });

    it("a person's Resolve stays theirs once their member record is gone, and whatever words they typed", () => {
      expect(resolvedByAPerson({ ...held(BY_A_PERSON), manuallyResolvedById: null })).toBe(true);
      expect(resolvedByAPerson({ ...held(BY_THE_APP), manuallyResolvedById: "officer_1" })).toBe(true);
      expect(resolvedByAPerson(held(BY_THE_APP))).toBe(false);
      expect(resolvedByAPerson(held())).toBe(false);
    });
  });

  describe("a cancelled booking's invoice (ALP-1294, `INV-PAY-194`): 200 dollars are still due on it", () => {
    const say = (over: Record<string, unknown> = {}) => primaryInvoiceReviewMessage({ kind: "OVERBILLED", bookingId: "abcdefgh-1", gapCents: -20_000, cancelledWhileRaised: true, ...over }, CLUB_FORMAT_TEST);
    it("the club kept nothing: void it, or credit what is due", () => {
      expect(say()).toMatch(/cancelled before the app had finished raising its primary Xero invoice.*\$200\.00 still due.*Void the invoice if nothing is paid on it; otherwise credit the \$200\.00\. Then choose Resolve/);
    });
    it.each([
      { name: "half the credit", over: { keptCreditCents: 10_000 }, says: "The club kept $100.00 of the account credit that paid for it, and that money belongs on this invoice, so do not void it. In Xero, allocate $100.00 to this invoice from the member's own credit notes, more than one if needed; raise a new one only for what they do not hold. Then credit the other $100.00, which the member does not owe. Then choose Resolve (fixed in Xero)." },
      { name: "all the credit", over: { keptCreditCents: 20_000 }, says: "allocate $200.00 to this invoice from the member's own credit notes, more than one if needed; raise a new one only for what they do not hold. Then choose Resolve (fixed in Xero)." },
      { name: "more credit than is due", over: { gapCents: -5_000, keptCreditCents: 20_000 }, says: "The club kept $200.00 of the account credit that paid for it, and that money belongs on this invoice, so do not void it. In Xero, allocate $50.00 to this invoice" },
      { name: "card money", over: { keptCardCents: 5_000, cardPaymentWrite: "recorded" }, says: "The club kept $50.00 of the card payment, and that money belongs on this invoice, so do not void it. Credit the $200.00 in Xero. Then choose Resolve (fixed in Xero)." },
      { name: "card money not yet confirmed there", over: { keptCardCents: 5_000, cardPaymentWrite: "failed" }, says: "do not void it. Its card payment is not confirmed yet: press Retry on this invoice's own operation first. Credit the $200.00 in Xero." },
      { name: "some of each", over: { keptCardCents: 5_000, keptCreditCents: 10_000 }, says: "The club kept $50.00 of the card payment and $100.00 of the account credit that paid for it" },
    ])("MUTATION: the club kept $name: never void it, and what to do with each part", ({ over, says }) => {
      expect(say(over)).toContain(says);
      expect(say(over)).not.toContain("Void the invoice");
    });
    it("a refund note the app refused, and card money the invoice was too small for, each say what to look for", () => {
      expect(say({ kind: "REFUND_NOTE_REFUSED", gapCents: 15_000 })).toMatch(/\$150\.00 of which was refunded.*did not queue that refund's credit note.*Check in Xero/);
      expect(say({ kind: "CARD_MONEY_LEFT_OFF", gapCents: 5_000 })).toMatch(/too small to hold all of its card money: \$50\.00 is not on it.*Compare the card payments/);
    });
    it.each([
      { name: "none by card, for a bank transfer's", payment: { source: "INTERNET_BANKING", status: "SUCCEEDED", amountCents: 20_000, refundedAmountCents: 0 }, says: "Void the invoice" },
      { name: "the 50 not refunded", payment: { source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 15_000 }, says: "kept $50.00 of the card payment" },
      { name: "none, with no payment", payment: null, says: "Void the invoice" },
    ])("the raised task reads what card money is held now: $name", async ({ payment, says }) => {
      mocks.payment.findUnique.mockResolvedValue(payment);
      await raisePrimaryInvoiceReviewTask({ kind: "OVERBILLED", bookingId: "booking_1", xeroInvoiceId: "inv_1", gapCents: -15_000, figures: {}, cancelledWhileRaised: true });
      expect(mocks.xeroSyncOperation.create.mock.calls[0][0].data.lastErrorMessage).toContain(says);
    });
  });

  it("MUTATION ALP-1257: only a task the app may yet send for says to leave it, and each says to resolve before billing", () => {
    const say = (over: Record<string, unknown>) => primaryInvoiceReviewMessage({ kind: "UNDERBILLED", bookingId: "abcdefgh-1", gapCents: 8_000, ...over }, CLUB_FORMAT_TEST);
    const first = "choose Resolve (fixed in Xero) FIRST and bill it after that";
    expect(say({})).toContain("The app cannot send an invoice for this shortfall, so do not wait for one.");
    expect(say({})).not.toContain("While this task is open");
    for (const over of [{ anotherInvoiceForChange: true }, { keptInvoiceBillsChange: true }]) {
      expect(say(over)).toMatch(/While this task is open, the app sends .* but only if .* withdrawn before it reaches Xero, or finishes with no invoice there.* Voiding an invoice in Xero does not count\./);
      expect(say(over)).toContain("or if the booking is cancelled, it sends nothing, so do not wait for it.");
      expect(say(over)).not.toContain("The app cannot send");
    }
    for (const over of [{}, { anotherInvoiceForChange: true }, { keptInvoiceBillsChange: true }]) expect(say(over)).toContain(first);
  });

  it("MUTATION ALP-1312: names the date of the payment a Retry closed on, so two of one amount are told apart, and the redactor leaves it", () => {
    const task = { kind: "UNPROVEN_CARD_PAYMENT" as const, bookingId: "abcdefgh-1", gapCents: 10_000 };
    const dated = primaryInvoiceReviewMessage({ ...task, xeroPaymentDate: requireCalendarDate("2026-06-29") }, CLUB_FORMAT_TEST);
    expect(dated).toContain("already held a payment of $100.00 dated 29 Jun 2026, and the app cannot prove");
    expect(redactSensitiveText(dated)).toBe(dated);
    expect(primaryInvoiceReviewMessage(task, CLUB_FORMAT_TEST)).toContain("already held a payment of $100.00, and the app cannot prove");
  });

  it.each([
    ["nothing else is out", {}],
    ["another invoice is out", { anotherInvoiceForChange: true }],
    ["a kept late card payment's invoice bills the change", { keptInvoiceBillsChange: true }],
  ])("MUTATION ALP-1257: where a card payment already holds the shortfall and %s, says not to ask the member again", (_case, over) => {
    const task = { kind: "UNDERBILLED" as const, bookingId: "abcdefgh-1", gapCents: 8_000, ...over };
    expect(primaryInvoiceReviewMessage({ ...task, cardAlreadyTaken: true }, CLUB_FORMAT_TEST)).toBe(withCard(primaryInvoiceReviewMessage(task, CLUB_FORMAT_TEST)));
    expect(primaryInvoiceReviewMessage(task, CLUB_FORMAT_TEST)).not.toContain("do not ask them to pay it again");
  });

  it.each([
    ["a shortfall", "UNDERBILLED", {}],
    ["another invoice is out", "UNDERBILLED", { anotherInvoiceForChange: true }],
    ["a kept late card payment's invoice bills the change", "UNDERBILLED", { keptInvoiceBillsChange: true }],
    ["an overcharge", "OVERBILLED", {}],
    ["cash on a named invoice (ALP-1198)", "UNMATCHED_CASH", {}],
    ["a payment a Retry closed on by its amount (ALP-1312)", "UNPROVEN_CARD_PAYMENT", {}],
  ] as const)("MUTATION ALP-1257: the Xero panel shows the whole task and never calls it paid: %s", (_case, kind, over) => {
    for (const cardAlreadyTaken of [false, true]) {
      const message = primaryInvoiceReviewMessage({ kind, bookingId: "abcdefgh-1", gapCents: kind === "OVERBILLED" ? -8_000 : 8_000, cardAlreadyTaken, ...over }, CLUB_FORMAT_TEST);
      const shown = explainXeroFailure({ code: PRIMARY_INVOICE_REVIEW_CODES[kind], message: redactSensitiveText(message), entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE });
      expect(shown).toMatchObject({ kind: "INVOICE_WORTH_GAP", whatItMeans: message });
      expect(shown.headline).toBe(
        kind === "UNMATCHED_CASH"
          ? "A payment on this booking's first Xero invoice needs checking."
          : kind === "UNPROVEN_CARD_PAYMENT" ? "A payment the app took as this booking's card payment needs checking."
          : `This booking's first Xero invoice bills ${kind === "UNDERBILLED" ? "less" : "more"} than the booking is worth.`,
      );
      expect(shown.nextStep).not.toMatch(/nothing more is needed|clear the row/);
      // Its message may say to retry ANOTHER operation, so this never says a retry is no use.
      expect(shown.nextStep).toContain("There is nothing to retry on this row itself.");
    }
  });

  it("tells the treasurer what to do in each direction, in plain figures", () => {
    // ALP-1312: an officer's answer about one payment never silences the question about another.
    expect(primaryInvoiceReviewCorrelationKey({ bookingId: "b", xeroInvoiceId: "i", kind: "UNPROVEN_CARD_PAYMENT", xeroPaymentId: "p2" })).toBe("primary-invoice-review:unproven_card_payment:b:i:p2");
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
      "Check the invoice in Xero to see whether the $80.00 is due. The app cannot send an invoice for this shortfall, so do not wait for one. To bill it by hand, choose Resolve (fixed in Xero) FIRST and bill it after that: once this task is resolved, the app sends nothing for it. If nothing is due, choose Resolve as well.",
    );
    // #4324 (`INV-PAY-144`): the change that would carry it is billed by a kept late capture's own invoice.
    expect(
      primaryInvoiceReviewMessage({ kind: "UNDERBILLED", bookingId: "abcdefgh-1", gapCents: 8_000, keptInvoiceBillsChange: true }, CLUB_FORMAT_TEST),
    ).toBe(
      "The primary Xero invoice for Booking abcdefgh bills $80.00 less than the booking is worth: the booking was changed while the invoice was being raised, and the change that would carry the difference is already billed by the Xero invoice for a late card payment the club kept. Check both invoices in Xero: only the part of $80.00 that invoice does not already bill is still due. While this task is open, the app sends the invoice for this shortfall itself, and closes this task, but only if the late card payment's invoice is withdrawn before it reaches Xero, or finishes with no invoice there. Voiding an invoice in Xero does not count. In any other case, or if the booking is cancelled, it sends nothing, so do not wait for it. To bill it by hand, choose Resolve (fixed in Xero) FIRST and bill it after that: once this task is resolved, the app sends nothing for it. If nothing is due, choose Resolve as well.",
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
        "The app had no record of the primary invoice of Booking abcdefgh, and an officer has since given its number: it is in Xero for $200.00. The booking was cancelled before the app knew of that invoice, so nothing has cleared it. The app's records show the club kept $100.00 of the card payment, and that money belongs on this invoice, so do not void the invoice. Check that Xero shows the card payment on it; if not, press Retry on this invoice's own operation first. Then credit only what is above $100.00 and the member does not owe (keep less if a refund is still on its way), and choose Resolve (fixed in Xero).",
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
      const tx = { xeroSyncOperation: { findMany: vi.fn(async () => []), create: vi.fn(async () => ({ id: "op_in_tx" })) }, payment: { findUnique: vi.fn(async () => null) } };
      await expect(raisePrimaryInvoiceReviewTask(CANCELLED, { tx: tx as unknown as Prisma.TransactionClient, format: CLUB_FORMAT_TEST })).resolves.toEqual({ operationId: "op_in_tx", alreadyRaised: false });
      expect(tx.payment.findUnique).toHaveBeenCalledTimes(1);
      for (const shared of [mocks.xeroSyncOperation.findMany, mocks.xeroSyncOperation.create, mocks.payment.findUnique, vi.mocked(getClubFormat)]) expect(shared).not.toHaveBeenCalled();
    });
  });

  it("MUTATION ALP-1125: where another invoice for one of the changes is out, asks for only what that one does not bill", () => {
    const text = primaryInvoiceReviewMessage(
      { kind: "UNDERBILLED", bookingId: "abcdefgh-1", gapCents: 8_000, anotherInvoiceForChange: true },
      CLUB_FORMAT_TEST,
    );
    expect(text).toBe(
      "The primary Xero invoice for Booking abcdefgh bills $80.00 less than the booking is worth: the booking was changed while the invoice was being raised, and another Xero invoice for one of those changes is on its way, was already sent, failed and may still be retried, may be in Xero from an attempt Xero never answered, or was marked by an officer resolved or non-replayable because that part is theirs to bill. Look in Xero first for what was billed by hand. If one is on its way, wait for it to finish. Before you raise anything by hand, press Mark non-replayable on every failed operation for those booking changes in Xero Operations, so that none of them can be sent again beside yours. Leave a PARTIAL one: its invoice is already in Xero. An amount settled after that on one of them is billed on an invoice of its own or left to an officer in the booking's history, never added to the part you marked. Check Xero for what the app sent. Then check Xero for that invoice: only the part of $80.00 it does not cover is still due. While this task is open, the app sends the invoice for this shortfall itself, and closes this task, but only if every other invoice for those changes is withdrawn before it reaches Xero, or finishes with no invoice there, and an officer marked none of them. Voiding an invoice in Xero does not count. In any other case, or if the booking is cancelled, it sends nothing, so do not wait for it. To bill it by hand, choose Resolve (fixed in Xero) FIRST and bill it after that: once this task is resolved, the app sends nothing for it. If nothing is due, choose Resolve as well. Once you have billed it, mark every failed operation for those changes resolved too.",
    );
    expect(text).not.toContain("no change could carry the difference");
  });
});
