import { describe, expect, it } from "vitest";
import { markXeroWriteUnanswered } from "@/lib/xero-json";
import { XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";
import { unansweredStepErrorFields, unfinishedStepsMessage } from "@/lib/xero-sync-error-text";

/** ALP-1270 (`INV-INT-058`): what a PARTIAL row says of the step after a document Xero made. */
describe("a later step that got no clear answer", () => {
  const dropped = markXeroWriteUnanswered(JSON.stringify({ response: { statusCode: 0, body: "read ECONNRESET" } }));

  it("MUTATION: a payment whose connection dropped marks the row; a refused one, and the invoice's email, do not", () => {
    expect(unansweredStepErrorFields({ invoice: {}, paymentError: dropped })).toMatchObject({ lastErrorCode: "XERO_WRITE_UNANSWERED" });
    expect(unansweredStepErrorFields({ paymentError: JSON.stringify({ response: { statusCode: 400 } }) })).toBeNull();
    // An email sent twice makes no second document, so nobody is told that a payment is in doubt.
    expect(unansweredStepErrorFields({ paymentError: null, invoiceSendError: dropped })).toBeNull();
  });

  it("says so in words, never in the raw text", () => {
    expect(unfinishedStepsMessage("Not finished.", { paymentError: dropped })).toBe("Not finished. Xero gave no clear answer to the last request. Xero may have received it.");
    expect(unfinishedStepsMessage("Not finished.", { paymentError: new XeroRequestTimedOutError(60_000, true) })).toContain("timed out");
    expect(unfinishedStepsMessage("Not finished.", { paymentError: new Error("refused") })).toBe("Not finished. Retry to finish both.");
  });

  it("bare text carries the mark too, in its own words", () => {
    expect(markXeroWriteUnanswered("socket hang up")).toMatchObject({ message: "socket hang up", writeUnanswered: true });
  });
});
