import { describe, expect, it } from "vitest";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { GROUP_INVOICE_RESOLVE_REFUSAL, isGroupInvoiceCreate, isMemberInvoiceCreate, KEY_LASTS, unansweredCreateSteps, type UnansweredCreateRow } from "@/lib/xero-unanswered-exit";

/** ALP-1198 (`INV-INT-058`): the words on an unanswered row are ones the app then lets the officer follow. */
const RESOLVE = "use “Resolve (fixed in Xero)”";
const RETRY = "press Retry in background";
const row = (fields: Partial<UnansweredCreateRow>): UnansweredCreateRow => ({ entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", supported: true, ...fields });
const said = (unansweredRow: UnansweredCreateRow) =>
  explainXeroFailure({ code: "XERO_WRITE_UNANSWERED", message: "The request to Xero timed out: no answer within 60 seconds.", entityType: unansweredRow.entityType, unansweredRow }).nextStep;

describe("what settles a create Xero never answered", () => {
  it("a group's combined invoice is voided and retried, never resolved", () => {
    const group = row({ localModel: "GroupBookingSettlement" });
    expect(isGroupInvoiceCreate(group)).toBe(true);
    expect(said(group)).toBe(unansweredCreateSteps(group));
    expect(said(group)).toMatch(/void it.*press Retry in background, at least 10 minutes after it failed.*Do not use “Resolve/);
    expect(GROUP_INVOICE_RESOLVE_REFUSAL).toContain("cannot be marked resolved");
  });

  it.each([
    ["credit applied to an invoice", row({ entityType: "ALLOCATION", operationType: "ALLOCATE" })],
    ["a subscription invoice", row({ localModel: "MembershipSubscriptionCharge" })],
    ["a payment on an invoice", row({ entityType: "PAYMENT", localModel: "PaymentTransaction" })],
    ["a Stripe posting", row({ entityType: "BANK_TRANSFER", localModel: "StripeXeroPosting" })],
    ["money from another member", row({ entityType: "BANK_TRANSACTION", localModel: "MemberCredit" })],
  ])("%s is retried, because its Retry looks in Xero first", (_which, looked) => {
    expect(said(looked)).toMatch(/^Press Retry in background\. The app looks/);
    expect(said(looked)).not.toContain("Resolve");
  });

  it("one part of a larger job, with no Retry of its own, sends the officer to that job", () => {
    expect(said(row({ entityType: "ALLOCATION", operationType: "ALLOCATE", supported: false }))).toMatch(/^Nothing to do on this row.*Retry in background on that job/);
  });

  it("a credit note is resolved with its number where Resolve asks for it, and without where it does not", () => {
    const note = row({ entityType: "CREDIT_NOTE" });
    expect(said({ ...note, resolveAsksCreditNoteNumber: true })).toContain(`${RESOLVE} and give its number; if not, ${RETRY}`);
    expect(said({ ...note, resolveAsksCreditNoteNumber: false })).toMatch(/apply it to the invoice it was meant to reduce, or record the refund it was made for\..*Resolve.*If it is not there, press Retry/);
    expect(said({ ...note, resolveAsksCreditNoteNumber: undefined })).toContain("with its number where that is asked");
  });

  it("a payment that is one part of a larger job is settled with that job", () => {
    const part = row({ entityType: "PAYMENT", localModel: "ManualRefundTask", supported: false });
    expect(said(part)).toMatch(/Resolve \(fixed in Xero\)” on this row and on that job; if not, press Retry in background on that job/);
    // ALP-1270: the credit-release sweep's own payment is part of no larger job, and nothing sends it again.
    const swept = said({ ...part, localModel: "PaymentTransaction" });
    expect(swept).toMatch(/never sends this card payment again\. Check the booking's invoice in Xero, and record the payment there by hand if it is missing\. Then use “Resolve/);
    expect(swept).not.toMatch(/larger job|press Retry/i);
  });

  it("a booking's invoice is resolved with its number, and the app then links it", () => {
    expect(said(row({ resolveInvoiceAsk: "booking" }))).toMatch(/^Check Xero for the invoice first\. If it is there, .*Resolve.*give its number: the app then links it to the booking, and picks up any payment on it\. If it is not there, press Retry/);
  });

  it("an invoice Resolve keeps without a number needs any money already taken recorded on it by hand", () => {
    for (const ask of ["extra", null, undefined] as const) {
      expect(said(row({ resolveInvoiceAsk: ask }))).toMatch(/^Check Xero for the invoice first\..*with its number where that is asked\. Where none is asked, .*first record on it in Xero any money already taken.* If it is not there, press Retry/);
    }
    expect(said(row({}))).toContain("on the Xero operations screen");
    expect(said(row({ resolveInvoiceAsk: "extra" }))).not.toContain("on the Xero operations screen");
  });

  it("an entrance fee's or a subscription's invoice is retried, never resolved", () => {
    for (const localModel of ["Member", "MembershipSubscriptionCharge"]) {
      expect(isMemberInvoiceCreate(row({ localModel }))).toBe(true);
      expect(said(row({ localModel }))).toMatch(/^Press Retry in background\. The app looks for it in Xero first/);
    }
    expect(isMemberInvoiceCreate(row({ localModel: "Member", entityType: "CONTACT" }))).toBe(false);
    expect(isMemberInvoiceCreate(row({}))).toBe(false);
  });

  it("a row Resolve refuses says why, and nothing about pressing it", () => {
    for (const entityType of ["INVOICE", "CREDIT_NOTE"]) {
      expect(said(row({ entityType, resolveInvoiceAsk: null, resolveAsksCreditNoteNumber: false, resolveRefusal: "Press Retry in background instead." }))).toBe("Press Retry in background instead.");
    }
  });

  it.each([["INVOICE", "UPDATE"], ["CONTACT", "UPDATE"], ["INVOICE", "VOID"]])("MUTATION: %s %s is retried without a look: the invoice being there says nothing of the change (ALP-1270)", (entityType, operationType) => {
    const steps = said(row({ entityType, operationType, resolveInvoiceAsk: null }));
    expect(steps).toMatch(/^Press Retry in background\./);
    expect(steps).not.toContain("Resolve");
  });

  it("MUTATION: one marked non-replayable is never told to press Retry: Resolve is its way out (ALP-1270)", () => {
    for (const over of [{}, { localModel: "GroupBookingSettlement" }, { localModel: "Member" }, { entityType: "CREDIT_NOTE", localModel: "MemberSubscriptionAgeUpAdjustment" }]) {
      const steps = said(row({ ...over, replayable: false, supported: false }));
      expect(steps).toContain(RESOLVE);
      expect(steps).not.toMatch(/press Retry/i);
    }
  });

  it.each(["INVOICE", "CREDIT_NOTE"])("MUTATION: the row a Retry of a %s runs on sends the officer to the operation it was retrying, never to make the document by hand (ALP-1270)", (entityType) => {
    const steps = said(row({ entityType, operationType: "REQUEUE", replayable: false, supported: false }));
    expect(steps).toMatch(/^Nothing to do on this row: it only records a Retry\..*follow the steps on that one/);
    expect(steps).not.toMatch(/by hand|Resolve/);
  });

  it("only one sentence says how long Xero remembers a request", () => {
    for (const asked of [row({ resolveInvoiceAsk: "booking" }), row({}), row({ entityType: "CREDIT_NOTE" })]) {
      expect(said(asked)).toContain(KEY_LASTS);
    }
  });

  it("any other row keeps the general steps, and another cause keeps its own", () => {
    expect(unansweredCreateSteps(row({ entityType: "CONTACT", localModel: "Member" }))).toBeNull();
    const refused = { code: "429", message: "Too many requests", entityType: "INVOICE" };
    expect(explainXeroFailure({ ...refused, unansweredRow: row({ localModel: "GroupBookingSettlement" }) })).toEqual(explainXeroFailure(refused));
  });
});
