import { beforeEach, describe, expect, it, vi } from "vitest";

// #5466 D1 (PR #5647 fifth review): whether a note's sync decides its anchor is read from what is STORED
// (`syncDecidesAnchor`), never from what one attempt changed, so a retried event still decides it. The
// real-database proof (a removal whose recount failed, then the retry) is in
// `xero-shared-note-counted-once.realdb.test.ts`; this pins the rule's reads and the recount's use of it.

const mocks = vi.hoisted(() => ({
  linkFindMany: vi.fn(),
  paymentsOfInvoices: vi.fn(),
  paymentFindMany: vi.fn(),
  updateMany: vi.fn(),
  readNoteOwners: vi.fn(),
  syncDecidesAnchor: vi.fn(),
  decide: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { xeroObjectLink: { findMany: mocks.linkFindMany }, payment: { findMany: mocks.paymentFindMany, updateMany: mocks.updateMany } },
}));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: vi.fn(async () => ({ timeZone: "Pacific/Auckland" })) }));

const STORE = { xeroObjectLink: { findMany: mocks.linkFindMany } } as never;
const NOTE = "cn-1";
const ANCHOR = "pay-a";

describe("syncDecidesAnchor (stored, never this attempt's changes)", () => {
  let syncDecidesAnchor: (typeof import("@/lib/xero-inbound/shared-note-owner"))["syncDecidesAnchor"];

  beforeEach(async () => {
    vi.resetModules();
    vi.doMock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", async (importOriginal) => ({
      ...((await importOriginal()) as object),
      paymentsOfInvoices: mocks.paymentsOfInvoices,
    }));
    vi.clearAllMocks();
    ({ syncDecidesAnchor } = await import("@/lib/xero-inbound/shared-note-owner"));
  });

  /** The note's allocation links (on, or `!`-prefixed for off), and its edit link's stored status. */
  function stored(allocationInvoiceIds: string[], status: string | undefined) {
    mocks.linkFindMany.mockImplementation(async ({ where }: { where: { xeroObjectType: string } }) =>
      where.xeroObjectType === "ALLOCATION"
        ? allocationInvoiceIds.map((entry) => ({ active: !entry.startsWith("!"), metadata: { creditNoteId: NOTE, invoiceId: entry.replace(/^!/, "") } }))
        : [{ metadata: status === undefined ? {} : { status } }],
    );
  }

  it("MUTATION: an allocation link, on or off, on an invoice naming another payment decides the anchor", async () => {
    stored(["inv-b"], "AUTHORISED");
    mocks.paymentsOfInvoices.mockResolvedValue(new Map([["inv-b", "pay-b"]]));
    await expect(syncDecidesAnchor(NOTE, ANCHOR, STORE)).resolves.toBe(true);
    // Read active or not: the where names no `active`, so a link a removal turned off still counts.
    const allocationRead = mocks.linkFindMany.mock.calls.find(([args]) => args.where.xeroObjectType === "ALLOCATION")![0];
    expect(allocationRead.where).not.toHaveProperty("active");
    // Named by the wide rule, an older invoice included.
    expect(mocks.paymentsOfInvoices).toHaveBeenCalledWith(["inv-b"], STORE, { decisionInvoiceOnly: false });
  });

  it("MUTATION: a note whose edit link reads cancelled decides the anchor, with no allocation at all", async () => {
    stored([], "VOIDED");
    mocks.paymentsOfInvoices.mockResolvedValue(new Map());
    await expect(syncDecidesAnchor(NOTE, ANCHOR, STORE)).resolves.toBe(true);
  });

  it("MUTATION (sixth review): a switched-off allocation on the anchor's own invoice decides the anchor, so its other notes' spills follow", async () => {
    stored(["!inv-a"], "AUTHORISED");
    mocks.paymentsOfInvoices.mockResolvedValue(new Map([["inv-a", ANCHOR]]));
    await expect(syncDecidesAnchor(NOTE, ANCHOR, STORE)).resolves.toBe(true);
  });

  it("a switched-off allocation on an invoice naming no payment decides nothing: it never counted anywhere", async () => {
    stored(["!inv-none"], "AUTHORISED");
    mocks.paymentsOfInvoices.mockResolvedValue(new Map());
    await expect(syncDecidesAnchor(NOTE, ANCHOR, STORE)).resolves.toBe(false);
  });

  it("a live note only ever allocated to its anchor's own invoice decides nothing (#3979)", async () => {
    stored(["inv-a"], "AUTHORISED");
    mocks.paymentsOfInvoices.mockResolvedValue(new Map([["inv-a", ANCHOR]]));
    await expect(syncDecidesAnchor(NOTE, ANCHOR, STORE)).resolves.toBe(false);
    // A link with no status recorded (an outbound write) is live.
    stored([], undefined);
    mocks.paymentsOfInvoices.mockResolvedValue(new Map());
    await expect(syncDecidesAnchor(NOTE, ANCHOR, STORE)).resolves.toBe(false);
  });
});

