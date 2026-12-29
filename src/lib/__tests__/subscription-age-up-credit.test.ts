import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The outbox worker for a mid-season age-up CREDIT (#5190 PR 3,
 * `INV-MONEY-053`): one credit note allocated to the season invoice for what
 * it still owes, up to the credit, and one member credit lot for the rest, or
 * for all of it once the invoice is paid. Never twice, and only ever against
 * the season charge the credit was measured from.
 *
 * The database double keeps the adjustment row and applies each write's
 * `where`, so removing a claim guard from the code changes what these tests
 * observe.
 */

type Adjustment = {
  id: string;
  kind: "CREDIT" | "TOP_UP";
  status: "PENDING" | "CREDITED_ON_INVOICE" | "CREDITED_TO_ACCOUNT" | "VOIDED";
  amountCents: number;
  description: string;
  seasonYear: number;
  memberCreditId: string | null;
  xeroCreditNoteId: string | null;
  creditInvoiceId: string | null;
  creditInvoiceAmountCents: number | null;
};
type SeasonCharge = { id: string; xeroInvoiceId: string | null; status: string };

const store = vi.hoisted(() => ({
  adjustment: null as Adjustment | null,
  /** The charge the adjustment was measured from (`seasonChargeId`). */
  seasonCharge: { id: "charge-season", xeroInvoiceId: "inv-season", status: "EMAILED" } as SeasonCharge,
  /** The season row, and the charges whose active claims cover it now. */
  subscription: { status: "UNPAID", coverChargeIds: ["charge-season"] as string[] },
  existingNote: null as { xeroObjectId: string; xeroObjectNumber: string | null } | null,
}));

const db = vi.hoisted(() => ({
  memberSubscriptionAgeUpAdjustment: { findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  xeroObjectLink: { findFirst: vi.fn() },
  xeroSyncOperation: { update: vi.fn() },
  $transaction: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  refreshFinancialYearConfig: vi.fn(async () => 3),
  lockMemberCreditLedger: vi.fn(),
  postAgeUpCreditLot: vi.fn(),
  getInvoice: vi.fn(),
  createCreditNotes: vi.fn(),
  createCreditNoteAllocation: vi.fn(),
  getCreditNotes: vi.fn(),
  getCreditNote: vi.fn(),
  getAuthenticatedXeroClient: vi.fn(),
  requireContained: vi.fn(),
  completeXeroSyncOperation: vi.fn(),
  failXeroSyncOperation: vi.fn(),
  upsertXeroObjectLink: vi.fn(),
  kick: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/financial-year-server", () => ({ refreshFinancialYearConfig: mocks.refreshFinancialYearConfig }));
vi.mock("@/lib/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: vi.fn(async () => ({ currency: "NZD" })) }));
vi.mock("@/lib/member-money/doors", () => ({
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ inactive: "unusable-currency" })),
}));
vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: vi.fn(async () => "Pacific/Auckland"),
}));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: mocks.lockMemberCreditLedger }));
vi.mock("@/lib/member-credit-age-up", () => ({ postAgeUpCreditLot: mocks.postAgeUpCreditLot }));
vi.mock("@/lib/xero-api-client", () => ({
  callXeroApi: vi.fn(async (call: () => Promise<unknown>) => call()),
  getAuthenticatedXeroClient: mocks.getAuthenticatedXeroClient,
}));
vi.mock("@/lib/xero-contact-containment-proof", () => ({
  requireContainedXeroContactForInvoiceOperation: mocks.requireContained,
}));
vi.mock("@/lib/xero-mappings", () => ({
  getResolvedAccountMapping: vi.fn(async () => ({ code: "203", itemCode: null })),
  // Each credit mapping its own code, so the note proves which one it used.
  getResolvedAccountMappingWithFallback: vi.fn(async (key: string) => ({
    code: ({ ageUpCredit: "AGEUP-260", membershipCancellationCredit: "CANCEL-206" } as Record<string, string>)[key] ?? null,
    itemCode: null,
  })),
}));
vi.mock("@/lib/xero-tax-anchors", () => import("./support/xero-tax-anchors-baseline"));
vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: (...parts: unknown[]) => parts.join(":"),
  sanitizeForJson: (value: unknown) => value,
  completeXeroSyncOperation: mocks.completeXeroSyncOperation,
  failXeroSyncOperation: mocks.failXeroSyncOperation,
  upsertXeroObjectLink: mocks.upsertXeroObjectLink,
  startXeroSyncOperation: vi.fn(),
}));
vi.mock("@/lib/xero-operation-outbox", () => ({ kickQueuedXeroOutboxOperationsIfConnected: mocks.kick }));

