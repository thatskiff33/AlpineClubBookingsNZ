/**
 * ALP-1102 (`INV-INT-054`, `INV-PAY-151`): what "Resolve by hand" decides on a
 * failed card refund's reversal, on a fake row, its links and a fake Xero: each
 * refusal and each answer it takes. The locks, the races and the cover sums are
 * proven on real PostgreSQL (`card-refund-void-hand-resolved-reversal.realdb.test.ts`).
 */
import type { XeroSyncOperation } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Link { active: boolean; localId: string; xeroObjectType: string; xeroObjectId: string; xeroObjectNumber?: string; role: string; metadata: Record<string, unknown> }

const world = vi.hoisted(() => ({
  row: null as unknown,
  links: [] as unknown[],
  /** Where the invoice is used besides links, by model. */
  usedBy: null as string | null,
  /** Another session's write, between the read of Xero and the claim. */
  beforeClaim: undefined as undefined | (() => void),
  loseClaim: false,
  /** What the row's guarded claim asked to match. */
  claimedWhere: vi.fn(),
  target: null as unknown,
  invoices: vi.fn(),
  invoice: vi.fn(),
  organisation: vi.fn(),
  retrying: false,
  precheck: null as string | null,
  askedAgainCents: 0,
  busy: undefined as undefined | (() => Error),
  reconcile: vi.fn(),
  alert: vi.fn(),
}));
const row = () => world.row as XeroSyncOperation;
const links = () => world.links as Link[];

vi.mock("@/lib/prisma", () => {
  const usedBy = (model: string) => async () => (world.usedBy === model ? { id: "used" } : null);
  const db = {
    $executeRaw: async () => 0,
    xeroSyncOperation: {
      findUnique: async () => world.row && { ...row() },
      findUniqueOrThrow: async () => ({ ...row() }),
      findFirst: usedBy("operation"),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        world.claimedWhere(where);
        if (world.loseClaim) return { count: 0 };
        Object.assign(row(), data);
        return { count: 1 };
      },
    },
    xeroObjectLink: {
      findMany: async ({ where }: { where: { localId?: string | { in: string[] }; role: string } }) =>
        links().filter((link) => link.role === where.role && (typeof where.localId === "string" ? link.localId === where.localId : (where.localId?.in.includes(link.localId) ?? true))),
      findFirst: async ({ where }: { where: { xeroObjectId?: string; role?: string } }) => links().find((link) => (!where.xeroObjectId || link.xeroObjectId === where.xeroObjectId) && (!where.role || link.role === where.role)) ?? null,
    },
    booking: { findFirst: async () => ({ id: "clxbbbbb2222" }) },
    payment: { findFirst: usedBy("payment"), findUniqueOrThrow: async () => ({ id: "pay-1", bookingId: "booking-1", refundedAmountCents: 5_000 }) },
    paymentTransaction: { findFirst: usedBy("transaction") },
    memberSubscription: { findFirst: usedBy("subscription") },
    membershipSubscriptionCharge: { findFirst: async () => null },
  };
  return {
    prisma: {
      ...db,
      $transaction: async (run: (tx: typeof db) => Promise<unknown>) => {
        world.beforeClaim?.();
        if (world.busy) throw world.busy();
        return run(db);
      },
    },
  };
});
vi.mock("@/lib/bank-refund-void-answer", () => ({ readPaymentHandMadeNoteExpectation: async () => world.target, RESOLVED_OPERATION_LINK_KEY: "resolvedOperationId" }));
vi.mock("@/lib/card-refund-void-settle", () => ({ askAgainForReturnedMoney: async () => world.askedAgainCents }));
vi.mock("@/lib/club-format-server", async () => ({ clubFormatValues: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: async () => undefined }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAuthenticatedXeroClient: async () => ({ tenantId: "tenant", xero: { accountingApi: { getInvoices: (...args: unknown[]) => world.invoices(...args), getInvoice: (...args: unknown[]) => world.invoice(...args) } } }),
  callXeroApi: async (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/xero-organisation", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-organisation")), getXeroConnectedOrganisation: async (...args: unknown[]) => world.organisation(...args) }));
vi.mock("@/lib/admin-alert-once-replayable", () => ({ sendReplayableAdminAlertOnceEver: async (...args: unknown[]) => world.alert(...args) }));
vi.mock("@/lib/xero-inbound/invoice", () => ({ reconcileXeroInvoice: async (...args: unknown[]) => world.reconcile(...args) }));
vi.mock("@/lib/xero-operation-resolve-guards", () => ({ findRetryRunningOrSince: async () => (world.retrying ? { id: "retry" } : null), resolvePrecheckRefusal: async () => world.precheck }));
vi.mock("@/lib/xero-refund-credit-note-gap", () => ({ readRefundCreditNoteGap: async () => ({ cardNoteRaisableCents: 0 }) }));
vi.mock("@/lib/xero-sync", () => ({ upsertXeroObjectLink: async (link: Link) => void links().push(link) }));

