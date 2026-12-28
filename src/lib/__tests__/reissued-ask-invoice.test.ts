/**
 * #3954 decision A (owner, 9 Oct 2026, "Raise a $30 invoice"): once a price
 * reduction's smaller re-issued ask is minted, its own supplementary invoice is
 * queued on the reducing edit, waiting on that intent and recording the
 * payment when it is captured - for the figure the reduction recorded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Txn = { status: string; withdrawnAt: Date | null; reason?: string | null };
const h = vi.hoisted(() => ({
  newData: null as unknown,
  byId: null as null | Record<string, unknown>,
  // Round 7: the minted intent's own row, re-read before anything is queued.
  txn: { status: "PENDING", withdrawnAt: null } as null | Txn,
  // #4052: a queued Stripe cancellation of the intent, and what Stripe says of it.
  cancelOp: null as null | { id: string },
  stripe: { status: "requires_payment_method" } as { status: string } | Error,
  enqueue: vi.fn(async (...args: unknown[]) => { void args; return { queueOperationId: "op_1", outcome: "covers-total" }; }),
  attach: vi.fn(async (...args: unknown[]) => { void args; }),
  complete: vi.fn(async (...args: unknown[]) => { void args; return "queued"; }),
  error: vi.fn(),
  // ALP-1125: the invoices already out for the reducing edit, and the officer records written.
  attempts: [] as Array<{ status?: string; requestPayload: unknown }>,
  covers: vi.fn((row: unknown, request: unknown) => { void row; void request; return false; }),
  standsInXero: vi.fn((row: unknown) => { void row; return false; }),
  audits: [] as Array<{ action: string; targetId?: string | null; summary?: string | null; details?: unknown; metadata?: unknown }>,
}));
vi.mock("@/lib/xero-supplementary-invoice-attempts", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-supplementary-invoice-attempts")),
  readSupplementaryInvoiceAttempts: vi.fn(async () => ({ rows: h.attempts, covers: h.covers, standsInXero: h.standsInXero })),
}));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn(async (row: (typeof h.audits)[number]) => { h.audits.push(row); }) }));
vi.mock("@/lib/club-format-settings", async () => ({ getClubFormat: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditLog: { findMany: vi.fn(async () => h.audits) },
    booking: { findUnique: vi.fn(async () => ({ memberId: "member_1" })) },
    paymentTransaction: { findUnique: vi.fn(async () => (h.txn ? { reason: null, ...h.txn } : null)) },
    paymentRecoveryOperation: {
      findFirst: vi.fn(async () => h.cancelOp),
      findUnique: vi.fn(async () => ({ id: "op_waiting" })),
    },
    bookingModification: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const stored = h.byId ? h.byId[where.id] : { newData: h.newData };
        if (stored && typeof stored === "object" && "newData" in stored) return stored;
        return { newData: stored };
      }),
    },
  },
}));
vi.mock("@/lib/xero-supplementary-invoice-enqueue", () => ({ enqueueXeroSupplementaryInvoiceOperation: h.enqueue }));
vi.mock("@/lib/xero-supplementary-invoice-late-capture", () => ({
  attachRecoveredIntentToWaitingSupplementaryInvoice: (...args: unknown[]) => h.attach(...args),
}));
vi.mock("@/lib/xero-booking-edit-settlement", () => ({
  completeDeferredXeroSupplementaryInvoice: (...args: unknown[]) => h.complete(...args),
}));
vi.mock("@/lib/stripe", () => ({
  getPaymentIntent: vi.fn(async () => {
    if (h.stripe instanceof Error) throw h.stripe;
    return h.stripe;
  }),
}));
vi.mock("@/lib/logger", () => ({ default: { error: h.error, warn: vi.fn(), info: vi.fn() } }));

const { queueFoldedAskInvoices, queueReissuedAskSupplementaryInvoice } = await import("@/lib/reissued-ask-invoice");
const { NO_FOLDED_WAITING_ASKS, NO_UNPAID_ASK_SETTLEMENT, unpaidAskOffsetHistory } = await import("@/lib/unpaid-ask-offset-marker");

const CALL = { bookingId: "booking_1", bookingModificationId: "mod_reduction", paymentIntentId: "pi_reissued" };

beforeEach(() => {
  vi.clearAllMocks();
  h.byId = null;
  h.txn = { status: "PENDING", withdrawnAt: null };
  h.cancelOp = null;
  h.stripe = { status: "requires_payment_method" };
  h.attempts = [];
  h.audits = [];
});

describe("queueReissuedAskSupplementaryInvoice", () => {
  it("MUTATION: queues the recorded figure on the reducing edit, waiting on the minted intent and recording its payment", async () => {
    h.newData = unpaidAskOffsetHistory({
      ...NO_UNPAID_ASK_SETTLEMENT,
      unpaidAskOffsetCents: 2_000,
      retiredAskModificationIds: ["mod_increase"],
      reissuedAskInvoiceCents: 3_000,
      reissuedAskInvoiceUnsureCents: 0,
      unpaidAskBilledOffsetCents: 0,
      unpaidAskBilledOffsetUnsureCents: 0,
      foldedWaitingAsks: NO_FOLDED_WAITING_ASKS,
    });
    expect(await queueReissuedAskSupplementaryInvoice(CALL)).toBe(true);

    expect(h.enqueue).toHaveBeenCalledWith(
      { bookingId: "booking_1", priceDiffCents: 3_000, changeFeeCents: 0, bookingModificationId: "mod_reduction" },
      { paymentIntentId: "pi_reissued", waitForConfirmedAdditionalPayment: true, recordPayment: true },
    );
  });

  it("queues nothing where the reduction recorded no invoice (the ask was cancelled, or Xero already billed it)", async () => {
    h.newData = unpaidAskOffsetHistory({
      ...NO_UNPAID_ASK_SETTLEMENT,
      unpaidAskOffsetCents: 5_000,
      retiredAskModificationIds: ["mod_increase"],
      reissuedAskInvoiceCents: 0,
      reissuedAskInvoiceUnsureCents: 0,
      unpaidAskBilledOffsetCents: 0,
      unpaidAskBilledOffsetUnsureCents: 0,
      foldedWaitingAsks: NO_FOLDED_WAITING_ASKS,
    });
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("logs a failure for the repair pass rather than failing the mint", async () => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    h.enqueue.mockRejectedValueOnce(new Error("database is down"));
    await expect(queueReissuedAskSupplementaryInvoice(CALL)).resolves.toBe(true);
    expect(h.error).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Txn]>([
    ["withdrawn by a later reduction", { status: "FAILED", withdrawnAt: new Date("2026-07-01T00:00:00.000Z") }],
    ["superseded by the cancel processor's stamp", { status: "FAILED", withdrawnAt: null, reason: "zero_dollar_batch_modification_superseded" }],
  ])("MUTATION (round 7): a minted intent %s queues nothing and offers no secret", async (_label, txn) => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    h.txn = txn;
    expect(await queueReissuedAskSupplementaryInvoice(CALL)).toBe(false);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  // #4052: a FAILED row alone could be a decline or a cancel; the retiring
  // writers' own evidence decides, and Stripe decides a cancel made there.
  it.each<[string, () => void]>([
    ["a supersede or a booking's end queued its Stripe cancellation", () => { h.cancelOp = { id: "op_cancel" }; }],
    ["it was cancelled at Stripe itself (the canceled webhook writes FAILED alone)", () => { h.stripe = { status: "canceled" }; }],
    ["Stripe has no such intent", () => { h.stripe = Object.assign(new Error("No such payment_intent"), { code: "resource_missing", type: "StripeInvalidRequestError" }); }],
  ])("MUTATION (#4052): a FAILED intent is retired when %s", async (_label, arrange) => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    h.txn = { status: "FAILED", withdrawnAt: null, reason: "guest_removal_price_increase" };
    arrange();
    expect(await queueReissuedAskSupplementaryInvoice(CALL)).toBe(false);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("#4052: a FAILED intent whose Stripe read fails is read as live, so its invoice is queued", async () => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    h.txn = { status: "FAILED", withdrawnAt: null };
    h.stripe = new Error("Stripe timed out");
    expect(await queueReissuedAskSupplementaryInvoice(CALL)).toBe(true);
  });

  // Round 8 (F4): only a RETIRED row is not live. The recovery path reaches
  // here after the member may already have paid; that invoice is owed.
  it.each<[string, Txn | null]>([
    ["already paid", { status: "SUCCEEDED", withdrawnAt: null }],
    ["being paid", { status: "PROCESSING", withdrawnAt: null }],
    ["not found", null],
    // #4052: a declined card marks the row FAILED and nothing more; the member can pay it with another card.
    ["declined (FAILED, nothing retired it)", { status: "FAILED", withdrawnAt: null, reason: "guest_removal_price_increase" }],
  ])("MUTATION (round 8): a minted intent %s is live, and its invoice is queued", async (_label, txn) => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    h.txn = txn;
    expect(await queueReissuedAskSupplementaryInvoice(CALL)).toBe(true);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it("#4052: the queued-cancel evidence is a CANCEL_PAYMENT_INTENT naming THAT intent, read only for a FAILED row", async () => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    const { prisma } = await import("@/lib/prisma");
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(vi.mocked(prisma.paymentRecoveryOperation.findFirst)).not.toHaveBeenCalled();
    h.txn = { status: "FAILED", withdrawnAt: null };
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(vi.mocked(prisma.paymentRecoveryOperation.findFirst)).toHaveBeenCalledWith({
      where: { type: "CANCEL_PAYMENT_INTENT", paymentIntentId: "pi_reissued" },
      select: { id: true },
    });
  });

  it("round 8: a re-read that fails is read as live, so the invoice is still queued", async () => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.paymentTransaction.findUnique).mockRejectedValueOnce(new Error("database is down"));
    expect(await queueReissuedAskSupplementaryInvoice(CALL)).toBe(true);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("queueFoldedAskInvoices (#3954 round 6, #4744)", () => {
  const foldedReissue = {
    cents: 3_000,
    invoiceCents: 1_000,
    reissues: { cents: 3_000, modificationIds: ["mod_reduction"], invoiceCents: 1_000 },
    increases: [],
  };

  it("MUTATION: queues each folded reduction's own invoice, anchored on that reduction and waiting on the INCREASE's intent", async () => {
    h.byId = {
      mod_increase: unpaidAskOffsetHistory({
        ...NO_UNPAID_ASK_SETTLEMENT,
        foldedWaitingAsks: foldedReissue,
      }),
      mod_reduction: { reissuedAskInvoiceCents: 1_000 },
    };
    await queueFoldedAskInvoices({ bookingId: "booking_1", increaseModificationId: "mod_increase", paymentIntentId: "pi_increase" });

    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(
      { bookingId: "booking_1", priceDiffCents: 1_000, changeFeeCents: 0, bookingModificationId: "mod_reduction" },
      { paymentIntentId: "pi_increase", waitForConfirmedAdditionalPayment: true, recordPayment: true },
    );
  });

  it("MUTATION (round 7): an increase's intent a reduction retired meanwhile queues no folded invoice and offers no secret", async () => {
    h.byId = { mod_increase: { foldedReissuedAskModificationIds: ["mod_reduction"], foldedReissuedAskCents: 3_000 }, mod_reduction: { reissuedAskInvoiceCents: 1_000 } };
    h.txn = { status: "FAILED", withdrawnAt: new Date("2026-07-01T00:00:00.000Z") };
    expect(await queueFoldedAskInvoices({ bookingId: "booking_1", increaseModificationId: "mod_increase", paymentIntentId: "pi_increase" })).toBe(false);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("queues nothing for an increase that folded nothing in", async () => {
    h.byId = { mod_increase: {} };
    await queueFoldedAskInvoices({ bookingId: "booking_1", increaseModificationId: "mod_increase", paymentIntentId: "pi_increase" });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it("queues every nested invoice beyond 64 folds and terminates on a cycle", async () => {
    h.byId = {};
    for (let index = 0; index < 66; index++) {
      h.byId[`mod_${index}`] = {
        newData: { foldedIncreaseAsks: [{
          modificationId: `mod_${(index + 1) % 66}`, askCents: 100, invoiceCents: 100,
          invoiceUnsure: false, hadIssuedXeroInvoice: true,
        }] },
        priceDiffCents: 100, changeFeeCents: 0,
        booking: { payment: { status: "SUCCEEDED" } },
      };
    }
    await queueFoldedAskInvoices({ bookingId: "booking_1", increaseModificationId: "mod_0", paymentIntentId: "pi_later" });
    expect(h.complete).toHaveBeenCalledTimes(66);
    expect(h.complete).toHaveBeenCalledWith(expect.objectContaining({ bookingModificationId: "mod_0" }));
  });

  it("MUTATION (#4744): moves a folded increase's deferred invoice onto the folding card request", async () => {
    h.byId = {
      mod_later: unpaidAskOffsetHistory({
        ...NO_UNPAID_ASK_SETTLEMENT,
        foldedWaitingAsks: {
          cents: 5_000,
          invoiceCents: 5_000,
          reissues: { cents: 0, modificationIds: [], invoiceCents: 0 },
          increases: [{
            modificationId: "mod_increase",
            askCents: 5_000,
            invoiceCents: 5_000,
            invoiceUnsure: false,
            hadIssuedXeroInvoice: true,
          }],
        },
      }),
      mod_increase: {
        newData: {},
        priceDiffCents: 5_000,
        changeFeeCents: 0,
        booking: { payment: { status: "SUCCEEDED" } },
      },
    };
    await queueFoldedAskInvoices({ bookingId: "booking_1", increaseModificationId: "mod_later", paymentIntentId: "pi_later" });

    expect(h.attach).toHaveBeenCalledWith({
      bookingModificationId: "mod_increase",
      paymentIntentId: "pi_later",
      recoveryOperationId: "op_waiting",
    });
    expect(h.complete).toHaveBeenCalledWith({
      bookingId: "booking_1",
      bookingModificationId: "mod_increase",
      paymentIntentId: "pi_later",
      priceDiffCents: 5_000,
      changeFeeCents: 0,
      hasIssuedXeroInvoice: true,
      originalPaymentStatus: "SUCCEEDED",
    });
    expect(h.enqueue).not.toHaveBeenCalled();
  });
});

describe("ALP-1125: the re-issued ask's invoice was not queued, because another one is in its way", () => {
  /** A $20.00 invoice for the same edit that is not this ask's. */
  const anotherInvoice = { requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", priceDiffCents: 2_000, changeFeeCents: 0 } };
  const notQueued = (outcome: string, queueOperationId: string | null = null) => h.enqueue.mockResolvedValue({ queueOperationId, outcome } as never);
  beforeEach(() => {
    h.newData = { reissuedAskInvoiceCents: 3_000 };
    h.attempts = [anotherInvoice];
  });
  afterEach(() => {
    h.enqueue.mockReset().mockResolvedValue({ queueOperationId: "op_1", outcome: "covers-total" });
  });

  it.each([
    ["may be in Xero from a send it never answered", "short-in-flight", null],
    ["is on its way", "short-in-flight", "op_other"],
    ["was already sent", "short-sent", null],
    ["was marked by an officer", "officer-marked", null],
  ])("MUTATION: another invoice %s: the amount is recorded for an officer", async (_label, outcome, operationId) => {
    notQueued(outcome, operationId);
    expect(await queueReissuedAskSupplementaryInvoice(CALL)).toBe(true);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      action: "booking.reissuedAsk.invoiceNotQueued",
      targetId: "booking_1",
      metadata: { bookingModificationId: "mod_reduction", paymentIntentId: "pi_reissued", invoiceCents: 3_000 },
    });
    expect(h.audits[0]!.summary).toContain("$30.00");
    expect(h.audits[0]!.details).toMatch(/do not raise anything by hand while an operation for it is queued, running or waiting for a card payment in Xero Operations\. Before you raise anything by hand, press Mark non-replayable on every failed operation for this booking change .* Then check the Xero invoices for this booking\..*bill what is missing by hand\. Where an invoice for it was voided, find out why first: it may have been voided on purpose\. Only once everything owed for this booking change is billed, mark every failed operation for it resolved/);
    expect(h.audits[0]!.details).toContain("already paid this charge by card");
  });

  it("MUTATION ALP-1225: beside an officer's mark the record names the mark and sends them to Xero first", async () => {
    notQueued("officer-marked");
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(h.audits[0]).toMatchObject({ metadata: { enqueueOutcome: "officer-marked" } });
    expect(h.audits[0]!.details).toMatch(/An officer marked an earlier Xero invoice for the same booking change resolved or non-replayable, so that part is theirs to bill, .* Look in Xero first for what was billed by hand\./);
    expect(h.audits[0]!.details).not.toContain("Another Xero invoice for the same booking change is on its way");
  });

  it("MUTATION: the mint and its replay both ask: one record", async () => {
    notQueued("short-in-flight");
    await queueReissuedAskSupplementaryInvoice(CALL);
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(h.enqueue).toHaveBeenCalledTimes(2);
    expect(h.audits).toHaveLength(1);
  });

  it("MUTATION: another edit's record does not stand for this one's", async () => {
    h.audits = [{ action: "booking.reissuedAsk.invoiceNotQueued", metadata: { bookingModificationId: "mod_other" } }];
    notQueued("short-in-flight");
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(h.audits).toHaveLength(2);
  });

  it("MUTATION: the invoice in the way is this ask's own: it is on the operations list itself, so nothing is recorded", async () => {
    h.attempts = [anotherInvoice, { requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: "pi_reissued", priceDiffCents: 3_000, changeFeeCents: 0 } }];
    notQueued("short-sent");
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(h.audits).toEqual([]);
  });

  it.each([
    ["queued", "PENDING", false, 0],
    ["standing in Xero", "SUCCEEDED", true, 0],
    ["voided in Xero", "SUCCEEDED", false, 1],
    ["failed", "FAILED", false, 1],
  ])("MUTATION: an invoice that bills the figure already, %s: %s, %s: %s record(s) (ALP-1154)", async (_which, status, stands, records) => {
    h.attempts = [{ ...anotherInvoice, status }];
    h.covers.mockReturnValue(true);
    h.standsInXero.mockReturnValue(stands);
    notQueued("short-in-flight");
    await queueReissuedAskSupplementaryInvoice(CALL);
    h.covers.mockReturnValue(false);
    h.standsInXero.mockReturnValue(false);
    expect(h.audits).toHaveLength(records);
    if (records === 0) expect(h.covers).toHaveBeenCalledWith(h.attempts[0], { localId: "mod_reduction", changeIds: ["mod_reduction"], cents: 3_000 });
  });

  describe("an increase folded into a later one (ALP-1154)", () => {
    const fold = () => queueFoldedAskInvoices({ bookingId: "booking_1", increaseModificationId: "mod_later", paymentIntentId: "pi_later" });
    beforeEach(() => {
      h.byId = {
        mod_later: unpaidAskOffsetHistory({
          ...NO_UNPAID_ASK_SETTLEMENT,
          foldedWaitingAsks: { ...NO_FOLDED_WAITING_ASKS, cents: 3_000, invoiceCents: 3_000, increases: [{ modificationId: "mod_increase", askCents: 3_000, invoiceCents: 3_000, invoiceUnsure: false, hadIssuedXeroInvoice: true }] },
        }),
        mod_increase: { newData: {}, priceDiffCents: 2_500, changeFeeCents: 500, booking: { payment: { status: "SUCCEEDED" } } },
      };
    });
    afterEach(() => { h.complete.mockReset().mockResolvedValue("queued"); });

    it("MUTATION: its invoice was not queued beside another one: the change and its $30.00 are recorded once, with all three steps", async () => {
      h.complete.mockResolvedValue("short-in-flight");
      await fold();
      await fold();
      expect(h.audits).toHaveLength(1);
      expect(h.audits[0]).toMatchObject({
        summary: "No Xero invoice was queued for the $30.00 a change to this booking added",
        metadata: { bookingModificationId: "mod_increase", paymentIntentId: "pi_later", invoiceCents: 3_000 },
      });
      expect(h.audits[0]!.details).toMatch(/^A booking change added \$30\.00 for the member to pay, .*do not raise anything by hand while an operation for it is queued, running or waiting for a card payment in Xero Operations\. Before you raise anything by hand, press Mark non-replayable on every failed operation for this booking change .* Then check the Xero invoices for this booking\..*bill what is missing by hand\. Where an invoice for it was voided, find out why first: it may have been voided on purpose\. Only once everything owed for this booking change is billed, mark every failed operation for it resolved/);
    });

    it("MUTATION: a queued one records nothing, and a record that fails is logged, never thrown", async () => {
      h.complete.mockResolvedValue("covers-total");
      await fold();
      expect(h.audits).toEqual([]);
      const { createAuditLog } = await import("@/lib/audit");
      vi.mocked(createAuditLog).mockRejectedValueOnce(new Error("database is down"));
      h.complete.mockResolvedValue("short-in-flight");
      await expect(fold()).resolves.toBe(true);
      expect(h.error).toHaveBeenCalledWith(expect.objectContaining({ bookingModificationId: "mod_increase" }), expect.stringContaining("not recorded for an officer"));
    });
  });

  it.each(["covers-total", "none"])("MUTATION: %s records nothing", async (outcome) => {
    notQueued(outcome, outcome === "none" ? null : "op_1");
    await queueReissuedAskSupplementaryInvoice(CALL);
    expect(h.audits).toEqual([]);
  });

  it("the same for an ask folded into a later increase", async () => {
    h.byId = {
      mod_increase_2: { foldedReissuedAskModificationIds: ["mod_reduction"], foldedReissuedAskCents: 3_000 },
      mod_reduction: { reissuedAskInvoiceCents: 3_000 },
    };
    notQueued("short-in-flight");
    await queueFoldedAskInvoices({ bookingId: "booking_1", increaseModificationId: "mod_increase_2", paymentIntentId: "pi_increase" });
    expect(h.audits).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ bookingModificationId: "mod_reduction", paymentIntentId: "pi_increase" }) })]);
  });

  it("MUTATION: a record that cannot be written is logged as lost, and the mint is not failed", async () => {
    const { createAuditLog } = await import("@/lib/audit");
    vi.mocked(createAuditLog).mockRejectedValueOnce(new Error("database is down"));
    notQueued("short-in-flight");
    await expect(queueReissuedAskSupplementaryInvoice(CALL)).resolves.toBe(true);
    expect(h.error).toHaveBeenCalledWith(expect.objectContaining({ bookingModificationId: "mod_reduction", invoiceCents: 3_000 }), expect.stringContaining("not recorded for an officer"));
  });
});
