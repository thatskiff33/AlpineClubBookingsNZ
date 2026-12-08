import { beforeEach, describe, expect, it, vi } from "vitest";

import { CREDIT_RELEASE_ASK_REASON } from "@/lib/credit-release-ask-keys";

const mocks = vi.hoisted(() => ({ prisma: {}, receiptOwed: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/kept-late-capture-change-receipt", () => ({ lateCaptureReceiptOwed: mocks.receiptOwed }));

import {
  creditReleaseSweptCents,
  readCreditReleaseCaptureShare,
  readCreditReleaseCaptureShareAsCaptured,
  readCreditReleaseCaptureShareAsSwept,
} from "@/lib/credit-release-capture-share";

/*
  #4253 (`INV-ADDPAY-046`): how much of one capture the credit-release sweep records, so the
  capture's receipt writer records only the rest. Synthetic amounts only.
*/

const store = { paymentTransaction: { findUnique: vi.fn(), findMany: vi.fn() } };
const ask = (over: Record<string, unknown>) => ({
  id: "row",
  source: "STRIPE",
  status: "PENDING",
  reason: CREDIT_RELEASE_ASK_REASON,
  amountCents: 4_000,
  carriedAskCents: 0,
  withdrawnAt: null,
  stripePaymentIntentId: "pi_release",
  ...over,
});

describe("readCreditReleaseCaptureShare", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.paymentTransaction.findUnique.mockResolvedValue({ paymentId: "pay-1" });
    store.paymentTransaction.findMany.mockResolvedValue([]);
  });

  it("is nothing for an intent the ledger does not know", async () => {
    store.paymentTransaction.findUnique.mockResolvedValue(null);
    await expect(readCreditReleaseCaptureShare("pi_x", store as never)).resolves.toEqual({ ownCents: 0, held: false });
    expect(store.paymentTransaction.findMany).not.toHaveBeenCalled();
  });

  it("is the whole capture where a release request was paid itself", async () => {
    store.paymentTransaction.findMany.mockResolvedValue([ask({ id: "r1", status: "SUCCEEDED" })]);
    await expect(readCreditReleaseCaptureShare("pi_release", store as never)).resolves.toEqual({ ownCents: 4_000, held: false });
  });

  it("is only the release's own money where a later edit request absorbed it", async () => {
    store.paymentTransaction.findMany.mockResolvedValue([
      ask({ id: "r1" }),
      ask({ id: "r2", reason: "edit_price_increase", amountCents: 6_500, carriedAskCents: 4_000, status: "SUCCEEDED", stripePaymentIntentId: "pi_edit" }),
    ]);
    await expect(readCreditReleaseCaptureShare("pi_edit", store as never)).resolves.toEqual({ ownCents: 4_000, held: false });
  });

  it("is nothing for a capture that collected no released credit", async () => {
    store.paymentTransaction.findMany.mockResolvedValue([
      ask({ id: "r1", reason: "edit_price_increase", status: "SUCCEEDED", stripePaymentIntentId: "pi_edit" }),
    ]);
    await expect(readCreditReleaseCaptureShare("pi_edit", store as never)).resolves.toEqual({ ownCents: 0, held: false });
  });

  it("is held, and records nothing, for a partly refunded capture", async () => {
    store.paymentTransaction.findMany.mockResolvedValue([ask({ id: "r1", status: "PARTIALLY_REFUNDED" })]);
    await expect(readCreditReleaseCaptureShare("pi_release", store as never)).resolves.toEqual({ ownCents: 0, held: true });
  });

  it("reads the payment's ADDITIONAL rows only", async () => {
    await readCreditReleaseCaptureShare("pi_release", store as never);
    expect(store.paymentTransaction.findMany.mock.calls[0]![0].where).toEqual({ paymentId: "pay-1", kind: "ADDITIONAL" });
  });
});