import { buildAgeUpCreditPayload } from "@/lib/age-up-credit-payload";
import { ageUpCreditIdempotencyKey } from "@/lib/subscription-age-up-billing";
import { createAgeUpCredit, creditAgeUpAdjustmentToAccount } from "@/lib/subscription-age-up-credit";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE } from "@/lib/xero-operation-error-codes";
import { getResolvedAccountMappingWithFallback } from "@/lib/xero-mappings";

const ADJUSTMENT_ID = "adjustment-0001";
const CREDIT_CENTS = 4500;
const DESCRIPTION = "Age group change: Adult to Senior from 15 June 2026";
const syncOperation = { id: "op-1", startedAt: new Date("2026-07-01T00:00:00.000Z") };

/** A `where` of equalities, `{ not: null }` and `{ gte }`, as the worker writes them. */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([column, wanted]) => {
    if (wanted !== null && typeof wanted === "object") {
      if ("not" in wanted) return row[column] !== (wanted as { not: unknown }).not;
      if ("gte" in wanted) return (row[column] as number) >= (wanted as { gte: number }).gte;
      throw new Error(`Unhandled where on ${column}`);
    }
    return row[column] === wanted;
  });
}

/**
 * What Xero says the season invoice still owes, in dollars as Xero sends it,
 * and the status it holds the invoice in: issued unless a test says otherwise.
 */
function seasonInvoiceOwes(amountDue: number, status: string = amountDue === 0 ? "PAID" : "AUTHORISED") {
  mocks.getInvoice.mockResolvedValue({
    body: { invoices: [{ invoiceID: "inv-season", amountDue, status, contact: { contactID: "contact-1" } }] },
  });
}

const run = () => createAgeUpCredit({ syncOperation, payload: buildAgeUpCreditPayload(ADJUSTMENT_ID) });

beforeEach(() => {
  vi.clearAllMocks();
  store.adjustment = {
    id: ADJUSTMENT_ID,
    kind: "CREDIT",
    status: "PENDING",
    amountCents: CREDIT_CENTS,
    description: DESCRIPTION,
    seasonYear: 2026,
    memberCreditId: null,
    xeroCreditNoteId: null,
    creditInvoiceId: null,
    creditInvoiceAmountCents: null,
  };
  store.seasonCharge = { id: "charge-season", xeroInvoiceId: "inv-season", status: "EMAILED" };
  store.subscription = { status: "UNPAID", coverChargeIds: ["charge-season"] };
  store.existingNote = null;

  db.memberSubscriptionAgeUpAdjustment.findUnique.mockImplementation(async (args: { where: { id: string } }) => {
    const row = store.adjustment;
    if (!row || row.id !== args.where.id) return null;
    return {
      ...row,
      seasonCharge: store.seasonCharge,
      memberSubscription: {
        id: "subscription-1",
        memberId: "member-1",
        status: store.subscription.status,
        member: { xeroContactId: "contact-1" },
        chargeCoverage: store.subscription.coverChargeIds.map((chargeId) => ({ chargeId })),
      },
    };
  });
  db.memberSubscriptionAgeUpAdjustment.updateMany.mockImplementation(
    async (args: { where: Record<string, unknown>; data: Partial<Adjustment> }) => {
      const row = store.adjustment;
      if (!row || !matches(row, args.where)) return { count: 0 };
      Object.assign(row, args.data);
      return { count: 1 };
    },
  );
  db.memberSubscriptionAgeUpAdjustment.update.mockImplementation(
    async (args: { data: Partial<Adjustment> }) => Object.assign(store.adjustment!, args.data),
  );
  db.xeroObjectLink.findFirst.mockImplementation(async () => store.existingNote);
  db.$transaction.mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));

  mocks.postAgeUpCreditLot.mockResolvedValue({ id: "credit-lot-1" });
  mocks.createCreditNotes.mockResolvedValue({
    body: { creditNotes: [{ creditNoteID: "note-1", creditNoteNumber: "CN-0042" }] },
  });
  mocks.createCreditNoteAllocation.mockResolvedValue({ body: {} });
  mocks.getCreditNotes.mockResolvedValue({ body: { creditNotes: [] } });
  mocks.getCreditNote.mockResolvedValue({ body: { creditNotes: [{ allocations: [] }] } });
  mocks.getAuthenticatedXeroClient.mockResolvedValue({
    tenantId: "tenant-1",
    xero: {
      accountingApi: {
        getInvoice: mocks.getInvoice,
        createCreditNotes: mocks.createCreditNotes,
        createCreditNoteAllocation: mocks.createCreditNoteAllocation,
        getCreditNotes: mocks.getCreditNotes,
        getCreditNote: mocks.getCreditNote,
      },
    },
  });
  seasonInvoiceOwes(120);
});

