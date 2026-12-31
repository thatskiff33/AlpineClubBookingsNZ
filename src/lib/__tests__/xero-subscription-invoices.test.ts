import { beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_XERO_TAX_RENDERING } from "@/lib/xero-tax-rendering";
import { Invoice, LineAmountTypes } from "xero-node";

const enqueueMocks = vi.hoisted(() => ({
  chargeFindUnique: vi.fn(),
  operationFindFirst: vi.fn(),
  startOperation: vi.fn(),
  chargeUpdate: vi.fn(),
  completeOperation: vi.fn(),
  getAuthenticatedClient: vi.fn(),
  findOrCreateContact: vi.fn(),
}));

vi.mock("@/lib/xero-tax-anchors", () => import("./support/xero-tax-anchors-baseline"));
vi.mock("@/lib/xero-invoicing-guard", () =>
  import("@/lib/__tests__/helpers/xero-invoicing-guard-mock"),
);
vi.mock("@/lib/prisma", () => ({
  prisma: {
    membershipSubscriptionCharge: { findUnique: enqueueMocks.chargeFindUnique, updateMany: enqueueMocks.chargeUpdate },
    xeroSyncOperation: { findFirst: enqueueMocks.operationFindFirst },
  },
}));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  startXeroSyncOperation: enqueueMocks.startOperation,
  completeXeroSyncOperation: enqueueMocks.completeOperation,
}));
vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: enqueueMocks.getAuthenticatedClient,
  callXeroApi: (fn: () => unknown) => fn(),
}));
vi.mock("@/lib/xero-contacts", () => ({
  findOrCreateXeroContact: enqueueMocks.findOrCreateContact,
}));

import {
  createXeroMembershipSubscriptionInvoice,
  enqueueMembershipSubscriptionChargeOperation,
  subscriptionInvoiceMatchesSnapshot,
} from "@/lib/xero-subscription-invoices";
import { setXeroInvoicingEnabled } from "@/lib/__tests__/helpers/xero-invoicing-guard-mock";
import { XeroInvoicingOffError } from "@/lib/xero-invoicing-off";
import { xeroClaim } from "@/lib/__tests__/helpers/xero-claim";

describe("subscription invoice exact reference lookup", () => {
  const getInvoices = vi.fn();
  const createInvoices = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    enqueueMocks.getAuthenticatedClient.mockResolvedValue({
      xero: { accountingApi: { getInvoices, createInvoices } },
      tenantId: "tenant-1",
    });
    enqueueMocks.findOrCreateContact.mockResolvedValue("contact-1");
    enqueueMocks.chargeFindUnique.mockResolvedValue({
      id: "charge-1",
      status: "QUEUED",
      billingBasis: "PER_MEMBER",
      recipientMemberId: "member-1",
      invoiceReference: "MEMSUB-reference",
      xeroInvoiceId: null,
      xeroAccountCode: "203",
      coverage: [],
      components: [{
        chargedAmountCents: 12000,
        xeroAccountCode: "203",
        xeroItemCode: "SUB",
        description: "Annual subscription",
      }],
    });
  });

  it.each([
    ["quote", 'MEMSUB-"reference'],
    ["backslash", "MEMSUB-\\reference"],
    ["trailing space", "MEMSUB-reference "],
  ])("propagates an unsafe stored reference refusal (%s) without lookup or mint", async (_label, invoiceReference) => {
    const charge = await enqueueMocks.chargeFindUnique();
    enqueueMocks.chargeFindUnique.mockResolvedValue({ ...charge, invoiceReference });

    await expect(createXeroMembershipSubscriptionInvoice({
      chargeId: "charge-1",
      syncOperation: xeroClaim("op-unsafe-reference"),
    })).rejects.toThrow("A Xero reference cannot be searched for exactly:");

    expect(getInvoices).not.toHaveBeenCalled();
    expect(createInvoices).not.toHaveBeenCalled();
    expect(enqueueMocks.chargeUpdate).not.toHaveBeenCalled();
    expect(enqueueMocks.completeOperation).not.toHaveBeenCalled();
  });

  it("keeps safe references exact and retains duplicate detection", async () => {
    getInvoices.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-1" }, { invoiceID: "inv-2" }] } });

    await expect(createXeroMembershipSubscriptionInvoice({
      chargeId: "charge-1",
      syncOperation: xeroClaim("op-duplicate-reference"),
    })).resolves.toBeNull();

    expect(getInvoices).toHaveBeenCalledWith(
      "tenant-1", undefined, 'Reference=="MEMSUB-reference"',
      undefined, undefined, undefined, undefined, undefined, 1, false,
    );
    expect(enqueueMocks.chargeUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "CONFLICT", lastErrorCode: "DUPLICATE_REFERENCE" }),
    }));
    expect(createInvoices).not.toHaveBeenCalled();
  });
});

