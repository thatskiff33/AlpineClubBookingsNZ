import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_STRIPE_FEE_REDATES, stripeXeroCorrelationKeys } from "@/lib/stripe-xero-posting-plan";
import { STRIPE_XERO_HELD_WHILE_ON, STRIPE_XERO_POSTING_ROLES, STRIPE_XERO_WHILE_OFF, StripeXeroPostingStop, type StripeXeroPostingPayload } from "@/lib/stripe-xero-posting-payload";
import { XeroPeriodLockedRefusal } from "@/lib/xero-bank-transactions";
import { XeroTaxCategoryUnavailableError } from "@/lib/xero-tax-categories";

// #4997: the Stripe fee and payout poster's enqueue pass and outbox handler, over a mocked database and Xero. The
// real-PostgreSQL suite (`xero-stripe-provider-postings.realdb.test.ts`) proves the same paths against the fake Xero;
// this one reaches every branch, including the ones a real database cannot stage cheaply (a lost claim at the
// checkpoint, a lock that keeps moving, a tax category Xero cannot carry yet).

const h = vi.hoisted(() => {
  const state = {
    settings: null as { postFrom: Date | null; stripeContactId: string | null } | null,
    posting: null as Record<string, unknown> | null,
    evidence: new Map<string, Record<string, unknown>>(),
    payouts: new Map<string, Record<string, unknown>>(),
    codes: {} as Record<string, string | null>,
    claimHeld: true,
    pendingPosterOps: 0,
    pendingFeeOps: 0,
    taxMapped: { EXEMPT: "EXEMPTEXPENSES", SALES_TAX_ON_EXPENSES: "INPUT2" } as Record<string, string | null>,
    lockDays: [] as Array<string | null>,
    feePages: [] as string[][],
    payoutPage: [] as string[],
    returnPage: [] as string[],
    inserted: true,
    released: true,
  };
  const rawQueries: Array<{ sql: string; values: unknown[] }> = [];
  const prisma = {
    stripeXeroPostingSettings: { findUnique: vi.fn(async () => state.settings) },
    stripeXeroPosting: {
      findUnique: vi.fn(async () => state.posting),
      createMany: vi.fn(async () => ({ count: state.inserted ? 1 : 0 })),
    },
    stripeBalanceTransactionEvidence: {
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.evidence.get(where.id);
        if (!row) throw new Error(`no evidence ${where.id}`);
        return row;
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => state.evidence.get(id)).filter(Boolean)),
    },
    stripePayout: {
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.payouts.get(where.id);
        if (!row) throw new Error(`no payout ${where.id}`);
        return row;
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => state.payouts.get(id)).filter(Boolean)),
    },
    xeroSyncOperation: {
      updateMany: vi.fn<(args: { where: unknown; data: Record<string, unknown> }) => Promise<{ count: number }>>(async () => ({ count: state.claimHeld ? 1 : 0 })),
      // Transfers' backlog is `pendingPosterOps`, fees' is `pendingFeeOps`: the pass counts each kind apart.
      groupBy: vi.fn(async () => [
        { queueType: "STRIPE_FEE_POSTING", _count: { _all: state.pendingFeeOps } },
        { queueType: "STRIPE_PAYOUT_TRANSFER", _count: { _all: state.pendingPosterOps } },
      ]),
    },
    unrecognisedStripePayment: { findMany: vi.fn(async () => []) },
    stripeDispute: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      rawQueries.push({ sql, values });
      const ids = sql.includes('FROM "StripePayout"') ? state.payoutPage
        : sql.includes('JOIN "XeroSyncOperation"') ? state.returnPage
        : state.feePages.shift() ?? [];
      return ids.map((id) => ({ id }));
    }),
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma)),
  };
  return {
    state,
    rawQueries,
    prisma,
    startXeroSyncOperation: vi.fn(async () => ({ id: "op-new" })),
    completeXeroSyncOperation: vi.fn(async () => undefined),
    failXeroSyncOperation: vi.fn(async () => undefined),
    findXeroSpendReceiveByReference: vi.fn(async (): Promise<unknown[]> => []),
    findXeroBankTransfersByReference: vi.fn(async (): Promise<unknown[]> => []),
    createXeroSpendReceive: vi.fn(),
    createXeroBankTransfer: vi.fn(),
    resolveXeroCategoryLineTax: vi.fn(async () => ({ lineTax: { taxType: "INPUT2" }, judged: null })),
    readStripeFeeInputGstCents: vi.fn(async (): Promise<number | null> => null),
    readStripeFeeTaxTreatment: vi.fn(async () => "STRIPE_FEES"),
    stripeFeeDateTaxTreatment: vi.fn(() => ({ registered: true, xeroTaxType: "OUTPUT2" })),
    getXeroLockDates: vi.fn(async () => {
      const day = state.lockDays.length > 1 ? state.lockDays.shift() : state.lockDays[0];
      return { periodLockDate: day ? new Date(`${day}T00:00:00.000Z`) : null, endOfYearLockDate: null };
    }),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
// The capture gate (#4997 PR 2b) is open here, so every path below runs; its own cases close it.
vi.mock("@/lib/stripe-xero-posting-release", () => ({ stripeXeroPostingReleased: () => h.state.released }));
vi.mock("@/lib/club-tax-settings", async (importActual) => ({
  clubTaxPeriodOn: ((await importActual()) as typeof import("@/lib/club-tax-settings")).clubTaxPeriodOn,
  loadClubTaxSchedule: vi.fn(async () => [{ gstRegistered: true, effectiveFrom: "2010-10-01" }]),
}));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: vi.fn(async () => ({})) }));
vi.mock("@/lib/stripe-charge-currency", () => ({ clubChargeCurrencyCodeOrThrow: () => "NZD" }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: vi.fn(async () => "Pacific/Auckland") }));
vi.mock("@/lib/member-money", async () => ({
  memberMoneyEventKeys: ((await vi.importActual("@/lib/member-money/internal/keys")) as typeof import("@/lib/member-money/internal/keys")).memberMoneyEventKeys,
  readStripeFeeInputGstCents: h.readStripeFeeInputGstCents,
}));
vi.mock("@/lib/stripe-fee-tax-treatment-settings", () => ({ readStripeFeeTaxTreatment: h.readStripeFeeTaxTreatment, stripeFeeDateTaxTreatment: h.stripeFeeDateTaxTreatment }));
vi.mock("@/lib/xero-api-client", () => ({ getAuthenticatedXeroClient: vi.fn(async () => ({ tenantId: "tenant-1" })) }));
vi.mock("@/lib/xero-bank-transactions", async (importActual) => ({
  ...((await importActual()) as typeof import("@/lib/xero-bank-transactions")),
  findXeroSpendReceiveByReference: h.findXeroSpendReceiveByReference,
  findXeroBankTransfersByReference: h.findXeroBankTransfersByReference,
  createXeroSpendReceive: h.createXeroSpendReceive,
  createXeroBankTransfer: h.createXeroBankTransfer,
}));
vi.mock("@/lib/xero-mappings", () => ({ getResolvedAccountMapping: vi.fn(async (key: string) => ({ code: h.state.codes[key] ?? null })) }));
vi.mock("@/lib/xero-organisation", () => ({
  getXeroLockDates: h.getXeroLockDates,
  getEffectiveXeroLockDate: (dates: { periodLockDate: Date | null }) => dates.periodLockDate,
}));
vi.mock("@/lib/xero-sync", () => ({
  startXeroSyncOperation: h.startXeroSyncOperation,
  completeXeroSyncOperation: h.completeXeroSyncOperation,
  failXeroSyncOperation: h.failXeroSyncOperation,
  buildXeroPayloadHash: () => "hash-of-sent-body",
}));
vi.mock("@/lib/xero-tax-category-mappings", () => ({
  resolveXeroCategoryLineTax: h.resolveXeroCategoryLineTax,
  assertXeroLineTaxSentToJudgedOrganisation: vi.fn(),
  loadXeroTaxCategoryMappings: vi.fn(async () => ({ tenantId: "tenant-1", rows: [] })),
  mappedTaxTypeFor: (_mappings: unknown, category: string) => h.state.taxMapped[category] ?? null,
}));