describe("createAgeUpCredit: credit note on the season invoice (#5190 PR 3)", () => {
  it("reserves the season invoice on the adjustment before the note is sent", async () => {
    let reservedWhenSent: string | null = null;
    mocks.createCreditNotes.mockImplementation(async () => {
      reservedWhenSent = store.adjustment!.creditInvoiceId;
      return { body: { creditNotes: [{ creditNoteID: "note-1", creditNoteNumber: "CN-0042" }] } };
    });

    await run();

    // Reserved after the send, a lost reply would leave the lot route open
    // beside a note Xero already holds.
    expect(reservedWhenSent).toBe("inv-season");
    expect(store.adjustment!.creditInvoiceAmountCents).toBe(CREDIT_CENTS);
  });

  it.each([
    ["Xero's reply to the note was lost", () => mocks.createCreditNotes.mockRejectedValueOnce(new Error("socket hang up"))],
    ["Xero accepted the note but its link was not saved", () => mocks.upsertXeroObjectLink.mockRejectedValueOnce(new Error("link write failed"))],
  ] as const)(
    "MUTATION (reservation): after %s, the retry stays on the reserved invoice with the same key and never becomes a lot",
    async (_what, breakFirstAttempt) => {
      breakFirstAttempt();
      await expect(run()).rejects.toThrow();
      expect(store.adjustment).toMatchObject({ status: "PENDING", creditInvoiceId: "inv-season", memberCreditId: null });

      // Before the retry the member pays the invoice, and the season is
      // re-invoiced: neither moves a reserved credit.
      seasonInvoiceOwes(0);
      store.seasonCharge = { ...store.seasonCharge, status: "VOIDED" };
      store.subscription = { status: "PAID", coverChargeIds: ["charge-reraised"] };
      await run();

      expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
      expect(mocks.getInvoice.mock.calls.map((call) => call[1])).toEqual(["inv-season", "inv-season"]);
      expect(mocks.createCreditNotes.mock.calls.map((call) => call[4])).toEqual([
        ageUpCreditIdempotencyKey(ADJUSTMENT_ID),
        ageUpCreditIdempotencyKey(ADJUSTMENT_ID),
      ]);
      expect(mocks.createCreditNoteAllocation).toHaveBeenCalledTimes(1);
      expect(mocks.createCreditNoteAllocation.mock.calls[0]![2]).toEqual({
        allocations: [{ invoice: { invoiceID: "inv-season" }, amount: 45, date: "2026-07-01" }],
      });
      expect(store.adjustment).toMatchObject({
        status: "CREDITED_ON_INVOICE",
        xeroCreditNoteId: "note-1",
        creditInvoiceId: "inv-season",
        memberCreditId: null,
      });
    },
  );

  it("does not treat a missing Xero balance as a paid invoice", async () => {
    mocks.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-season", status: "AUTHORISED" }] } });
    await expect(run()).rejects.toThrow(/balance/i);
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
  });

  it("does not judge an invoice whose status Xero did not send", async () => {
    mocks.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-season", amountDue: 0 }] } });

    await expect(run()).rejects.toThrow(/status/i);

    expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(store.adjustment).toMatchObject({ status: "PENDING", creditInvoiceId: null });
  });

  it("raises one note for the credit and allocates it while the invoice owes more than the credit", async () => {
    await run();

    expect(mocks.createCreditNotes).toHaveBeenCalledTimes(1);
    const [tenantId, body, , , idempotencyKey] = mocks.createCreditNotes.mock.calls[0]!;
    expect(tenantId).toBe("tenant-1");
    expect(body.creditNotes).toHaveLength(1);
    expect(body.creditNotes[0]).toMatchObject({
      contact: { contactID: "contact-1" },
      // The frozen test clock is 1 July 2026 in the club's zone.
      date: "2026-07-01",
      // The id's last eight characters: a cuid's first eight are a timestamp.
      reference: `MEMSUB-AGEUP-${ADJUSTMENT_ID.slice(-8)}`,
      // The Age-up Credits mapping, never the cancellation credits one.
      lineItems: [{ description: DESCRIPTION, quantity: 1, unitAmount: 45, accountCode: "AGEUP-260" }],
    });
    // The note's Xero key is the adjustment's own, so a retry cannot raise a second.
    expect(idempotencyKey).toBe(ageUpCreditIdempotencyKey(ADJUSTMENT_ID));

    expect(mocks.createCreditNoteAllocation).toHaveBeenCalledTimes(1);
    const [, noteId, allocation, , allocationKey] = mocks.createCreditNoteAllocation.mock.calls[0]!;
    expect(noteId).toBe("note-1");
    expect(allocation).toEqual({
      allocations: [{ invoice: { invoiceID: "inv-season" }, amount: 45, date: "2026-07-01" }],
    });
    expect(allocationKey).toBe(`credit-note:note-1:age-up:invoice:inv-season:${CREDIT_CENTS}:v1`);

    expect(store.adjustment).toMatchObject({
      status: "CREDITED_ON_INVOICE",
      xeroCreditNoteId: "note-1",
      memberCreditId: null,
    });
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledTimes(1);
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      syncOperation,
      expect.objectContaining({
        status: "SUCCEEDED",
        xeroObjectId: "note-1",
        responsePayload: {
          route: "credit-note",
          invoiceId: "inv-season",
          amountCents: CREDIT_CENTS,
          onInvoiceCents: CREDIT_CENTS,
          toAccountCents: 0,
          amountDueCents: 12000,
        },
      }),
    );
  });

  it("still allocates when the invoice owes exactly the credit", async () => {
    seasonInvoiceOwes(45);

    await run();

    expect(mocks.createCreditNotes).toHaveBeenCalledTimes(1);
    expect(store.adjustment!.status).toBe("CREDITED_ON_INVOICE");
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
  });

  it("allocates a note it already raised instead of raising another, whatever the invoice owes now", async () => {
    // An earlier attempt reserved the invoice, raised the note and failed
    // before allocating it; the invoice has since been part-paid below the credit.
    Object.assign(store.adjustment!, { creditInvoiceId: "inv-season", creditInvoiceAmountCents: CREDIT_CENTS });
    store.existingNote = { xeroObjectId: "note-earlier", xeroObjectNumber: "CN-0007" };
    seasonInvoiceOwes(10);

    await run();

    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(mocks.createCreditNoteAllocation.mock.calls[0]![1]).toBe("note-earlier");
    expect(store.adjustment).toMatchObject({ status: "CREDITED_ON_INVOICE", xeroCreditNoteId: "note-earlier" });
    // A lot beside the note would credit the member twice.
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
  });

  // ALP-1198: a reserved credit may already have a note in Xero the app never heard about.
  const inXero = (over: Record<string, unknown> = {}) => ({ creditNoteID: "note-unheard", creditNoteNumber: "CN-0009", status: "AUTHORISED", total: 45, contact: { contactID: "contact-1" }, ...over });
  const reserved = () => Object.assign(store.adjustment!, { creditInvoiceId: "inv-season", creditInvoiceAmountCents: CREDIT_CENTS });

  it("asks Xero for nothing before the first send", async () => {
    await run();
    expect(mocks.getCreditNotes).not.toHaveBeenCalled();
    expect(mocks.getCreditNote).not.toHaveBeenCalled();
  });

  it("takes up the note Xero made and never answered for", async () => {
    reserved();
    mocks.getCreditNotes.mockResolvedValue({ body: { creditNotes: [inXero({ creditNoteID: "note-gone", status: "VOIDED" }), inXero()] } });
    await run();
    expect(mocks.getCreditNotes.mock.calls[0]![2]).toBe(`Reference=="MEMSUB-AGEUP-${ADJUSTMENT_ID.slice(-8)}"`);
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(mocks.createCreditNoteAllocation.mock.calls.map((call) => call[1])).toEqual(["note-unheard"]);
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(expect.objectContaining({ xeroObjectId: "note-unheard", xeroObjectNumber: "CN-0009" }));
    expect(store.adjustment).toMatchObject({ status: "CREDITED_ON_INVOICE", xeroCreditNoteId: "note-unheard" });
  });

  it.each([
    ["another amount", [inXero({ total: 44.99 })]],
    ["another contact", [inXero({ contact: { contactID: "contact-2" } })]],
    ["two of them", [inXero(), inXero({ creditNoteID: "note-second" })]],
  ])("sends nothing when the note under its reference is not its own: %s", async (_what, creditNotes) => {
    reserved();
    mocks.getCreditNotes.mockResolvedValue({ body: { creditNotes } });
    await expect(run()).rejects.toThrow(/nothing was sent/);
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(mocks.createCreditNoteAllocation).not.toHaveBeenCalled();
    expect(store.adjustment!.status).toBe("PENDING");
  });

  it.each([
    ["became a credit lot", { status: "CREDITED_TO_ACCOUNT", memberCreditId: "credit-lot-9" }],
    ["was voided", { status: "VOIDED", memberCreditId: null }],
  ] as const)(
    "MUTATION (settle guard): leaves an adjustment that %s mid-flight as it is, and reports the operation partial",
    async (_what, settledElsewhere) => {
      // While the note is being allocated, the adjustment is settled another way.
      mocks.createCreditNoteAllocation.mockImplementation(async () => {
        Object.assign(store.adjustment!, settledElsewhere);
        return { body: {} };
      });

      await run();

      expect(store.adjustment).toMatchObject({ ...settledElsewhere, xeroCreditNoteId: null });
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
        syncOperation,
        expect.objectContaining({ status: "PARTIAL", xeroObjectId: "note-1" }),
      );
    },
  );

  it("refuses a recorded note with no reserved invoice rather than guess what it credited", async () => {
    store.existingNote = { xeroObjectId: "note-earlier", xeroObjectNumber: "CN-0007" };

    await expect(run()).rejects.toThrow("has a credit note but no reserved invoice");

    expect(mocks.createCreditNoteAllocation).not.toHaveBeenCalled();
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
  });

  it("refuses, before reserving the invoice, when no account code resolves for the note", async () => {
    vi.mocked(getResolvedAccountMappingWithFallback).mockResolvedValueOnce({
      code: null, itemCode: null, codeExplicitlyConfigured: false, sourceKey: "subscriptionIncome", usingFallback: true,
    });

    await expect(run()).rejects.toThrow(/No Xero account code is set for the ageUpCredit mapping/);

    expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    // Still free to take either route once the mapping is set.
    expect(store.adjustment).toMatchObject({ status: "PENDING", creditInvoiceId: null, creditInvoiceAmountCents: null });
  });

  it("records the failure and leaves the adjustment pending when Xero refuses the note", async () => {
    const refused = new Error("Xero is unavailable");
    mocks.createCreditNotes.mockRejectedValue(refused);

    await expect(run()).rejects.toBe(refused);

    expect(mocks.failXeroSyncOperation).toHaveBeenCalledWith(syncOperation, refused);
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(store.adjustment).toMatchObject({ status: "PENDING", xeroCreditNoteId: null, memberCreditId: null });
  });
});

