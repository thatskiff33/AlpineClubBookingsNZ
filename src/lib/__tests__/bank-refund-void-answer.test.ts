/**
 * #4162 (`INV-ADDPAY-042`): the "Yes, I already recorded it in Xero myself"
 * check, against a mocked Xero, and the follow-up's copy leaf. The provider
 * read happens before any transaction (the route calls it); refusals are plain
 * English and say why.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyLinkMetadataMerge, isLinkMetadataMergeStatement, readLinkMetadataMerge } from "./support/xero-link-metadata-merge-double";

const getCreditNotes = vi.fn();
const getInvoice = vi.fn();
const findUnique = vi.fn();
const callXeroApi = vi.fn<(call: () => unknown, options?: unknown) => unknown>((call) => call());

vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  XeroDailyLimitError: ((await importOriginal()) as typeof import("@/lib/xero-api-client")).XeroDailyLimitError,
  getAuthenticatedXeroClient: vi.fn(async () => ({ xero: { accountingApi: { getCreditNotes, getInvoice, getCreditNote: (...args: unknown[]) => getCreditNote(...args) } }, tenantId: "tenant" })),
  callXeroApi: (call: () => unknown, options?: unknown) => callXeroApi(call, options),
}));
const raisingRow = vi.fn();
const getCreditNote = vi.fn();
vi.mock("@/lib/prisma", () => ({ prisma: { manualRefundTask: { findUnique }, xeroSyncOperation: { findFirst: raisingRow } } }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const reconcileXeroCreditNote = vi.fn();
const notifyXeroSyncError = vi.fn();
vi.mock("@/lib/xero-inbound/credit-note", () => ({ reconcileXeroCreditNote: (id: string) => reconcileXeroCreditNote(id) }));
vi.mock("@/lib/xero-error-alert", () => ({ notifyXeroSyncError: (input: unknown) => notifyXeroSyncError(input) }));

const connectedOrganisation = vi.fn();
vi.mock("@/lib/xero-organisation", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-organisation")), getXeroConnectedOrganisation: (...args: unknown[]) => connectedOrganisation(...args) }));
/** Read only by a check that compares with the club's own setting, which this one never does. */
const clubFormatValues = vi.fn();
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues, getClubFormat: clubFormatValues }));

const { prepareBankRefundVoidAnswer, reconcileHandMadeNoteAfterRecording, recordBankRefundVoidAnswerInTransaction, recordHandMadeRefundNoteLink, verifyHandMadeRefundNote } = await import(
  "@/lib/bank-refund-void-answer"
);
const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
const copy = await import("@/lib/bank-refund-void-follow-up-copy");
const { default: logger } = await import("@/lib/logger");

const live = {
  creditNoteID: "cn-hand", creditNoteNumber: "CN-0123", status: "AUTHORISED", type: "ACCRECCREDIT", total: 200,
  updatedDateUTC: new Date("2026-06-30T21:15:04.123Z"),
  contact: { contactID: "contact-sam" }, allocations: [{ invoice: { invoiceID: "inv-1" } }],
};
const verify = (number = "CN-0123", over: Partial<{ xeroInvoiceId: string | null; ownerXeroContactId: string | null }> = {}) =>
  verifyHandMadeRefundNote({ creditNoteNumber: number, expectedAmountCents: 20_000, xeroInvoiceId: "inv-1", ownerXeroContactId: null, format: CLUB_FORMAT_TEST, ...over });