import { namedReversalInvoiceId, responsePayloadStating, saysNoReversalInvoiceWasMade } from "@/lib/xero-card-refund-reversal-outbox";
import {
  NO_LIVE_REVERSAL_ADVICE,
  REPLACE_REVERSAL_BEFORE_VOIDING_NOTES,
  REPLACE_REVERSAL_NONE_REFUSED_MESSAGE,
  REPLACE_REVERSAL_NOTICE,
  RESOLVE_REVERSAL_ALREADY_SAID_NONE_MESSAGE,
  RESOLVE_REVERSAL_ANSWER_REQUIRED_MESSAGE,
  RESOLVE_REVERSAL_BUSY_MESSAGE,
  RESOLVE_REVERSAL_CHANGED_MESSAGE,
  RESOLVE_REVERSAL_NAMED_INVOICE_LIVE_MESSAGE,
  RESOLVE_REVERSAL_NOT_ASKED_MESSAGE,
  RESOLVE_REVERSAL_NUMBER_EDGE_SPACE_MESSAGE,
  RESOLVE_REVERSAL_ONE_ANSWER_MESSAGE,
  RESOLVE_REVERSAL_SAID_NONE_MESSAGE,
  RESOLVE_REVERSAL_STALE_MESSAGE,
  reversalInvoiceForAnotherRefundMessage,
} from "@/lib/xero-resolve-reversal-copy";
import { answerReversalResolve, readResolveReversalPrompts, resolveReversalInvoice } from "@/lib/xero-resolve-reversal-invoice";

const CODE = "REVERSAL_INVOICE_UNRECORDED";
const ROLE = "CARD_REFUND_REVERSAL_INVOICE";
const AT = new Date("2026-06-30T00:00:00.000Z");
const MADE = { invoiceID: "inv-hand", invoiceNumber: "INV-7", status: "AUTHORISED", type: "ACCREC", total: 30, date: "2026-06-30", contact: { contactID: "contact-owner" } };
const NAMING = { lastErrorCode: CODE, lastErrorMessage: "Do not retry.", responsePayload: responsePayloadStating({ kept: 1 }, { unrecordedInvoiceId: "inv-late" }) };

const reversalLink = (xeroObjectId: string, closeTaskId: string, localId = "pay-1"): Link => ({ active: true, localId, xeroObjectType: "INVOICE", xeroObjectId, role: ROLE, metadata: { closeTaskId } });
/** As Xero's void leaves it: off, with the status. `active` can come back on by itself. */
const voided = (xeroObjectId: string, closeTaskId = "close-1", over: { active?: boolean; status?: string } = {}): Link => ({ ...reversalLink(xeroObjectId, closeTaskId), active: over.active ?? false, metadata: { closeTaskId, status: over.status ?? "VOIDED" } });
const give = (offered: { reversalInvoiceNumber?: string; noReversalInvoiceMade?: true; operationUpdatedAt?: string; creditNoteNumber?: string }) =>
  resolveReversalInvoice({ operation: { ...row() }, offered: { operationUpdatedAt: row().updatedAt.toISOString(), ...offered }, readAt: AT, reason: "Made in Xero", resolvedById: "officer-1" });
const number = (reversalInvoiceNumber = "INV-7") => give({ reversalInvoiceNumber });
const none = () => give({ noReversalInvoiceMade: true });
const refusal = (message: string | RegExp, status = 409) => ({ refused: { status, message: typeof message === "string" ? message : expect.stringMatching(message) } });
/** Xero's answer on the invoice the row names. */
const xeroShowsNamed = (status: string | null) => world.invoice.mockResolvedValue({ body: { invoices: status ? [{ status }] : [] } });
const untouched = () => expect(row()).toMatchObject({ manuallyResolvedAt: null, xeroObjectId: null });

beforeEach(() => {
  world.row = {
    id: "op-1", queueType: ROLE, status: "FAILED", localModel: "Payment", localId: "pay-1", updatedAt: AT, startedAt: AT,
    requestPayload: { queueType: ROLE, bookingId: "booking-1", paymentId: "pay-1", closeTaskId: "close-1", amountCents: 3_000, closedOn: "2026-06-29" },
    responsePayload: null, manuallyResolvedAt: null, manuallyResolvedReason: null, manuallyResolvedById: null,
    lastErrorCode: "VALIDATION", lastErrorMessage: "Xero refused it", xeroObjectType: null, xeroObjectId: null, xeroObjectNumber: null, xeroObjectUrl: null,
  };
  Object.assign(world, { links: [], usedBy: null, beforeClaim: undefined, loseClaim: false, retrying: false, precheck: null, askedAgainCents: 0, busy: undefined });
  world.target = { bookingId: "booking-1", ownerXeroContactId: "contact-owner", xeroInvoiceId: null };
  world.invoices.mockReset().mockResolvedValue({ body: { invoices: [MADE] } });
  world.invoice.mockReset();
  world.organisation.mockReset().mockResolvedValue({ baseCurrency: "USD", readFailure: null });
  world.reconcile.mockReset().mockResolvedValue(undefined);
  world.alert.mockReset();
  world.claimedWhere.mockReset();
});