const poster = await import("@/lib/xero-stripe-provider-postings");

const claim = { id: "op-1", startedAt: new Date("2026-07-01T00:00:00.000Z") };
const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const FEE: StripeXeroPostingPayload = { queueType: "STRIPE_FEE_POSTING" };
const PAYOUT: StripeXeroPostingPayload = { queueType: "STRIPE_PAYOUT_TRANSFER" };
const RETURN: StripeXeroPostingPayload = { queueType: "STRIPE_PAYOUT_RETURN_TRANSFER" };

function evidence(id: string, over: Record<string, unknown> = {}) {
  return {
    id, type: "charge", reportingCategory: "charge", amountCents: 20_000, feeCents: 656, currency: "nzd",
    feeDetails: [{ type: "stripe_fee", amount: 570 }, { type: "tax", amount: 86 }],
    stripeCreatedAt: new Date("2026-10-29T22:00:00.000Z"), // 30 Oct in Auckland
    paymentIntentId: null, sourceId: null, stripeRefundId: null, payoutId: null, ...over,
  };
}

function feePosting(over: Record<string, unknown> = {}) {
  h.state.evidence.set("txn_1", evidence("txn_1"));
  h.state.posting = { id: "post-1", kind: "FEE", stripeId: "txn_1", amountCents: 656, stripeDate: day("2026-10-30"), operationId: "op-1", ...over };
}

function payoutPosting(status = "PAID") {
  h.state.payouts.set("po_1", { id: "po_1", status, automatic: true, currency: "nzd", amountCents: 19_000, arrivalDate: day("2026-10-30") });
  h.state.posting = { id: "post-2", kind: "PAYOUT", stripeId: "po_1", amountCents: 19_000, stripeDate: day("2026-10-30"), operationId: "op-1" };
}

const spendDoc = (over: Record<string, unknown> = {}) => ({
  bankTransactionId: "bt-1", type: "SPEND", status: "AUTHORISED", contactId: "contact-1", bankAccountCode: "606", date: "2026-10-30",
  reference: "txn_1 2026-10-30", totalCents: 656, totalTaxCents: 0, currencyCode: "NZD", isReconciled: false, ...over,
});
const transferDoc = (over: Record<string, unknown> = {}) => ({
  bankTransferId: "tr-1", status: "", fromBankAccountCode: "606", toBankAccountCode: "090", amountCents: 19_000, date: "2026-10-30",
  reference: "po_1 2026-10-30", fromBankTransactionId: null, toBankTransactionId: null, ...over,
});

/** The outcome the run recorded: what `completeXeroSyncOperation` got, or null. */
const completed = () => (h.completeXeroSyncOperation.mock.calls[0] as unknown[] | undefined)?.[1] as { responsePayload: Record<string, unknown>; extraLinks: Array<{ role: string; metadata: Record<string, unknown> }> } | undefined;
const cancelWrites = () => h.prisma.xeroSyncOperation.updateMany.mock.calls.filter(([args]) => args.data.status === "CANCELLED");
const checkpoints = () => h.prisma.xeroSyncOperation.updateMany.mock.calls.filter(([args]) => args.data.requestPayload !== undefined)
  .map(([args]) => args.data.requestPayload as StripeXeroPostingPayload);