/*
  #4380 (`INV-PAY-110`): the refund-note cap sizes the capture's own receipt, which was planned
  net of the share BEFORE any refund. The live share reads nothing once the refund lands.
*/
describe("readCreditReleaseCaptureShareAsCaptured (#4380)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.paymentTransaction.findUnique.mockResolvedValue({ paymentId: "pay-1" });
  });

  const chain = (status: string) => [
    ask({ id: "r1" }),
    ask({ id: "r2", reason: "edit_price_increase", amountCents: 6_500, carriedAskCents: 4_000, status, stripePaymentIntentId: "pi_edit" }),
  ];

  it.each([["REFUNDED"], ["PARTIALLY_REFUNDED"]])(
    "MUTATION: a capture since %s still reads the share it landed with, where the live share reads none",
    async (status) => {
      store.paymentTransaction.findMany.mockResolvedValue(chain(status));
      await expect(readCreditReleaseCaptureShare("pi_edit", store as never)).resolves.toMatchObject({ ownCents: 0 });
      await expect(readCreditReleaseCaptureShareAsCaptured("pi_edit", store as never)).resolves.toEqual({ ownCents: 4_000, held: false });
    },
  );

  it("reads as the live share for a capture nothing was refunded from, and nothing for a request never paid", async () => {
    store.paymentTransaction.findMany.mockResolvedValue(chain("SUCCEEDED"));
    await expect(readCreditReleaseCaptureShareAsCaptured("pi_edit", store as never)).resolves.toEqual({ ownCents: 4_000, held: false });
    store.paymentTransaction.findMany.mockResolvedValue(chain("FAILED"));
    await expect(readCreditReleaseCaptureShareAsCaptured("pi_edit", store as never)).resolves.toEqual({ ownCents: 0, held: false });
  });

  it("restores only the capture asked about: another capture's refund still ends its own chain", async () => {
    store.paymentTransaction.findMany.mockResolvedValue([
      ask({ id: "r0", status: "REFUNDED", stripePaymentIntentId: "pi_other" }),
      ...chain("REFUNDED"),
    ]);
    await expect(readCreditReleaseCaptureShareAsCaptured("pi_edit", store as never)).resolves.toEqual({ ownCents: 4_000, held: false });
    await expect(readCreditReleaseCaptureShareAsCaptured("pi_other", store as never)).resolves.toEqual({ ownCents: 4_000, held: false });
  });

  it("stays held where the chain's carrying cannot be traced", async () => {
    store.paymentTransaction.findMany.mockResolvedValue([
      ask({ id: "r1" }),
      ask({ id: "r2", reason: "edit_price_increase", amountCents: 6_500, carriedAskCents: 1_000, status: "REFUNDED", stripePaymentIntentId: "pi_edit" }),
    ]);
    await expect(readCreditReleaseCaptureShareAsCaptured("pi_edit", store as never)).resolves.toEqual({ ownCents: 0, held: true });
  });
});

