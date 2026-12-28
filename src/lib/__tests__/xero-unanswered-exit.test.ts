import { describe, expect, it } from "vitest";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { GROUP_INVOICE_RESOLVE_REFUSAL, isGroupInvoiceCreate, unansweredCreateSteps, type UnansweredCreateRow } from "@/lib/xero-unanswered-exit";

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
    expect(said({ ...part, localModel: "PaymentTransaction" })).toMatch(/^Nothing to do on this row.*Retry in background on that job, which looks in Xero first/);
  });

  it("an invoice kept by Resolve needs any payment already taken recorded on it by hand", () => {
    expect(said(row({}))).toMatch(/^Check Xero for the invoice first\..*record that payment on it in Xero.*Resolve.*with its number where that is asked\. If it is not there, press Retry/);
  });

  it("any other row keeps the general steps, and another cause keeps its own", () => {
    expect(unansweredCreateSteps(row({ entityType: "CONTACT", localModel: "Member" }))).toBeNull();
    const refused = { code: "429", message: "Too many requests", entityType: "INVOICE" };
    expect(explainXeroFailure({ ...refused, unansweredRow: row({ localModel: "GroupBookingSettlement" }) })).toEqual(explainXeroFailure(refused));
  });
});
