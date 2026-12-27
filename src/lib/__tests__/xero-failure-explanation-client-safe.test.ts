import { describe, expect, it, vi } from "vitest";

// The explainer is imported by client components (the two Xero panels). A server
// -only module anywhere in its import graph fails the production build, not a unit
// test, so make the graph fail here: importing the database client, or a
// `server-only` module, throws.
vi.mock("@/lib/prisma", () => {
  throw new Error("xero-failure-explanation must not reach the database client");
});
vi.mock("server-only", () => {
  throw new Error("xero-failure-explanation must not import a server-only module");
});

describe("xero-failure-explanation is safe to bundle into a client component (#4278)", () => {
  it("imports without touching the database client or a server-only module", async () => {
    const mod = await import("@/lib/xero-failure-explanation");
    expect(mod.explainXeroFailure({ code: "500", message: "x" }).kind).toBe("XERO_DOWN");
  });

  // ALP-1154: the panels ask the row's own stamp whether a send of it went unanswered.
  it("reads a row's unanswered send without them too", async () => {
    const { extraInvoiceFailureOf } = await import("@/lib/xero-supplementary-invoice-attempts");
    const at = "2026-06-30T23:59:00.000Z";
    const stamp = { claimStartedAt: at, sentAt: at, firstSentAt: at, keyFirstUsedAt: null, earlierSendUnanswered: false, key: "k", cents: 9000, billedChangeIds: ["mod_1"] };
    const row = { direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: "mod_1", status: "FAILED", startedAt: at, xeroObjectId: null, requestPayload: { createSending: stamp } };
    const unanswered = { extraInvoice: true, invoiceInXero: false, earlierSendUnanswered: true, nothingOfItInXero: false };
    const answered = { ...unanswered, earlierSendUnanswered: false };
    const nothingSent = { ...answered, nothingOfItInXero: true };
    expect(extraInvoiceFailureOf(row)).toEqual(unanswered);
    const unsent = { createSending: { ...stamp, sentAt: null, firstSentAt: null, keyFirstUsedAt: at }, invoices: [{}] };
    expect(extraInvoiceFailureOf({ ...row, requestPayload: unsent })).toEqual(nothingSent);
    expect(extraInvoiceFailureOf({ ...row, requestPayload: null })).toEqual(nothingSent);
    // The previous version stored a body as it sent, and no stamp, or kept an earlier claim's: that one may be there.
    expect(extraInvoiceFailureOf({ ...row, requestPayload: { invoices: [{}] } })).toEqual(answered);
    expect(extraInvoiceFailureOf({ ...row, startedAt: "2026-06-30T23:59:30.000Z", requestPayload: unsent })).toEqual(answered);
    // A Retry's own row never sent it, but the row it repeats did (ALP-1154). Its record says so, not its stamp.
    const retry = { sourceId: "op_1", cents: 9000, billedChangeIds: ["mod_1"] };
    expect(extraInvoiceFailureOf({ ...row, requestPayload: { supplementaryRetry: { ...retry, repeatsUnansweredSend: true } } })).toEqual(unanswered);
    expect(extraInvoiceFailureOf({ ...row, requestPayload: { ...unsent, supplementaryRetry: { ...retry, repeatsUnansweredSend: true } } })).toEqual(unanswered);
    expect(extraInvoiceFailureOf({ ...row, requestPayload: { supplementaryRetry: { ...retry, repeatsUnansweredSend: false } } })).toEqual(nothingSent);
    // The previous version's record does not say, so nothing is promised of it.
    expect(extraInvoiceFailureOf({ ...row, requestPayload: { supplementaryRetry: retry } })).toEqual(answered);
    // Raised, with its payment still to record: Xero did answer.
    expect(extraInvoiceFailureOf({ ...row, status: "PARTIAL", xeroObjectId: "inv_1" })).toEqual({ ...answered, invoiceInXero: true });
    // Its Retry is recording that payment now: the row still holds the invoice's id and its last message.
    expect(extraInvoiceFailureOf({ ...row, status: "RUNNING", xeroObjectId: "inv_1" })).toEqual({ ...answered, invoiceInXero: true });
    expect(extraInvoiceFailureOf({ ...row, localModel: "Payment", status: "PARTIAL" })).toEqual({ ...answered, extraInvoice: false });
  });
});
