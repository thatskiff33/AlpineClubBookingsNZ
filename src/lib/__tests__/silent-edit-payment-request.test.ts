/**
 * ALP-1069 (`INV-LOCKOUT-073`): the payment request of a booking edit the
 * member is not emailed about - what the helper sends and audits, the arms of
 * its "still wanted?" check the PostgreSQL suites do not reach, and which doors
 * must call it. The money and the durable row are proved against PostgreSQL in
 * `ib-unlinked-fee-ask.realdb.test.ts` and `ib-unlinked-guest-add-ask.realdb.test.ts`.
 */
import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { balancedBrackets } from "@/lib/__tests__/support/balanced-brackets";
import { blankLiterals, stripComments } from "@/lib/__tests__/support/strip-comments";
import { NO_ADDITIONAL_ASK } from "@/lib/additional-payment-ask";
import type { EmailSendOutcome } from "@/lib/email/core";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const h = vi.hoisted(() => ({
  send: vi.fn(),
  logAudit: vi.fn(),
  bookingFindUnique: vi.fn(),
  modificationFindMany: vi.fn(),
  unallocated: vi.fn(),
  applied: vi.fn(),
  evidence: vi.fn(),
}));
vi.mock("@/lib/email/booking-change-invoice", () => ({ sendBookingChangePaymentRequestEmail: h.send }));
vi.mock("@/lib/audit", () => ({ logAudit: h.logAudit }));
vi.mock("@/lib/prisma", () => ({
  prisma: { booking: { findUnique: h.bookingFindUnique }, bookingModification: { findMany: h.modificationFindMany } },
}));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: async () => CLUB_FORMAT_TEST }));
vi.mock("@/lib/xero-applied-credit-ledger-state", () => ({ unallocatedAppliedCents: h.unallocated }));
vi.mock("@/lib/member-credit", () => ({ deriveBookingAppliedCreditCents: h.applied }));
vi.mock("@/lib/internet-banking-hold-payment-evidence", () => ({ readHoldPaymentEvidence: h.evidence }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import {
  sendSilentEditPaymentRequest,
  type SilentEditPaymentRequestEdit,
  silentEditPaymentRequestKey,
  silentEditPaymentRequestStillWanted,
} from "@/lib/silent-edit-payment-request";
import { DEFERRABLE_XERO_READ } from "@/lib/xero-inbound/deleted-payment-links";

const LOG_ID = (cents: number, modificationId = "mod-1") => `email:booking-change-payment-request:${silentEditPaymentRequestKey(modificationId, cents)}`;

/** A +$50 edit of a $100 booking its credit paid in full: the new primary invoice shows $50 due. */
function edit(overrides: Partial<SilentEditPaymentRequestEdit> = {}): SilentEditPaymentRequestEdit {
  return {
    booking: { id: "b1", checkIn: new Date("2026-07-15"), checkOut: new Date("2026-07-17"), lodgeId: "lodge-1" },
    bookingModificationId: "mod-1",
    memberId: "m1",
    memberEmail: "m@example.invalid",
    memberFirstName: "Pat",
    paymentReference: "REF-1069",
    paymentSource: "INTERNET_BANKING",
    additionalAmountCents: 5_000,
    additionalAsk: NO_ADDITIONAL_ASK,
    hasSucceededPayment: false,
    primaryInvoiceBillsIncrease: true,
    ...overrides,
  };
}

const ask = (overrides: Partial<SilentEditPaymentRequestEdit> = {}, additionalAskRetired = false) =>
  sendSilentEditPaymentRequest({ edit: edit(overrides), additionalMint: { additionalAskRetired }, actorMemberId: "officer" }, CLUB_FORMAT_TEST);

beforeEach(() => {
  vi.clearAllMocks();
  h.send.mockResolvedValue({ status: "sent", emailLogId: LOG_ID(5_000), messageId: null } satisfies EmailSendOutcome);
});

describe("sendSilentEditPaymentRequest", () => {
  it("asks for the amount now due, keyed on the edit, and audits it as a payment row", async () => {
    await ask();

    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ bookingId: "b1", recipientMemberId: "m1", amountCents: 5_000, paymentReference: "REF-1069", idempotencyKey: "mod-1:5000" }),
      CLUB_FORMAT_TEST,
    );
    expect(h.logAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "booking.paymentRequest.sent", category: "payment", outcome: "success", entityId: "mod-1", metadata: { bookingId: "b1", amountCents: 5_000 } }),
    );
  });

  // MUTATION: drop the `asksAmountNowDue` gate and every one of these is asked twice, or asked for nothing.
  it.each<[string, Partial<SilentEditPaymentRequestEdit>, boolean?]>([
    ["nothing is due", { additionalAmountCents: 0 }],
    ["a supplementary invoice bills it, whose own notice asks (INV-PAY-170)", { primaryInvoiceBillsIncrease: false }],
    ["the member's card is asked", { hasSucceededPayment: true, additionalAsk: { ...NO_ADDITIONAL_ASK, amountCents: 5_000 } as never }],
    ["the booking is not paid by Internet Banking", { paymentSource: "STRIPE" }],
    ["a later reduction retired the ask", {}, true],
  ])("sends and audits nothing when %s", async (_why, overrides, retired) => {
    await ask(overrides, retired);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it("writes no second audit row for an edit whose request is already recorded", async () => {
    h.send.mockResolvedValue({ status: "already_recorded" } as unknown as EmailSendOutcome);
    await ask();
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it("MUTATION: never fails the edit: a send that threw before its row was written is audited as not sent, for an officer to follow up", async () => {
    h.send.mockRejectedValue(new Error("db down"));
    await expect(ask()).resolves.toBeUndefined();
    expect(h.logAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "booking.paymentRequest.notSent", severity: "important", outcome: "failure", metadata: { bookingId: "b1", amountCents: 5_000, reason: "send_failed" } }),
    );
  });

  it("MUTATION: a send that threw with its row written is audited as delayed, because the email retry job has it", async () => {
    h.send.mockImplementation(async ({ onAttemptLogged }: { onAttemptLogged: (id: string) => void }) => {
      onAttemptLogged(LOG_ID(5_000));
      throw new Error("the mail server refused the message");
    });
    await expect(ask()).resolves.toBeUndefined();
    expect(h.logAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: "booking.paymentRequest.delayed",
        severity: "info",
        outcome: "failure",
        summary: "Internet Banking payment request for $50.00 could not be sent yet; the email retry job will try again if it is still owing. The booking change email was not sent",
        metadata: { bookingId: "b1", amountCents: 5_000, reason: "send_failed" },
      }),
    );
  });

  // Only what the retry job still holds is delayed; for the rest nothing more happens unless an officer acts.
  it.each<[string, EmailSendOutcome, "delayed" | "notSent", string]>([
    ["the No emails switch could not be read", { status: "withheld_for_booking", emailLogId: "log", bookingId: "b1", reason: "booking_flag_unreadable" }, "delayed", "booking_flag_unreadable"],
    ["the hand-over was lost to another process", { status: "handover_lost", emailLogId: "log" }, "delayed", "handover_lost"],
    ["No emails is on for the booking", { status: "withheld_for_booking", emailLogId: "log", bookingId: "b1", reason: "booking_no_emails" }, "notSent", "booking_no_emails"],
    ["the owner has no email address", { status: "skipped_no_recipient", emailLogId: null, reason: "no_recipient" }, "notSent", "no_recipient"],
    ["the owner's address is a placeholder", { status: "skipped_placeholder_recipient", emailLogId: null, reason: "placeholder_recipient" }, "notSent", "placeholder_recipient"],
  ])("says so in the audit log when %s", async (_why, outcome, kind, reason) => {
    h.send.mockResolvedValue(outcome);
    await ask();
    expect(h.logAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: `booking.paymentRequest.${kind}`, metadata: { bookingId: "b1", amountCents: 5_000, reason } }),
    );
  });
});