describe("createAgeUpCredit: a credit larger than the invoice still owes is split (#5190 PR 3)", () => {
  // Adult 30000c to Senior 12000c with 7 months left: a 10500c credit. The
  // member has paid 25000c of the season invoice, so 5000c is still owed.
  beforeEach(() => {
    store.adjustment!.amountCents = 10_500;
    seasonInvoiceOwes(50);
  });

  it("credits what the invoice owes on it, and only the rest to the member's account", async () => {
    await run();

    expect(mocks.createCreditNotes).toHaveBeenCalledTimes(1);
    expect(mocks.createCreditNotes.mock.calls[0]![1].creditNotes[0].lineItems).toEqual([
      expect.objectContaining({ unitAmount: 50 }),
    ]);
    expect(mocks.createCreditNoteAllocation.mock.calls[0]![2]).toEqual({
      allocations: [{ invoice: { invoiceID: "inv-season" }, amount: 50, date: "2026-07-01" }],
    });
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledTimes(1);
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledWith(db, expect.objectContaining({
      adjustmentId: ADJUSTMENT_ID,
      memberId: "member-1",
      amountCents: 5_500,
    }));
    // The note and the lot are claimed in one write, under the ledger lock.
    expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith("member-1", db);
    expect(store.adjustment).toMatchObject({
      status: "CREDITED_ON_INVOICE",
      creditInvoiceId: "inv-season",
      creditInvoiceAmountCents: 5_000,
      xeroCreditNoteId: "note-1",
      memberCreditId: "credit-lot-1",
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(syncOperation, expect.objectContaining({
      status: "SUCCEEDED",
      responsePayload: expect.objectContaining({ onInvoiceCents: 5_000, toAccountCents: 5_500 }),
    }));
  });

  it("splits at one cent: an invoice owing one cent less than the credit takes all but that cent", async () => {
    store.adjustment!.amountCents = CREDIT_CENTS;
    seasonInvoiceOwes(44.99);

    await run();

    expect(mocks.createCreditNoteAllocation.mock.calls[0]![2].allocations[0].amount).toBe(44.99);
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledWith(db, expect.objectContaining({ amountCents: 1 }));
  });

  it("MUTATION (frozen split): a retry after the reply was lost sends the reserved part, though the member has since paid more", async () => {
    mocks.createCreditNotes.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(run()).rejects.toThrow();
    expect(store.adjustment).toMatchObject({ status: "PENDING", creditInvoiceAmountCents: 5_000, memberCreditId: null });

    seasonInvoiceOwes(20);
    await run();

    expect(mocks.createCreditNotes.mock.calls.map((call) => call[1].creditNotes[0].lineItems[0].unitAmount)).toEqual([50, 50]);
    expect(mocks.createCreditNotes.mock.calls.map((call) => call[4])).toEqual([
      ageUpCreditIdempotencyKey(ADJUSTMENT_ID),
      ageUpCreditIdempotencyKey(ADJUSTMENT_ID),
    ]);
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledTimes(1);
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledWith(db, expect.objectContaining({ amountCents: 5_500 }));
  });

  it("MUTATION (split claim): writes no remainder lot when another worker settled the adjustment first", async () => {
    mocks.createCreditNoteAllocation.mockImplementation(async () => {
      Object.assign(store.adjustment!, { status: "CREDITED_ON_INVOICE", xeroCreditNoteId: "note-other" });
      return { body: {} };
    });

    await run();

    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(syncOperation, expect.objectContaining({ status: "PARTIAL" }));
  });
});

describe("createAgeUpCredit: credit on the member's account (#5190 PR 3)", () => {
  const expectOneLot = () => {
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledTimes(1);
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        adjustmentId: ADJUSTMENT_ID,
        memberId: "member-1",
        amountCents: CREDIT_CENTS,
        description: DESCRIPTION,
      }),
    );
    expect(store.adjustment).toMatchObject({
      status: "CREDITED_TO_ACCOUNT",
      memberCreditId: "credit-lot-1",
      xeroCreditNoteId: null,
      creditInvoiceId: null,
    });
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(mocks.createCreditNoteAllocation).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(syncOperation, {
      responsePayload: { route: "credit-lot", memberCreditId: "credit-lot-1", amountCents: CREDIT_CENTS },
    });
  };

  it("becomes a credit lot when the season invoice is already paid", async () => {
    seasonInvoiceOwes(0);

    await run();

    expectOneLot();
  });

  it("becomes a credit lot, without asking Xero, when the season was paid with no invoice of this app's", async () => {
    store.seasonCharge = { ...store.seasonCharge, xeroInvoiceId: null, status: "QUEUED" };
    store.subscription = { status: "PAID", coverChargeIds: ["charge-season"] };

    await run();

    expectOneLot();
    expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
  });

  it("takes the member's credit-ledger lock before it claims the adjustment", async () => {
    seasonInvoiceOwes(0);

    await run();

    expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith("member-1", db);
    const locked = mocks.lockMemberCreditLedger.mock.invocationCallOrder[0]!;
    const claimed = db.memberSubscriptionAgeUpAdjustment.updateMany.mock.invocationCallOrder[0]!;
    expect(locked).toBeLessThan(claimed);
    expect(claimed).toBeLessThan(mocks.postAgeUpCreditLot.mock.invocationCallOrder[0]!);
  });

  it("finishes without a lot when another worker claimed the adjustment first", async () => {
    seasonInvoiceOwes(0);
    // The other worker settles the adjustment after this one read it PENDING.
    mocks.lockMemberCreditLedger.mockImplementationOnce(async () => {
      Object.assign(store.adjustment!, { status: "CREDITED_TO_ACCOUNT", memberCreditId: "credit-lot-other" });
    });

    await run();

    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    expect(store.adjustment!.memberCreditId).toBe("credit-lot-other");
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(syncOperation, {
      responsePayload: { skipped: true, reason: "claimed-by-another-worker" },
    });
  });
});