describe("which rows ask, and for what (ALP-1102)", () => {
  it("asks on a failed reversal with no invoice on record, and says what was said", async () => {
    const other = { ...row(), id: "op-other", queueType: "BOOKING_INVOICE" };
    const saidNone = { ...row(), id: "op-none", manuallyResolvedAt: AT, responsePayload: responsePayloadStating(null, { noneMadeAt: AT }) };
    const linked = { ...row(), id: "op-linked", requestPayload: { ...(row().requestPayload as object), closeTaskId: "close-2" } };
    world.links = [reversalLink("inv-2", "close-2")];
    const prompt = await readResolveReversalPrompts([row(), other, saidNone, linked]);
    expect(prompt("op-1")).toEqual({ resolveReversalInvoiceAmountCents: 3_000, replaceReversalInvoiceAmountCents: null, reversalSaidNoneMade: false, reversalReplacedByInvoiceNumber: null });
    expect(prompt("op-none")).toEqual({ resolveReversalInvoiceAmountCents: 3_000, replaceReversalInvoiceAmountCents: null, reversalSaidNoneMade: true, reversalReplacedByInvoiceNumber: null });
    for (const id of ["op-other", "op-linked"]) expect(prompt(id).resolveReversalInvoiceAmountCents).toBeNull();
    expect((await readResolveReversalPrompts([other]))("op-other").resolveReversalInvoiceAmountCents).toBeNull();
  });

  it("leaves any other row to the ordinary resolve, and refuses an answer it did not ask for", async () => {
    row().queueType = "BOOKING_INVOICE";
    expect(await give({})).toBeNull();
    expect(await none()).toEqual(refusal(RESOLVE_REVERSAL_NOT_ASKED_MESSAGE));
  });

  it("leaves one whose invoice is on record to the ordinary resolve, and refuses a second number", async () => {
    world.links = [{ ...reversalLink("inv-1", "close-1"), xeroObjectNumber: "INV-1" }];
    expect(await give({})).toBeNull();
    expect(await number()).toEqual(refusal(/already on record as INV-1, and another number can replace it only once the app has heard that it was voided/));
  });

  describe("MUTATION: one whose invoice is on record with no Stripe receipt is read in Xero first, as no Retry comes after a resolve", () => {
    const report = () => JSON.stringify(world.alert.mock.calls);
    beforeEach(() => {
      row().status = "PARTIAL";
      world.links = [reversalLink("inv-1", "close-1")];
    });

    it("says nothing of a live one", async () => {
      expect(await give({})).toBeNull();
      expect(world.reconcile).toHaveBeenCalledWith("inv-1", expect.anything());
      expect(world.alert).not.toHaveBeenCalled();
    });

    it("tells the officers of one voided in Xero, found by this read or before it", async () => {
      world.reconcile.mockImplementation(async () => void Object.assign(links()[0]!, { active: false, metadata: { closeTaskId: "close-1", status: "VOIDED" } }));
      expect(await give({})).toBeNull();
      expect(report()).toMatch(/counts again, unless it was voided too\. If you made another invoice in its place, open the operation under Xero operations and press.*If none is live there, .*Xero stays over-credited/);
      expect(report()).toContain("xero-success-after-resolution:op-1:voided-before-receipt:inv-1");
      world.reconcile.mockClear();
      world.alert.mockClear();
      expect(await give({})).toBeNull();
      expect(world.reconcile).not.toHaveBeenCalled();
      expect(report()).toContain("Xero id inv-1");
    });

    it("tells the officers of one it cannot read", async () => {
      world.reconcile.mockRejectedValue(new Error("down"));
      expect(await give({})).toBeNull();
      expect(report()).toContain("could not be read again from Xero");
      expect(report()).toContain("xero-success-after-resolution:op-1:unread:inv-1");
    });

    it("leaves one with its receipt on record alone, and reads nothing for an answer it refuses or a row already resolved", async () => {
      await number();
      row().manuallyResolvedAt = AT;
      await give({});
      row().manuallyResolvedAt = null;
      links().push({ ...reversalLink("xpay-1", "close-1"), role: "CARD_REFUND_REVERSAL_PAYMENT" });
      expect(await give({})).toBeNull();
      expect(world.reconcile).not.toHaveBeenCalled();
    });
  });

  it("refuses no answer, both answers, a credit note's number, and none said twice", async () => {
    expect(await give({})).toEqual(refusal(RESOLVE_REVERSAL_ANSWER_REQUIRED_MESSAGE, 400));
    expect(await give({ reversalInvoiceNumber: "INV-7", noReversalInvoiceMade: true })).toEqual(refusal(RESOLVE_REVERSAL_ONE_ANSWER_MESSAGE, 400));
    expect(await give({ creditNoteNumber: "CN-1" })).toMatchObject({ refused: { status: 409 } });
    untouched();
    Object.assign(row(), { manuallyResolvedAt: AT, responsePayload: responsePayloadStating(null, { noneMadeAt: AT }) });
    expect(await give({})).toBeNull();
    expect(await none()).toEqual(refusal(RESOLVE_REVERSAL_ALREADY_SAID_NONE_MESSAGE));
  });

  it("refuses an answer to a row that changed since the officer opened it, or that its queue is not done with", async () => {
    expect(await give({ noReversalInvoiceMade: true, operationUpdatedAt: "2026-06-01T00:00:00.000Z" })).toEqual(refusal(RESOLVE_REVERSAL_STALE_MESSAGE));
    world.precheck = "A retry is running.";
    expect(await none()).toEqual(refusal("A retry is running."));
    untouched();
  });
});