describe("enqueueMembershipSubscriptionChargeOperation ignores VOIDED charges (#2147)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enqueueMocks.operationFindFirst.mockResolvedValue(null);
    enqueueMocks.startOperation.mockResolvedValue({ id: "op-1" });
    enqueueMocks.chargeUpdate.mockResolvedValue({});
  });

  it("no-ops a VOIDED charge (RETRY_CHARGE must not re-enqueue it)", async () => {
    enqueueMocks.chargeFindUnique.mockResolvedValue({
      id: "charge-void", status: "VOIDED", billingBasis: "PER_MEMBER", xeroInvoiceId: "xi", emailSentAt: null,
    });
    const result = await enqueueMembershipSubscriptionChargeOperation("charge-void");
    expect(result).toEqual({ queueOperationId: null, message: "No subscription invoice work is required." });
    expect(enqueueMocks.startOperation).not.toHaveBeenCalled();
    expect(enqueueMocks.chargeUpdate).not.toHaveBeenCalled();
  });

  it("still enqueues a QUEUED charge (control)", async () => {
    enqueueMocks.chargeFindUnique.mockResolvedValue({
      id: "charge-live", status: "QUEUED", billingBasis: "PER_MEMBER", xeroInvoiceId: null, emailSentAt: null,
    });
    const result = await enqueueMembershipSubscriptionChargeOperation("charge-live");
    expect(result.queueOperationId).toBe("op-1");
    expect(enqueueMocks.startOperation).toHaveBeenCalledTimes(1);
  });

  // #4986 (INV-INT-040): the backstop for every caller — with Xero off the
  // charge is never read, flipped to QUEUED or handed to the outbox.
  it("refuses with Xero off and writes nothing (#4986)", async () => {
    enqueueMocks.chargeFindUnique.mockResolvedValue({
      id: "charge-live", status: "QUEUED", billingBasis: "PER_MEMBER", xeroInvoiceId: null, emailSentAt: null,
    });
    setXeroInvoicingEnabled(false);
    try {
      await expect(enqueueMembershipSubscriptionChargeOperation("charge-live")).rejects.toBeInstanceOf(XeroInvoicingOffError);
    } finally {
      setXeroInvoicingEnabled(true);
    }
    expect(enqueueMocks.chargeFindUnique).not.toHaveBeenCalled();
    expect(enqueueMocks.chargeUpdate).not.toHaveBeenCalled();
    expect(enqueueMocks.startOperation).not.toHaveBeenCalled();
  });

  it("no-ops a charge an officer closed as already paid (#4098)", async () => {
    enqueueMocks.chargeFindUnique.mockResolvedValue({
      id: "charge-closed", status: "NOT_REQUIRED", billingBasis: "PER_MEMBER", xeroInvoiceId: null, emailSentAt: null,
    });
    const result = await enqueueMembershipSubscriptionChargeOperation("charge-closed");
    expect(result).toEqual({ queueOperationId: null, message: "No subscription invoice work is required." });
    expect(enqueueMocks.startOperation).not.toHaveBeenCalled();
    expect(enqueueMocks.chargeUpdate).not.toHaveBeenCalled();
  });

  it("reports no work, not \"queued\", when a close won the race to its status write (#4098 review)", async () => {
    enqueueMocks.chargeFindUnique.mockResolvedValue({
      id: "charge-conflict", status: "CONFLICT", billingBasis: "PER_MEMBER", xeroInvoiceId: null, emailSentAt: null,
    });
    enqueueMocks.chargeUpdate.mockResolvedValue({ count: 0 });
    await expect(enqueueMembershipSubscriptionChargeOperation("charge-conflict")).resolves.toEqual({
      queueOperationId: null,
      message: "No subscription invoice work is required.",
    });
  });

  it("guards its status write, so a close landing after the read keeps the charge closed (#4098)", async () => {
    enqueueMocks.chargeFindUnique.mockResolvedValue({
      id: "charge-conflict", status: "CONFLICT", billingBasis: "PER_MEMBER", xeroInvoiceId: null, emailSentAt: null,
    });
    await enqueueMembershipSubscriptionChargeOperation("charge-conflict");
    expect(enqueueMocks.chargeUpdate).toHaveBeenCalledWith({
      where: { id: "charge-conflict", appOnly: false, status: { notIn: ["NOT_REQUIRED", "VOIDED"] } },
      data: { status: "QUEUED", lastErrorCode: null, lastErrorMessage: null },
    });
  });
});

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    invoiceID: "invoice-1",
    type: Invoice.TypeEnum.ACCREC,
    status: Invoice.StatusEnum.AUTHORISED,
    reference: "MEMSUB-reference",
    contact: { contactID: "contact-1" },
    lineAmountTypes: LineAmountTypes.Inclusive,
    date: "2026-07-01",
    dueDate: "2026-07-31",
    total: 120,
    lineItems: [{ quantity: 1, unitAmount: 120, lineAmount: 120, accountCode: "203", itemCode: "SUB", taxType: "OUTPUT2" }],
    ...overrides,
  };
}

