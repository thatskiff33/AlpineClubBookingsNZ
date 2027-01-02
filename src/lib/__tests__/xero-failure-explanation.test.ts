import { RefundNoteDateLockedError, refundNoteCreateFailure } from "@/lib/xero-refund-note-date-locked";
import { describe, expect, it } from "vitest";
import { CREDIT_NOTE_SPENT_OUTSIDE_APP_CODE } from "@/lib/xero-credit-note-spent-outside-app";
import { explainXeroFailure, type XeroFailureKind } from "@/lib/xero-failure-explanation";
import { XERO_ORPHANED_STALE_RUNNING_ERROR_CODE } from "@/lib/xero-stale-operations";
import { BookingInvoiceNotRecordedError, CancelledBookingInvoiceInDoubtError } from "@/lib/xero-unrecorded-booking-invoice";
import { XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE, XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { MARK_BEFORE_RAISING, RAISE_NOTHING_WHILE_ONE_MAY_GO } from "@/lib/xero-supplementary-invoice-refusals";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { xeroSyncErrorFields } from "@/lib/xero-sync-error-text";
import { unrecordedReversalInvoiceMessage } from "@/lib/xero-unrecorded-reversal-invoice";

function xeroBody(message: string): string {
  return JSON.stringify({
    response: { body: { Type: "ValidationException", Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: message }] }] } },
  });
}

describe("explainXeroFailure: known Xero wording", () => {
  const cases: Array<{
    label: string;
    code: string | null;
    message: string;
    entityType?: string;
    kind: XeroFailureKind;
  }> = [
    {
      label: "daily limit",
      code: "429",
      message: "Xero daily API limit reached. Retry after 4140 seconds.",
      entityType: "INVOICE",
      kind: "DAILY_LIMIT",
    },
    {
      label: "invoice already paid off",
      code: "400",
      message: xeroBody("Invoice not of valid status for modification: this document has already been paid off"),
      kind: "INVOICE_ALREADY_PAID",
    },
    {
      label: "credit note over-allocation",
      code: "400",
      message: xeroBody("Credit Note cannot be allocated as the allocation amount is greater than the amount remaining on the Credit Note"),
      entityType: "ALLOCATION",
      kind: "CREDIT_TOO_LOW",
    },
    {
      label: "duplicate contact name",
      code: "400",
      message: xeroBody("The contact name Pat Example is already assigned to another contact. The contact name must be unique across all active contacts."),
      kind: "DUPLICATE_CONTACT",
    },
    {
      label: "no linked invoice",
      code: "NO_INVOICE",
      message: "No Xero invoice linked to payment 123",
      entityType: "PAYMENT",
      kind: "NO_LINKED_INVOICE",
    },
    {
      label: "idempotency key reused",
      code: "400",
      message: "The Idempotency-Key was already used for a different request",
      kind: "REQUEST_KEY_REUSED",
    },
    {
      label: "stale running",
      code: "ANY",
      message: "Operation was stuck running past the staleness threshold and was reset",
      kind: "LOST_TRACK",
    },
    {
      label: "period locked",
      code: "400",
      message: xeroBody("The document date cannot be before the lock date"),
      kind: "PERIOD_LOCKED",
    },
    {
      label: "account code",
      code: "400",
      message: xeroBody("Account code '200' is archived or not valid"),
      kind: "ACCOUNT_CODE",
    },
    {
      label: "contact archived",
      code: "400",
      message: xeroBody("The contact is archived and cannot be used"),
      kind: "CONTACT_ARCHIVED",
    },
    {
      label: "record voided",
      code: "400",
      message: xeroBody("This invoice has been voided"),
      entityType: "INVOICE",
      kind: "RECORD_VOIDED",
    },
    {
      label: "timed out",
      code: "ETIMEDOUT",
      message: "request to https://api.xero.com failed, reason: connect ETIMEDOUT",
      kind: "TIMED_OUT",
    },
    {
      label: "rate limit wording without a status",
      code: null,
      message: "Too many requests, slow down",
      kind: "RATE_LIMITED",
    },
  ];

  for (const c of cases) {
    it(`explains ${c.label} as ${c.kind}`, () => {
      const result = explainXeroFailure({ code: c.code, message: c.message, entityType: c.entityType });
      expect(result.kind).toBe(c.kind);
      expect(result.headline.length).toBeGreaterThan(10);
      expect(result.whatItMeans.length).toBeGreaterThan(10);
      expect(result.nextStep.length).toBeGreaterThan(10);
      expect(result.technicalDetail).toContain(c.message.slice(0, 40));
    });
  }

  it("reads Xero's sentence from the end of a long stored dump, and prefers the paid-off cause", () => {
    // Stored 400s echo the request first (about 2,900 characters) and Xero's sentences come last.
    const echo = JSON.stringify({ Elements: [{ Note: "n".repeat(5000) }] });
    const message = `{"response":{"statusCode":400,"body":${echo.slice(0, -1)},"ValidationErrors":[{"Message":"Credit Note cannot be allocated as amount is greater than amount outstanding"},{"Message":"The invoice you are trying to allocate to has already been paid off"}]}}}`;
    const result = explainXeroFailure({ code: "400", message, entityType: "ALLOCATION" });
    expect(result.kind).toBe("INVOICE_ALREADY_PAID");
  });

  it("recognises the amount-outstanding wording of an over-allocation", () => {
    const result = explainXeroFailure({
      code: "400",
      message: xeroBody("Credit Note cannot be allocated as amount is greater than amount outstanding"),
    });
    expect(result.kind).toBe("CREDIT_TOO_LOW");
  });

  it("gives the daily limit wait in rounded words", () => {
    const at = (s: number) =>
      explainXeroFailure({ code: "429", message: `Xero daily API limit reached. Retry after ${s} seconds.` }).whatItMeans;
    expect(at(30)).toContain("about a minute");
    expect(at(1080)).toContain("about 18 minutes");
    expect(at(14400)).toContain("about 4 hours");
    expect(explainXeroFailure({ code: "429", message: "Xero daily API limit reached." }).whatItMeans).toContain(
      "until Xero allows requests again",
    );
  });

  it("uses the record noun for the entity type, and a neutral one when unknown", () => {
    const msg = "Xero daily API limit reached. Retry after 60 seconds.";
    expect(explainXeroFailure({ code: "429", message: msg, entityType: "CREDIT_NOTE" }).whatItMeans).toContain("credit note");
    expect(explainXeroFailure({ code: "429", message: msg, entityType: "SOMETHING_NEW" }).whatItMeans).toContain("record");
    expect(explainXeroFailure({ code: "429", message: msg }).whatItMeans).toContain("record");
  });

  it("never repeats the contact name Xero echoed in the plain text", () => {
    const result = explainXeroFailure({
      code: "400",
      message: xeroBody("The contact name Pat Example is already assigned to another contact."),
    });
    const plain = [result.headline, result.whatItMeans, result.nextStep].join(" ");
    expect(plain).not.toContain("Pat Example");
    expect(result.technicalDetail).toContain("Pat Example");
  });
});