describe("readCreditReleaseCaptureShareAsSwept (#4380: the one rule the sweep and the recorder share)", () => {
  const swept = {
    paymentTransaction: { findUnique: vi.fn(), findMany: vi.fn() },
    manualRefundTask: { findUnique: vi.fn() },
    xeroSyncOperation: { findMany: vi.fn() },
    paymentRecoveryOperation: {},
    xeroObjectLink: { findMany: vi.fn() },
  };
  const chain = (status: string) => [
    ask({ id: "r1" }),
    ask({ id: "r2", reason: "edit_price_increase", amountCents: 6_500, carriedAskCents: 4_000, status, stripePaymentIntentId: "pi_edit" }),
  ];
  function capture(status: string) {
    swept.paymentTransaction.findUnique.mockResolvedValue({ paymentId: "pay-1", status, amountCents: 6_500 });
    swept.paymentTransaction.findMany.mockResolvedValue(chain(status));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    swept.manualRefundTask.findUnique.mockResolvedValue({ bookingId: "bk-1" });
    swept.xeroSyncOperation.findMany.mockResolvedValue([]);
    swept.xeroObjectLink.findMany.mockResolvedValue([]);
    mocks.receiptOwed.mockResolvedValue(false);
  });

  it("MUTATION A1: a refunded late capture that still owes its receipt reads the share it landed with", async () => {
    capture("REFUNDED");
    mocks.receiptOwed.mockResolvedValue(true);
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 4_000, held: false });
    // Owing nothing - refunded and gone - it reads the live share: none.
    mocks.receiptOwed.mockResolvedValue(false);
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 0, held: false });
  });

  it("asks nothing of a capture still held in full: the live share", async () => {
    capture("SUCCEEDED");
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 4_000, held: false });
    expect(mocks.receiptOwed).not.toHaveBeenCalled();
  });

  it("MUTATION A3: none where the cancel's clearing note took the booking invoice to nothing owed, whatever the ledger says", async () => {
    capture("SUCCEEDED");
    swept.xeroSyncOperation.findMany.mockResolvedValue([{ requestPayload: { clearsUnpaidInvoice: true } }]);
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 0, held: false });
    // A note scoped to one review task clears part of a paid invoice: not this.
    swept.xeroSyncOperation.findMany.mockResolvedValue([{ requestPayload: { clearsUnpaidInvoice: true, reviewTaskId: "review-1" } }]);
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 4_000, held: false });
    // No approval task: not a late capture, so no clearing note is read.
    swept.manualRefundTask.findUnique.mockResolvedValue(null);
    swept.xeroSyncOperation.findMany.mockResolvedValue([{ requestPayload: { clearsUnpaidInvoice: true } }]);
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 4_000, held: false });
  });

  it("MUTATION (lane delta review): on a cleared invoice, what the sweep's links already record, so a keep never bills it twice", async () => {
    capture("SUCCEEDED");
    swept.xeroSyncOperation.findMany.mockResolvedValue([{ requestPayload: { clearsUnpaidInvoice: true } }]);
    // An older release recorded 4,000 of the capture before the clearing note reached Xero.
    swept.xeroObjectLink.findMany.mockResolvedValue([
      { metadata: { invoiceId: "inv-1", amountCents: 4_000, paymentIntentId: "pi_edit" } },
    ]);
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 4_000, held: false });
    // A link with no figure is read as all of the capture (fail closed), never more than it.
    swept.xeroObjectLink.findMany.mockResolvedValue([
      { metadata: { invoiceId: "inv-1", paymentIntentId: "pi_edit" } },
      { metadata: { invoiceId: "inv-1", amountCents: 4_000, paymentIntentId: "pi_edit" } },
    ]);
    await expect(readCreditReleaseCaptureShareAsSwept("pi_edit", swept as never)).resolves.toEqual({ ownCents: 6_500, held: false });
  });
});

describe("creditReleaseSweptCents (#4494)", () => {
  it("MUTATION: is all of the net cash for a capture the sweep holds - it has no plan item, so its own share is 0", () => {
    expect(creditReleaseSweptCents({ ownCents: 0, held: true }, 5_000)).toBe(5_000);
  });

  it("is the sweep's own share, never more than the capture holds and never negative", () => {
    expect(creditReleaseSweptCents({ ownCents: 0, held: false }, 5_000)).toBe(0);
    expect(creditReleaseSweptCents({ ownCents: 4_000, held: false }, 10_000)).toBe(4_000);
    expect(creditReleaseSweptCents({ ownCents: 6_000, held: false }, 5_000)).toBe(5_000);
    expect(creditReleaseSweptCents({ ownCents: 4_000, held: false }, -100)).toBe(0);
  });
});

describe("creditReleaseShareFromPlan (#4494 fix round, the one fold)", () => {
  it("sums every item a capture collected and says whether the sweep holds it - the sweep and the share reader read the same", async () => {
    const { creditReleaseShareFromPlan } = await import("@/lib/credit-release-payment-plan");
    const plan = {
      items: [
        { askRowId: "a1", ownCents: 1_000, capturedByRowId: "c1", capturedByIntentId: "pi_1" },
        { askRowId: "a2", ownCents: 2_500, capturedByRowId: "c1", capturedByIntentId: "pi_1" },
        { askRowId: "a3", ownCents: 9_999, capturedByRowId: "c2", capturedByIntentId: "pi_2" },
      ],
      unexplainedRows: [{ askRowId: "a0", capturedByIntentId: "pi_1" }],
    };
    expect(creditReleaseShareFromPlan(plan, "pi_1")).toEqual({ ownCents: 3_500, held: true });
    expect(creditReleaseShareFromPlan(plan, "pi_2")).toEqual({ ownCents: 9_999, held: false });
    expect(creditReleaseShareFromPlan(plan, "pi_none")).toEqual({ ownCents: 0, held: false });
  });
});