describe("Xero membership subscription invoice adoption", () => {
  const snapshot = {
    contactId: "contact-1",
    amountCents: 12_000,
    lines: [{ amountCents: 12_000, accountCode: "203", itemCode: "SUB" as string | null }],
    dueDays: 30,
    reference: "MEMSUB-reference",
    taxRendering: BASELINE_XERO_TAX_RENDERING,
  };

  it("adopts only an exact reference, recipient, GST-inclusive amount, account and ACCREC match", () => {
    expect(subscriptionInvoiceMatchesSnapshot({ invoice: invoice(), ...snapshot })).toBe(true);
  });

  // #4632: an invoice raised under another tax treatment is never adopted as this charge's.
  it("refuses an invoice raised under another treatment than the charge's anchor", () => {
    expect(subscriptionInvoiceMatchesSnapshot({ invoice: invoice(), ...snapshot, taxRendering: { lineAmountTypes: LineAmountTypes.NoTax } })).toBe(false);
    expect(subscriptionInvoiceMatchesSnapshot({ invoice: invoice(), ...snapshot, taxRendering: { lineAmountTypes: LineAmountTypes.Inclusive, taxType: "TAX005" } })).toBe(false);
  });

  // The due interval is measured from `invoice.date` and `invoice.dueDate`, and
  // both are typed `string` while `xero-node` hands back a `Date` for a
  // Microsoft-JSON payload. `invoiceDueIntervalDays` used to carry its own copy
  // of that classification; it now calls the Xero boundary, so this pins that
  // ALL FOUR wire shapes still measure the same thirty days and the charge
  // still adopts its own invoice (CT-5, #2869 review). A shape that stopped
  // being read would return `null` and send the charge to `CONFLICT`.
  it.each([
    ["plain calendar dates", "2026-07-01", "2026-07-31"],
    ["offset-less date-times", "2026-07-01T00:00:00", "2026-07-31T00:00:00"],
    ["offset-bearing instants", "2026-07-01T00:00:00Z", "2026-07-31T00:00:00Z"],
    // 1782864000000 = 2026-07-01T00:00Z, 1785456000000 = 2026-07-31T00:00Z.
    ["Microsoft-JSON strings", "/Date(1782864000000+0000)/", "/Date(1785456000000+0000)/"],
  ])("measures the same due interval from %s", (_label, date, dueDate) => {
    expect(
      subscriptionInvoiceMatchesSnapshot({
        invoice: invoice({ date, dueDate } as Partial<Invoice>),
        ...snapshot,
      }),
    ).toBe(true);
  });

  it("adopts an invoice whose dates the SDK already deserialised into Dates", () => {
    expect(
      subscriptionInvoiceMatchesSnapshot({
        invoice: invoice({
          date: new Date("2026-07-01T00:00:00.000Z"),
          dueDate: new Date("2026-07-31T00:00:00.000Z"),
        } as unknown as Partial<Invoice>),
        ...snapshot,
      }),
    ).toBe(true);
  });

  it("MUTATION (ALP-1198): adopts the charge's own invoice though the member has paid it", () => {
    expect(subscriptionInvoiceMatchesSnapshot({ invoice: invoice({ status: Invoice.StatusEnum.PAID }), ...snapshot })).toBe(true);
  });

  it.each([
    ["amount mismatch", invoice({ total: 119.99 })],
    ["recipient mismatch", invoice({ contact: { contactID: "other" } })],
    ["account mismatch", invoice({ lineItems: [{ quantity: 1, unitAmount: 120, lineAmount: 120, accountCode: "200" }] })],
    ["missing item", invoice({ lineItems: [{ quantity: 1, unitAmount: 120, lineAmount: 120, accountCode: "203", taxType: "OUTPUT2" }] })],
    ["wrong item", invoice({ lineItems: [{ quantity: 1, unitAmount: 120, lineAmount: 120, accountCode: "203", itemCode: "OTHER", taxType: "OUTPUT2" }] })],
    ["due interval drift", invoice({ dueDate: "2026-08-01" })],
    ["GST treatment mismatch", invoice({ lineItems: [{ quantity: 1, unitAmount: 120, lineAmount: 120, accountCode: "203", taxType: "NONE" }] })],
    ["reference mismatch", invoice({ reference: "manual-reference" })],
    ["draft invoice", invoice({ status: Invoice.StatusEnum.DRAFT })],
    ["submitted invoice", invoice({ status: Invoice.StatusEnum.SUBMITTED })],
    ["voided invoice", invoice({ status: Invoice.StatusEnum.VOIDED })],
  ])("rejects %s without provider correction", (_label, providerInvoice) => {
    expect(subscriptionInvoiceMatchesSnapshot({ invoice: providerInvoice, ...snapshot })).toBe(false);
  });

  /*
    #2685 review — AN UNREADABLE AMOUNT MUST MATCH NOTHING.

    `invoiceCents` and `lineCents` fell back to `?? 0` when the provider figure
    could not be converted. Zero is not a safe "unknown": a WAIVED or fully
    discounted component snapshots as `amountCents: 0`, so an invoice nobody
    could read compared EQUAL to it and would have been adopted as that charge's
    own invoice. Both helpers now refuse, and `null === number` is false, so the
    match fails instead.

    Reaching it needs a payload the Xero SDK's JSON cannot produce — a string or
    a `NaN` where a number belongs — which is exactly why it was worth closing
    rather than arguing about: it costs nothing and removes the question.
  */
  describe("an invoice whose amount cannot be read is never adopted", () => {
    const waived = {
      contactId: "contact-1",
      amountCents: 0,
      lines: [{ amountCents: 0, accountCode: "203", itemCode: "SUB" as string | null }],
      dueDays: 30,
      reference: "MEMSUB-reference",
      taxRendering: BASELINE_XERO_TAX_RENDERING,
    };

    it.each([
      [
        "a NaN invoice total with unreadable lines",
        invoice({
          total: Number.NaN,
          lineItems: [
            {
              quantity: 1,
              unitAmount: 120,
              lineAmount: Number.NaN,
              accountCode: "203",
              itemCode: "SUB",
              taxType: "OUTPUT2",
            },
          ],
        }),
      ],
      [
        "a string line amount summing to a string",
        invoice({
          total: undefined,
          lineItems: [
            {
              quantity: 1,
              unitAmount: 120,
              lineAmount: "0.00" as unknown as number,
              accountCode: "203",
              itemCode: "SUB",
              taxType: "OUTPUT2",
            },
          ],
        }),
      ],
    ])("refuses to adopt %s against a zero-cent snapshot", (_label, providerInvoice) => {
      expect(
        subscriptionInvoiceMatchesSnapshot({ invoice: providerInvoice, ...waived }),
      ).toBe(false);
    });

    it("still adopts a genuinely zero-cent invoice (the control)", () => {
      // The refusal must be about UNREADABLE, not about zero: a real waived
      // component still adopts, or this fix would have broken free memberships.
      const zeroInvoice = invoice({
        total: 0,
        lineItems: [
          {
            quantity: 1,
            unitAmount: 0,
            lineAmount: 0,
            accountCode: "203",
            itemCode: "SUB",
            taxType: "OUTPUT2",
          },
        ],
      });
      expect(
        subscriptionInvoiceMatchesSnapshot({ invoice: zeroInvoice, ...waived }),
      ).toBe(true);
    });
  });

  it("matches null snapshot item only when the provider item is absent or null", () => {
    const noItemSnapshot = { ...snapshot, lines: [{ amountCents: 12_000, accountCode: "203", itemCode: null as string | null }] };
    expect(subscriptionInvoiceMatchesSnapshot({
      invoice: invoice({ lineItems: [{ quantity: 1, unitAmount: 120, lineAmount: 120, accountCode: "203", taxType: "OUTPUT2" }] }),
      ...noItemSnapshot,
    })).toBe(true);
    expect(subscriptionInvoiceMatchesSnapshot({ invoice: invoice(), ...noItemSnapshot })).toBe(false);
  });

  describe("multi-line component invoices (#1932, E6)", () => {
    const multi = () => invoice({
      total: 150,
      lineItems: [
        { quantity: 1, unitAmount: 100, lineAmount: 100, accountCode: "203", itemCode: "SUB", taxType: "OUTPUT2" },
        { quantity: 1, unitAmount: 50, lineAmount: 50, accountCode: "260", itemCode: undefined, taxType: "OUTPUT2" },
      ],
    });
    const multiSnapshot = {
      contactId: "contact-1",
      amountCents: 15_000,
      lines: [
        { amountCents: 10_000, accountCode: "203", itemCode: "SUB" as string | null },
        { amountCents: 5_000, accountCode: "260", itemCode: null as string | null },
      ],
      dueDays: 30,
      reference: "MEMSUB-reference",
      taxRendering: BASELINE_XERO_TAX_RENDERING,
    };

    it("adopts an exact full-line-array match in order", () => {
      expect(subscriptionInvoiceMatchesSnapshot({ invoice: multi(), ...multiSnapshot })).toBe(true);
    });

    it("rejects when a line count differs", () => {
      expect(subscriptionInvoiceMatchesSnapshot({ invoice: invoice({ total: 150 }), ...multiSnapshot })).toBe(false);
    });

    it("rejects when the lines are the same set but out of order", () => {
      const swapped = invoice({
        total: 150,
        lineItems: [
          { quantity: 1, unitAmount: 50, lineAmount: 50, accountCode: "260", itemCode: undefined, taxType: "OUTPUT2" },
          { quantity: 1, unitAmount: 100, lineAmount: 100, accountCode: "203", itemCode: "SUB", taxType: "OUTPUT2" },
        ],
      });
      expect(subscriptionInvoiceMatchesSnapshot({ invoice: swapped, ...multiSnapshot })).toBe(false);
    });

    it("rejects when a single line's account differs but the total still foots", () => {
      const drifted = invoice({
        total: 150,
        lineItems: [
          { quantity: 1, unitAmount: 100, lineAmount: 100, accountCode: "999", itemCode: "SUB", taxType: "OUTPUT2" },
          { quantity: 1, unitAmount: 50, lineAmount: 50, accountCode: "260", itemCode: undefined, taxType: "OUTPUT2" },
        ],
      });
      expect(subscriptionInvoiceMatchesSnapshot({ invoice: drifted, ...multiSnapshot })).toBe(false);
    });
  });
});