describe("explainXeroFailure: codes the app names itself", () => {
  it("explains a credit note spent outside the app", () => {
    const result = explainXeroFailure({ code: CREDIT_NOTE_SPENT_OUTSIDE_APP_CODE, message: "anything", entityType: "ALLOCATION" });
    expect(result.kind).toBe("CREDIT_TOO_LOW");
    expect(result.nextStep).toContain("by itself");
  });

  it("MUTATION (#4391): a refund request's fresh note whose day is locked goes to a person, and is never offered another date", () => {
    // xero-node rejects with its answer as JSON text.
    const refused = JSON.stringify({ response: { statusCode: 400 }, body: { Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: "The document date cannot be before the period lock date." }] }] } });
    const failure = refundNoteCreateFailure(refused, "2026-03-14");
    expect(failure).toBeInstanceOf(RefundNoteDateLockedError);
    const { lastErrorCode, lastErrorMessage } = xeroSyncErrorFields(failure);
    expect(lastErrorCode).toBe("REFUND_NOTE_DATE_LOCKED");
    expect(lastErrorMessage).toMatch(/its date, 2026-03-14, is in a locked period.*Look in Xero first: if the note is not there, raise the credit note by hand in Xero/);
    const explained = explainXeroFailure({ code: lastErrorCode, message: lastErrorMessage, entityType: "CREDIT_NOTE" });
    expect(explained).toMatchObject({ kind: "PERIOD_LOCKED", nextStep: expect.stringContaining("Look in Xero first: if the note is not there, raise it by hand") });
    expect(explained.nextStep).not.toContain("which date to use");
    // Any other refusal, or a note with no date of its own to keep, is Xero's own error unchanged.
    expect(refundNoteCreateFailure(refused, null)).toBe(refused);
    // Nor Xero's lock wording on an answer that does not prove the note was not made.
    const unproven = new Error("The document date cannot be before the period lock date.");
    expect(refundNoteCreateFailure(unproven, "2026-03-14")).toBe(unproven);
    const other = new Error("Xero 503 on create");
    expect(refundNoteCreateFailure(other, "2026-03-14")).toBe(other);
  });

  it("explains an orphaned stale running row whatever its message", () => {
    const result = explainXeroFailure({ code: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, message: null, entityType: "INVOICE" });
    expect(result.kind).toBe("LOST_TRACK");
    expect(result.nextStep).toContain("invoice");
  });

  it("explains an unrecorded refund note, never advising a retry, after Mark failed too (#4688)", () => {
    for (const message of [null, "Operation was stuck RUNNING past the staleness threshold and was marked FAILED by an operator."]) {
      const result = explainXeroFailure({ code: XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE, message, entityType: "CREDIT_NOTE" });
      expect(result.kind).toBe("NOTE_NOT_RECORDED");
      expect(result.nextStep).toContain("Do not retry");
      expect(result.nextStep).toContain("Resolve by hand");
    }
  });
});