beforeEach(() => {
  vi.resetAllMocks();
  h.rawQueries.length = 0;
  Object.assign(h.state, {
    settings: { postFrom: day("2026-10-01"), stripeContactId: "contact-1" },
    posting: null,
    evidence: new Map(),
    payouts: new Map(),
    codes: { stripeBankAccount: "606", stripeFees: "404", memberReceiptsBankAccount: "090" },
    claimHeld: true,
    pendingPosterOps: 0,
    pendingFeeOps: 0,
    taxMapped: { EXEMPT: "EXEMPTEXPENSES", SALES_TAX_ON_EXPENSES: "INPUT2" },
    lockDays: [null],
    feePages: [],
    payoutPage: [],
    returnPage: [],
    inserted: true,
    released: true,
  });
  h.readStripeFeeTaxTreatment.mockResolvedValue("STRIPE_FEES");
  h.stripeFeeDateTaxTreatment.mockReturnValue({ registered: true, xeroTaxType: "OUTPUT2" });
  h.readStripeFeeInputGstCents.mockResolvedValue(null);
  h.createXeroSpendReceive.mockImplementation(async (body: { date: string; kind: string }) => spendDoc({ date: body.date, type: body.kind }));
  h.createXeroBankTransfer.mockImplementation(async () => transferDoc());
});