describe("silentEditPaymentRequestStillWanted", () => {
  const AT = new Date("2026-06-30T00:00:00.000Z");
  const row = (id = LOG_ID(5_000), bookingId: string | null = "b1") => ({ id, bookingId, createdAt: AT });
  /** What an edit that read no invoice link writes: its money is on the booking's primary invoice. */
  const ON_PRIMARY = { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } };
  /** The booking's changes `mod-1`, `mod-2`…, minutes from when the row was written; the query's own filters apply. */
  const changes = (...all: [minutes: number, priceDiffCents: number, newData?: object][]) =>
    h.modificationFindMany.mockImplementation(async ({ where }: { where: { id: { not: string }; createdAt: { gt: Date } } }) =>
      all
        .map(([minutes, priceDiffCents, newData = ON_PRIMARY], index) => ({ id: `mod-${index + 1}`, minutes, priceDiffCents, changeFeeCents: 0, newData }))
        .filter(({ id, minutes }) => id !== where.id.not && AT.getTime() + minutes * 60_000 > where.createdAt.gt.getTime()));

  beforeEach(() => {
    h.bookingFindUnique.mockResolvedValue({
      status: "PAID",
      deletedAt: null,
      finalPriceCents: 15_000,
      importRow: null,
      payment: { id: "p1", status: "SUCCEEDED", amountCents: 0, changeFeeCents: 0, xeroInvoiceId: null, xeroInvoiceNumber: null, manuallyMarkedPaidAt: null },
    });
    changes([-1, 5_000]);
    h.unallocated.mockResolvedValue(10_000);
    h.evidence.mockResolvedValue({ kind: "no-invoice" });
  });

  it("is wanted while the booking still owes exactly what it asks for", async () => {
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe(true);
  });

  it.each([
    ["an id that names no booking change", "email:booking-change-payment-request:", "the email names no booking change"],
    ["an id that does not round-trip", `${LOG_ID(5_000)}.0`, "the email names no booking change"],
  ])("retires %s", async (_what, id, why) => {
    await expect(silentEditPaymentRequestStillWanted(row(id))).resolves.toBe(why);
  });

  it("retires a row with no booking, or whose booking or payment is gone", async () => {
    await expect(silentEditPaymentRequestStillWanted(row(LOG_ID(5_000), null))).resolves.toBe("the email names no booking");
    const booking = await h.bookingFindUnique();
    h.bookingFindUnique.mockResolvedValue({ ...booking, payment: null });
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe("the booking has no payment");
    h.bookingFindUnique.mockResolvedValue({ ...booking, deletedAt: AT });
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe("the booking no longer exists");
  });

  it("MUTATION: retires a request once the booking is marked paid outside the app, which its invoice cannot show", async () => {
    const booking = await h.bookingFindUnique();
    h.bookingFindUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, manuallyMarkedPaidAt: AT } });
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe("money has since been recorded for the booking");
  });

  // Up $50, down $50, up $50: both increases leave $50 due, and the member is asked once, by the last.
  it("MUTATION: retires a request a later increase has asked for again, though the amount due is the same", async () => {
    changes([-1, 5_000], [1, -5_000], [2, 5_000]);
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe("a later booking change replaced this request: check that the member was asked for what is due");
    const last = { ...row(LOG_ID(5_000, "mod-3")), createdAt: new Date(AT.getTime() + 3 * 60_000) };
    await expect(silentEditPaymentRequestStillWanted(last)).resolves.toBe(true);
  });

  // Two edits waiting on one booking: the last to commit is stamped when its transaction opened, before the other's.
  it("MUTATION: does not take an edit that committed first, but was stamped after this one, for a later ask", async () => {
    changes([-3, 5_000], [-2, 3_000]);
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe(true);
  });

  it("MUTATION: never takes the edit it belongs to for a later one, however the row's date compares", async () => {
    changes([1, 5_000]);
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe(true);
  });

  // Billed once the invoice was issued: the new invoice's notice asks for that change alone, and this
  // body would still say it replaces every earlier amount. The officer is told what to check.
  it("MUTATION: retires a request a later change with its own invoice made untrue, and says what to check", async () => {
    changes([-1, 5_000], [1, 3_000, {}]);
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe(
      "a later booking change has its own invoice, which does not ask for this $50.00: check Xero, and ask the member for it yourself if it is still owing",
    );
  });

  it("MUTATION: reads Xero once, with no retry, because the next run can ask again", async () => {
    await silentEditPaymentRequestStillWanted(row());
    expect(h.evidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "p1", bookingId: "b1" }), DEFERRABLE_XERO_READ);
  });

  describe("once the invoice is raised, asks Xero", () => {
    /** The booking's primary invoice as Xero shows it: $150, its $100 credit applied, $50 due. */
    const reading = (overrides: object = {}) => ({ invoiceId: "inv-1", invoiceNumber: "INV-1", hasCash: false, paidCents: 0, cashComplete: true, amountDueCents: 5_000, voided: false, ...overrides });
    const unpaid = (overrides: object = {}) => h.evidence.mockResolvedValue({ kind: "unpaid", invoices: [reading(overrides)] });
    const paid = (overrides: object, evidence: object = {}) =>
      h.evidence.mockResolvedValue({ kind: "paid", invoices: [reading({ hasCash: true, ...overrides })], fromRecordedLinkOnly: false, paidInFull: false, ...evidence });
    const decide = () => silentEditPaymentRequestStillWanted(row());

    beforeEach(async () => {
      const booking = await h.bookingFindUnique();
      h.bookingFindUnique.mockResolvedValue({ ...booking, payment: { ...booking.payment, xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-1" } });
      h.applied.mockResolvedValue(10_000);
      vi.setSystemTime(new Date(AT.getTime() + 60 * 60_000));
      unpaid();
    });
    afterEach(() => vi.useRealTimers());

    it("sends while Xero shows at least what was asked: credit not yet allocated there only makes it more", async () => {
      await expect(decide()).resolves.toBe(true);
      unpaid({ amountDueCents: 15_000 });
      await expect(decide()).resolves.toBe(true);
    });

    // The treasurer cleared the invoice by hand: no money arrived, so the evidence alone says "unpaid".
    it("MUTATION: retires a request whose invoice shows less due than it asks for, and says to check Xero", async () => {
      unpaid({ amountDueCents: 0 });
      await expect(decide()).resolves.toBe("the booking's invoice shows $0.00 due in Xero, not the $50.00 asked for: check Xero, and ask the member yourself if it is still owing");
      unpaid({ amountDueCents: 4_999 });
      await expect(decide()).resolves.toContain("shows $49.99 due in Xero");
    });

    it("MUTATION: retires a request whose invoice is voided, whatever amount Xero still shows", async () => {
      for (const amountDueCents of [5_000, null]) {
        unpaid({ voided: true, amountDueCents });
        await expect(decide()).resolves.toBe("the booking's invoice has been voided in Xero: check Xero, and ask the member yourself if it is still owing");
      }
    });

    it("MUTATION: says what a part payment may have left owing", async () => {
      paid({ paidCents: 2_000, amountDueCents: 3_000 });
      await expect(decide()).resolves.toBe(
        "$20.00 has arrived on the booking's invoice, so $30.00 of the $50.00 asked for may still be owing: check Xero, and ask the member for the rest yourself",
      );
      paid({ paidCents: 5_000, amountDueCents: 0 }, { paidInFull: true });
      await expect(decide()).resolves.toBe("the booking's invoice has been paid");
      // Paid here, with another of the booking's invoices still open.
      paid({ paidCents: 5_000, amountDueCents: 0 });
      await expect(decide()).resolves.toBe("the booking's invoice has been paid");
    });

    it("names no amount where Xero did not give one: a payment the sync recorded, or a figure it could not count", async () => {
      const unclear = "money has arrived on an invoice of this booking, and it is not clear how much of the $50.00 asked for is left: check Xero, and ask the member yourself if it is still owing";
      h.evidence.mockResolvedValue({ kind: "paid", invoices: [], fromRecordedLinkOnly: true, paidInFull: false });
      await expect(decide()).resolves.toBe(unclear);
      paid({ paidCents: 2_000, cashComplete: false });
      await expect(decide()).resolves.toBe(unclear);
    });

    // A create that built its invoice before the edit leaves the $50 on a gap invoice, and the member paid $20 of that one.
    it.each([
      ["its credit is allocated", { amountDueCents: 0 }],
      ["its credit is not allocated yet", { amountDueCents: 10_000 }],
    ])("MUTATION: never calls the booking's invoice paid for cash on another invoice, when %s", async (_when, primary) => {
      paid({}, { invoices: [reading(primary), reading({ invoiceId: "inv-gap", hasCash: true, paidCents: 2_000, amountDueCents: 3_000 })] });
      await expect(decide()).resolves.toBe("money has arrived on an invoice of this booking, and it is not clear how much of the $50.00 asked for is left: check Xero, and ask the member yourself if it is still owing");
    });

    it("MUTATION: says the invoice is voided though another invoice of the booking has been paid", async () => {
      paid({}, { paidInFull: true, invoices: [reading({ voided: true, amountDueCents: 0 }), reading({ invoiceId: "inv-gap", hasCash: true, paidCents: 2_000, amountDueCents: 0 })] });
      await expect(decide()).resolves.toContain("has been voided in Xero: check Xero");
    });

    it("waits for the next run when Xero gives no amount due, and stops after a day", async () => {
      unpaid({ amountDueCents: null });
      await expect(decide()).rejects.toThrow("Xero gave no amount due");
      vi.setSystemTime(new Date(AT.getTime() + 24 * 60 * 60_000));
      await expect(decide()).resolves.toBe("Xero could not say whether the booking's invoice has been paid: check Xero, and ask the member yourself if it is still owing");
    });

    // MUTATION: await the read alone and this never settles, which would stop every later run of the job.
    it("MUTATION: a read that never settles is unreadable after 30 seconds, so the row waits for the next run", async () => {
      vi.useFakeTimers({ now: new Date(AT.getTime() + 60 * 60_000) });
      h.evidence.mockReturnValue(new Promise(() => {}));
      let settled: unknown = "still waiting";
      const run = decide().catch((err: Error) => { settled = err.message; });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe("still waiting");
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toContain("Xero did not answer within 30 seconds");
      await run;
    });
  });

  it("says to check the member was asked when less is owing, and nothing more when nothing is", async () => {
    h.unallocated.mockResolvedValue(12_000);
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe("the booking now owes $30.00, not the $50.00 asked for: check that the member was asked for it");
    h.unallocated.mockResolvedValue(15_000);
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe("the booking now owes $0.00, not the $50.00 asked for");
  });

  it("a later change that raised nothing asked for nothing, so the request stands", async () => {
    changes([-1, 5_000], [1, 0]);
    await expect(silentEditPaymentRequestStillWanted(row())).resolves.toBe(true);
  });
});

/*
  WHICH DOORS. The value that opens the helper and the value that has Xero raise
  the invoice unemailed are one field of one result, so the member is asked by
  exactly one of them. This reads the source because a door that stops passing
  it, or forgets one of the two messages, breaks no type.
*/
describe("the doors that can save an edit without emailing", () => {
  const ROOT = path.resolve(__dirname, "../../..");
  const read = (file: string) => stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
  const DATES = "src/lib/booking-date-modification-service.ts";
  const BATCH = "src/lib/booking-batch-modification-service.ts";
  const ADD = "src/app/api/bookings/[id]/guests/route.ts";
  const REMOVE = "src/app/api/bookings/[id]/guests/[guestId]/route.ts";
  const CONSENT = "src/lib/member-guest-consent-service.ts";
  /** Every guest-acceptance re-price emails the owner, unconditionally. */
  const REPRICE = "src/lib/booking-guest-acceptance-reprice.ts";

  function callsOf(file: string, callee: string): string[] {
    const source = read(file);
    const structure = blankLiterals(source);
    return [...structure.matchAll(new RegExp(`(?<!function )\\b${callee}\\(`, "g"))].map(
      (match) => balancedBrackets(source, match.index + match[0].length - 1, structure).text,
    );
  }

  function filesCalling(callee: string): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const file = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__") walk(file);
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && callsOf(file, callee).length > 0) found.push(file);
      }
    };
    walk("src");
    return found.sort();
  }

  it("a new sender of Booking Modified, or of the request, has to be read against the either/or", () => {
    expect(filesCalling("sendBookingModifiedEmail")).toEqual([ADD, REMOVE, BATCH, DATES, REPRICE].sort());
    expect(filesCalling("sendSilentEditPaymentRequest")).toEqual([ADD, REMOVE, BATCH, DATES, CONSENT].sort());
  }, CENSUS_TIMEOUT_MS);

  it.each([
    [DATES, /if \(result\.notifyMember\) \{\s*sendBookingModifiedEmail\(/, /\} else \{\s*void sendSilentEditPaymentRequest\(\{ edit: result, additionalMint,/],
    [BATCH, /if \(!result\.notifyMember\) \{\s*void sendSilentEditPaymentRequest\(\{ edit: result, additionalMint,[^\n]*\n\s*return;\s*\}/, /sendBookingModifiedEmail\(/],
    [ADD, /if \(notifyMember !== false\) \{\s*sendBookingModifiedEmail\(/, /\} else \{\s*void sendSilentEditPaymentRequest\(\{ edit: result, additionalMint,/],
    [REMOVE, /if \(notifyMember\) \{\s*const additionalTerms = additionalAskEmailTerms\(paymentRequestEdit, additionalMint\);\s*sendBookingModifiedEmail\(/, /\} else \{\s*void sendSilentEditPaymentRequest\(\{ edit: paymentRequestEdit, additionalMint,/],
  ])("MUTATION: %s sends Booking Modified or the request, never both and never neither", (file, first, second) => {
    const source = read(file);
    expect(source).toMatch(first);
    expect(source).toMatch(second);
    expect(callsOf(file, "sendSilentEditPaymentRequest")).toHaveLength(1);
  });

  it("a guest removal reads its payment's source and reference once, for either email", () => {
    const source = read(REMOVE);
    expect(source).toContain("const paymentRequestEdit = guestRemovalPaymentRequestEdit(result);");
    expect(source).toContain("paymentReference: paymentRequestEdit.paymentReference,");
    expect(source).not.toMatch(/result\.booking\.payment\?\.(source|reference)/);
  });

  // Every file that reaches Xero's edit settlement: one that hands it the value silences Xero's own email, so it
  // must send one of the two. A new file here is read against that before it is added.
  it("MUTATION: a new door that hands Xero an edit has to be read against the either/or", () => {
    const REVIEW_LEG = "src/lib/edit-financial-review-xero-leg.ts";
    const REMOVAL_LEG = "src/lib/booking-guest-removal-xero.ts";
    const SETTLEMENT = "src/lib/xero-booking-edit-settlement.ts";
    const callers = filesCalling("queueXeroBookingEditSettlement");
    expect(callers).toEqual([ADD, BATCH, DATES, REPRICE, REMOVAL_LEG, REVIEW_LEG, SETTLEMENT].sort());
    expect(filesCalling("queueGuestRemovalXeroSettlement")).toEqual([REMOVE, CONSENT].sort());
    // The review's leg and a deferred supplementary invoice never hand it over, so they silence nothing.
    const handOver = callers.filter((file) => callsOf(file, "queueXeroBookingEditSettlement").some((call) => call.includes("primaryInvoiceBillsIncrease")));
    expect(handOver).toEqual([ADD, BATCH, DATES, REPRICE, REMOVAL_LEG].sort());
  }, CENSUS_TIMEOUT_MS);

  it.each([DATES, BATCH, ADD])("MUTATION: %s hands Xero the same result's `primaryInvoiceBillsIncrease` as the request reads", (file) => {
    const [settlement, ...others] = callsOf(file, "queueXeroBookingEditSettlement");
    expect(others).toEqual([]);
    expect(settlement).toMatch(/primaryInvoiceBillsIncrease: result\.primaryInvoiceBillsIncrease,/);
  });

  it("MUTATION: a guest removal and a consent decline or expiry hand Xero that value through their one shared leg", () => {
    const shared = read("src/lib/booking-guest-removal-xero.ts");
    expect(shared).toMatch(/primaryInvoiceBillsIncrease: result\.primaryInvoiceBillsIncrease,/);
    expect(shared).toMatch(/primaryInvoiceBillsIncrease: settlement\.primaryInvoiceBillsIncrease,/);
    expect(read(REMOVE)).toContain("queueGuestRemovalXeroSettlement(guestRemovalXeroSettlement(result)");
    expect(read(CONSENT)).toMatch(/xeroSettlement: guestRemovalXeroSettlement\(result\),[\s\S]*paymentRequest: guestRemovalPaymentRequestEdit\(result\),/);
  });

  it("the doors with no request cannot leave a silent amount due", () => {
    // An officer's keep-the-price date shift asks for nothing: it charges and changes no price.
    const [, shift] = callsOf(DATES, "sendBookingModifiedEmail");
    expect(shift).toMatch(/newFinalPriceCents: result\.finalPriceCents,\s*changeFeeCents: 0,/);
    expect(shift).toMatch(/additionalAmountCents: 0,/);
    // A member's own edit always emails, at both edit services.
    for (const file of [DATES, BATCH]) expect(read(file)).toMatch(/actor\.role !== "ADMIN" \? true : input\.notifyMember !== false;/);
    // So do an exception approval, and a linked date move, whose input carries no choice.
    expect(callsOf("src/lib/booking-exception-approval.ts", "modifyBookingBatch")[0]).toContain("notifyMember: true,");
    expect(read("src/lib/booking-linked-date-move-arms.ts")).not.toContain("notifyMember");
    expect(read("src/lib/booking-linked-date-move-service.ts")).not.toContain("notifyMember");
    // An officer's review may withhold the email only from a promo-only
    // correction, which charges no fee and is refused if it raises the price.
    const review = read("src/lib/booking-change-request-execution.ts");
    expect(review).toContain("if (params.notifyMember === false && !promoOnly) {");
    expect(review).toMatch(/if \(promoOnly && modified\.priceDiffCents > 0\) \{\s*throw new ApiError\(PROMO_CORRECTION_RAISES_PRICE_MESSAGE/);
    expect(read(BATCH)).toMatch(/finishedStayChangeFeeRule === "PROMO_ONLY_NO_FEE"\s*\? 0/);
    // Adding a work party is refused if it raises the price, and charges no fee; removing one goes through the batch door.
    const workParty = read("src/lib/work-party-booking-correction.ts");
    expect(workParty).toContain('if (direction === "add" ? modified.priceDiffCents > 0 : modified.priceDiffCents < 0) {');
    expect(workParty).toContain("await (deferredPostCommit as () => Promise<void>)();");
    expect(read(BATCH)).toMatch(/officerWorkPartyCorrection \|\|\s*finishedStayChangeFeeRule/);
  });
});