describe("explainXeroFailure: a reversal invoice Xero made and the app could not record (ALP-1102, INV-INT-054)", () => {
  const invoiceId = "3f1c2d4e-1111-4222-8333-444455556666";
  const explain = (message: string | null) => explainXeroFailure({ code: XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE, message, entityType: "INVOICE" });

  it("MUTATION: says not to retry and links to the invoice, whether or not Mark failed wrote over the start of the message", () => {
    const named = redactSensitiveText(unrecordedReversalInvoiceMessage(invoiceId, false));
    for (const message of [named, `Operation was stuck RUNNING past the staleness threshold and was marked FAILED by an operator. The last error recorded before it stuck: ${named}`]) {
      const result = explain(message);
      expect(result.kind).toBe("REVERSAL_NOT_RECORDED");
      expect(result.nextStep).toContain("Do not retry");
      expect(`${result.whatItMeans} ${result.nextStep}`).toContain("Stripe");
      expect(result.xeroLink?.url).toBe(buildXeroInvoiceUrl(invoiceId));
    }
  });

  it("still says so, with no link, when the message was blanked or is gone", () => {
    for (const message of [null, "[REDACTED]"]) {
      const result = explain(message);
      expect(result.kind).toBe("REVERSAL_NOT_RECORDED");
      expect(result.nextStep).toContain("Do not retry");
      expect(result.xeroLink ?? null).toBeNull();
    }
  });

  it("MUTATION: another refund's invoice gets its own words: this refund needs one of its own, and none is voided", () => {
    const result = explain(unrecordedReversalInvoiceMessage(invoiceId, true));
    expect(result.nextStep).not.toBe(explain(unrecordedReversalInvoiceMessage(invoiceId, false)).nextStep);
    expect(result.nextStep).toContain("Do not retry");
    expect(JSON.stringify(result)).toContain("belongs to another failed refund");
    expect(result.nextStep).not.toMatch(/void/i);
  });
});