describe("the capture gate: posting is not released until the Xero sandbox capture is recorded", () => {
  it("queues nothing though a start date is set, and reads no settings row or Stripe fact", async () => {
    h.state.released = false;
    h.state.evidence.set("txn_1", evidence("txn_1"));
    h.state.feePages = [["txn_1"]];
    expect(await poster.enqueueStripeXeroPostings()).toEqual({ outcome: "disabled" });
    expect(h.prisma.stripeXeroPostingSettings.findUnique).not.toHaveBeenCalled();
    expect(h.rawQueries).toHaveLength(0);
    expect(h.startXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("cancels an operation already queued as POSTING_SWITCHED_OFF, with no Xero call", async () => {
    h.state.released = false;
    feePosting();
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    payoutPosting();
    await poster.runStripeXeroPostingOperation(claim, PAYOUT, "post-2");
    expect(cancelWrites().map(([args]) => args.data.lastErrorCode)).toEqual(["POSTING_SWITCHED_OFF", "POSTING_SWITCHED_OFF"]);
    expect(h.getXeroLockDates).not.toHaveBeenCalled();
    expect(h.findXeroSpendReceiveByReference).not.toHaveBeenCalled();
    expect(h.findXeroBankTransfersByReference).not.toHaveBeenCalled();
    expect(h.createXeroSpendReceive).not.toHaveBeenCalled();
    expect(h.createXeroBankTransfer).not.toHaveBeenCalled();
  });
});

describe("a reason to cancel after an earlier send whose answer was lost", () => {
  it("cancels a payout Stripe failed before any send without asking Xero", async () => {
    payoutPosting("FAILED");
    await poster.runStripeXeroPostingOperation(claim, PAYOUT, "post-2");
    expect(h.findXeroBankTransfersByReference).not.toHaveBeenCalled();
    expect(cancelWrites()).toHaveLength(1);
    expect(cancelWrites()[0]![0]).toMatchObject({ data: { lastErrorCode: "PAYOUT_FAILED_BEFORE_SEND" } });
  });

  it("adopts the transfer an earlier send made though Stripe failed the payout since, so its return can be queued", async () => {
    payoutPosting("FAILED");
    h.findXeroBankTransfersByReference.mockResolvedValue([transferDoc()]);
    await poster.runStripeXeroPostingOperation(claim, { ...PAYOUT, sentDocumentDate: "2026-10-30" }, "post-2");
    expect(cancelWrites()).toHaveLength(0);
    expect(h.createXeroBankTransfer).not.toHaveBeenCalled();
    expect(completed()).toMatchObject({ status: "SUCCEEDED", responsePayload: { adopted: true, payloadHash: null } });
  });

  it("cancels after the lookup when Xero holds nothing, and never sends", async () => {
    payoutPosting("CANCELED");
    await poster.runStripeXeroPostingOperation(claim, { ...PAYOUT, sentDocumentDate: "2026-10-30" }, "post-2");
    expect(h.findXeroBankTransfersByReference).toHaveBeenCalledOnce();
    expect(cancelWrites()[0]![0]).toMatchObject({ data: { lastErrorCode: "PAYOUT_FAILED_BEFORE_SEND" } });
    expect(h.createXeroBankTransfer).not.toHaveBeenCalled();
  });

  it("adopts a fee an earlier send made though posting was switched off since", async () => {
    feePosting();
    h.state.settings = { postFrom: null, stripeContactId: null };
    h.findXeroSpendReceiveByReference.mockResolvedValue([spendDoc()]);
    await poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-10-30" }, "post-1");
    expect(cancelWrites()).toHaveLength(0);
    expect(completed()).toMatchObject({ responsePayload: { adopted: true, stripeId: "txn_1" } });
  });

  it("cancels a fee switched off, or dated before a moved start date, with no earlier send and no Xero call", async () => {
    feePosting();
    h.state.settings = null;
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    h.state.settings = { postFrom: day("2026-11-01"), stripeContactId: "contact-1" };
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    expect(cancelWrites().map(([args]) => args.data.lastErrorCode)).toEqual(["POSTING_SWITCHED_OFF", "BEFORE_POSTING_START_DATE"]);
    expect(h.findXeroSpendReceiveByReference).not.toHaveBeenCalled();
    expect(h.createXeroSpendReceive).not.toHaveBeenCalled();
  });

  it("cancels a switched-off fee after the lookup when Xero holds nothing", async () => {
    feePosting();
    h.state.settings = { postFrom: null, stripeContactId: null };
    await poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-10-30" }, "post-1");
    expect(cancelWrites()[0]![0]).toMatchObject({ data: { lastErrorCode: "POSTING_SWITCHED_OFF" } });
    expect(h.createXeroSpendReceive).not.toHaveBeenCalled();
  });
});

describe("a switched-off fee whose fee account or tax category was unmapped since", () => {
  it("is still cancelled after the lookup, reading neither", async () => {
    feePosting();
    h.state.settings = { postFrom: null, stripeContactId: null };
    h.state.codes.stripeFees = null;
    await poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-10-30" }, "post-1");
    expect(cancelWrites()[0]![0]).toMatchObject({ data: { lastErrorCode: "POSTING_SWITCHED_OFF" } });
    expect(h.resolveXeroCategoryLineTax).not.toHaveBeenCalled();
    expect(h.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("is still adopted when Xero holds it", async () => {
    feePosting();
    h.state.settings = { postFrom: null, stripeContactId: null };
    h.state.codes.stripeFees = null;
    h.findXeroSpendReceiveByReference.mockResolvedValue([spendDoc()]);
    await poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-10-30" }, "post-1");
    expect(completed()).toMatchObject({ responsePayload: { adopted: true, adoptedAfterCancel: true } });
    expect(h.resolveXeroCategoryLineTax).not.toHaveBeenCalled();
  });

  it("records no account or tax type for an adopted fee, rather than a null that reads as no tax", async () => {
    feePosting();
    h.state.settings = { postFrom: null, stripeContactId: null };
    h.findXeroSpendReceiveByReference.mockResolvedValue([spendDoc()]);
    await poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-10-30" }, "post-1");
    const link = completed()!.extraLinks[0];
    for (const facts of [completed()!.responsePayload, link.metadata]) {
      expect(facts).not.toHaveProperty("taxType");
      expect(facts).not.toHaveProperty("accountCode");
      expect(facts).toMatchObject({ adopted: true, adoptedAfterCancel: true, payloadHash: null });
    }
  });
});

describe("a fee whose reply was lost, retried while posting is still on", () => {
  it("is adopted though the Stripe Fees account was unmapped since, reading neither it nor the line tax", async () => {
    feePosting();
    h.state.codes.stripeFees = null;
    h.resolveXeroCategoryLineTax.mockRejectedValue(new Error("the line tax must not be read for an adoption"));
    h.findXeroSpendReceiveByReference.mockResolvedValue([spendDoc()]);
    await poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-10-30" }, "post-1");
    expect(completed()).toMatchObject({ responsePayload: { adopted: true, adoptedAfterCancel: false } });
    expect(completed()!.responsePayload).not.toHaveProperty("accountCode");
    expect(h.resolveXeroCategoryLineTax).not.toHaveBeenCalled();
    expect(h.failXeroSyncOperation).not.toHaveBeenCalled();
    expect(h.createXeroSpendReceive).not.toHaveBeenCalled();
  });

  it("says the lookup needs the Stripe Bank Account when that is what was unmapped", async () => {
    feePosting();
    h.state.settings = { postFrom: null, stripeContactId: null };
    h.state.codes.stripeBankAccount = null;
    await expect(poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-10-30" }, "post-1")).rejects.toThrow(/Looking up an earlier send/);
  });
});

describe("what Xero holds under the reference", () => {
  it("stops with a reference conflict, failing the row, rather than adopt a fee recorded with other tax", async () => {
    feePosting();
    h.findXeroSpendReceiveByReference.mockResolvedValue([spendDoc({ totalTaxCents: 86 })]);
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toMatchObject({ code: "XERO_REFERENCE_CONFLICT" });
    expect(h.failXeroSyncOperation).toHaveBeenCalledWith(claim, expect.any(StripeXeroPostingStop));
    expect(h.createXeroSpendReceive).not.toHaveBeenCalled();
  });

  it("stops over a deleted transfer even when Stripe failed the payout since", async () => {
    payoutPosting("FAILED");
    h.findXeroBankTransfersByReference.mockResolvedValue([transferDoc({ status: "DELETED" })]);
    await expect(poster.runStripeXeroPostingOperation(claim, { ...PAYOUT, sentDocumentDate: "2026-10-30" }, "post-2")).rejects.toMatchObject({ code: "XERO_REFERENCE_CONFLICT" });
    expect(cancelWrites()).toHaveLength(0);
  });
});

describe("a lost claim at the checkpoint (INV-INT-029)", () => {
  it("sends no fee and writes no outcome when a Retry or stale reset took the row first", async () => {
    feePosting();
    h.state.claimHeld = false;
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    expect(checkpoints()).toHaveLength(1);
    expect(h.createXeroSpendReceive).not.toHaveBeenCalled();
    expect(h.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(h.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("sends no transfer and writes no outcome either", async () => {
    payoutPosting();
    h.state.claimHeld = false;
    await poster.runStripeXeroPostingOperation(claim, PAYOUT, "post-2");
    expect(checkpoints()).toHaveLength(1);
    expect(h.createXeroBankTransfer).not.toHaveBeenCalled();
    expect(h.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(h.failXeroSyncOperation).not.toHaveBeenCalled();
  });
});

describe("a fee's date and Xero's lock", () => {
  it("re-dates after a definite lock refusal under a new key, recording the lock day it chose against", async () => {
    feePosting();
    h.state.lockDays = [null, "2026-10-31"];
    h.createXeroSpendReceive.mockRejectedValueOnce(new XeroPeriodLockedRefusal("2026-10-30", "locked", { cause: null }));
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    const [first, second] = h.createXeroSpendReceive.mock.calls as unknown as Array<[{ date: string }, { idempotencyKey: string }]>;
    expect([first![0].date, second![0].date]).toEqual(["2026-10-30", "2026-11-01"]);
    expect(first![1].idempotencyKey).not.toBe(second![1].idempotencyKey);
    expect(checkpoints()).toEqual([
      { queueType: "STRIPE_FEE_POSTING", sentDocumentDate: "2026-10-30" },
      { queueType: "STRIPE_FEE_POSTING", sentDocumentDate: "2026-11-01", sentLockDay: "2026-10-31" },
    ]);
    expect(completed()?.responsePayload).toMatchObject({ redated: true, lockDay: "2026-10-31", documentDate: "2026-11-01", adopted: false, payloadHash: "hash-of-sent-body" });
  });

  it(`stops as XERO_PERIOD_LOCK_UNEXPLAINED after ${MAX_STRIPE_FEE_REDATES} re-dates while the lock keeps moving`, async () => {
    feePosting();
    h.state.lockDays = [null, "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"];
    h.createXeroSpendReceive.mockImplementation(async (body: { date: string }) => {
      throw new XeroPeriodLockedRefusal(body.date, "locked", { cause: null });
    });
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toMatchObject({ code: "XERO_PERIOD_LOCK_UNEXPLAINED" });
    expect(h.createXeroSpendReceive).toHaveBeenCalledTimes(MAX_STRIPE_FEE_REDATES + 1);
    expect(h.failXeroSyncOperation).toHaveBeenCalledOnce();
  });

  it("stops at once when the re-read lock does not explain the refusal", async () => {
    feePosting();
    h.createXeroSpendReceive.mockRejectedValueOnce(new XeroPeriodLockedRefusal("2026-10-30", "locked", { cause: null }));
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toMatchObject({ code: "XERO_PERIOD_LOCK_UNEXPLAINED" });
    expect(h.createXeroSpendReceive).toHaveBeenCalledOnce();
  });

  it("re-sends a stored re-dated date and its lock day, though the lock has been lifted since", async () => {
    feePosting();
    await poster.runStripeXeroPostingOperation(claim, { ...FEE, sentDocumentDate: "2026-11-01", sentLockDay: "2026-10-31" }, "post-1");
    expect((h.createXeroSpendReceive.mock.calls[0] as unknown as [{ date: string; lines: Array<{ description: string }> }])[0]).toMatchObject({
      date: "2026-11-01", lines: [{ description: "Stripe fee, re-dated after Xero lock, Stripe date 2026-10-30" }],
    });
    expect(completed()?.responsePayload).toMatchObject({ redated: true, lockDay: "2026-10-31" });
  });

  it("fails the row on any other Xero error, keeping the date and key for the next try", async () => {
    feePosting();
    h.createXeroSpendReceive.mockRejectedValueOnce(new Error("Xero timed out"));
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toThrow("Xero timed out");
    expect(h.failXeroSyncOperation).toHaveBeenCalledOnce();
    expect(checkpoints()).toEqual([{ queueType: "STRIPE_FEE_POSTING", sentDocumentDate: "2026-10-30" }]);
  });
});

describe("a fee's document and tax", () => {
  it("sends the whole fee under Exempt by default, from the Stripe Bank Account to Stripe Fees", async () => {
    feePosting();
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    const [body, context] = h.createXeroSpendReceive.mock.calls[0] as unknown as [Record<string, unknown>, { idempotencyKey: string }];
    expect(body).toMatchObject({ kind: "SPEND", contactId: "contact-1", bankAccountCode: "606", reference: "txn_1 2026-10-30", lines: [{ accountCode: "404", amountCents: 656, taxCategory: "EXEMPT", taxAmountCents: 0 }] });
    expect(context.idempotencyKey.startsWith(`${stripeXeroCorrelationKeys.fee("txn_1")}:2026-10-30:`)).toBe(true);
    expect(completed()?.extraLinks[0]?.role).toBe(STRIPE_XERO_POSTING_ROLES.feeSpend);
  });

  it("claims Stripe's tax component under Sales tax on expenses when the club chose input GST", async () => {
    feePosting();
    h.readStripeFeeTaxTreatment.mockResolvedValue("INPUT_GST");
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    expect(h.resolveXeroCategoryLineTax).toHaveBeenCalledWith(expect.anything(), "SALES_TAX_ON_EXPENSES");
    expect((h.createXeroSpendReceive.mock.calls[0] as unknown as [{ lines: unknown[] }])[0].lines[0]).toMatchObject({ taxCategory: "SALES_TAX_ON_EXPENSES", mappedTaxType: "INPUT2", taxAmountCents: 86 });
    expect(completed()?.responsePayload).toMatchObject({ claimsInputGst: true, taxAmountCents: 86 });
  });

  it("sends a fee Stripe gave back as Receive Money for its size", async () => {
    h.state.evidence.set("txn_r", evidence("txn_r", { type: "refund", reportingCategory: "refund", amountCents: -4_000, feeCents: -120, feeDetails: [{ type: "stripe_fee", amount: -120 }] }));
    h.state.posting = { id: "post-3", kind: "FEE", stripeId: "txn_r", amountCents: -120, stripeDate: day("2026-10-30"), operationId: "op-1" };
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-3");
    expect((h.createXeroSpendReceive.mock.calls[0] as unknown as [Record<string, unknown>])[0]).toMatchObject({ kind: "RECEIVE", lines: [{ amountCents: 120, description: "Stripe fee refund" }] });
    expect(completed()?.extraLinks[0]?.role).toBe(STRIPE_XERO_POSTING_ROLES.feeReceive);
  });

  it("sends no tax type and reads no tax mapping on a date the club was not GST-registered", async () => {
    feePosting();
    h.stripeFeeDateTaxTreatment.mockReturnValue({ registered: false } as never);
    await poster.runStripeXeroPostingOperation(claim, FEE, "post-1");
    expect(h.resolveXeroCategoryLineTax).not.toHaveBeenCalled();
    expect((h.createXeroSpendReceive.mock.calls[0] as unknown as [{ lines: unknown[]; rendering: unknown }])[0]).toMatchObject({ rendering: { lineAmountTypes: "NoTax" }, lines: [{ mappedTaxType: null, taxAmountCents: 0 }] });
  });

  it("holds the row in PENDING, unfailed, while the tax category cannot be carried yet", async () => {
    feePosting();
    h.resolveXeroCategoryLineTax.mockRejectedValueOnce(new XeroTaxCategoryUnavailableError("EXEMPT", "unmapped"));
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toBeInstanceOf(XeroTaxCategoryUnavailableError);
    expect(h.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("refuses a fee whose GST it cannot place", async () => {
    feePosting();
    h.readStripeFeeInputGstCents.mockResolvedValue(-5);
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toThrow("runs the other way");
    expect(h.createXeroSpendReceive).not.toHaveBeenCalled();
  });
});

describe("the handler's guards", () => {
  it("refuses a posting that is missing or of another kind", async () => {
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-x")).rejects.toThrow("does not exist");
    payoutPosting();
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-2")).rejects.toThrow("is not a STRIPE_FEE_POSTING");
  });

  it("refuses a fee whose evidence no longer matches the amount queued", async () => {
    feePosting({ amountCents: 600 });
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toThrow("not the 6.00 queued");
  });

  it("names the unset account by the mapping registry's label", async () => {
    feePosting();
    h.state.codes.stripeFees = null;
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toThrow("The Stripe Fees account mapping (stripeFees) is not set");
    payoutPosting();
    h.state.codes.memberReceiptsBankAccount = null;
    await expect(poster.runStripeXeroPostingOperation(claim, PAYOUT, "post-2")).rejects.toThrow("The Stripe Payouts Bank Account account mapping (memberReceiptsBankAccount) is not set");
  });

  it("sends no fee while no Stripe contact is chosen", async () => {
    feePosting();
    h.state.settings = { postFrom: day("2026-10-01"), stripeContactId: null };
    await expect(poster.runStripeXeroPostingOperation(claim, FEE, "post-1")).rejects.toThrow("No Stripe supplier contact");
    expect(checkpoints()).toHaveLength(0);
  });
});

describe("a payout's and a return's transfer", () => {
  it("transfers a payout from the Stripe Bank Account into the payouts account on its own date", async () => {
    payoutPosting();
    await poster.runStripeXeroPostingOperation(claim, PAYOUT, "post-2");
    const [transfer, context] = h.createXeroBankTransfer.mock.calls[0] as unknown as [Record<string, unknown>, { idempotencyKey: string }];
    expect(transfer).toEqual({ fromBankAccountCode: "606", toBankAccountCode: "090", amountCents: 19_000, date: "2026-10-30", reference: "po_1 2026-10-30" });
    expect(context.idempotencyKey.startsWith(`${stripeXeroCorrelationKeys.payout("po_1")}:2026-10-30:`)).toBe(true);
    expect(completed()).toMatchObject({ xeroObjectType: "BANK_TRANSFER", responsePayload: { adopted: false, payloadHash: "hash-of-sent-body" } });
  });

  it("holds a payout dated in a locked period, never sending or re-dating it", async () => {
    payoutPosting();
    h.state.lockDays = ["2026-10-31"];
    // The stored message is shown beside Retry after the switch may have changed, so it gives both answers.
    await expect(poster.runStripeXeroPostingOperation(claim, PAYOUT, "post-2")).rejects.toMatchObject({
      code: "XERO_PERIOD_LOCKED",
      message: `Period locked: this Stripe payout is dated 2026-10-30 and Xero is locked to 2026-10-31, so it was not sent. While posting is on: ${STRIPE_XERO_HELD_WHILE_ON} ${STRIPE_XERO_WHILE_OFF}`,
    });
    expect(checkpoints()).toHaveLength(0);
    expect(h.createXeroBankTransfer).not.toHaveBeenCalled();
  });

  it("holds a payout Xero refused for a lock set after the check", async () => {
    payoutPosting();
    h.createXeroBankTransfer.mockRejectedValueOnce(new XeroPeriodLockedRefusal("2026-10-30", "locked", { cause: null }));
    await expect(poster.runStripeXeroPostingOperation(claim, PAYOUT, "post-2")).rejects.toMatchObject({ code: "XERO_PERIOD_LOCKED" });
    expect(h.createXeroBankTransfer).toHaveBeenCalledOnce();
  });

  it("transfers a return back the other way, keyed by its payout and its own id", async () => {
    payoutPosting();
    h.state.evidence.set("txn_fail", evidence("txn_fail", { type: "payout_failure", amountCents: 19_000, feeCents: 0, payoutId: "po_1" }));
    h.state.posting = { id: "post-4", kind: "PAYOUT_RETURN", stripeId: "txn_fail", amountCents: 19_000, stripeDate: day("2026-11-02"), operationId: "op-1" };
    h.createXeroBankTransfer.mockImplementationOnce(async () => transferDoc({ bankTransferId: "tr-2" }));
    await poster.runStripeXeroPostingOperation(claim, RETURN, "post-4");
    const [transfer, context] = h.createXeroBankTransfer.mock.calls[0] as unknown as [Record<string, unknown>, { idempotencyKey: string }];
    expect(transfer).toMatchObject({ fromBankAccountCode: "090", toBankAccountCode: "606", date: "2026-11-02", reference: "txn_fail 2026-11-02" });
    expect(context.idempotencyKey.startsWith(stripeXeroCorrelationKeys.payoutReturn("po_1", "txn_fail"))).toBe(true);
    expect(completed()?.extraLinks[0]?.role).toBe(STRIPE_XERO_POSTING_ROLES.payoutReturn);
  });

  it("refuses a return whose failure names no payout", async () => {
    h.state.evidence.set("txn_fail", evidence("txn_fail", { type: "payout_failure", payoutId: null }));
    h.state.posting = { id: "post-4", kind: "PAYOUT_RETURN", stripeId: "txn_fail", amountCents: 19_000, stripeDate: day("2026-11-02"), operationId: "op-1" };
    await expect(poster.runStripeXeroPostingOperation(claim, RETURN, "post-4")).rejects.toThrow("names no payout");
  });
});

describe("the enqueue pass", () => {
  const feeRow = (id: string, over: Record<string, unknown> = {}) => h.state.evidence.set(id, evidence(id, over));
  const paidPayout = (id: string, over: Record<string, unknown> = {}) =>
    h.state.payouts.set(id, { id, status: "PAID", automatic: true, currency: "nzd", amountCents: 19_000, arrivalDate: day("2026-10-30"), ...over });

  it("queues nothing while posting is off", async () => {
    h.state.settings = { postFrom: null, stripeContactId: "contact-1" };
    expect(await poster.enqueueStripeXeroPostings()).toEqual({ outcome: "disabled" });
    expect(h.rawQueries).toHaveLength(0);
  });

  it(`queues nothing while fees and transfers each have ${poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT} operations waiting`, async () => {
    h.state.pendingFeeOps = poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT;
    h.state.pendingPosterOps = poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT;
    expect(await poster.enqueueStripeXeroPostings()).toEqual({ outcome: "backlogged", pending: 2 * poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT });
    expect(h.prisma.xeroSyncOperation.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "PENDING", queueType: { in: ["STRIPE_FEE_POSTING", "STRIPE_PAYOUT_TRANSFER", "STRIPE_PAYOUT_RETURN_TRANSFER"] } } }));
    expect(h.rawQueries).toHaveLength(0);
    h.state.pendingPosterOps = poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT - 1;
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ outcome: "queued" });
  });

  it("still queues payouts while fees held at send fill the fees' backlog, and says the fees wait", async () => {
    h.state.pendingFeeOps = poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT;
    paidPayout("po_1");
    h.state.payoutPage = ["po_1"];
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({
      outcome: "queued", queued: { fees: 0, payouts: 1, payoutReturns: 0 },
      backlogged: [{ kind: "fees", pending: poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT }],
    });
    expect(h.rawQueries.some((query) => query.sql.includes('"StripeBalanceTransactionEvidence" e\n      WHERE'))).toBe(false);
  });

  it("queues no fee while a tax category a fee from the start needs is unmapped, and still queues payouts", async () => {
    h.state.taxMapped.EXEMPT = null;
    paidPayout("po_1");
    h.state.payoutPage = ["po_1"];
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({
      queued: { fees: 0, payouts: 1, payoutReturns: 0 }, waiting: [{ kind: "fees", missing: ["Exempt tax category mapping"] }],
    });
    // Input GST also needs Sales tax on expenses; the default treatment does not.
    h.state.taxMapped = { EXEMPT: "EXEMPTEXPENSES", SALES_TAX_ON_EXPENSES: null };
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ waiting: [] });
    h.readStripeFeeTaxTreatment.mockResolvedValue("INPUT_GST");
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ waiting: [{ kind: "fees", missing: ["Sales tax on expenses tax category mapping"] }] });
  });

  it("queues no fee while the Stripe Fees account or the Stripe contact is unset, and still queues payouts", async () => {
    h.state.codes.stripeFees = null;
    h.state.settings = { postFrom: day("2026-10-01"), stripeContactId: null };
    paidPayout("po_1");
    h.state.payoutPage = ["po_1"];
    const result = await poster.enqueueStripeXeroPostings();
    expect(result).toMatchObject({
      outcome: "queued", queued: { fees: 0, payouts: 1, payoutReturns: 0 },
      waiting: [{ kind: "fees", missing: ["Stripe Fees account mapping (stripeFees)", "Stripe supplier contact"] }],
    });
    expect(h.rawQueries.some((query) => query.sql.includes('"StripeBalanceTransactionEvidence" e\n      WHERE'))).toBe(false);
  });

  it("queues no payout or return while the payouts bank account is unset, and still queues fees", async () => {
    h.state.codes.memberReceiptsBankAccount = null;
    feeRow("txn_1");
    h.state.feePages = [["txn_1"]];
    h.state.payoutPage = ["po_1"];
    paidPayout("po_1");
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({
      queued: { fees: 1, payouts: 0, payoutReturns: 0 }, waiting: [{ kind: "transfers", missing: ["Stripe Payouts Bank Account account mapping (memberReceiptsBankAccount)"] }],
    });
    expect(h.rawQueries).toHaveLength(1);
  });

  it.each([
    ["switched off", { postFrom: null, stripeContactId: "contact-1" }],
    ["its start date moved past the next fee", { postFrom: day("2026-11-01"), stripeContactId: "contact-1" }],
  ])("stops claiming when posting is %s during the pass, and rolls that claim back", async (_why, after) => {
    feeRow("txn_1");
    feeRow("txn_2");
    feeRow("txn_3");
    h.state.feePages = [["txn_1", "txn_2", "txn_3"]];
    // The first claim commits; a save lands before the second claim's transaction reads the switch.
    h.prisma.stripeXeroPosting.createMany.mockImplementationOnce(async () => {
      h.state.settings = after;
      return { count: 1 };
    });
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { fees: 1, payouts: 0, payoutReturns: 0 }, stoppedBySwitch: true, truncated: false });
    expect(h.startXeroSyncOperation).toHaveBeenCalledTimes(1);
    expect(h.prisma.stripeXeroPosting.createMany).toHaveBeenCalledTimes(1);
  });

  it("still claims a payout's return after the start date moved past its date: the handler would send it", async () => {
    h.state.settings = { postFrom: day("2026-12-01"), stripeContactId: "contact-1" };
    h.state.evidence.set("txn_fail", evidence("txn_fail", { type: "payout_failure", amountCents: 19_000, feeCents: 0, payoutId: "po_1" }));
    h.state.returnPage = ["txn_fail"];
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { fees: 0, payouts: 0, payoutReturns: 1 }, stoppedBySwitch: false });
  });

  it("pages fees past the ones it leaves, stops at its limit and says the rest wait", async () => {
    feeRow("txn_dispute", { reportingCategory: "dispute" });
    feeRow("txn_1");
    feeRow("txn_2");
    feeRow("txn_3");
    h.state.feePages = [["txn_dispute", "txn_1", "txn_2"], ["txn_2", "txn_3"]];
    const result = await poster.enqueueStripeXeroPostings({ limit: 2 });
    expect(result).toMatchObject({ queued: { fees: 2, payouts: 0, payoutReturns: 0 }, skipped: [{ id: "txn_dispute", reason: "it is a dispute" }], truncated: true });
    // Transfers are read first; the second fee page leaves out what the first read.
    const feeQueries = h.rawQueries.filter((query) => query.sql.includes('"StripeBalanceTransactionEvidence" e\n      WHERE'));
    expect(feeQueries).toHaveLength(2);
    expect(feeQueries[1]!.values.flatMap((value) => (typeof value === "object" && value !== null && "values" in value ? (value as { values: unknown[] }).values : [value]))).toEqual(expect.arrayContaining(["txn_dispute", "txn_1"]));
    expect(h.startXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ entityType: "BANK_TRANSACTION", correlationKey: stripeXeroCorrelationKeys.fee("txn_1") }));
  });

  it(`queues a payout before fees, so more than ${poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT} waiting fees cannot take its place`, async () => {
    const ids = Array.from({ length: poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT + 1 }, (_, index) => `txn_${index}`);
    for (const id of ids) feeRow(id);
    h.state.feePages = [ids];
    paidPayout("po_1");
    h.state.payoutPage = ["po_1"];
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({
      queued: { fees: poster.STRIPE_XERO_POSTING_BACKLOG_LIMIT - 1, payouts: 1, payoutReturns: 0 }, truncated: true,
    });
  });

  it("says the rest may wait when payouts fill the limit exactly, so the fees were never read", async () => {
    paidPayout("po_1");
    h.state.payoutPage = ["po_1"];
    feeRow("txn_1");
    h.state.feePages = [["txn_1"]];
    expect(await poster.enqueueStripeXeroPostings({ limit: 1 })).toMatchObject({ queued: { fees: 0, payouts: 1, payoutReturns: 0 }, truncated: true });
    // Only the payout page was read: neither the returns nor the fees.
    expect(h.rawQueries).toHaveLength(1);
  });

  it("leaves disputes out in SQL, by reporting category and by a recorded dispute", async () => {
    await poster.enqueueStripeXeroPostings();
    const feeQuery = h.rawQueries.find((query) => query.sql.includes('"StripeBalanceTransactionEvidence" e\n      WHERE'))!;
    expect(feeQuery.sql).toContain('"reportingCategory" NOT IN');
    expect(feeQuery.sql).toContain('"StripeDispute" d WHERE d."stripeDisputeId" = e."sourceId"');
  });

  it("skips a payout with no arrival date or one Stripe cancelled, and counts one another pass claimed", async () => {
    paidPayout("po_none", { arrivalDate: null });
    paidPayout("po_cancelled", { status: "CANCELED" });
    paidPayout("po_taken");
    h.state.payoutPage = ["po_none", "po_cancelled", "po_taken"];
    h.state.inserted = false;
    const result = await poster.enqueueStripeXeroPostings();
    expect(result).toMatchObject({
      queued: { fees: 0, payouts: 0, payoutReturns: 0 }, alreadyClaimed: 1, waiting: [],
      skipped: [{ id: "po_none", reason: "Stripe gave it no arrival date" }, { id: "po_cancelled", reason: "Stripe says it is CANCELED, not paid" }],
    });
  });

  it("answers exists when the operation's own unique index refuses the race", async () => {
    paidPayout("po_1");
    h.state.payoutPage = ["po_1"];
    h.startXeroSyncOperation.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" }));
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ alreadyClaimed: 1, queued: { payouts: 0 } });
  });

  it("queues a return under its payout's key, and skips one with no payout or no money back", async () => {
    h.state.evidence.set("txn_back", evidence("txn_back", { type: "payout_failure", amountCents: 19_000, feeCents: 0, payoutId: "po_1" }));
    h.state.evidence.set("txn_nopayout", evidence("txn_nopayout", { type: "payout_failure", amountCents: 19_000, feeCents: 0, payoutId: null }));
    h.state.evidence.set("txn_zero", evidence("txn_zero", { type: "payout_failure", amountCents: 0, feeCents: 0, payoutId: "po_1" }));
    h.state.returnPage = ["txn_back", "txn_nopayout", "txn_zero"];
    const result = await poster.enqueueStripeXeroPostings();
    expect(result).toMatchObject({ queued: { payoutReturns: 1 }, skipped: [{ id: "txn_nopayout" }, { id: "txn_zero" }] });
    expect(h.startXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({
      entityType: "BANK_TRANSFER", correlationKey: stripeXeroCorrelationKeys.payoutReturn("po_1", "txn_back"), requestPayload: { queueType: "STRIPE_PAYOUT_RETURN_TRANSFER" },
    }));
  });
});