describe("creditAgeUpAdjustmentToAccount: the claim (#5190 PR 3)", () => {
  it.each([
    ["is no longer pending", { status: "CREDITED_ON_INVOICE" }],
    ["has reserved the invoice route", { creditInvoiceId: "inv-season", creditInvoiceAmountCents: CREDIT_CENTS }],
    ["was voided", { status: "VOIDED" }],
    ["already has a credit lot", { memberCreditId: "credit-lot-other" }],
    ["already has a credit note", { xeroCreditNoteId: "note-1" }],
    ["is a top-up, not a credit", { kind: "TOP_UP" }],
  ] as const)("MUTATION (claim guard): writes no lot for an adjustment that %s", async (_label, state) => {
    Object.assign(store.adjustment!, state);
    const before = { ...store.adjustment! };

    expect(await creditAgeUpAdjustmentToAccount(ADJUSTMENT_ID)).toBeNull();

    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    expect(db.memberSubscriptionAgeUpAdjustment.update).not.toHaveBeenCalled();
    expect(store.adjustment).toEqual(before);
  });

  it("writes no lot for an adjustment that does not exist", async () => {
    expect(await creditAgeUpAdjustmentToAccount("adjustment-missing")).toBeNull();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("writes the lot once: a second call finds the adjustment claimed", async () => {
    expect(await creditAgeUpAdjustmentToAccount(ADJUSTMENT_ID)).toEqual({ memberCreditId: "credit-lot-1" });
    expect(await creditAgeUpAdjustmentToAccount(ADJUSTMENT_ID)).toBeNull();
    expect(mocks.postAgeUpCreditLot).toHaveBeenCalledTimes(1);
  });
});

describe("createAgeUpCredit: when it does nothing yet, or at all (#5190 PR 3)", () => {
  it("still waits on June 30 when a June year-end resolves without warming the March cache", async ({ onTestFinished }) => {
    const previous = new Date();
    onTestFinished(() => { vi.setSystemTime(previous); });
    vi.setSystemTime(new Date("2026-06-30T00:00:00.000Z"));
    mocks.refreshFinancialYearConfig.mockResolvedValueOnce(6);
    store.adjustment!.seasonYear = 2025;
    store.seasonCharge.status = "VOIDED";
    store.subscription.coverChargeIds = [];

    await expect(run()).rejects.toMatchObject({ waitCode: AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE });
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
  });

  it.each([
    ["the season charge has no invoice yet", { id: "charge-season", xeroInvoiceId: null, status: "QUEUED" }, []],
    ["the season invoice was voided and the season is not over", { id: "charge-season", xeroInvoiceId: "inv-season", status: "VOIDED" }, []],
  ] as const)("waits, sending nothing, while %s", async (_label, seasonCharge, coverChargeIds) => {
    store.seasonCharge = { ...seasonCharge };
    store.subscription = { status: "UNPAID", coverChargeIds: [...coverChargeIds] };

    const waiting = await run().catch((error: unknown) => error);

    expect(waiting).toBeInstanceOf(XeroAppliedCreditOperationBusyError);
    // The code the outbox scan spaces its re-checks on.
    expect((waiting as XeroAppliedCreditOperationBusyError).waitCode).toBe(AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE);
    expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    // A wait is not a failure: the outbox returns the row to PENDING itself.
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
    expect(store.adjustment!.status).toBe("PENDING");
  });

  it.each([
    // Owes nothing, and nothing was paid: read as a paid invoice, each of
    // these would hand the member a credit lot for a season they never paid.
    ["voided", 0],
    ["deleted", 0],
    // Owes everything, but is not yet an invoice a note can be allocated to.
    ["draft", 120],
    ["submitted", 120],
  ] as const)(
    "MUTATION (issued invoice): waits, crediting nothing, while Xero holds the season invoice %s",
    async (held, amountDue) => {
      seasonInvoiceOwes(amountDue, held.toUpperCase());

      const waiting = await run().catch((error: unknown) => error);

      expect(waiting).toBeInstanceOf(XeroAppliedCreditOperationBusyError);
      expect((waiting as XeroAppliedCreditOperationBusyError).waitCode).toBe(AGE_UP_CREDIT_AWAITING_SEASON_INVOICE_CODE);
      expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
      expect(mocks.createCreditNotes).not.toHaveBeenCalled();
      expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
      // Nothing reserved either: the season's next invoice is free to take the credit.
      expect(store.adjustment).toMatchObject({ status: "PENDING", creditInvoiceId: null, memberCreditId: null });
    },
  );

  it.each([
    ["was voided and the season billed again on another charge", 2026, ["charge-reraised"], "voided and billed again"],
    ["was voided and the season ended without another", 2025, [], "the season has ended"],
  ] as const)(
    "MUTATION (season charge): ends the credit for Finance, crediting nothing, when its season invoice %s",
    async (_label, seasonYear, coverChargeIds, why) => {
      store.adjustment!.seasonYear = seasonYear;
      store.seasonCharge = { id: "charge-season", xeroInvoiceId: "inv-season", status: "VOIDED" };
      store.subscription = { status: "UNPAID", coverChargeIds: [...coverChargeIds] };

      // Not a wait: it does not come back every fifteen minutes.
      await expect(run()).resolves.toBeUndefined();

      expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
      expect(mocks.failXeroSyncOperation.mock.calls[0]![0]).toBe(syncOperation);
      expect((mocks.failXeroSyncOperation.mock.calls[0]![1] as Error).message).toContain(why);
      expect((mocks.failXeroSyncOperation.mock.calls[0]![1] as Error).message).toContain("Settle it in Xero");
      expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
      expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
      expect(store.adjustment).toMatchObject({ status: "PENDING", creditInvoiceId: null, memberCreditId: null });
    },
  );

  it("never credits a re-raised season invoice in place of the one the credit was measured from", async () => {
    // Season invoice voided, season billed again: the new charge has an invoice.
    store.seasonCharge = { id: "charge-season", xeroInvoiceId: "inv-season", status: "VOIDED" };
    store.subscription = { status: "UNPAID", coverChargeIds: ["charge-reraised"] };

    await run();

    expect(mocks.getInvoice).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
  });

  it.each(["CREDITED_ON_INVOICE", "CREDITED_TO_ACCOUNT", "VOIDED"] as const)(
    "completes as skipped for an adjustment already %s",
    async (status) => {
      store.adjustment!.status = status;

      await run();

      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(syncOperation, {
        responsePayload: { skipped: true, reason: status },
      });
      expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
      expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
    },
  );

  it("fails the operation when its adjustment is a top-up or is gone", async () => {
    store.adjustment!.kind = "TOP_UP";
    await run();
    store.adjustment = null;
    await run();

    expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(2);
    expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
    expect(mocks.postAgeUpCreditLot).not.toHaveBeenCalled();
  });
});