describe("the recount decides the anchor when the stored rule says so", () => {
  let repairRefundedPaymentBusinessState: (typeof import("@/lib/xero-inbound/credit-note-repairs"))["repairRefundedPaymentBusinessState"];

  beforeEach(async () => {
    vi.resetModules();
    vi.doMock("@/lib/xero-inbound/shared-note-owner", async (importOriginal) => ({
      ...((await importOriginal()) as object),
      readNoteOwners: mocks.readNoteOwners,
      syncDecidesAnchor: mocks.syncDecidesAnchor,
    }));
    vi.doMock("@/lib/xero-inbound/linked-refunded-total", () => ({ decideLinkedRefundedTotalsOfSync: mocks.decide }));
    vi.doMock("@/lib/xero-account-credit-note-reading", async (importOriginal) => ({
      ...((await importOriginal()) as object),
      readCountedNoteRows: vi.fn(async () => new Map()),
    }));
    vi.doMock("@/lib/xero-inbound/xero-refunded-columns", () => ({
      decideXeroRefundedColumns: vi.fn(async () => ({ refundedAmountCents: 0, status: null, floorAlert: null, cardFloorAlert: null })),
      sendCardLedgerFloorAlert: vi.fn(),
    }));
    vi.clearAllMocks();
    mocks.readNoteOwners.mockResolvedValue(new Map([[NOTE, { anchorPaymentId: ANCHOR, directPaymentIds: new Set() }]]));
    mocks.paymentFindMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({
        id, bookingId: `booking-${id}`, amountCents: 40_000, refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED",
        source: "INTERNET_BANKING", xeroInvoiceId: `inv-${id}`, updatedAt: new Date(0), booking: { organiserSettled: false },
      })),
    );
    mocks.decide.mockResolvedValue({ totals: new Map([[ANCHOR, { cents: 0, correctionCents: 0 }]]), syncedNoteOwner: { anchorPaymentId: ANCHOR, directPaymentIds: new Set() } });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    ({ repairRefundedPaymentBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs"));
  });

  const sync = () =>
    repairRefundedPaymentBusinessState({ creditNoteId: NOTE, creditNote: { status: "AUTHORISED" } as never, directPaymentIds: [], modificationRefundAmountsByPaymentId: new Map() });

  it("MUTATION (a retried sync that names no payment): the stored rule alone recounts the anchor, down to $0", async () => {
    mocks.syncDecidesAnchor.mockResolvedValue(true);
    await expect(sync()).resolves.toMatchObject({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.syncDecidesAnchor).toHaveBeenCalledWith(NOTE, ANCHOR, expect.anything());
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: ANCHOR }), data: { refundedAmountCents: 0 } }));
  });

  it("nothing stored past the anchor and nothing named: the sync decides none (#3979)", async () => {
    mocks.syncDecidesAnchor.mockResolvedValue(false);
    await expect(sync()).resolves.toEqual({ matchedPayments: 0, updatedPayments: 0 });
    expect(mocks.paymentFindMany).not.toHaveBeenCalled();
  });

  it("a recount with no note being synced never asks the stored rule", async () => {
    await repairRefundedPaymentBusinessState({ creditNoteId: null, creditNote: {}, directPaymentIds: [], modificationRefundAmountsByPaymentId: new Map() });
    expect(mocks.syncDecidesAnchor).not.toHaveBeenCalled();
  });
});