describe("explainXeroFailure: fallbacks", () => {
  it("says the detail is hidden for a blank or fully redacted message", () => {
    for (const message of [null, undefined, "", "   ", "[REDACTED]", "400: [REDACTED]"]) {
      expect(explainXeroFailure({ code: "400", message }).kind).toBe("DETAIL_HIDDEN");
    }
  });

  it("falls back to the HTTP status when the wording is not recognised", () => {
    const kind = (code: string) => explainXeroFailure({ code, message: "something odd" }).kind;
    expect(kind("401")).toBe("NOT_CONNECTED");
    expect(kind("403")).toBe("NOT_CONNECTED");
    expect(kind("404")).toBe("NOT_FOUND");
    expect(kind("429")).toBe("RATE_LIMITED");
    expect(kind("500")).toBe("XERO_DOWN");
    expect(kind("503")).toBe("XERO_DOWN");
    expect(kind("422")).toBe("XERO_REJECTED");
  });

  it("quotes what Xero said for an unrecognised 4xx, from the readable field only", () => {
    const result = explainXeroFailure({ code: "400", message: xeroBody("Some brand new complaint") });
    expect(result.kind).toBe("XERO_REJECTED");
    expect(result.whatItMeans).toBe("Xero said: “Some brand new complaint”");
  });

  it("is generic, not blank, for an unknown shape with no status", () => {
    const result = explainXeroFailure({ code: "WEIRD", message: "{\"response\":{}}" });
    expect(result.kind).toBe("UNKNOWN");
    expect(result.whatItMeans).toContain("could not read a reason");
  });

  it("quotes an unknown plain-text message only after redacting and clipping it", () => {
    const long = `Unexpected ${"x".repeat(400)}`;
    const result = explainXeroFailure({ code: "WEIRD", message: long });
    expect(result.kind).toBe("UNKNOWN");
    const quoted = /“(.*)”/.exec(result.whatItMeans)?.[1] ?? "";
    expect(quoted.length).toBeLessThanOrEqual(200);
    expect(quoted.endsWith("…")).toBe(true);

    const email = explainXeroFailure({ code: "WEIRD", message: "Failed for someone@example.com today" });
    expect(email.whatItMeans).not.toContain("someone@example.com");
  });

  it("ignores generic Xero titles when looking for a cause", () => {
    const result = explainXeroFailure({
      code: "400",
      message: JSON.stringify({ response: { body: { Message: "A validation exception occurred" } } }),
    });
    expect(result.kind).toBe("XERO_REJECTED");
    expect(result.whatItMeans).toBe("Xero did not give a reason the app could read.");
  });

  it("keeps the stored code and message unchanged in the technical detail", () => {
    expect(explainXeroFailure({ code: "500", message: "boom" }).technicalDetail).toBe("500: boom");
    expect(explainXeroFailure({ code: null, message: null }).technicalDetail).toBe("No detail was recorded.");
  });

  it("never throws and never returns blank text, whatever it is given", () => {
    const awkward: unknown[] = [
      "\u0000",
      "{",
      '{"Message":"unterminated',
      '"Message":"\\u12"',
      "x".repeat(100_000),
      '{"Message": "' + "\\".repeat(5001) + '"}',
      "🙂".repeat(1000),
      "null",
      "[]",
    ];
    for (const message of awkward) {
      for (const code of [null, "", "400", "500", "NOT_A_CODE", "9999"]) {
        const result = explainXeroFailure({ code, message: message as string });
        expect(result.headline.trim()).not.toBe("");
        expect(result.whatItMeans.trim()).not.toBe("");
        expect(result.nextStep.trim()).not.toBe("");
        expect(result.technicalDetail.trim()).not.toBe("");
      }
    }
    // Non-string inputs from a hand-edited row must not throw either.
    expect(() => explainXeroFailure({ code: 400 as unknown as string, message: { a: 1 } as unknown as string })).not.toThrow();
  });
});