describe("the officer's invoice, read from Xero (ALP-1102)", () => {
  it.each([
    ["Xero has no such number", { invoiceNumber: "INV-8" }, /has no invoice numbered/],
    ["it is a draft", { status: "DRAFT" }, /is draft in Xero/],
    ["it is a bill", { type: "ACCPAY" }, /is not a sales invoice/],
    ["it is for another contact", { contact: { contactID: "someone-else" } }, /different contact/],
    ["it has no contact", { contact: undefined }, /different contact/],
    ["it is for two refunds together", { total: 45 }, /is for \$45\.00 in Xero, not \$30\.00.*void it in Xero \(remove any payment on it first\) and make one for each/],
    ["its amount cannot be read", { total: undefined }, /an amount the app cannot read/],
  ])("refuses it when %s", async (_why, over, message) => {
    world.invoices.mockResolvedValue({ body: { invoices: [{ ...MADE, ...over }] } });
    expect(await number()).toEqual(refusal(message));
    untouched();
  });

  it("refuses the booking's own invoice, and takes the contact of that invoice too", async () => {
    world.target = { bookingId: "booking-1", ownerXeroContactId: null, xeroInvoiceId: "inv-hand" };
    world.invoice.mockResolvedValue({ body: { invoices: [{ contact: { contactID: "contact-owner" } }] } });
    expect(await number()).toEqual(refusal(/is the booking's own invoice/));
    world.target = { bookingId: "booking-1", ownerXeroContactId: null, xeroInvoiceId: "inv-booking" };
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand" } });
  });

  it("ALP-1198: refuses one whose reference names another booking, and takes this booking's", async () => {
    world.target = { bookingId: "clxaaaaa1111", ownerXeroContactId: "contact-owner", xeroInvoiceId: null };
    world.invoices.mockResolvedValue({ body: { invoices: [{ ...MADE, reference: "Failed card refund back in Stripe, booking clxbbbbb, closed 2026-07-01" }] } });
    expect(await number()).toEqual(refusal(/is for another booking.*does not reverse this refund/));
    untouched();
    world.invoices.mockResolvedValue({ body: { invoices: [{ ...MADE, reference: "Failed card refund back in Stripe, booking clxaaaaa, closed 2026-07-01" }] } });
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand" } });
  });

  it("refuses it with no contact to check against, no payment, a number Xero cannot search, or no answer from Xero", async () => {
    world.target = { bookingId: "booking-1", ownerXeroContactId: null, xeroInvoiceId: null };
    expect(await number()).toEqual(refusal(/cannot be checked/));
    world.target = null;
    expect(await number()).toEqual(refusal(/no longer exists/));
    world.target = { bookingId: "booking-1", ownerXeroContactId: "contact-owner", xeroInvoiceId: null };
    expect(await number(" INV-7")).toEqual(refusal(RESOLVE_REVERSAL_NUMBER_EDGE_SPACE_MESSAGE, 400));
    world.invoices.mockRejectedValue(new Error("socket hang up"));
    expect(await number()).toEqual(refusal(/could not reach Xero to check that invoice/));
    untouched();
  });
});

describe("the currency of the officer's invoice (ALP-1123)", () => {
  const madeIn = (currencyCode: unknown, over: object = {}) => world.invoices.mockResolvedValue({ body: { invoices: [{ ...MADE, currencyCode, ...over }] } });
  const bookingIn = (currencyCode: unknown) => {
    world.target = { bookingId: "booking-1", ownerXeroContactId: "contact-owner", xeroInvoiceId: "inv-booking" };
    world.invoice.mockResolvedValue({ body: { invoices: [{ contact: { contactID: "contact-owner" }, currencyCode }] } });
  };
  const organisationIn = (baseCurrency: string | null, readFailure: object | null = null) => world.organisation.mockResolvedValue({ baseCurrency, readFailure });
  const REFUSED = refusal("Invoice INV-7 is in USD in Xero, not NZD, so it does not reverse this refund. Check the number. If it is the right one, void it in Xero (remove any payment on it first) and make one in NZD.");
  const recorded = { metadata: { reversalInvoiceId: "inv-hand" } };

  it("MUTATION: refuses a US$30 invoice for an NZ$30 refund, naming both currencies, before its amount", async () => {
    bookingIn("NZD");
    madeIn("USD");
    expect(await number()).toEqual(REFUSED);
    madeIn("USD", { total: 45 });
    expect(await number()).toEqual(REFUSED);
    madeIn("USD", { contact: { contactID: "someone-else" } });
    expect(await number()).toEqual(refusal(/different contact/));
    untouched();
  });

  it("MUTATION: takes one in the booking invoice's currency, whatever the organisation's is", async () => {
    bookingIn("NZD");
    madeIn("nzd");
    expect(await number()).toMatchObject(recorded);
    expect(world.organisation).not.toHaveBeenCalled();
  });

  it.each([
    ["the invoice's", "NZD", undefined],
    ["the booking invoice's", undefined, "NZD"],
    ["the booking invoice's, not a code,", "dollars", "NZD"],
  ])("MUTATION: skips the check when %s currency is unknown, without asking for the organisation's", async (_whose, booking, made) => {
    bookingIn(booking);
    madeIn(made);
    expect(await number()).toMatchObject(recorded);
    expect(world.organisation).not.toHaveBeenCalled();
  });

  it("does not take the organisation's currency for a booking invoice Xero did not return", async () => {
    world.target = { bookingId: "booking-1", ownerXeroContactId: "contact-owner", xeroInvoiceId: "inv-booking" };
    world.invoice.mockResolvedValue({ body: { invoices: [] } });
    madeIn("NZD");
    expect(await number()).toMatchObject(recorded);
    expect(world.organisation).not.toHaveBeenCalled();
  });

  it("goes by the organisation's base currency when the payment has no invoice", async () => {
    organisationIn("NZD");
    madeIn("USD");
    expect(await number()).toEqual(REFUSED);
    untouched();
    madeIn("NZD");
    expect(await number()).toMatchObject(recorded);
  });

  it("MUTATION: never refuses the officer because the organisation could not be read", async () => {
    organisationIn(null, { kind: "unavailable" });
    madeIn("USD");
    expect(await number()).toMatchObject(recorded);
  });
});

describe("recording the answer (ALP-1102)", () => {
  it("links the number to its close, puts it on the row, and says when a voided note is now asked about", async () => {
    world.askedAgainCents = 3_000;
    const result = await number();
    expect(links()).toMatchObject([{ xeroObjectId: "inv-hand", localId: "pay-1", metadata: { closeTaskId: "close-1", amountCents: 3_000, recordedByHand: true, documentDate: "2026-06-30" } }]);
    expect(row()).toMatchObject({ xeroObjectType: "INVOICE", xeroObjectId: "inv-hand", xeroObjectNumber: "INV-7", manuallyResolvedReason: "Made in Xero", manuallyResolvedById: "officer-1", lastErrorCode: "VALIDATION" });
    expect(result).toMatchObject({ message: expect.stringContaining("now needs an answer"), metadata: { reversalAmountCents: 3_000, askedAgainCents: 3_000 } });
    expect(world.reconcile).toHaveBeenCalledWith("inv-hand", expect.anything());
  });

  it("never puts the invoice on a part-finished row, whose own object is for its run to record: the link records it", async () => {
    row().status = "PARTIAL";
    expect(await number()).not.toMatchObject({ message: expect.stringContaining("now needs an answer") });
    expect(links()).toHaveLength(1);
    expect(row()).toMatchObject({ xeroObjectId: null, manuallyResolvedAt: expect.any(Date) });
  });

  it("records that none was made and links nothing", async () => {
    expect(await none()).toMatchObject({ metadata: { noReversalInvoiceMade: true } });
    expect(saysNoReversalInvoiceWasMade(row())).toBe(true);
    expect(row().xeroObjectId).toBeNull();
    expect(links()).toEqual([]);
    expect(world.reconcile).not.toHaveBeenCalled();
  });

  it("keeps the first mark of a row resolved before this was asked, and takes a number after a none", async () => {
    Object.assign(row(), { manuallyResolvedAt: AT, manuallyResolvedReason: "First", manuallyResolvedById: "officer-0", responsePayload: responsePayloadStating(null, { noneMadeAt: AT }) });
    world.precheck = "not asked of a resolved row";
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand" } });
    expect(row()).toMatchObject({ manuallyResolvedAt: AT, manuallyResolvedReason: "First", manuallyResolvedById: "officer-0" });
    expect(saysNoReversalInvoiceWasMade(row())).toBe(false);
  });

  it("tells the officers when the recorded invoice cannot be read again", async () => {
    world.reconcile.mockRejectedValue(new Error("down"));
    world.alert.mockRejectedValue(new Error("mail down"));
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand" } });
    const { key, alert: { errorMessage } } = world.alert.mock.calls[0]![0] as { key: string; alert: { errorMessage: string } };
    // Its own key, sent once and stored: the hourly Xero alert may be used up when Xero is away.
    expect(key).toBe("xero-success-after-resolution:op-1:unread:inv-hand");
    expect(errorMessage).toContain("inv-hand");
    expect(errorMessage).not.toContain("INV-7");
  });

  it.each(["operation", "payment", "transaction", "subscription"])("refuses an invoice a %s here already records", async (model) => {
    world.usedBy = model;
    expect(await number()).toEqual(refusal(/already recorded here for something else/));
    untouched();
  });

  it("refuses an invoice linked for something else, and one that reverses another failed refund, each in its own words", async () => {
    world.links = [{ ...reversalLink("inv-hand", "x"), role: "PRIMARY_INVOICE" }];
    expect(await number()).toEqual(refusal(/already recorded here for something else/));
    world.links = [reversalLink("inv-hand", "close-2", "pay-2")];
    expect(await number()).toEqual(refusal(/already on record for another failed refund/));
    untouched();
  });

  it.each([
    ["the row changed", () => { row().updatedAt = new Date("2026-07-01T00:00:00.000Z"); }],
    ["the row is queued again", () => { row().status = "PENDING"; }],
    ["the row is gone", () => { world.row = null; }],
    ["a retry of it ran", () => { world.retrying = true; }],
    ["its guarded claim lost", () => { world.loseClaim = true; }],
  ])("records nothing when %s while Xero was read", async (_what, change) => {
    world.beforeClaim = change;
    expect(await none()).toEqual(refusal(RESOLVE_REVERSAL_CHANGED_MESSAGE));
    expect(links()).toEqual([]);
  });

  it("records nothing when the close's invoice was recorded meanwhile, or a row it needs is busy", async () => {
    world.beforeClaim = () => { world.links = [reversalLink("inv-1", "close-1")]; };
    expect(await number()).toEqual(refusal(/already on record, and another number/));
    Object.assign(world, { links: [], beforeClaim: undefined, busy: () => Object.assign(new Error("could not obtain lock on row"), { code: "55P03" }) });
    expect(await number()).toEqual(refusal(RESOLVE_REVERSAL_BUSY_MESSAGE));
    world.busy = () => new Error("broken");
    await expect(number()).rejects.toThrow("broken");
    untouched();
  });
});

describe("an invoice made again after it was voided in Xero (ALP-1160)", () => {
  const prompt = async () => (await readResolveReversalPrompts([row()]))("op-1");
  const REPLACE = { resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: 3_000, reversalSaidNoneMade: false, reversalReplacedByInvoiceNumber: null };
  const NOTHING = { ...REPLACE, replaceReversalInvoiceAmountCents: null };
  const onRecord = refusal(/another number can replace it only once the app has heard that it was voided/);
  /** What a finished row keeps, whatever is recorded beside it. */
  const FINISHED = { status: "SUCCEEDED", xeroObjectType: "INVOICE", xeroObjectId: "inv-app", xeroObjectNumber: "INV-1", manuallyResolvedAt: null, manuallyResolvedReason: null };

  it("MUTATION: says a reversal voided and not made again leaves Xero over-credited, wherever it is met", () => {
    for (const said of [REPLACE_REVERSAL_NOTICE, REPLACE_REVERSAL_NONE_REFUSED_MESSAGE]) expect(said).toMatch(/If that note is still live, Xero stays over-credited by that refund: make a new reversal invoice .* or ask the treasurer\. /);
  });

  // The failed refund's own note voided too: Xero is right already, and a new invoice would leave it short.
  it("MUTATION: says to make no reversal invoice where the failed refund's own credit note is gone too, wherever one is asked for", () => {
    for (const said of [REPLACE_REVERSAL_NOTICE, REPLACE_REVERSAL_NONE_REFUSED_MESSAGE]) {
      expect(said).toMatch(/credit note (already )?counts again, unless it was voided too\. If another invoice is live in its place, (record it here|give its number), or void it in Xero if that note was voided too\. /);
      expect(said).toMatch(/If that note is no longer live either, make no invoice: there is nothing to put back\.$/);
    }
    expect(reversalInvoiceForAnotherRefundMessage("INV-9")).toMatch(/If this refund's own credit note is still live in Xero, make another there and give its number\. If not, make none\.$/);
    expect(NO_LIVE_REVERSAL_ADVICE).not.toMatch(/void/i);
    expect(REPLACE_REVERSAL_BEFORE_VOIDING_NOTES).toMatch(/and that refund's own credit note is still live in Xero, do that first/);
  });

  it("MUTATION: the answer that none was made says what to do if Xero then shows too much given back", () => {
    expect(RESOLVE_REVERSAL_SAID_NONE_MESSAGE).toMatch(/If Xero then shows more given back on this payment than the member received, make the invoice there and record it here, or ask the treasurer\.$/);
  });

  it.each(["FAILED", "PARTIAL", "SUCCEEDED"])("asks a %s row for its replacement, resolved or not, and takes a number only", async (status) => {
    Object.assign(row(), { status });
    world.links = [voided("inv-1"), voided("inv-2", "close-1", { status: "DELETED" })];
    expect(await prompt()).toEqual(REPLACE);
    row().manuallyResolvedAt = AT;
    expect(await prompt()).toEqual(REPLACE);
    expect(await none()).toEqual(refusal(REPLACE_REVERSAL_NONE_REFUSED_MESSAGE));
    expect(links()).toHaveLength(2);
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand", replacesVoidedInvoice: true } });
    expect(links()).toHaveLength(3);
    expect(await prompt()).toMatchObject({ replaceReversalInvoiceAmountCents: null });
    expect(await number()).toEqual(onRecord);
  });

  it("MUTATION: asks for none, and takes none, while any one on record is live", async () => {
    world.links = [voided("inv-1"), reversalLink("inv-2", "close-1")];
    expect(await prompt()).toEqual(NOTHING);
    expect(await number()).toEqual(onRecord);
    expect(links()).toHaveLength(2);
  });

  it("MUTATION: judges each close on its own links: another close's live one does not stand for a voided one, nor its void for a live one", async () => {
    world.links = [voided("inv-1"), reversalLink("inv-2", "close-2")];
    expect(await prompt()).toEqual(REPLACE);
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand", replacesVoidedInvoice: true } });
    world.links = [reversalLink("inv-1", "close-1"), voided("inv-2", "close-2")];
    expect(await prompt()).toEqual(NOTHING);
    expect(await number()).toEqual(onRecord);
  });

  it.each([
    ["FAILED", null],
    ["PARTIAL", AT],
    ["SUCCEEDED", null],
  ])("MUTATION: claims a %s row only as it was read: its status, its last change and its resolved mark (%s)", async (status, manuallyResolvedAt) => {
    Object.assign(row(), { status, manuallyResolvedAt });
    world.links = [voided("inv-1")];
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand" } });
    expect(world.claimedWhere.mock.calls).toEqual([[{ id: "op-1", status, updatedAt: AT, manuallyResolvedAt }]]);
  });

  it("MUTATION: a finished row that names no invoice, its own voided before the receipt, names the live one that replaced it", async () => {
    const live = { ...reversalLink("inv-2", "close-1"), xeroObjectNumber: "INV-2" };
    Object.assign(row(), { status: "SUCCEEDED", xeroObjectId: null });
    world.links = [voided("inv-app"), live];
    expect(await prompt()).toEqual({ ...NOTHING, reversalReplacedByInvoiceNumber: "INV-2" });
    // Nothing was replaced, and a job still open says what to do instead.
    world.links = [live];
    expect(await prompt()).toEqual(NOTHING);
    for (const status of ["PARTIAL", "FAILED"]) {
      row().status = status;
      world.links = [voided("inv-app"), live];
      expect(await prompt()).toEqual(NOTHING);
    }
  });

  it.each(["PARTIAL", "SUCCEEDED"])("MUTATION: a %s row names the live invoice only where its own was voided and replaced", async (status) => {
    const live = (xeroObjectId: string, closeTaskId = "close-1") => ({ ...reversalLink(xeroObjectId, closeTaskId), xeroObjectNumber: `INV-of-${xeroObjectId}` });
    Object.assign(row(), { status, xeroObjectId: "inv-app" });
    world.links = [voided("inv-app"), live("inv-2")];
    expect(await prompt()).toEqual({ ...NOTHING, reversalReplacedByInvoiceNumber: "INV-of-inv-2" });
    // Another failed refund's live invoice replaced nothing here.
    world.links = [voided("inv-app"), live("inv-2", "close-2")];
    expect(await prompt()).toEqual(REPLACE);
    // The row's own is the live one, whether or not another was voided before it.
    world.links = [voided("inv-old"), live("inv-app")];
    expect(await prompt()).toEqual(NOTHING);
  });

  it("MUTATION: goes by the status Xero gave, never by whether the link is on", async () => {
    world.links = [voided("inv-1", "close-1", { active: true })];
    expect(await prompt()).toEqual(REPLACE);
    world.links = [{ ...reversalLink("inv-1", "close-1"), active: false }];
    expect(await prompt()).toEqual(NOTHING);
    expect(await number()).toEqual(onRecord);
  });

  it.each(["FAILED", "PARTIAL", "SUCCEEDED"])("MUTATION: checks again under the locks: a %s row's replacement recorded meanwhile stands", async (status) => {
    Object.assign(row(), { status });
    world.links = [voided("inv-1")];
    world.beforeClaim = () => void links().push(reversalLink("inv-other", "close-1"));
    expect(await number()).toEqual(onRecord);
    expect(links()).toHaveLength(2);
  });

  it("MUTATION: takes nothing for a finished row with none on record, before the claim or under it", async () => {
    Object.assign(row(), FINISHED);
    expect(await prompt()).toEqual(NOTHING);
    expect(await number()).toEqual(refusal(RESOLVE_REVERSAL_NOT_ASKED_MESSAGE));
    expect(await none()).toEqual(refusal(RESOLVE_REVERSAL_NOT_ASKED_MESSAGE));
    world.links = [voided("inv-1")];
    world.beforeClaim = () => { world.links = []; };
    expect(await number()).toEqual(refusal(RESOLVE_REVERSAL_NOT_ASKED_MESSAGE));
    expect(links()).toEqual([]);
  });

  it("MUTATION: leaves a finished row its status, its own invoice and no resolved mark, and asks none of what guards that mark", async () => {
    Object.assign(row(), FINISHED);
    world.links = [voided("inv-app")];
    world.precheck = "Only a failed operation can be resolved.";
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand" } });
    expect(row()).toMatchObject(FINISHED);
    expect(links()[1]).toMatchObject({ xeroObjectId: "inv-hand", metadata: { closeTaskId: "close-1", recordedByHand: true, resolvedOperationId: "op-1" } });
  });

  it("MUTATION: marks an unresolved failed or part-finished row resolved, so no Retry runs on the replacement", async () => {
    for (const status of ["FAILED", "PARTIAL"]) {
      Object.assign(row(), { status, manuallyResolvedAt: null });
      world.links = [voided("inv-1")];
      expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-hand" } });
      expect(row()).toMatchObject({ status, manuallyResolvedAt: expect.any(Date), manuallyResolvedById: "officer-1" });
    }
  });

  it("refuses a retry that ran, a stale page and the voided invoice's own number", async () => {
    Object.assign(row(), FINISHED);
    world.links = [voided("inv-hand")];
    world.invoices.mockResolvedValue({ body: { invoices: [{ ...MADE, status: "VOIDED" }] } });
    expect(await number()).toEqual(refusal(/INV-7 is voided in Xero, not approved or paid/));
    world.invoices.mockResolvedValue({ body: { invoices: [MADE] } });
    expect(await give({ reversalInvoiceNumber: "INV-7", operationUpdatedAt: "2026-06-01T00:00:00.000Z" })).toEqual(refusal(RESOLVE_REVERSAL_STALE_MESSAGE));
    world.links = [voided("inv-1")];
    world.retrying = true;
    expect(await number()).toEqual(refusal(RESOLVE_REVERSAL_CHANGED_MESSAGE));
    expect(links()).toHaveLength(1);
  });

  it("MUTATION: checks again under the locks that no invoice was made: one recorded and voided meanwhile refuses that answer", async () => {
    world.beforeClaim = () => { world.links = [voided("inv-other")]; };
    expect(await none()).toEqual(refusal(REPLACE_REVERSAL_NONE_REFUSED_MESSAGE));
    untouched();
  });

  it("leaves a finished row with no answer to the ordinary route, and reads nothing", async () => {
    Object.assign(row(), FINISHED);
    world.links = [voided("inv-1")];
    expect(await give({})).toBeNull();
    expect(world.reconcile).not.toHaveBeenCalled();
    expect(world.alert).not.toHaveBeenCalled();
  });
});

describe("a row that names an invoice Xero made (ALP-1102)", () => {
  beforeEach(() => void Object.assign(row(), NAMING));
  const answers = { "none was made": none, "another number": () => number() };

  it("takes that invoice's own number without asking Xero for its state, and clears what the row said of it", async () => {
    world.invoices.mockResolvedValue({ body: { invoices: [{ ...MADE, invoiceID: "inv-late" }] } });
    expect(await number()).toMatchObject({ metadata: { reversalInvoiceId: "inv-late" } });
    expect(row()).toMatchObject({ lastErrorCode: null, lastErrorMessage: null, responsePayload: { kept: 1 } });
    expect(namedReversalInvoiceId(row().responsePayload)).toBeNull();
    expect(world.invoice).not.toHaveBeenCalled();
  });

  describe.each(Object.entries(answers))("answered %s", (_answer, answer) => {
    it("is refused while Xero shows it live", async () => {
      xeroShowsNamed("AUTHORISED");
      expect(await answer()).toEqual(refusal(RESOLVE_REVERSAL_NAMED_INVOICE_LIVE_MESSAGE));
      expect(row()).toMatchObject({ lastErrorCode: CODE, manuallyResolvedAt: null });
    });

    it("is refused when Xero does not return it, or cannot be read", async () => {
      xeroShowsNamed(null);
      expect(await answer()).toEqual(refusal(/did not return that invoice/));
      world.invoice.mockRejectedValue(new Error("socket hang up"));
      expect(await answer()).toEqual(refusal(/only once the app sees it voided in Xero.*could not reach Xero/));
      untouched();
    });

    it.each(["VOIDED", "DELETED"])("is taken once Xero shows it %s, and clears what the row said of it", async (status) => {
      xeroShowsNamed(status);
      expect(await answer()).toMatchObject({ metadata: { reversalAmountCents: 3_000 } });
      expect(row()).toMatchObject({ lastErrorCode: null, lastErrorMessage: null, manuallyResolvedAt: expect.any(Date) });
      expect(namedReversalInvoiceId(row().responsePayload)).toBeNull();
    });

    it.each([["this payment", "pay-1"], ["another payment", "pay-2"]])("is taken while it is live as another failed refund's reversal on %s", async (_where, paymentId) => {
      world.links = [reversalLink("inv-late", "close-2", paymentId)];
      xeroShowsNamed("PAID");
      expect(await answer()).toMatchObject({ metadata: { reversalAmountCents: 3_000 } });
      expect(row().lastErrorCode).toBeNull();
    });

    it("is refused when the row came to name another invoice while Xero was read", async () => {
      xeroShowsNamed("VOIDED");
      world.beforeClaim = () => { row().responsePayload = responsePayloadStating(null, { unrecordedInvoiceId: "inv-later" }) as never; };
      expect(await answer()).toEqual(refusal(RESOLVE_REVERSAL_CHANGED_MESSAGE));
      untouched();
    });
  });
});

describe("the audit entry either way (ALP-1102)", () => {
  const answered = async (offered: Parameters<typeof give>[0]) => {
    const audit = { audit: vi.fn(), auditFailure: vi.fn() };
    const result = await answerReversalResolve({ operation: { ...row() }, offered: { operationUpdatedAt: row().updatedAt.toISOString(), ...offered }, readAt: AT, reason: "Checked", resolvedById: "officer-1" }, audit);
    return { result, ...audit };
  };

  it("audits an answer, a refusal, and nothing for a row that does not ask", async () => {
    const refused = await answered({});
    expect(refused.auditFailure).toHaveBeenCalledWith(expect.any(String), RESOLVE_REVERSAL_ANSWER_REQUIRED_MESSAGE, expect.objectContaining({ status: 400 }));
    const said = await answered({ noReversalInvoiceMade: true });
    expect(said.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "success", metadata: expect.objectContaining({ previousStatus: "FAILED", noReversalInvoiceMade: true }) }));
    row().queueType = "BOOKING_INVOICE";
    const other = await answered({});
    expect(other.result).toBeNull();
    expect(other.audit).not.toHaveBeenCalled();
    expect(other.auditFailure).not.toHaveBeenCalled();
  });
});
