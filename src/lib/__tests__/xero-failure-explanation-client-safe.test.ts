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
    const row = { direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: "mod_1", status: "FAILED", xeroObjectId: null, requestPayload: { createSending: stamp } };
    const unanswered = { extraInvoice: true, invoiceInXero: false, earlierSendUnanswered: true };
    const answered = { ...unanswered, earlierSendUnanswered: false };
    expect(extraInvoiceFailureOf(row)).toEqual(unanswered);
    expect(extraInvoiceFailureOf({ ...row, requestPayload: { createSending: { ...stamp, sentAt: null, firstSentAt: null, keyFirstUsedAt: at } } })).toEqual(answered);
    expect(extraInvoiceFailureOf({ ...row, requestPayload: { invoices: [{}] } })).toEqual(answered);
    expect(extraInvoiceFailureOf({ ...row, requestPayload: null })).toEqual(answered);
    // Raised, with its payment still to record: Xero did answer.
    expect(extraInvoiceFailureOf({ ...row, status: "PARTIAL", xeroObjectId: "inv_1" })).toEqual({ ...answered, invoiceInXero: true });
    // Its Retry is recording that payment now: the row still holds the invoice's id and its last message.
    expect(extraInvoiceFailureOf({ ...row, status: "RUNNING", xeroObjectId: "inv_1" })).toEqual({ ...answered, invoiceInXero: true });
    expect(extraInvoiceFailureOf({ ...row, localModel: "Payment", status: "PARTIAL" })).toEqual({ ...answered, extraInvoice: false });
  });
});