describe("ALP-1270: a send that ended unclearly", () => {
  const raw = (statusCode: number, body: string) => JSON.stringify({ response: { statusCode, body }, body, writeUnanswered: true });
  const booking = { entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", supported: true, resolveInvoiceAsk: "booking" as const };

  it.each([["a dropped connection", raw(0, "read ECONNRESET")], ["a 503", raw(503, "Service unavailable")], ["a message that was hidden", "[REDACTED]"], ["none", null]])(
    "MUTATION: %s is told by its code, never by its raw words", (_which, message) => {
      const said = explainXeroFailure({ code: "XERO_WRITE_UNANSWERED", message, entityType: "INVOICE", unansweredRow: booking });
      expect(said).toMatchObject({ kind: "TIMED_OUT", headline: "Xero did not answer in time." });
      expect(said.nextStep).toMatch(/^Check Xero for the invoice first\..*give its number/);
      expect(`${said.headline} ${said.whatItMeans} ${said.nextStep}`).not.toMatch(/ECONNRESET|503|unavailable|technical details/i);
    });

  it("MUTATION: a lost job's row has the same exits as one Xero never answered", () => {
    const steps = (code: string, row: object) => explainXeroFailure({ code, message: null, entityType: "INVOICE", unansweredRow: { ...booking, ...row } }).nextStep;
    for (const row of [{}, { localModel: "GroupBookingSettlement", resolveInvoiceAsk: null }, { localModel: "Member", resolveInvoiceAsk: null }]) {
      expect(steps(XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, row)).toBe(steps("XERO_WRITE_UNANSWERED", row));
    }
    const extra = (code: string) => explainXeroFailure({ code, message: null, entityType: "INVOICE", extraInvoice: true, unansweredRow: { ...booking, resolveInvoiceAsk: "extra" } }).nextStep;
    expect(extra(XERO_ORPHANED_STALE_RUNNING_ERROR_CODE)).toContain("asks for the invoice's number");
    expect(extra(XERO_ORPHANED_STALE_RUNNING_ERROR_CODE)).toBe(extra("XERO_WRITE_UNANSWERED"));
  });

  it.each([["a 429", "429", raw(429, "Too many requests")], ["a refusal", "400", raw(400, "Refused")], ["a connection that never opened", "0", JSON.stringify({ response: { statusCode: 0, body: "connect ECONNREFUSED 127.0.0.1:443" } })]])(
    "MUTATION: %s after a send Xero never answered sends the officer to Xero before any Retry (ALP-1295)", (_which, code, message) => {
      const step = (row: object) => explainXeroFailure({ code, message, entityType: "INVOICE", unansweredRow: { ...booking, ...row } }).nextStep;
      const plain = step({ mayBeInXero: false });
      const warned = step({ mayBeInXero: true });
      expect(warned).toMatch(/^Before you retry or raise anything: Xero never answered an earlier try.*Check Xero for the invoice first\..*give its number.*If it is not there, this is what to do about the latest error: /);
      expect(warned.endsWith(plain)).toBe(true);
      expect(plain).not.toContain("earlier try");
      // Nothing sends this one again, so it is never told to Retry.
      expect(step({ mayBeInXero: true, replayable: false, resolveInvoiceAsk: "booking-or-none" })).toMatch(/earlier try.*non-replayable.*Check Xero/);
      expect(step({ mayBeInXero: true, replayable: false, resolveInvoiceAsk: "booking-or-none" })).not.toMatch(/press Retry|make this invoice in Xero by hand/i);
      // The record's own activity panel, which is not told what Resolve asks.
      expect(step({ mayBeInXero: true, resolveInvoiceAsk: undefined })).toMatch(/earlier try.*on the Xero operations screen/);
    });

  it("MUTATION: an invoice Xero refused says that Resolve asks for the number of one made by hand (ALP-1295)", () => {
    const step = (ask: "booking-or-none" | "extra") => explainXeroFailure({ code: "400", message: raw(400, "Refused"), entityType: "INVOICE", extraInvoice: ask === "extra", unansweredRow: { ...booking, resolveInvoiceAsk: ask } }).nextStep;
    expect(step("booking-or-none")).toMatch(/Retrying will fail again.*If you make this invoice in Xero by hand, .*asks for its number/);
    expect(step("extra")).toContain("asks for the invoice's number");
  });

  it("MUTATION: what the app itself says of a booking's invoice is shown whole", () => {
    for (const error of [new CancelledBookingInvoiceInDoubtError("Booking abc", ["INV-0042"]), new BookingInvoiceNotRecordedError("inv-1", "INV-0042")]) {
      const said = explainXeroFailure({ code: error.code, message: error.message, entityType: "INVOICE", unansweredRow: booking });
      expect(said.whatItMeans).toBe(error.message);
      expect(said.nextStep).toContain("give its number");
    }
  });
});

describe("ALP-1125: the next step where a retry could bill twice", () => {
  const LOST = "Operation was stuck RUNNING past the staleness threshold and was marked FAILED by an operator.";
  const STANDARD_LOST_STEP = "Check Xero for the invoice first. If it is there, use “Resolve (fixed in Xero)”; if not, press Retry in background.";

  it.each([
    ["the stale reset's code", XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, null],
    ["the stored wording alone", null, LOST],
  ])("MUTATION: a lost extra invoice, known by %s, is settled by hand and never sent to a Retry", (_label, code, message) => {
    const extra = explainXeroFailure({ code, message, entityType: "INVOICE", extraInvoice: true });
    expect(extra.kind).toBe("LOST_TRACK");
    expect(extra.nextStep).not.toContain("press Retry");
    const steps = [RAISE_NOTHING_WHILE_ONE_MAY_GO, MARK_BEFORE_RAISING, "Then check Xero and raise by hand only what is missing", "Once the full amount is billed, mark every failed operation for this booking change resolved"];
    const at = steps.map((step) => extra.nextStep.indexOf(step));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((left, right) => left - right)).toEqual(at);
  });

  it.each([
    ["the stale reset's code", XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, null],
    ["the stored wording alone", null, LOST],
  ])("every other document keeps its step, known by %s", (_label, code, message) => {
    expect(explainXeroFailure({ code, message, entityType: "INVOICE" }).nextStep).toBe(STANDARD_LOST_STEP);
    expect(explainXeroFailure({ code, message, entityType: "CREDIT_NOTE", extraInvoice: false }).nextStep).toBe(STANDARD_LOST_STEP.replace("the invoice", "the credit note"));
  });

  /** The steps a lost extra invoice gets: the one text every "may be in Xero" failure shares. */
  const EXTRA_STEPS = explainXeroFailure({ code: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, message: null, entityType: "INVOICE", extraInvoice: true }).nextStep;

  it.each([
    ["Xero did not answer in time", "TIMED_OUT", "ETIMEDOUT", "connect ETIMEDOUT"],
    ["the app ended a create Xero had not answered", "TIMED_OUT", null, "The request to Xero timed out: no answer within 30 seconds, so it was ended."],
    ["Xero failed on its own side", "XERO_DOWN", "503", "Service Unavailable"],
  ])("MUTATION: an extra invoice where %s gets the lost invoice's steps, and is never said to be finished because one invoice was found (ALP-1154, item 2)", (_which, kind, code, message) => {
    const extra = explainXeroFailure({ code, message, entityType: "INVOICE", extraInvoice: true });
    expect(extra.kind).toBe(kind);
    expect(extra.nextStep).toBe(EXTRA_STEPS);
    expect(extra.nextStep).not.toMatch(/Resolve \(fixed in Xero\)|press Retry/i);
    expect(extra.whatItMeans).toMatch(/cannot be sure whether Xero (received|raised) it/);
    // The request sent may be an earlier try's, on the row a Retry repeats, so the text never says it was this one.
    if (kind === "TIMED_OUT") expect(extra.whatItMeans).toMatch(/^A request for this invoice was sent but no clear reply came back/);
    // Any other document keeps the step it had.
    const other = explainXeroFailure({ code, message, entityType: "INVOICE" });
    expect(other.nextStep).toMatch(/Retry in background/);
    expect(other.nextStep).not.toContain("booking change");
  });

  it.each([
    ["Xero did not answer in time", "TIMED_OUT", null, "socket hang up"],
    ["Xero failed on its own side", "XERO_DOWN", "503", "Service Unavailable"],
  ])("MUTATION: an extra invoice where %s on a lookup alone, with nothing of it sent, is only tried again (ALP-1154)", (_which, kind, code, message) => {
    const input = { code, message, entityType: "INVOICE", extraInvoice: true, nothingOfItInXero: true };
    const { kind: found, whatItMeans, nextStep } = explainXeroFailure(input);
    expect(found).toBe(kind);
    expect(whatItMeans).toBe("Nothing is known to be wrong with this invoice. What failed was something the app looks up in Xero for it, such as the member's contact, so this attempt raised no invoice.");
    expect(nextStep).toBe("Press Retry in background in a few minutes. If it keeps failing, check Xero's status page.");
    // Asked of an extra invoice only.
    expect(explainXeroFailure({ ...input, extraInvoice: false })).toEqual(explainXeroFailure({ code, message, entityType: "INVOICE" }));
  });

  it("MUTATION: Xero refusing a changed extra invoice under a key it knows never says Resolve: the invoice it holds may bill less (ALP-1154)", () => {
    const reused = { code: "400", message: "The Idempotency-Key was already used for a different request", entityType: "INVOICE" };
    const extra = explainXeroFailure({ ...reused, extraInvoice: true });
    expect(extra.kind).toBe("REQUEST_KEY_REUSED");
    expect(extra.nextStep).toBe(EXTRA_STEPS);
    expect(extra.nextStep).not.toMatch(/Resolve \(fixed in Xero\)|ask a developer/);
    // On a Retry of a send Xero never answered, the steps are still said once.
    expect(explainXeroFailure({ ...reused, extraInvoice: true, earlierSendUnanswered: true }).nextStep).toBe(EXTRA_STEPS);
    expect(explainXeroFailure(reused).nextStep).toBe("Check in Xero whether the change already went through. If it did, use “Resolve (fixed in Xero)”. If it did not, ask a developer before retrying.");
  });

  /** What xero-node rejects with where no connection opened, as `failXeroSyncOperation` stores it. */
  const notOpened = (body: string) => xeroSyncErrorFields(JSON.stringify({ response: { statusCode: 0, body, headers: {}, request: { url: { host: "api.xero.com" }, method: "POST" } }, body: {} }));

  it.each([
    ["the address refused it", "connect ECONNREFUSED 203.0.113.7:443"],
    ["its name was not found", "getaddrinfo ENOTFOUND api.xero.com"],
    ["its name could not be looked up for now", "getaddrinfo EAI_AGAIN api.xero.com"],
  ])("MUTATION: an extra invoice whose connection never opened, as %s, says nothing was sent and Retry is safe (ALP-1154)", (_which, body) => {
    const stored = notOpened(body);
    const input = { code: stored.lastErrorCode, message: stored.lastErrorMessage, entityType: "INVOICE", extraInvoice: true };
    const first = explainXeroFailure({ ...input, nothingOfItInXero: true });
    expect(first).toMatchObject({
      kind: "NOT_REACHED",
      headline: "The app could not connect to Xero.",
      whatItMeans: "The connection never opened, so this try sent nothing to Xero.",
      nextStep: "Retry is safe. Press Retry in background in a few minutes.",
    });
    // Never said to be safe where an earlier send may be there.
    const after = explainXeroFailure({ ...input, earlierSendUnanswered: true });
    expect(after.kind).toBe("NOT_REACHED");
    expect(after.nextStep).toBe(`Press Retry in background in a few minutes. ${EARLIER} ${EXTRA_STEPS}`);
    // Every other document, and an extra invoice's payment, keeps what it said.
    expect(explainXeroFailure({ ...input, extraInvoice: false }).kind).toBe("UNKNOWN");
    expect(explainXeroFailure({ ...input, invoiceInXero: true }).kind).toBe("UNKNOWN");
  });

  it("every other document keeps its wording where Xero failed on its own side", () => {
    expect(explainXeroFailure({ code: "503", message: "x", entityType: "CREDIT_NOTE", extraInvoice: false })).toMatchObject({
      whatItMeans: "Nothing is known to be wrong with this credit note.",
      nextStep: "Press Retry in background in a few minutes. If it keeps failing, check Xero's status page.",
    });
  });

  const CONTACT_REFUSED = JSON.stringify({ response: { statusCode: 400, body: { Elements: [{ ValidationErrors: [{ Message: "Contact name is required" }] }] } } });
  const EARLIER = "Before you retry or raise anything: Xero never answered an earlier try of this invoice, so it may already be in Xero.";

  it("MUTATION: a failure that says nothing of an earlier send Xero never answered still gives its steps (ALP-1154, item 8)", () => {
    const plain = explainXeroFailure({ code: "400", message: CONTACT_REFUSED, entityType: "INVOICE", extraInvoice: true });
    const after = explainXeroFailure({ code: "400", message: CONTACT_REFUSED, entityType: "INVOICE", extraInvoice: true, earlierSendUnanswered: true });
    expect(plain.kind).toBe("XERO_REJECTED");
    expect(plain.nextStep).not.toContain("may already be in Xero");
    expect(after).toMatchObject({ kind: "XERO_REJECTED", headline: plain.headline, whatItMeans: "Xero said: “Contact name is required”" });
    expect(after.nextStep).toBe(`${plain.nextStep} ${EARLIER} ${EXTRA_STEPS}`);
    // Asked of an extra invoice only: no other document holds such a send.
    expect(explainXeroFailure({ code: "400", message: CONTACT_REFUSED, entityType: "INVOICE", earlierSendUnanswered: true }).nextStep).toBe(plain.nextStep);
  });

  it.each([
    ["a rate limit", "429", "Too many requests"],
    ["a refused login", "401", "Unauthorized"],
    ["a record Xero could not find", "404", "Not found"],
    ["a locked period", "400", "The period is locked"],
    ["a reason that is hidden", "400", "[REDACTED]"],
    ["a cause nobody knows", null, "Something odd"],
    ["a lost job", XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, null],
    ["no answer in time", null, "socket hang up"],
    ["Xero failing on its own side", "500", "x"],
  ])("MUTATION: after an earlier send Xero never answered, %s carries the steps once (ALP-1154, item 8)", (_which, code, message) => {
    const { nextStep } = explainXeroFailure({ code, message, entityType: "INVOICE", extraInvoice: true, earlierSendUnanswered: true });
    expect(nextStep.split(EXTRA_STEPS)).toHaveLength(2);
    expect(nextStep.endsWith(EXTRA_STEPS)).toBe(true);
  });

  it.each([
    ["no answer to the payment in time", "TIMED_OUT", null, "socket hang up"],
    ["a job lost before the payment was recorded", "LOST_TRACK", XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, null],
    ["Xero failing on its own side", "XERO_DOWN", "503", "x"],
    ["a rate limit", "RATE_LIMITED", "429", "Too many requests"],
    ["a cause nobody knows", null, null, "Something odd"],
  ])("MUTATION: an extra invoice that IS in Xero, with only its payment left to record, is never said to be missing there: %s", (_which, kind, code, message) => {
    const input = { code, message, entityType: "INVOICE", extraInvoice: true, invoiceInXero: true };
    const { nextStep, kind: found } = explainXeroFailure(input);
    if (kind) expect(found).toBe(kind);
    expect(nextStep).not.toContain("Raise by hand");
    expect(nextStep).not.toContain("never answered");
    if (kind) expect(nextStep).toMatch(/Retry in background/);
    if (kind === "TIMED_OUT" || kind === "LOST_TRACK") {
      expect(nextStep).toBe("This invoice is already in Xero. What did not finish is recording its payment there. Check the invoice in Xero: if the payment is on it, use “Resolve (fixed in Xero)”; if not, press Retry in background.");
    } else {
      expect(nextStep).toBe(explainXeroFailure({ code, message, entityType: "INVOICE" }).nextStep);
    }
    // Asked of an extra invoice only.
    expect(explainXeroFailure({ ...input, extraInvoice: false })).toEqual(explainXeroFailure({ code, message, entityType: "INVOICE" }));
  });

  it("MUTATION: a part-finished document whose later step got no answer is not to be resolved because the document is there (ALP-1198)", () => {
    for (const [entityType, noun] of [["INVOICE", "invoice"], ["CREDIT_NOTE", "credit note"]] as const) {
      for (const input of [{ code: "XERO_WRITE_UNANSWERED", message: "The request to Xero timed out: no answer within 60 seconds, so it was ended. Xero may have received it.", entityType }, { code: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, message: null, entityType }]) {
        const { nextStep } = explainXeroFailure({ ...input, documentInXero: true });
        expect(nextStep.startsWith(`This ${noun} is already in Xero. What did not finish is a later step`)).toBe(true);
        expect(nextStep).toContain("if every such step is done there, use “Resolve (fixed in Xero)”");
        expect(explainXeroFailure({ ...input, documentInXero: false })).toEqual(explainXeroFailure(input));
      }
    }
    // Any other cause keeps its own steps.
    const refused = { code: "429", message: "Too many requests", entityType: "INVOICE" };
    expect(explainXeroFailure({ ...refused, documentInXero: true })).toEqual(explainXeroFailure(refused));
  });

  it("a stopped extra invoice keeps its own instructions, whatever its row holds (ALP-1154, item 8)", () => {
    const stopped = { code: "SUPPLEMENTARY_INVOICE_STOPPED", message: "Wait for it to finish.", entityType: "INVOICE", extraInvoice: true };
    expect(explainXeroFailure({ ...stopped, earlierSendUnanswered: true })).toEqual(explainXeroFailure(stopped));
    expect(explainXeroFailure(stopped).kind).toBe("INVOICE_STOPPED");
  });

  it("MUTATION: a timed-out document is looked for in Xero before it is retried", () => {
    for (const [entityType, noun] of [["INVOICE", "invoice"], ["CREDIT_NOTE", "credit note"]] as const) {
      const { kind, nextStep } = explainXeroFailure({ code: "ETIMEDOUT", message: "connect ETIMEDOUT", entityType });
      expect(kind).toBe("TIMED_OUT");
      expect(nextStep.startsWith(`Check Xero for the ${noun} first.`)).toBe(true);
      expect(nextStep.indexOf("if not, press Retry in background")).toBeGreaterThan(0);
      expect(nextStep).toContain("only about 6 minutes");
      expect(nextStep).not.toContain("so Xero ignores a repeat");
    }
  });
});