describe("verifyHandMadeRefundNote (#4162)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getInvoice.mockResolvedValue({ body: { invoices: [{ contact: { contactID: "contact-sam" } }] } });
  });

  it("finds the note by its number and accepts an approved sales note for the amount, the invoice's contact and that invoice", async () => {
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [live] } });
    await expect(verify("CN-0123")).resolves.toEqual({
      creditNoteId: "cn-hand", creditNoteNumber: "CN-0123", amountCents: 20_000, status: "AUTHORISED", total: 200,
      // #4288: the reading's own Xero timestamp, carried to the link write that orders it.
      updatedDateUTC: "2026-06-30T21:15:04.123Z",
    });
    expect(getCreditNotes).toHaveBeenCalledWith("tenant", undefined, 'CreditNoteNumber=="CN-0123"');
    expect(getInvoice).toHaveBeenCalledWith("tenant", "inv-1");
    // Security 4: a person waits on these reads - one retry, a 5-second wait.
    expect(callXeroApi).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ maxRetries: 1, maxWaitSec: 5 }));
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...live, status: "PAID" }] } });
    await expect(verify()).resolves.toMatchObject({ status: "PAID" });
  });

  it("checks the owner's contact when the payment has no invoice", async () => {
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...live, allocations: [] }] } });
    await expect(verify("CN-0123", { xeroInvoiceId: null, ownerXeroContactId: "contact-sam" })).resolves.toMatchObject({ creditNoteId: "cn-hand" });
    expect(getInvoice).not.toHaveBeenCalled();
    await expect(verify("CN-0123", { xeroInvoiceId: null, ownerXeroContactId: "contact-other" })).rejects.toMatchObject({ status: 409 });
  });

  it("MUTATION (security low 2): with no contact to compare, says so instead of naming a different contact", async () => {
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...live, allocations: [] }] } });
    await expect(verify("CN-0123", { xeroInvoiceId: null, ownerXeroContactId: null })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("no Xero invoice and the booking's owner has no Xero contact, so there is no Xero contact to check it against"),
    });
    getInvoice.mockResolvedValue({ body: { invoices: [{}] } });
    await expect(verify("CN-0123")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("invoice has no contact to check it against") });
  });

  it.each([
    [[], "Xero has no credit note numbered CN-0123"],
    // The number Xero returns is matched exactly, never trimmed: a padded one is another number.
    [[{ ...live, creditNoteNumber: "CN-0123 " }], "Xero has no credit note numbered CN-0123"],
    [[{ ...live, total: 150 }], "is for $150.00 in Xero, not $200.00"],
    [[{ ...live, status: "VOIDED" }], "is voided in Xero"],
    [[{ ...live, status: "DELETED" }], "is deleted in Xero"],
    // MUTATION (money 3): approved or paid only.
    [[{ ...live, status: "DRAFT" }], "is draft in Xero, not approved or paid"],
    [[{ ...live, status: "SUBMITTED" }], "not approved or paid"],
    [[{ ...live, type: "ACCPAYCREDIT" }], "is not a sales credit note"],
    // MUTATION (money 3): the payment's contact, and no other invoice.
    [[{ ...live, contact: { contactID: "contact-other" } }], "is for a different contact"],
    [[{ ...live, allocations: [{ invoice: { invoiceID: "inv-other" } }] }], "is allocated to another invoice"],
    [[live, { ...live, creditNoteID: "cn-other" }], "more than one credit note numbered"],
  ])("refuses %j with a reason", async (notes, reason) => {
    getCreditNotes.mockResolvedValue({ body: { creditNotes: notes } });
    await expect(verify()).rejects.toMatchObject({ status: 409, message: expect.stringContaining(reason) });
  });

  it("accepts a smaller note when the caller asks for at most the gap, and still refuses a larger one or nothing (#5269)", async () => {
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...live, total: 150 }] } });
    await expect(verifyHandMadeRefundNote({
      creditNoteNumber: "CN-0123", expectedAmountCents: 20_000, amountRule: "at-most", xeroInvoiceId: "inv-1", ownerXeroContactId: null, format: CLUB_FORMAT_TEST,
    })).resolves.toMatchObject({ amountCents: 15_000 });
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...live, total: 200 }] } });
    await expect(verifyHandMadeRefundNote({
      creditNoteNumber: "CN-0123", expectedAmountCents: 20_000, amountRule: "at-most", xeroInvoiceId: "inv-1", ownerXeroContactId: null, format: CLUB_FORMAT_TEST,
    })).resolves.toMatchObject({ amountCents: 20_000 });
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...live, total: 250 }] } });
    await expect(verifyHandMadeRefundNote({
      creditNoteNumber: "CN-0123", expectedAmountCents: 20_000, amountRule: "at-most", xeroInvoiceId: "inv-1", ownerXeroContactId: null, format: CLUB_FORMAT_TEST,
    })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("not at most $200.00") });
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...live, total: 0 }] } });
    await expect(verifyHandMadeRefundNote({
      creditNoteNumber: "CN-0123", expectedAmountCents: 20_000, amountRule: "at-most", xeroInvoiceId: "inv-1", ownerXeroContactId: null, format: CLUB_FORMAT_TEST,
    })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("not at most $200.00") });
  });

  it.each([
    ['CN-1" OR 1==1', `Type the credit note's number as Xero shows it, for example ${copy.EXAMPLE_CREDIT_NOTE_NUMBER}.`],
    ["CN-1\\", `Type the credit note's number as Xero shows it, for example ${copy.EXAMPLE_CREDIT_NOTE_NUMBER}.`],
    ["CN-0123 ", "The credit note number starts or ends with a space. Remove it and try again."],
    ["CN-1\t", "The credit note number starts or ends with a space. Remove it and try again."],
    ["CN-1\u0000", `Type the credit note's number as Xero shows it, for example ${copy.EXAMPLE_CREDIT_NOTE_NUMBER}.`],
    [" ", `Type the credit note's number as Xero shows it, for example ${copy.EXAMPLE_CREDIT_NOTE_NUMBER}.`],
    ["x".repeat(copy.HAND_MADE_CREDIT_NOTE_NUMBER_MAX + 1), `Type the credit note's number as Xero shows it, for example ${copy.EXAMPLE_CREDIT_NOTE_NUMBER}.`],
  ])("refuses unsafe number %j before any provider call or recording", async (number, message) => {
    await expect(verify(number)).rejects.toMatchObject({ status: 400, message });
    expect(callXeroApi).not.toHaveBeenCalled();
    expect(getCreditNotes).not.toHaveBeenCalled();
    expect(getInvoice).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("both request schemas preserve padding so the real verifier returns the correction", async () => {
    const { bankRefundVoidAnswerBodySchema } = await import("@/lib/bank-refund-void-answer");
    const { xeroOperationResolveBodySchema } = await import("@/lib/admin-xero-sync-schemas");
    const number = "CN-0123 ";
    const answer = bankRefundVoidAnswerBodySchema.parse({ answer: "recorded-in-xero", creditNoteNumber: number });
    const resolve = xeroOperationResolveBodySchema.parse({ reason: "  Checked Xero by hand  ", creditNoteNumber: number });
    expect(resolve).toMatchObject({ reason: "Checked Xero by hand" });
    for (const parsed of [answer.answer === "recorded-in-xero" ? answer.creditNoteNumber : undefined, resolve.creditNoteNumber]) {
      expect(parsed).toBe(number);
      await expect(verify(parsed)).rejects.toMatchObject({
        status: 400, message: "The credit note number starts or ends with a space. Remove it and try again.",
      });
    }
    expect(callXeroApi).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
  });

  describe("the note's currency (ALP-1123)", () => {
    const THIRTY = { ...live, total: 30 };
    const verifyThirty = (over: Partial<Parameters<typeof verifyHandMadeRefundNote>[0]> = {}) =>
      verifyHandMadeRefundNote({ creditNoteNumber: "CN-0123", expectedAmountCents: 3_000, xeroInvoiceId: "inv-1", ownerXeroContactId: null, format: CLUB_FORMAT_TEST, ...over });
    const noteIn = (currencyCode: unknown, over: object = {}) => getCreditNotes.mockResolvedValue({ body: { creditNotes: [{ ...THIRTY, currencyCode, ...over }] } });
    const invoiceIn = (currencyCode: unknown) => getInvoice.mockResolvedValue({ body: { invoices: [{ contact: { contactID: "contact-sam" }, currencyCode }] } });
    const organisationIn = (baseCurrency: string | null, readFailure: object | null = null) => connectedOrganisation.mockResolvedValue({ baseCurrency, readFailure });
    const WITHOUT_INVOICE = { xeroInvoiceId: null, ownerXeroContactId: "contact-sam" };
    const recorded = { creditNoteId: "cn-hand", amountCents: 3_000 };
    const REFUSED = {
      status: 409,
      message: "Credit note CN-0123 is in USD in Xero, not NZD, so it does not record this refund. Check the number. If it is the right one, void it in Xero (remove any payment on it first) and make one in NZD.",
    };
    beforeEach(() => organisationIn("USD"));

    it("MUTATION: refuses a US$30 note for an NZ$30 refund, naming both currencies, before its amount", async () => {
      invoiceIn("NZD");
      noteIn("USD");
      await expect(verifyThirty()).rejects.toMatchObject(REFUSED);
      await expect(verifyThirty({ amountRule: "at-most" })).rejects.toMatchObject(REFUSED);
      noteIn("USD", { total: 45 });
      await expect(verifyThirty()).rejects.toMatchObject(REFUSED);
    });

    it("still says first that a note is for another contact", async () => {
      invoiceIn("NZD");
      noteIn("USD", { contact: { contactID: "contact-other" } });
      await expect(verifyThirty()).rejects.toMatchObject({ message: expect.stringContaining("different contact") });
    });

    it("MUTATION: goes by the invoice's currency, never the organisation's or the club's own setting", async () => {
      clubFormatValues.mockResolvedValue({ ...CLUB_FORMAT_TEST, currencyCode: "NZD" });
      invoiceIn("AUD");
      noteIn("AUD");
      await expect(verifyThirty()).resolves.toMatchObject(recorded);
      noteIn("NZD");
      await expect(verifyThirty()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("is in NZD in Xero, not AUD") });
      expect(connectedOrganisation).not.toHaveBeenCalled();
      expect(clubFormatValues).not.toHaveBeenCalled();
    });

    it("reads nzd and NZD as one currency", async () => {
      invoiceIn("NZD");
      noteIn("nzd");
      await expect(verifyThirty()).resolves.toMatchObject(recorded);
    });

    it.each([undefined, null, "", "  ", "dollars", 3])("MUTATION: takes the note when either side's currency is %j, and still checks its amount", async (unknown) => {
      invoiceIn("NZD");
      noteIn(unknown);
      await expect(verifyThirty()).resolves.toMatchObject(recorded);
      // An invoice that does not say its currency is not replaced by the organisation (USD here).
      invoiceIn(unknown);
      noteIn("NZD");
      await expect(verifyThirty()).resolves.toMatchObject(recorded);
      expect(connectedOrganisation).not.toHaveBeenCalled();
      noteIn("NZD", { total: 45 });
      await expect(verifyThirty()).rejects.toMatchObject({ message: expect.stringContaining("is for $45.00 in Xero, not $30.00") });
    });

    it("MUTATION: goes by the organisation's base currency, not the club's setting, when the payment has no invoice", async () => {
      clubFormatValues.mockResolvedValue({ ...CLUB_FORMAT_TEST, currencyCode: "USD" });
      organisationIn("NZD");
      noteIn("USD", { allocations: [] });
      await expect(verifyThirty(WITHOUT_INVOICE)).rejects.toMatchObject(REFUSED);
      noteIn("NZD", { allocations: [] });
      await expect(verifyThirty(WITHOUT_INVOICE)).resolves.toMatchObject(recorded);
      // Read afresh each time: this process may still hold the organisation the club was connected to before.
      expect(connectedOrganisation.mock.calls).toEqual([[true], [true]]);
      connectedOrganisation.mockClear();
      noteIn(undefined, { allocations: [] });
      await expect(verifyThirty(WITHOUT_INVOICE)).resolves.toMatchObject(recorded);
      expect(connectedOrganisation).not.toHaveBeenCalled();
    });

    it.each([
      ["has no readable base currency", null, null],
      ["could not be read", null, { kind: "unavailable" }],
      ["could not be read again, so its last known currency is not relied on", "NZD", { kind: "unavailable" }],
    ])("MUTATION: never refuses the officer because the organisation %s", async (_why, baseCurrency, readFailure) => {
      organisationIn(baseCurrency, readFailure);
      noteIn("USD", { allocations: [] });
      await expect(verifyThirty(WITHOUT_INVOICE)).resolves.toMatchObject(recorded);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(expect.objectContaining({ readFailure, number: "CN-0123" }), expect.stringContaining("currency was not checked"));
    });

    it("refuses it through a bank refund's follow-up", async () => {
      invoiceIn("NZD");
      noteIn("USD");
      findUnique.mockResolvedValue({
        kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "bank-refund-void:pay-1:cn-1", amountCents: 3_000, payment: { xeroInvoiceId: "inv-1" },
        booking: { member: { xeroContactId: "contact-sam" }, organisation: null },
        reviewContext: copy.bankRefundVoidFollowUpReviewContext({
          voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: "CN-1", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l", retiredNotFoundInXero: false, refundRequestId: null }),
      });
      await expect(prepareBankRefundVoidAnswer({ taskId: "f", answer: { answer: "recorded-in-xero", creditNoteNumber: "CN-0123" }, format: CLUB_FORMAT_TEST })).rejects.toMatchObject(REFUSED);
    });
  });

  it("says Xero could not be reached, is busy on a rate limit, or has spent its daily limit, rather than guessing", async () => {
    getCreditNotes.mockRejectedValue(new Error("network"));
    await expect(verify()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("could not reach Xero") });
    getCreditNotes.mockRejectedValue(Object.assign(new Error("Too Many Requests"), { response: { statusCode: 429 } }));
    await expect(verify()).rejects.toMatchObject({ status: 409, message: "Xero is busy, try again in a minute." });
    // MUTATION (security low 1): the daily limit is its own message - a minute will not help.
    const { XeroDailyLimitError } = await import("@/lib/xero-api-client");
    getCreditNotes.mockRejectedValue(new XeroDailyLimitError(3_600, true));
    await expect(verify()).rejects.toMatchObject({ status: 409, message: "Xero's daily limit has been reached; try again tomorrow." });
  });

  it("prepares the answer only for a follow-up, at its own amount; a fresh note needs an invoice and no Xero call", async () => {
    getCreditNotes.mockResolvedValue({ body: { creditNotes: [live] } });
    const followUp = (xeroInvoiceId: string | null) => ({
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: "bank-refund-void:pay-1:cn-1",
      amountCents: 20_000,
      payment: { xeroInvoiceId },
      booking: { member: { xeroContactId: "contact-sam" }, organisation: null },
      reviewContext: copy.bankRefundVoidFollowUpReviewContext({
        voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: "CN-1", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l",
        retiredNotFoundInXero: false, refundRequestId: null }),
    });
    findUnique.mockResolvedValue(followUp("inv-1"));
    await expect(
      prepareBankRefundVoidAnswer({ taskId: "f", answer: { answer: "recorded-in-xero", creditNoteNumber: "CN-0123" }, format: CLUB_FORMAT_TEST }),
    ).resolves.toMatchObject({ answer: "recorded-in-xero", note: { creditNoteId: "cn-hand" } });
    getCreditNotes.mockClear();
    await expect(prepareBankRefundVoidAnswer({ taskId: "f", answer: { answer: "fresh-note" }, format: CLUB_FORMAT_TEST })).resolves.toEqual({ answer: "fresh-note" });
    expect(getCreditNotes).not.toHaveBeenCalled();
    // MUTATION (money 5): no invoice, no fresh note - the treasurer is told what to do.
    findUnique.mockResolvedValue(followUp(null));
    await expect(prepareBankRefundVoidAnswer({ taskId: "f", answer: { answer: "fresh-note" }, format: CLUB_FORMAT_TEST })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("no Xero invoice"),
    });

    findUnique.mockResolvedValue({ ...followUp("inv-1"), occurrenceKey: "edit-refund-hand-back:m", reviewContext: null });
    await expect(
      prepareBankRefundVoidAnswer({ taskId: "f", answer: { answer: "recorded-in-xero", creditNoteNumber: "CN-0123" }, format: CLUB_FORMAT_TEST }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("#4391: a refund request's fresh note is dated as the voided one was", () => {
  const task = {
    kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "bank-refund-void:pay-1:cn-1", amountCents: 35_000, paymentId: "pay-1",
    payment: { xeroInvoiceId: "inv-1" }, booking: { member: { xeroContactId: "contact-sam" }, organisation: null },
    reviewContext: copy.bankRefundVoidFollowUpReviewContext({
      voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: "CN-0456", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l", retiredNotFoundInXero: false, refundRequestId: "rr-1",
    }),
  };
  const fresh = () => prepareBankRefundVoidAnswer({ taskId: "f", answer: { answer: "fresh-note" }, format: CLUB_FORMAT_TEST });
  beforeEach(() => {
    vi.clearAllMocks();
    findUnique.mockResolvedValue(task);
  });

  const sentOn = (date: string) => raisingRow.mockResolvedValue({ id: "op", requestPayload: { creditNotes: [{ date }], refundRequestId: "rr-1" }, responsePayload: null });
  const inXero = (note: Record<string, unknown>) => getCreditNote.mockResolvedValue({ body: { creditNotes: [note] } });

  it("MUTATION: takes the date Xero holds, which may have been changed there since the app sent it", async () => {
    sentOn("2026-03-31");
    inXero({ status: "VOIDED", date: "2026-04-01T00:00:00" });
    await expect(fresh()).resolves.toEqual({ answer: "fresh-note", documentDate: "2026-04-01" });
    expect(getCreditNote).toHaveBeenCalledWith("tenant", "cn-1");
  });

  it("MUTATION: takes the date the app sent where Xero holds no such note, and refuses a hand-made one in words that can be acted on", async () => {
    getCreditNote.mockRejectedValue(JSON.stringify({ response: { statusCode: 404 }, body: {} }));
    sentOn("2026-03-14");
    await expect(fresh()).resolves.toEqual({ answer: "fresh-note", documentDate: "2026-03-14" });
    raisingRow.mockResolvedValue(null);
    await expect(fresh()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Make the credit note in Xero yourself") });
  });

  it("MUTATION: never dates it today: refused when neither says, and when Xero cannot be read, whatever the app sent", async () => {
    raisingRow.mockResolvedValue(null);
    inXero({ status: "VOIDED" });
    await expect(fresh()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no date") });
    sentOn("2026-03-14");
    getCreditNote.mockRejectedValue(new Error("offline"));
    await expect(fresh()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("could not reach Xero") });
  });
});

describe("recordHandMadeRefundNoteLink under the link's own row lock (#4288)", () => {
  const note = { creditNoteId: "cn-hand", creditNoteNumber: "CN-0123", amountCents: 20_000, status: "AUTHORISED", total: 200, updatedDateUTC: "2026-06-30T21:15:04.123Z" };
  /**
   * A transaction client for the real link funnel. `tracked` is what the
   * record read sees before the link lock; `stored` is the row as the funnel
   * reads it under that lock. A void that commits only under the lock shows
   * in `stored` alone. An explicit void holds the Payment row (#4200), so it
   * can commit before the record read and show in `tracked` as well.
   */
  function fakeTx(
    stored: { metadata: unknown; active: boolean } | null,
    resolvedRow: { id: string } | null = null,
    tracked: Array<{ localModel: string; localId: string; role: string; active: boolean; metadata: unknown }> = [],
  ) {
    // The link row as the funnel leaves it: the upsert's columns, then (#4445)
    // its one-statement metadata merge, applied by the shared double.
    let row: { id: string; active: boolean; metadata: unknown } | null = null;
    const upsert = vi.fn(async (args: { create: { active: boolean; metadata?: unknown }; update: { active: boolean; metadata?: unknown } }) => {
      row = stored
        ? { id: "link-1", active: args.update.active, metadata: "metadata" in args.update ? args.update.metadata : stored.metadata }
        : { id: "link-1", active: args.create.active, metadata: args.create.metadata ?? null };
      return { ...row };
    });
    const findResolvedRow = vi.fn(async () => resolvedRow);
    const tx = {
      $executeRaw: vi.fn(async (template: TemplateStringsArray, ...values: unknown[]) => {
        if (row && isLinkMetadataMergeStatement(template)) row.metadata = applyLinkMetadataMerge(row.metadata, readLinkMetadataMerge(values));
        return 1;
      }),
      xeroSyncOperation: { findFirst: findResolvedRow },
      payment: { findUnique: vi.fn(async () => ({ source: "INTERNET_BANKING", xeroRefundCreditNoteId: null })), updateMany: vi.fn() },
      xeroObjectLink: {
        findMany: vi.fn(async () => tracked),
        createMany: vi.fn(async () => ({ count: 0 })),
        findUnique: vi.fn(async () => stored),
        findUniqueOrThrow: vi.fn(async () => ({ ...row! })),
        updateMany: vi.fn(),
        upsert,
      },
    };
    return { tx: tx as never, upsert, findResolvedRow, written: () => row };
  }
  const record = (tx: never) => recordHandMadeRefundNoteLink(tx, { paymentId: "pay-1", taskId: "task-1", amountCents: 20_000, note });

  it("MUTATION (#4321): a note a credit-note create row records, resolved by hand or not yet SUCCEEDED, is refused, and nothing is written", async () => {
    const { tx, upsert, findResolvedRow } = fakeTx(null, { id: "op-resolved" });
    await expect(record(tx)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("CN-0123 is already recorded against another refund") });
    expect(upsert).not.toHaveBeenCalled();
    // Any payment's credit-note create naming the note by its id - never its
    // number (an old organisation's, or a reused one) - that a resolve could
    // still flip, or already has.
    expect(findResolvedRow).toHaveBeenCalledWith({
      where: {
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn-hand",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        OR: [{ manuallyResolvedAt: { not: null } }, { status: { not: "SUCCEEDED" } }],
      },
      select: { id: true },
    });
  });

  it("records the checked note live, stamped with its Xero timestamp", async () => {
    const { tx, upsert, written } = fakeTx(null);
    await record(tx);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ active: true }) }));
    expect(written()).toEqual(expect.objectContaining({
      active: true,
      metadata: expect.objectContaining({ status: "AUTHORISED", providerUpdatedAt: "2026-06-30T21:15:04.123Z", perDelta: true, handBackTaskId: "task-1" }),
    }));
  });

  it("MUTATION (#4200): this payment's own voided mirror, already visible to the record read, is still the voided-while-recording refusal", async () => {
    const metadata = { status: "VOIDED", total: 200, providerUpdatedAt: "2026-06-30T22:00:00.000Z" };
    const { tx } = fakeTx(
      { metadata, active: false },
      null,
      [{ localModel: "Payment", localId: "pay-1", role: "REFUND_CREDIT_NOTE", active: false, metadata }],
    );
    await expect(record(tx)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("CN-0123 was voided in Xero while this answer was being recorded") });
  });

  it("MUTATION (#5233, PR #5648 review): this payment's own link retired because Xero did not hold the note is refused as retired, never voided, and nothing is written", async () => {
    // The runbook's case: retired against the wrong organisation, the nightly
    // follow-up took the bank refund back out, then the note turned up and the
    // treasurer answered with its number. Without the pre-check the write keeps
    // the DELETED row and throws the voided-while-recording refusal.
    const metadata = {
      status: "DELETED", total: 200, providerUpdatedAt: null,
      retiredNotFoundInXero: { tenantId: "tenant-other", organisationName: "Another org", actorId: "officer-1", recounted: true },
    };
    const { tx, upsert } = fakeTx(
      { metadata, active: false },
      null,
      [{ localModel: "Payment", localId: "pay-1", role: "REFUND_CREDIT_NOTE", active: false, metadata }],
    );
    const refused = await record(tx).then(() => null, (error: unknown) => error as { status: number; message: string });
    expect(refused).toMatchObject({
      status: 409,
      message:
        "Credit note CN-0123 was retired here because Xero did not hold it when it was checked, but Xero holds it now, so it cannot record this refund and nothing was recorded. Do not make a new credit note in Xero or choose a fresh one for this refund: a second note would record the one refund twice. Leave this item open and use Undo retirement instead, on the note's open item or on the booking's Sync from Xero now list. The app checks the note against Xero first and closes any open re-confirmation item for you.",
    });
    expect(refused!.message).not.toContain("voided");
    // It never sends the treasurer to make a second note for the one refund.
    expect(refused!.message).not.toMatch(/make a new credit note in Xero and answer|choose a fresh note/);
    expect(refused!.message).not.toContain("cn-hand");
    expect(upsert).not.toHaveBeenCalled();
  });

  it("MUTATION (#5233, PR #5648 review): another payment's retired link for the answered note is still already recorded, not the retired refusal", async () => {
    // Pins the pre-check's own-payment scope (`refuseRetiredOwnRefundNote`): drop it and this reads as retired.
    const metadata = {
      status: "DELETED", total: 200, providerUpdatedAt: null,
      retiredNotFoundInXero: { tenantId: "tenant-other", organisationName: "Another org", actorId: "officer-1", recounted: true },
    };
    const { tx, upsert } = fakeTx(null, null, [{ localModel: "Payment", localId: "pay-other", role: "REFUND_CREDIT_NOTE", active: false, metadata }]);
    await expect(record(tx)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("CN-0123 is already recorded against another refund") });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("a voided mirror on another payment is still already recorded, and nothing is written", async () => {
    const metadata = { status: "VOIDED", total: 200 };
    const { tx, upsert } = fakeTx(
      null,
      null,
      [{ localModel: "Payment", localId: "pay-other", role: "REFUND_CREDIT_NOTE", active: false, metadata }],
    );
    await expect(record(tx)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("CN-0123 is already recorded against another refund") });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("MUTATION (re-check): a void that committed after the check is refused under the lock, so the completion rolls back", async () => {
    // Stamped earlier or not at all: a recorded void always wins over a live reading.
    for (const providerUpdatedAt of ["2026-06-30T22:00:00.000Z", undefined]) {
      const { tx } = fakeTx({ metadata: { status: "VOIDED", total: 200, ...(providerUpdatedAt ? { providerUpdatedAt } : {}) }, active: false });
      await expect(record(tx)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("CN-0123 was voided in Xero while this answer was being recorded") });
    }
  });

  it("a newer reading recorded meanwhile that leaves the link inactive is refused too", async () => {
    const { tx } = fakeTx({ metadata: { status: "PAID", total: 200, providerUpdatedAt: "2026-06-30T22:00:00.000Z" }, active: false });
    await expect(record(tx)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed in Xero") });
  });

  it("MUTATION (review 4): a newer reading kept on an ACTIVE row is refused too - the answer's keys were never written", async () => {
    // The stored row is live and active (an inbound reading newer than the
    // treasurer's check): the funnel keeps it whole, so `handBackTaskId` and
    // the other keys of this answer would be silently lost.
    const { tx, written } = fakeTx({ metadata: { status: "PAID", total: 200, providerUpdatedAt: "2026-06-30T22:00:00.000Z" }, active: true });
    await expect(record(tx)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed in Xero") });
    expect(written()!.metadata).not.toHaveProperty("handBackTaskId");
  });
});

describe("the follow-up's copy (#4162)", () => {
  it("round-trips the context it stores, and refuses a partial one", () => {
    const context = {
      voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: null, voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l",
      retiredNotFoundInXero: true, refundRequestId: null,
    };
    expect(copy.readBankRefundVoidFollowUpContext(copy.bankRefundVoidFollowUpReviewContext(context))).toEqual(context);
    // A follow-up stored before #5233 has no flag: its note was voided in Xero.
    const older = { voidedCreditNoteId: "cn-1", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l" };
    expect(copy.readBankRefundVoidFollowUpContext({ bankRefundVoidFollowUp: older })).toMatchObject({ retiredNotFoundInXero: false });
    expect(copy.readBankRefundVoidFollowUpContext({ bankRefundVoidFollowUp: { voidedCreditNoteId: "cn-1" } })).toBeNull();
    expect(copy.readBankRefundVoidFollowUpContext(null)).toBeNull();
  });

  it("MUTATION (#4391, rollback): a refund request's context is read here, and holds nothing under the key an older app version reads", () => {
    const context = {
      voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: "CN-0456", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l",
      retiredNotFoundInXero: false, refundRequestId: "rr-1",
    };
    const stored = copy.bankRefundVoidFollowUpReviewContext(context);
    expect(copy.readBankRefundVoidFollowUpContext(stored)).toEqual(context);
    // v0.15's reader takes `bankRefundVoidFollowUp` alone: null, so its completion is refused and no payment-wide note is raised.
    expect(stored).not.toHaveProperty("bankRefundVoidFollowUp");
    expect(Object.keys(stored)).toEqual(["refundRequestVoidFollowUp"]);
    // One naming no request is not taken for a payment's own.
    expect(copy.readBankRefundVoidFollowUpContext({ refundRequestVoidFollowUp: { ...context, refundRequestId: null } })).toBeNull();
    expect(copy.readBankRefundVoidFollowUpContext(copy.withFollowUpNoteNotRetired(copy.bankRefundVoidFollowUpReviewContext({ ...context, retiredNotFoundInXero: true })))).toEqual(context);
  });

  it("MUTATION (#4391): a request's fresh note is said to keep the voided note's day, the payment's own to take today", () => {
    expect(copy.bankRefundVoidAnswerCopy(false)["fresh-note"].help).toMatch(/dated today\.$/);
    expect(copy.bankRefundVoidAnswerCopy(true)["fresh-note"].help).toContain("dated the same day as the note it replaces");
    // Earlier releases told officers to make the replacement by hand, and the app does not know of it.
    expect(copy.bankRefundVoidAnswerCopy(true)["fresh-note"].help).toContain("if someone already made a replacement, choose the next answer instead");
    expect(copy.bankRefundVoidAnswerCopy(false)["fresh-note"].help).not.toContain("Look in Xero first");
    expect(copy.bankRefundVoidAnswerCopy(true)["fresh-note"].help).not.toContain("today");
    expect(copy.bankRefundVoidCompletionMessage("fresh-note", null, true)).toContain("dated the same day as the note it replaces");
    expect(copy.bankRefundVoidCompletionMessage("fresh-note")).toContain("dated today");
  });

  it("asks the owner's one question", () => {
    const parts = { bookingReference: "B-123", amount: "$200.00", memberName: "Sam Lee", creditNoteNumber: "CN-0456", voidedOn: "14 Oct 2026" };
    expect(copy.bankRefundVoidQuestion({ ...parts, retiredNotFoundInXero: false }))
      .toBe("Booking B-123: $200.00 to Sam Lee. Its Xero credit note CN-0456 was found voided on 14 Oct 2026, so it's back on this list. Has the $200.00 gone to the member?");
  });

  it("#5233: never calls a note an operator retired because Xero does not hold it voided", () => {
    const parts = { bookingReference: "B-123", amount: "$200.00", memberName: "Sam Lee", creditNoteNumber: "CN-0456", voidedOn: "14 Oct 2026" };
    expect(copy.bankRefundVoidQuestion({ ...parts, retiredNotFoundInXero: true }))
      .toBe("Booking B-123: $200.00 to Sam Lee. Its Xero credit note CN-0456 was retired on 14 Oct 2026 because Xero does not hold it, so it's back on this list. Has the $200.00 gone to the member?");
    expect(copy.bankRefundVoidAnswerRequiredMessage(true)).toContain("its Xero credit note was retired because Xero does not hold it.");
    expect(copy.bankRefundVoidAnswerRequiredMessage(true)).not.toContain("voided");
    expect(copy.bankRefundVoidAnswerRequiredMessage(false)).toContain("its Xero credit note was found voided.");
  });

  it("#5233: completing a follow-up without an answer is refused in its own note's wording, and an answer to a task that asked none is refused", async () => {
    const context = { voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: "CN-0456", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l" };
    const task = (reviewContext: unknown, occurrenceKey = "bank-refund-void:pay-1:cn-1:line-1") => ({
      id: "task-1", kind: "CANCELLED_BOOKING_HAND_BACK" as const, occurrenceKey, reviewContext, booking: { payment: { xeroInvoiceId: "inv-1" } },
    });
    const retiredLink = { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", role: "REFUND_CREDIT_NOTE",
      metadata: { status: "DELETED", retiredNotFoundInXero: { tenantId: "tenant", actorId: "officer-1" } } };
    const refusal = async (input: { task: ReturnType<typeof task>; answer?: null | { answer: "fresh-note"; amountCents: number }; links?: unknown[] }) => {
      const store = { xeroObjectLink: { findMany: async () => input.links ?? [] } };
      const error = await recordBankRefundVoidAnswerInTransaction({ task: input.task, route: null, answer: (input.answer ?? null) as never, actingMemberId: "officer-1", format: CLUB_FORMAT_TEST, store: store as never })
        .then(() => null, (thrown: { message: string; status: number }) => thrown);
      return error && { message: error.message, status: error.status };
    };
    const raisedRetired = task(copy.bankRefundVoidFollowUpReviewContext({ ...context, retiredNotFoundInXero: true, refundRequestId: null }));
    expect(await refusal({ task: raisedRetired, links: [retiredLink] })).toEqual({ message: copy.bankRefundVoidAnswerRequiredMessage(true), status: 400 });
    // #5678: voided in Xero since, or no longer on record: the answer is still asked for, in a voided note's wording.
    const voidedSince = { ...retiredLink, metadata: { ...retiredLink.metadata, status: "VOIDED" } };
    for (const links of [[voidedSince], []]) {
      expect(await refusal({ task: raisedRetired, links })).toEqual({ message: copy.bankRefundVoidAnswerRequiredMessage(false), status: 400 });
    }
    // A follow-up stored before #5233, or with no readable context, was voided in Xero.
    expect(await refusal({ task: task({ bankRefundVoidFollowUp: context }) })).toEqual({ message: copy.bankRefundVoidAnswerRequiredMessage(false), status: 400 });
    expect(await refusal({ task: task(null) })).toEqual({ message: copy.bankRefundVoidAnswerRequiredMessage(false), status: 400 });
    expect(await refusal({ task: task(null, "hand-back:pay-1"), answer: { answer: "fresh-note", amountCents: 20_000 } }))
      .toEqual({ message: copy.BANK_REFUND_VOID_ANSWER_NOT_ASKED_MESSAGE, status: 400 });
    // An ordinary task with no answer is not this writer's to refuse.
    expect(await refusal({ task: task(null, "hand-back:pay-1") })).toBeNull();
  });
});

describe("the refund list's payload marks a bank refund to re-confirm (#4162)", () => {
  it("carries the voided note's number and date", async () => {
    const { toOpenManualRefundTaskPayload } = await import("@/lib/manual-refund-task-queue-payload");
    const row = {
      id: "follow-up-1", bookingId: "booking-1", amountCents: 20_000, raisedAmountCents: 20_000, kind: "CANCELLED_BOOKING_HAND_BACK" as const,
      paymentId: "pay-1", payment: null, lateCaptureApprovalIntentId: null, partPaymentReviewPaymentId: null,
      partPaymentReviewXeroPaidAt: null, partPaymentReviewXeroPaidCents: null,
      occurrenceKey: "bank-refund-void:pay-1:cn-1",
      reviewContext: copy.bankRefundVoidFollowUpReviewContext({
        voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: "CN-0456", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "t", reversedLineId: "l",
        retiredNotFoundInXero: true, refundRequestId: null }),
      reason: "r", createdAt: new Date("2026-07-01T00:00:00.000Z"),
      booking: {
        checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"), member: { firstName: "Sam", lastName: "Lee" },
        organisation: null, memberId: "sam", deletedAt: null, status: "CANCELLED" as const, payment: null,
      },
    };
    expect(toOpenManualRefundTaskPayload(row as never, null)).toMatchObject({
      bankRefundVoidFollowUp: { voidedCreditNoteNumber: "CN-0456", voidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: true },
      editRefundHandBack: false,
    });
    expect(toOpenManualRefundTaskPayload({ ...row, occurrenceKey: "edit-refund-hand-back:m", reviewContext: null } as never, null).bankRefundVoidFollowUp).toBeNull();
  });
});

describe("reconcileHandMadeNoteAfterRecording (#4162, #4421)", () => {
  const note = { creditNoteId: "cn-hand", creditNoteNumber: "CN-0123" };
  const context = { alertKey: "bank-refund-void-hand-made-note", recordedFor: "a re-confirmed bank refund" };

  beforeEach(() => {
    vi.clearAllMocks();
    notifyXeroSyncError.mockResolvedValue(undefined);
  });

  it("raises nothing when the re-read and its recount both finish", async () => {
    reconcileXeroCreditNote.mockResolvedValue({ handled: true, kind: "CREDIT_NOTE" });
    await reconcileHandMadeNoteAfterRecording(note, context);
    expect(reconcileXeroCreditNote).toHaveBeenCalledWith("cn-hand");
    expect(notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("MUTATION: alerts a person when the re-read's refunded-total recount was left unwritten, which nothing retries (#4095 review, item 4)", async () => {
    reconcileXeroCreditNote.mockResolvedValue({ handled: true, kind: "CREDIT_NOTE", recountLeftUnsettled: "lost its claim twice" });
    await reconcileHandMadeNoteAfterRecording(note, context);
    expect(notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: "refund-ledger-divergence",
        operation: "bank-refund-void-hand-made-note:recount:cn-hand",
        errorMessage: expect.stringContaining("CN-0123"),
      }),
    );
  });

  it("alerts a person when the re-read fails, never the caller", async () => {
    reconcileXeroCreditNote.mockRejectedValue(new Error("Xero down"));
    await expect(reconcileHandMadeNoteAfterRecording(note, context)).resolves.toBe(false);
    expect(notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({ operation: "bank-refund-void-hand-made-note:cn-hand" }));
  });
});
