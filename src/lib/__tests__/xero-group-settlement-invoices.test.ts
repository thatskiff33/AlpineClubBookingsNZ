import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookingStatus, GroupBookingStatus } from "@prisma/client";

const mocks = vi.hoisted(() => {
  const settlementFindUnique = vi.fn();
  const settlementUpdate = vi.fn();
  /*
    #3071: the transaction client carries the environment-safety delegate,
    because the invoice-email policy is re-read on `tx` inside
    `pg_advisory_xact_lock(1)` immediately before the provider call. Reading on
    the transaction client is what makes that re-read cost no second Prisma
    connection, which was the stated objection to re-reading at all.

    It is a SEPARATE mock from the global client's, which is what lets a test
    prove the read goes through the transaction rather than around it: give the
    two different answers and see which one the code obeys.
  */
  const txEnvironmentSafetyFindUnique = vi.fn();
  /*
    #3642: the fenced reads now also decide whether the settlement is still
    BOUND to an Internet Banking invoice, and whether it still points at the
    invoice just created. The row a fence reads is therefore modelled like the
    database: an Internet Banking settlement awaiting its invoice unless the
    test says otherwise, with whatever the post-create update persisted laid
    over it (reset per test).
  */
  const persisted: { current: Record<string, unknown> } = { current: {} };
  const opResponse: { current: unknown } = { current: null };
  const opCorrelationKey: { current: string | null } = { current: null };
  const createRowKeys: { current: string[] } = { current: [] };
  // ALP-1144: the first fence names the confirmed joiners on the worker's row.
  const bookingFindMany = vi.fn();
  const nameJoiners = vi.fn(async (_args: { where: { id: string }; data: { requestPayload: unknown } }) => ({}));
  const opRequest: { current: unknown } = { current: null };
  const tx = {
    booking: { findMany: vi.fn((args: unknown) => bookingFindMany(args)) },
    $executeRaw: vi.fn(),
    environmentSafetySettings: { findUnique: txEnvironmentSafetyFindUnique },
    groupBookingSettlement: {
      findUnique: vi.fn(async (args: unknown) => {
        const row = await settlementFindUnique(args);
        return row
          ? {
              source: "INTERNET_BANKING",
              status: "PENDING",
              amountCents: 4500,
              xeroInvoiceId: null,
              ...row,
              ...persisted.current,
            }
          : row;
      }),
      update: vi.fn(async (args: { data: Record<string, unknown> }) => {
        persisted.current = { ...persisted.current, ...args.data };
        return settlementUpdate(args);
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    /*
      #3642: which attempt the worker's row is (its correlation key) and every
      attempt the settlement has asked for (the CREATE rows' keys).
    */
    xeroSyncOperation: {
      findUnique: vi.fn(async () => ({
        id: "op-1",
        correlationKey: opCorrelationKey.current,
        requestPayload: opRequest.current,
        responsePayload: opResponse.current,
      })),
      update: nameJoiners,
      findMany: vi.fn(async () =>
        createRowKeys.current.map((correlationKey) => ({ correlationKey }))
      ),
    },
  };
  const accountingApi = {
    createInvoices: vi.fn(),
    updateInvoice: vi.fn(),
    emailInvoice: vi.fn(),
    getInvoice: vi.fn(),
  };
  return {
    tx,
    persisted,
    opCorrelationKey,
    opResponse,
    createRowKeys,
    bookingFindMany,
    nameJoiners,
    opRequest,
    alert: vi.fn(),
    txEnvironmentSafetyFindUnique,
    globalEnvironmentSafetyFindUnique: vi.fn(),
    settlementFindUnique,
    settlementUpdate,
    accountingApi,
    completeSync: vi.fn(),
    // #3035: the withheld-send audit row. Exposed so a test can assert that an
    // environment-safety withhold writes NO such row — that row asserts an
    // administrator turned the booking's "No emails" switch on.
    emailLogCreate: vi.fn().mockResolvedValue({ id: "emaillog_1" }),
    failSync: vi.fn(),
    upsertLink: vi.fn(),
    enqueueVoid: vi.fn(),
    enqueueAbandonVoid: vi.fn(),
    transaction: vi.fn(),
    transactionDepth: 0,
    // #4919: the owed-email marker written to the RUNNING row.
    opUpdateMany: vi.fn(),
    /** ALP-1144: the full request, stored only while the run holds its row. */
    storeRequest: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 })),
    // #4525 (ALP-437): the combined invoice's export manifest, recorded and released.
    recordManifest: vi.fn(),
    releaseManifest: vi.fn(),
  };
});

vi.mock("@/lib/xero-tax-anchors", () => import("./support/xero-tax-anchors-baseline"));
vi.mock("xero-node", () => ({
  Invoice: {
    TypeEnum: { ACCREC: "ACCREC" },
    StatusEnum: { AUTHORISED: "AUTHORISED", VOIDED: "VOIDED" },
  },
  LineAmountTypes: { Inclusive: "Inclusive" },
  LineItem: class {},
  RequestEmpty: class {},
}));

const handBackAggregate = vi.hoisted(() => vi.fn<(args: unknown) => Promise<{ _sum: { amountCents: number | null } }>>(async () => ({ _sum: { amountCents: null } })));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    environmentSafetySettings: {
      findUnique: mocks.globalEnvironmentSafetyFindUnique,
    },
    $transaction: mocks.transaction,
    groupBookingSettlement: {
      update: mocks.settlementUpdate,
      findUnique: mocks.settlementFindUnique,
    },
    booking: { findMany: mocks.bookingFindMany },
    // #2258: the withheld-send audit row for the organiser's settlement invoice.
    emailLog: { create: mocks.emailLogCreate },
    season: { findFirst: vi.fn().mockResolvedValue(null) },
    xeroSyncOperation: {
      updateMany: (args: { data: Record<string, unknown> }) => ("requestPayload" in args.data ? mocks.storeRequest(args) : mocks.opUpdateMany(args)),
    },
    // #4042: the organiser's hand-back the blocked VOID alert points at; none by default.
    manualRefundTask: { aggregate: handBackAggregate },
  },
}));

// #4919: the call runs through the REAL retry wrapper (metering and the write
// gate aside), so "one HTTP attempt, no sleep inside the lock" is the wrapper's
// own behaviour under the budget the fence passes, not a mock's.
vi.mock("@/lib/xero-api-client", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-api-client");
  return {
    ...actual,
    getAuthenticatedXeroClient: vi.fn().mockResolvedValue({
      xero: { accountingApi: mocks.accountingApi },
      tenantId: "tenant-1",
    }),
    callXeroApi: vi.fn(async (callback, options) => actual.withXeroRetry(callback, options)),
  };
});

vi.mock("@/lib/xero-contacts", () => ({
  findOrCreateXeroContact: vi.fn().mockResolvedValue("contact-1"),
  retryXeroWriteWithContactRepair: vi.fn(async ({ currentContactId, run }) =>
    run({ contactId: currentContactId })
  ),
}));

// Partial: `getHutFeeSeasonType` stays real (#3530 moved the lodge-scoped
// season read there), so the lodge-scope assertion below still reads the query
// this builder actually issues through the mocked prisma.
vi.mock("@/lib/xero-mappings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-mappings")),
  getResolvedAccountMapping: vi.fn().mockResolvedValue({
    code: "200",
    itemCode: null,
    codeExplicitlyConfigured: true,
  }),
  getHutFeeItemCodeMap: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock("@/lib/xero-booking-invoice-lines", () => ({
  // One $45 line: the child's stay, priced to its final price below.
  buildInvoiceLineItems: vi.fn(() => [
    { description: "One lodge stay", unitAmount: 45, quantity: 1 },
  ]),
}));

vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: vi.fn((...parts: string[]) => parts.join(":")),
  completeXeroSyncOperation: mocks.completeSync,
  failXeroSyncOperation: mocks.failSync,
  sanitizeForJson: vi.fn((value) => value),
  startXeroSyncOperation: vi.fn(),
  upsertXeroObjectLink: mocks.upsertLink,
}));

vi.mock("@/lib/xero-links", () => ({
  buildXeroInvoiceUrl: vi.fn((id: string) => `https://xero.test/${id}`),
}));

vi.mock("@/lib/pricing", () => ({
  getStayNights: vi.fn(() => [new Date("2026-07-01")]),
}));

vi.mock("@/lib/logger", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/group-settlement-invoice-alerts", () => ({
  alertGroupSettlementInvoice: mocks.alert,
}));
vi.mock("@/lib/club-format-server", async () => ({
  clubFormatValues: vi.fn(
    async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST
  ),
}));
vi.mock("@/lib/member-money/doors", () => ({
  recordCombinedGroupInvoiceManifest: mocks.recordManifest,
  releaseCombinedGroupInvoiceManifest: mocks.releaseManifest,
}));
vi.mock("@/lib/xero-group-settlement-void-outbox", () => ({
  enqueueXeroGroupSettlementInvoiceVoidOperation: mocks.enqueueVoid,
  enqueueXeroGroupSettlementInvoiceAbandonVoidOperation: mocks.enqueueAbandonVoid,
}));

import { prisma } from "@/lib/prisma";
import { declareEnvironmentRole } from "@/lib/__tests__/helpers/environment-role";
import { createXeroInvoiceForGroupSettlement } from "@/lib/xero-group-settlement-invoices";
import { deferredGroupInvoiceEmailPayload, groupSettlementInvoiceVoidEnded, readDeferredGroupInvoiceEmail } from "@/lib/xero-group-settlement-invoice-outbox";
import { GroupSettlementInvoiceEmailDeferredError } from "@/lib/xero-applied-credit-operation-serialization";
import { getAuthenticatedXeroClient, resetXeroRateLimitStateForTests } from "@/lib/xero-api-client";
import {
  voidXeroInvoiceForAbandonedGroupSettlement,
  voidXeroInvoiceForCancelledGroupSettlement,
} from "@/lib/xero-group-settlement-invoice-voids";
import { TEST_XERO_CLAIMED_AT, xeroClaim } from "@/lib/__tests__/helpers/xero-claim";
import { neverAnsweredXeroWrite } from "@/lib/__tests__/support/unanswered-xero-request";

function settlement(status: GroupBookingStatus) {
  return {
    id: "settle-1",
    createdAt: new Date("2026-06-01"),
    // #3642: an Internet Banking settlement still waiting on its invoice.
    source: "INTERNET_BANKING",
    status: "PENDING",
    amountCents: 4500,
    xeroInvoiceId: null,
    xeroInvoiceNumber: null,
    groupBooking: {
      id: "group-1",
      status,
      organiserMemberId: "member-1",
      organiserBookingId: "organiser-booking-1",
      organiserBooking: {
        checkIn: new Date("2026-07-01"),
        // #2258: the pre-email fence re-reads the ORGANISER'S booking switch.
        noEmails: false,
        member: { email: "organiser@example.test" },
      },
    },
  };
}

function settlementWithInvoice(status: GroupBookingStatus) {
  return {
    ...settlement(status),
    xeroInvoiceId: "inv-existing",
    xeroInvoiceNumber: "INV-EXISTING",
  };
}

/*
  #3035 (ENV-SAFETY 2): asking Xero to email an invoice is a provider SEND, so it
  now goes through the environment-safety boundary. Both halves of the role have
  to be declared or it resolves UNKNOWN and no invoice is emailed — a missing
  `environmentSafetySettings` delegate is an UNREADABLE override, not "no
  override". See src/lib/__tests__/helpers/environment-role.ts.
*/
beforeEach(() => {
  declareEnvironmentRole("production");
  // No override on either client: the ordinary state of an installation that has
  // never used the safer switch. `vi.clearAllMocks()` clears calls, not
  // implementations, so these survive into every test below.
  mocks.globalEnvironmentSafetyFindUnique.mockResolvedValue(null);
  mocks.txEnvironmentSafetyFindUnique.mockResolvedValue(null);
});

describe("createXeroInvoiceForGroupSettlement cancellation fence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tx.$executeRaw.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation(async (callback) => {
      mocks.transactionDepth += 1;
      try {
        return await callback(mocks.tx);
      } finally {
        mocks.transactionDepth -= 1;
      }
    });
    mocks.settlementUpdate.mockResolvedValue({});
    mocks.persisted.current = {};
    mocks.opCorrelationKey.current = null;
    mocks.opResponse.current = null;
    mocks.opRequest.current = null;
    mocks.createRowKeys.current = [];
    mocks.accountingApi.emailInvoice.mockResolvedValue({ body: { sent: true } });
    mocks.accountingApi.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-existing", status: "AUTHORISED", amountPaid: 0 }] },
    });
    mocks.enqueueVoid.mockResolvedValue({ queueOperationId: "void-op-1" });
    vi.mocked(prisma.booking.findMany).mockResolvedValue([
      {
        id: "child-1",
        status: BookingStatus.CONFIRMED,
        // Booking.lodgeId is NOT NULL; the per-child season read that picks the
        // hut-fee item code is scoped to it.
        lodgeId: "lodge-1",
        checkIn: new Date("2026-07-01"),
        checkOut: new Date("2026-07-02"),
        finalPriceCents: 4500,
        promoAdjustmentCents: 0,
        promoRedemption: null,
        guests: [],
      } as never,
    ]);
    mocks.accountingApi.createInvoices.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-1", invoiceNumber: "INV-1", total: 45 }] },
    });
    mocks.accountingApi.updateInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-1", status: "VOIDED" }] },
    });
  });

  it("does no provider work when cancellation committed before the worker starts", async () => {
    mocks.settlementFindUnique.mockResolvedValue(
      settlement(GroupBookingStatus.CANCELLED)
    );

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBeNull();

    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    expect(mocks.enqueueVoid).not.toHaveBeenCalled();
    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op-1" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: { cancelledBeforeInvoiceCreation: true },
      })
    );
  });

  it("retries durable compensation when a cancelled settlement already has an invoice", async () => {
    mocks.settlementFindUnique.mockResolvedValue(
      settlementWithInvoice(GroupBookingStatus.CANCELLED)
    );

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBeNull();

    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    expect(mocks.enqueueVoid).toHaveBeenCalledWith("settle-1", {
      store: mocks.tx,
    });
    expect(mocks.accountingApi.updateInvoice).toHaveBeenCalledWith(
      "tenant-1",
      "inv-existing",
      { invoices: [{ invoiceID: "inv-existing", status: "VOIDED" }] },
      undefined,
      "group-settlement:settle-1:invoice-void-after-cancel:inv-existing:v1"
    );
    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op-1" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({
          cancelledAfterInvoiceCreation: true,
          invoiceSendSkipped: true,
        }),
      })
    );
    // #5718: "never emailed" survives the real payload redactor.
    const { sanitizeForJson } = (await vi.importActual("@/lib/xero-sync")) as typeof import("@/lib/xero-sync");
    expect(sanitizeForJson(mocks.completeSync.mock.calls.at(-1)?.[1].responsePayload)).toMatchObject({ invoiceSendSkipped: true });
  });

  it("voids and suppresses email when cancellation wins while createInvoices is in flight", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.CANCELLED,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBeNull();

    expect(mocks.settlementUpdate).toHaveBeenCalledWith({
      where: { id: "settle-1" },
      data: { xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-1" },
    });
    expect(mocks.accountingApi.updateInvoice).toHaveBeenCalledWith(
      "tenant-1",
      "inv-1",
      { invoices: [{ invoiceID: "inv-1", status: "VOIDED" }] },
      undefined,
      "group-settlement:settle-1:invoice-void-after-cancel:inv-1:v1"
    );
    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op-1" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({
          cancelledAfterInvoiceCreation: true,
          invoiceSendSkipped: true,
        }),
      })
    );
  });

  it("replays the durable VOID handler idempotently with the stable provider key", async () => {
    mocks.settlementFindUnique.mockResolvedValue(
      settlementWithInvoice(GroupBookingStatus.CANCELLED)
    );

    await voidXeroInvoiceForCancelledGroupSettlement("settle-1", {
      syncOperation: xeroClaim("void-op-1"),
    });
    await voidXeroInvoiceForCancelledGroupSettlement("settle-1", {
      syncOperation: xeroClaim("void-op-2"),
    });

    expect(mocks.accountingApi.updateInvoice).toHaveBeenCalledTimes(2);
    for (const call of mocks.accountingApi.updateInvoice.mock.calls) {
      expect(call[4]).toBe(
        "group-settlement:settle-1:invoice-void-after-cancel:inv-existing:v1"
      );
    }
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "void-op-2" }),
      expect.objectContaining({ status: "SUCCEEDED" })
    );
  });

  it("propagates a durable VOID failure so the outbox retry machinery can re-drive it", async () => {
    mocks.settlementFindUnique.mockResolvedValue(
      settlementWithInvoice(GroupBookingStatus.CANCELLED)
    );
    mocks.accountingApi.updateInvoice.mockRejectedValueOnce(
      new Error("Xero unavailable")
    );

    await expect(
      voidXeroInvoiceForCancelledGroupSettlement("settle-1", {
        syncOperation: xeroClaim("void-op-1"),
      })
    ).rejects.toThrow("Xero unavailable");
    expect(mocks.completeSync).not.toHaveBeenCalled();
  });

  it("holds the lifecycle fence for the single bounded invoice email call", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      })
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      });
    mocks.accountingApi.emailInvoice.mockImplementation(async () => {
      expect(mocks.transactionDepth).toBe(1);
      return { body: { sent: true } };
    });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBe("inv-1");

    expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueVoid).not.toHaveBeenCalled();
  });

  /*
    #4919 (`INV-INT-003`, `INV-LOCK-001`): the email fence holds lock(1) across
    ONE emailInvoice attempt with a 3 s deadline, under explicit transaction
    options. A slow, rate-limited or failing Xero leaves the email owed — the
    row marked and handed back to the outbox — never a sleep inside the lock.
  */
  describe("the bounded email fence (#4919)", () => {
    const FENCE_OPTIONS = { maxWait: 10_000, timeout: 10_000 };
    const EMAIL_KEY = "group-settlement:settle-1:invoice-email:inv-1:v1";

    // The fence is the last transaction a run opens. The run's other lock(1)
    // transactions carry the shared budget (INV-LOCK-006), so the fence is told
    // apart by its own options, not by having options at all.
    const fenceOptions = () => mocks.transaction.mock.calls.at(-1)?.[1];
    const isFence = (options: unknown) =>
      typeof options === "object" &&
      options !== null &&
      Object.entries(FENCE_OPTIONS).every(([key, value]) => (options as Record<string, unknown>)[key] === value);
    const xeroError = (statusCode: number, headers: Record<string, string> = {}) =>
      Object.assign(new Error(`HTTP ${statusCode}`), { response: { statusCode, headers } });

    beforeEach(() => {
      resetXeroRateLimitStateForTests();
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));
      mocks.opUpdateMany.mockResolvedValue({ count: 1 });
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    function expectOwed() {
      expect(mocks.completeSync).not.toHaveBeenCalled();
      expect(mocks.failSync).not.toHaveBeenCalled();
      expect(mocks.opUpdateMany).toHaveBeenCalledTimes(1);
      const [update] = mocks.opUpdateMany.mock.calls[0]!;
      // Only this run's own RUNNING claim is marked (`INV-INT-029`).
      expect(update.where).toMatchObject({ id: "op-1", status: "RUNNING" });
      expect(update.data.responsePayload).toMatchObject({
        deferredInvoiceSend: "INVOICE_EMAIL_DEFERRED",
        invoice: { invoices: [{ invoiceID: "inv-1" }] },
      });
      expect(mocks.transactionDepth).toBe(0);
    }

    it("sends once under explicit options and records the email as sent", async () => {
      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
      expect(mocks.accountingApi.emailInvoice.mock.calls[0]![3]).toBe(EMAIL_KEY);
      expect(fenceOptions()).toEqual(FENCE_OPTIONS);
      expect(mocks.completeSync).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          status: "SUCCEEDED",
          responsePayload: expect.objectContaining({
            invoiceSendAccepted: true,
            deferredInvoiceSend: null,
            invoiceSendError: null,
          }),
        })
      );
    });

    it.each([
      ["a 429 with Retry-After", () => xeroError(429, { "retry-after": "30", "x-rate-limit-problem": "minute" })],
      ["a transient 503", () => xeroError(503)],
    ])("leaves the email owed after %s, with one attempt and no sleep in the lock", async (_label, error) => {
      mocks.accountingApi.emailInvoice.mockRejectedValue(error());

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).rejects.toBeInstanceOf(GroupSettlementInvoiceEmailDeferredError);

      expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
      expect(fenceOptions()).toEqual(FENCE_OPTIONS);
      expectOwed();
    });

    it("ends a never-settling email at its 3 s deadline, well inside the transaction timeout", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      mocks.accountingApi.emailInvoice.mockImplementation(neverAnsweredXeroWrite);
      const run = createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });
      const settled = run.then(
        () => "resolved",
        (error: unknown) => error
      );

      // (The deadline is timed from the call's start, so a little real time has
      // already gone by the time the timer is set.)
      await vi.advanceTimersByTimeAsync(2_900);
      // Still inside the fence, holding the lock, one attempt in flight.
      expect(mocks.transactionDepth).toBe(1);
      await vi.advanceTimersByTimeAsync(100);

      // Ended by the deadline and the fence's own commit, at 3 s of a 10 s timeout.
      expect(await settled).toBeInstanceOf(GroupSettlementInvoiceEmailDeferredError);
      expect(mocks.transactionDepth).toBe(0);
      expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
      expect(fenceOptions()).toEqual(FENCE_OPTIONS);
      expectOwed();
    });

    it("does not ask Xero when the lock wait used up the time the deadline needs", async () => {
      // Every wait for lock(1) takes 6 s: past the 5 s latest-send point of a
      // 10 s timeout with a 3 s deadline and a 2 s commit margin.
      let clockMs = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clockMs);
      mocks.tx.$executeRaw.mockImplementation(async () => {
        clockMs += 6_000;
        return undefined;
      });

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).rejects.toBeInstanceOf(GroupSettlementInvoiceEmailDeferredError);

      expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
      expectOwed();
    });

    it("records a refused send (not owed) as PARTIAL with its error", async () => {
      mocks.accountingApi.emailInvoice.mockRejectedValue(xeroError(400));

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
      expect(mocks.opUpdateMany).not.toHaveBeenCalled();
      const completion = mocks.completeSync.mock.calls.at(-1)?.[1];
      expect(completion.status).toBe("PARTIAL");
      expect(completion.responsePayload).toMatchObject({ invoiceSendAccepted: false, deferredInvoiceSend: null });
      expect(completion.responsePayload.invoiceSendError).toBeInstanceOf(Error);
    });

    it("records an accepted email as sent even when the fence's commit then fails", async () => {
      const ordinary = mocks.transaction.getMockImplementation()!;
      mocks.transaction.mockImplementation(async (callback, options) => {
        const result = await ordinary(callback, options);
        if (!isFence(options)) return result;
        throw new Error("commit failed");
      });

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
      expect(mocks.completeSync).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          status: "SUCCEEDED",
          responsePayload: expect.objectContaining({ invoiceSendAccepted: true, invoiceSendError: null }),
        })
      );
    });

    // MUTATION (#5083 review): another lock(1) holder (assignBedRange runs on a
    // 30 s timeout) or an exhausted pool outlasts the fence's 10 s budget, so
    // Prisma rejects the fence with P2028 before the start guard can run. That
    // is the heaviest late start: owed and re-drivable, never a PARTIAL that
    // an operator cannot retry for this queue type.
    it.each([
      ["P2028 (the wait outlasted the transaction timeout)", "P2028"],
      ["P2034 (a write conflict)", "P2034"],
    ])("owes the email when the fence is refused with %s", async (_label, code) => {
      const ordinary = mocks.transaction.getMockImplementation()!;
      mocks.transaction.mockImplementation(async (callback, options) => {
        if (!isFence(options)) return ordinary(callback, options);
        throw Object.assign(new Error("Transaction API error"), { code });
      });

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).rejects.toBeInstanceOf(GroupSettlementInvoiceEmailDeferredError);

      expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
      expectOwed();
    });

    it("records any other fence failure before a send as PARTIAL with its error", async () => {
      const ordinary = mocks.transaction.getMockImplementation()!;
      mocks.transaction.mockImplementation(async (callback, options) => {
        if (!isFence(options)) return ordinary(callback, options);
        throw new Error("database unavailable");
      });

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
      expect(mocks.opUpdateMany).not.toHaveBeenCalled();
      expect(mocks.completeSync.mock.calls.at(-1)?.[1]).toMatchObject({
        status: "PARTIAL",
        responsePayload: { invoiceSendAccepted: false, deferredInvoiceSend: null },
      });
    });

    // A status-less transport failure (no HTTP response) is not classed as
    // owed: the fence does not guess at Node or axios error codes. It keeps
    // the pre-#4919 PARTIAL outcome, and the docs name only the owed cases.
    it("records a status-less transport failure as PARTIAL, not owed", async () => {
      mocks.accountingApi.emailInvoice.mockRejectedValue(
        Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
      );

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
      expect(mocks.opUpdateMany).not.toHaveBeenCalled();
      expect(mocks.completeSync.mock.calls.at(-1)?.[1].status).toBe("PARTIAL");
    });

    // The suite's sanitizeForJson is a pass-through; the stored row is not. A
    // key with "email" in it is redacted, and a redacted marker is never read.
    it("keeps the owed-email marker readable through the real payload redactor", async () => {
      const { sanitizeForJson } = (await vi.importActual("@/lib/xero-sync")) as typeof import("@/lib/xero-sync");
      const stored = sanitizeForJson(deferredGroupInvoiceEmailPayload({ invoiceID: "inv-1" }, new Error("Xero 429")));
      expect(readDeferredGroupInvoiceEmail(stored)).toEqual({ invoice: { invoiceID: "inv-1" } });
      expect(stored).toMatchObject({ deferredReason: "Xero 429" });
    });

    describe("re-driving an owed email", () => {
      const storedInvoice = { invoices: [{ invoiceID: "inv-existing", invoiceNumber: "INV-EXISTING" }] };
      const REDRIVE_KEY = "group-settlement:settle-1:invoice-email:inv-existing:v1";

      beforeEach(() => {
        mocks.opResponse.current = {
          invoice: storedInvoice,
          deferredInvoiceSend: "INVOICE_EMAIL_DEFERRED",
          deferredReason: "Xero did not answer",
        };
        mocks.settlementFindUnique.mockResolvedValue(settlementWithInvoice(GroupBookingStatus.OPEN));
      });

      it("asks again with the same key, raises nothing and records it sent", async () => {
        await expect(
          createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
        ).resolves.toBe("inv-existing");

        expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
        expect(mocks.tx.groupBookingSettlement.update).not.toHaveBeenCalled();
        expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
        expect(mocks.accountingApi.emailInvoice.mock.calls[0]![3]).toBe(REDRIVE_KEY);
        expect(fenceOptions()).toEqual(FENCE_OPTIONS);
        expect(mocks.completeSync).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            status: "SUCCEEDED",
            xeroObjectId: "inv-existing",
            responsePayload: expect.objectContaining({ invoice: storedInvoice, invoiceSendAccepted: true }),
          })
        );
      });

      it("keeps the debt when Xero is still rate-limiting", async () => {
        mocks.accountingApi.emailInvoice.mockRejectedValue(xeroError(429, { "retry-after": "30" }));

        await expect(
          createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
        ).rejects.toBeInstanceOf(GroupSettlementInvoiceEmailDeferredError);

        expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
        expect(mocks.failSync).not.toHaveBeenCalled();
        expect(mocks.opUpdateMany.mock.calls[0]![0].data.responsePayload).toMatchObject({
          invoice: storedInvoice,
          deferredInvoiceSend: "INVOICE_EMAIL_DEFERRED",
        });
      });

      it("fails with the marker kept, so an operator's Retry comes back to the email", async () => {
        vi.mocked(getAuthenticatedXeroClient).mockRejectedValueOnce(new Error("Xero connection lost"));

        await expect(
          createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
        ).rejects.toThrow("Xero connection lost");

        expect(mocks.failSync).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Error),
          expect.objectContaining({ invoice: storedInvoice, deferredInvoiceSend: "INVOICE_EMAIL_DEFERRED" })
        );
      });

      // The first read admits the re-drive; the fence's own read must refuse it.
      it.each([
        ["the group was cancelled", { groupBooking: { ...settlementWithInvoice(GroupBookingStatus.CANCELLED).groupBooking } }],
        ["the invoice is no longer bound", { xeroInvoiceId: "inv-other" }],
        [
          "the organiser turned on \"No emails\"",
          {
            groupBooking: {
              ...settlementWithInvoice(GroupBookingStatus.OPEN).groupBooking,
              organiserBooking: { ...settlementWithInvoice(GroupBookingStatus.OPEN).groupBooking.organiserBooking, noEmails: true },
            },
          },
        ],
      ])("re-checks inside the lock: no email when %s", async (_label, change) => {
        mocks.settlementFindUnique
          .mockResolvedValueOnce(settlementWithInvoice(GroupBookingStatus.OPEN))
          .mockResolvedValue({ ...settlementWithInvoice(GroupBookingStatus.OPEN), ...change });

        await createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });

        expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
        expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
        expect(mocks.opUpdateMany).not.toHaveBeenCalled();
      });

      it("re-checks the environment on the transaction client before asking again", async () => {
        mocks.txEnvironmentSafetyFindUnique.mockResolvedValue({
          forceNonProduction: true,
          updatedAt: new Date("2026-07-01T00:00:00.000Z"),
          updatedByMemberId: "member-admin",
        });

        await createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });

        expect(mocks.txEnvironmentSafetyFindUnique).toHaveBeenCalled();
        expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
        expect(mocks.completeSync.mock.calls.at(-1)?.[1].responsePayload).toMatchObject({
          invoiceSendWithheldForEnvironment: true,
          invoiceSendAccepted: false,
        });
      });

      it("closes a stalled bound CREATE without the marker as before, sending nothing", async () => {
        mocks.opResponse.current = null;

        await expect(
          createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
        ).resolves.toBe("inv-existing");

        expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
      });
    });
  });

  /*
    #3035 (ENV-SAFETY 2, INV-CONFIG-004). The invoice is still RAISED — it has to
    be, so settlement stays testable on a copy and #3036 can keep it AUTHORISED —
    and only the emailing is withheld.
  */
  describe("the environment-safety boundary", () => {
    function organiserFence() {
      return {
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      };
    }

    beforeEach(() => {
      mocks.settlementFindUnique
        .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
        .mockResolvedValueOnce(organiserFence())
        .mockResolvedValueOnce(organiserFence());
    });

    it("raises the invoice but emails nobody on a confirmed copy, and reports SUCCEEDED", async () => {
      declareEnvironmentRole("non-production");

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", {
          syncOperation: xeroClaim("op-1"),
        })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
      const completion = mocks.completeSync.mock.calls.at(-1)?.[1];
      // Nothing FAILED, so nothing may be reported as a failure. A staging run
      // that reported PARTIAL on every invoice would train an operator to ignore
      // PARTIAL.
      expect(completion.status).toBe("SUCCEEDED");
      expect(completion.responsePayload.invoiceSendError).toBeNull();
      expect(
        completion.responsePayload.invoiceSendWithheldForEnvironment
      ).toBe(true);
      // NOT the organiser's own "No emails" decision, and no withheld-email
      // audit row claiming an administrator made one.
      expect(
        completion.responsePayload.invoiceSendWithheldByBookingSwitch
      ).toBe(false);
      expect(mocks.emailLogCreate).not.toHaveBeenCalled();
    });

    it("reports PARTIAL when nobody has said what this installation is", async () => {
      vi.stubEnv("APP_ENVIRONMENT_ROLE", "");

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", {
          syncOperation: xeroClaim("op-1"),
        })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
      const completion = mocks.completeSync.mock.calls.at(-1)?.[1];
      expect(completion.status).toBe("PARTIAL");
      expect(completion.responsePayload.invoiceSendError).toBeTruthy();
      expect(
        completion.responsePayload.invoiceSendWithheldForEnvironment
      ).toBe(false);
      expect(mocks.emailLogCreate).not.toHaveBeenCalled();
    });

    /*
      #3071 external review. The clearance was minted BEFORE the transaction
      opened, and the transaction's first act is `pg_advisory_xact_lock(1)` — an
      exclusive lock every other invoice run is queued on, so the wait has no
      bound. The send then went ahead behind a witness-only check, which proves
      the token was genuine and says nothing about whether it is still true.

      So an administrator who switched the safer override on while this workflow
      was queued for the lock had their click ignored, and the invoice was emailed
      to a real member on a copy.

      The fix re-reads on the TRANSACTION client. That was the whole difficulty:
      the original code deliberately did not re-resolve because a second Prisma
      CONNECTION taken from inside that lock is a genuine pool-timeout hazard. A
      read on `tx` uses the connection the transaction already holds.
    */
    it("refuses the send when the override is switched on during the lock wait", async () => {
      // Before the lock: nothing has been switched on, so the outer policy is a
      // clean allow and a clearance is minted.
      mocks.globalEnvironmentSafetyFindUnique.mockResolvedValue(null);
      // While queued for lock(1): an administrator switches the safer override
      // on. Only the in-transaction read can see this.
      mocks.txEnvironmentSafetyFindUnique.mockResolvedValue({
        forceNonProduction: true,
        updatedAt: new Date("2026-07-01T00:00:00.000Z"),
        updatedByMemberId: "member-admin",
      });

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", {
          syncOperation: xeroClaim("op-1"),
        })
      ).resolves.toBe("inv-1");

      // The provider is never asked, which is the whole point.
      expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();

      // AND THE READ REALLY WENT THROUGH THE TRANSACTION. Without this the test
      // would pass just as well if the code had re-read on the global client,
      // which is the thing that would take a second connection inside the lock.
      expect(mocks.txEnvironmentSafetyFindUnique).toHaveBeenCalled();

      // The invoice still exists and is untouched: only the emailing is withheld,
      // and a copy withholding is not a failure.
      const completion = mocks.completeSync.mock.calls.at(-1)?.[1];
      expect(completion.status).toBe("SUCCEEDED");
      expect(completion.responsePayload.invoiceSendError).toBeNull();
      expect(
        completion.responsePayload.invoiceSendWithheldForEnvironment
      ).toBe(true);
      // Recorded from what the GATE did, never from the outer policy, so two
      // withhold reasons never both claim one event (#3035 review).
      expect(
        completion.responsePayload.invoiceSendWithheldByBookingSwitch
      ).toBe(false);
      expect(mocks.emailLogCreate).not.toHaveBeenCalled();
    });

    it("still emails when nothing changed during the lock wait", async () => {
      // The counterpart, so the re-read cannot become an unconditional refusal.
      // A guard that withheld everything would pass the test above and break
      // every settlement invoice on the club's live site.
      mocks.globalEnvironmentSafetyFindUnique.mockResolvedValue(null);
      mocks.txEnvironmentSafetyFindUnique.mockResolvedValue(null);

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", {
          syncOperation: xeroClaim("op-1"),
        })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).toHaveBeenCalledTimes(1);
      expect(mocks.txEnvironmentSafetyFindUnique).toHaveBeenCalled();
    });

    it("does not spend a second read when the outer answer was already a withhold", async () => {
      /*
        A confirmed copy is decided before the lock is taken, and re-asking could
        only confirm it: the override is one-directional, so the answer can never
        become MORE permissive. Asking anyway would spend a read inside an
        exclusive lock to change nothing.
      */
      declareEnvironmentRole("non-production");

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", {
          syncOperation: xeroClaim("op-1"),
        })
      ).resolves.toBe("inv-1");

      expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
      expect(mocks.txEnvironmentSafetyFindUnique).not.toHaveBeenCalled();
    });
  });

  /*
    #3035 review: TWO WITHHOLD REASONS MUST NEVER BOTH CLAIM THE SAME EVENT.

    The environment withhold used to be computed from the policy alone, outside
    the advisory-locked transaction, and written into the payload
    unconditionally — while the transaction checks the organiser's own "No emails"
    switch FIRST. So on a copy whose organiser has that switch on, the payload
    asserted `invoiceSendWithheldByBookingSwitch: true` AND
    `invoiceSendWithheldForEnvironment: true`, only one of which happened.

    Every existing case in the describe above sets `noEmails: false`, which is why
    this went unnoticed: the two conditions were never true together. The
    booking-invoice path already got this right by leaving its policy null once
    something else had withheld.
  */
  it("attributes ONE reason when a copy's organiser also has No emails on", async () => {
    declareEnvironmentRole("non-production");
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      })
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: true,
            member: { email: "organiser@example.test" },
          },
        },
      });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBe("inv-1");

    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    const completion = mocks.completeSync.mock.calls.at(-1)?.[1];
    // The club's own decision is what happened, and it is the only thing claimed.
    expect(completion.responsePayload.invoiceSendWithheldByBookingSwitch).toBe(true);
    expect(
      completion.responsePayload.invoiceSendWithheldForEnvironment
    ).toBe(false);
    // And the withheld-email audit row still attributes it to the organiser's
    // booking, because an administrator really did set that switch.
    expect(vi.mocked(prisma.emailLog.create)).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: "organiser-booking-1",
        status: "SKIPPED_NO_EMAILS",
      }),
      select: { id: true },
    });
  });

  it("resolves each child's item-code season from that child's own lodge", async () => {
    // Lodges may run different season windows, so an unscoped season read can
    // match another lodge's row — and Season.type picks the hut-fee item code,
    // and therefore the GL account.
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      })
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBe("inv-1");

    expect(prisma.season.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ lodgeId: "lodge-1" }),
      }),
    );
  });

  // #2258 semantics: the settlement invoice is ONE combined bill addressed to
  // and paid by the ORGANISER, so it is gated on the organiser's own booking and
  // on nothing else. A joiner's switch does not suppress it.
  it("does not let Xero email the settlement invoice when the ORGANISER'S booking has No emails on", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      })
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: true,
            member: { email: "organiser@example.test" },
          },
        },
      });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBe("inv-1");

    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    // The invoice itself is still raised and never voided — only the email is
    // withheld, and the withhold is attributed to the organiser's booking.
    expect(mocks.accountingApi.createInvoices).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueVoid).not.toHaveBeenCalled();
    expect(vi.mocked(prisma.emailLog.create)).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: "organiser-booking-1",
        templateName: "xero-group-settlement-invoice-email",
        status: "SKIPPED_NO_EMAILS",
        to: "organiser@example.test",
      }),
      select: { id: true },
    });
  });

  it("voids durably and suppresses email when cancellation commits after the post-create check", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.OPEN,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      })
      .mockResolvedValueOnce({
        groupBooking: {
          status: GroupBookingStatus.CANCELLED,
          organiserBookingId: "organiser-booking-1",
          organiserBooking: {
            noEmails: false,
            member: { email: "organiser@example.test" },
          },
        },
      });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", {
        syncOperation: xeroClaim("op-1"),
      })
    ).resolves.toBeNull();

    expect(mocks.settlementUpdate).toHaveBeenCalledWith({
      where: { id: "settle-1" },
      data: { xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-1" },
    });
    expect(mocks.accountingApi.updateInvoice).toHaveBeenCalledWith(
      "tenant-1",
      "inv-1",
      { invoices: [{ invoiceID: "inv-1", status: "VOIDED" }] },
      undefined,
      "group-settlement:settle-1:invoice-void-after-cancel:inv-1:v1"
    );
    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    expect(mocks.enqueueVoid).toHaveBeenCalledWith("settle-1", {
      store: mocks.tx,
    });
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op-1" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({
          cancelledAfterInvoiceCreation: true,
          invoiceSendSkipped: true,
        }),
      })
    );
  });
});

// #3642 (INV-PAY-105): only a settlement still BOUND to an Internet Banking
// invoice gets one, a released settlement never points at (or emails) an
// invoice that arrives after the release, and a replacement invoice is never
// answered with Xero's replay of the one it replaces.
describe("the bound-invoice rule in the create worker (#3642)", () => {
  function organiserFenceRead(overrides: Record<string, unknown> = {}) {
    return {
      groupBooking: {
        status: GroupBookingStatus.OPEN,
        organiserBookingId: "organiser-booking-1",
        organiserBooking: {
          noEmails: false,
          member: { email: "organiser@example.test" },
        },
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tx.$executeRaw.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation(async (callback) => callback(mocks.tx));
    mocks.settlementUpdate.mockResolvedValue({});
    mocks.persisted.current = {};
    mocks.opCorrelationKey.current = null;
    mocks.opResponse.current = null;
    mocks.createRowKeys.current = [];
    mocks.accountingApi.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-old", status: "AUTHORISED", amountPaid: 0 }] },
    });
    mocks.enqueueAbandonVoid.mockResolvedValue({ queueOperationId: "void-op-9" });
    vi.mocked(prisma.booking.findMany).mockResolvedValue([
      {
        id: "child-1",
        status: BookingStatus.CONFIRMED,
        lodgeId: "lodge-1",
        checkIn: new Date("2026-07-01"),
        checkOut: new Date("2026-07-02"),
        finalPriceCents: 4500,
        promoAdjustmentCents: 0,
        promoRedemption: null,
        guests: [],
      } as never,
    ]);
    mocks.accountingApi.createInvoices.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-1", invoiceNumber: "INV-1", total: 45 }] },
    });
    mocks.accountingApi.emailInvoice.mockResolvedValue({ body: { sent: true } });
    mocks.accountingApi.updateInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-old", status: "VOIDED" }] },
    });
  });

  it("raises nothing for a settlement the reaper released before the CREATE ran", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      ...settlement(GroupBookingStatus.OPEN),
      status: "FAILED",
    });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(expect.objectContaining({ id: "op-1" }), {
      status: "SUCCEEDED",
      responsePayload: { settlementNoLongerAwaitingInvoice: true },
    });
  });

  // #4710 (PR #4708): a Retry queued after a stalled run bound the invoice. The
  // queued run raises nothing, but closes its claimed row against the bound
  // invoice - left RUNNING it would be reset stale and loop.
  it("MUTATION (#4710): a claimed row for an already-bound invoice completes SUCCEEDED on that invoice, raising and emailing nothing", async () => {
    mocks.settlementFindUnique.mockResolvedValue(settlementWithInvoice(GroupBookingStatus.OPEN));

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBe("inv-existing");

    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    expect(mocks.upsertLink).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledTimes(1);
    expect(mocks.completeSync).toHaveBeenCalledWith(expect.objectContaining({ id: "op-1" }), expect.objectContaining({
      status: "SUCCEEDED",
      xeroObjectType: "INVOICE",
      xeroObjectId: "inv-existing",
      xeroObjectNumber: "INV-EXISTING",
    }));
  });

  it("an already-bound invoice with no claimed row writes no outcome", async () => {
    mocks.settlementFindUnique.mockResolvedValue(settlementWithInvoice(GroupBookingStatus.OPEN));
    await expect(createXeroInvoiceForGroupSettlement("settle-1")).resolves.toBe("inv-existing");
    expect(mocks.completeSync).not.toHaveBeenCalled();
  });

  it("abandons an invoice that arrives after the settlement was released: VOID queued, link inactive, never pointed at or emailed", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce({ status: "FAILED", groupBooking: { status: GroupBookingStatus.OPEN } });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.enqueueAbandonVoid).toHaveBeenCalledWith("settle-1", "inv-1", { store: mocks.tx });
    expect(mocks.upsertLink).toHaveBeenCalledWith(
      expect.objectContaining({ xeroObjectId: "inv-1", role: "GROUP_SETTLEMENT_INVOICE", active: false }),
      { store: mocks.tx }
    );
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op-1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({ abandonedAfterInvoiceCreation: true }),
      })
    );
    // #5718: "never emailed" survives the real payload redactor.
    const { sanitizeForJson } = (await vi.importActual("@/lib/xero-sync")) as typeof import("@/lib/xero-sync");
    expect(sanitizeForJson(mocks.completeSync.mock.calls.at(-1)?.[1].responsePayload)).toMatchObject({ invoiceSendSkipped: true });
  });

  it("does not email an invoice the settlement stopped pointing at before the email gate", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce(organiserFenceRead())
      // The reaper released the settlement between the two fences.
      .mockResolvedValueOnce(organiserFenceRead({ status: "FAILED" }));

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
    const completion = mocks.completeSync.mock.calls.at(-1)?.[1];
    // #5718: through the real payload redactor, which blanks any key that says "email".
    const { sanitizeForJson } = (await vi.importActual("@/lib/xero-sync")) as typeof import("@/lib/xero-sync");
    expect(sanitizeForJson(completion.responsePayload)).toMatchObject({ abandonedBeforeInvoiceSend: true, invoiceSendSkipped: true });
    // The link was written ACTIVE beside the pointer; whoever retired the
    // invoice deactivated it, so the completion writes none.
    expect(completion.extraLinks).toBeUndefined();
  });

  it("keys a replacement invoice by its attempt, so Xero cannot replay the abandoned one", async () => {
    mocks.opCorrelationKey.current = "group-settlement:settle-1:invoice:attempt-1:v1";
    mocks.createRowKeys.current = [
      "group-settlement:settle-1:invoice:v1",
      "group-settlement:settle-1:invoice:attempt-1:v1",
    ];
    mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

    await createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });

    expect(mocks.accountingApi.createInvoices).toHaveBeenCalledWith(
      "tenant-1",
      expect.anything(),
      undefined,
      undefined,
      "group-settlement:settle-1:invoice:attempt-1:v1"
    );
  });

  it("keeps the original key for a settlement's first invoice", async () => {
    mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

    await createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });

    expect(mocks.accountingApi.createInvoices).toHaveBeenCalledWith(
      "tenant-1",
      expect.anything(),
      undefined,
      undefined,
      "group-settlement:settle-1:invoice:v1"
    );
  });

  it("voids an abandoned invoice under its own invoice-specific key", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });

    await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", {
      syncOperation: xeroClaim("void-op-9"),
    });

    expect(mocks.accountingApi.updateInvoice).toHaveBeenCalledWith(
      "tenant-1",
      "inv-old",
      { invoices: [{ invoiceID: "inv-old", status: "VOIDED" }] },
      undefined,
      "group-settlement:settle-1:invoice-void-after-abandon:inv-old:v1"
    );
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "void-op-9" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({ abandonedBySettlement: true }),
      })
    );
  });

  it("raises nothing when a later attempt has superseded this row", async () => {
    mocks.opCorrelationKey.current = "group-settlement:settle-1:invoice:v1";
    mocks.createRowKeys.current = [
      "group-settlement:settle-1:invoice:v1",
      "group-settlement:settle-1:invoice:attempt-1:v1",
    ];
    mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(expect.objectContaining({ id: "op-1" }), {
      status: "SUCCEEDED",
      responsePayload: { supersededByLaterAttempt: true },
    });
  });

  it("refuses to raise an invoice whose committed children no longer total the settlement", async () => {
    // A joiner edited their booking after the settle: $50 now, not $45.
    vi.mocked(prisma.booking.findMany).mockResolvedValue([
      {
        id: "child-1",
        status: BookingStatus.CONFIRMED,
        lodgeId: "lodge-1",
        checkIn: new Date("2026-07-01"),
        checkOut: new Date("2026-07-02"),
        finalPriceCents: 5000,
        promoAdjustmentCents: 0,
        promoRedemption: null,
        guests: [],
      } as never,
    ]);
    mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).rejects.toThrow(/no invoice was raised/);
    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
  });

  it("builds the invoice from CONFIRMED children only, never ones already PAID", async () => {
    mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

    await createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });

    // The fence that names them and the lines that bill them.
    const reads = vi.mocked(prisma.booking.findMany).mock.calls;
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const [args] of reads) {
      expect(args).toMatchObject({ where: { status: BookingStatus.CONFIRMED } });
    }
  });

  describe("names the joiners it is about to bill on its own row, before it asks Xero (ALP-1144)", () => {
    const run = () => createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });
    const joiner = (id: string) => ({
      id, status: BookingStatus.CONFIRMED, lodgeId: "lodge-1", checkIn: new Date("2026-07-01"), checkOut: new Date("2026-07-02"),
      finalPriceCents: 4500, promoAdjustmentCents: 0, promoRedemption: null, guests: [],
    });

    it("keeps the rest of the request, so the row can still be queued again", async () => {
      mocks.opRequest.current = { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: "settle-1" };
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

      await run();

      expect(mocks.nameJoiners).toHaveBeenCalledExactlyOnceWith({
        where: { id: "op-1" },
        data: { requestPayload: { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: "settle-1", namedChildBookingIds: ["child-1"], namedByRunStartedAt: TEST_XERO_CLAIMED_AT.toISOString() } },
      });
      expect(mocks.nameJoiners.mock.invocationCallOrder[0]).toBeLessThan(mocks.accountingApi.createInvoices.mock.invocationCallOrder[0]);
    });

    it.each([
      ["a cancelled group", () => settlement(GroupBookingStatus.CANCELLED)],
      ["a settlement the clean-up released", () => ({ ...settlement(GroupBookingStatus.OPEN), status: "FAILED" })],
      ["a settlement whose invoice is already recorded", () => settlementWithInvoice(GroupBookingStatus.OPEN)],
    ])("names nobody for %s", async (_case, row) => {
      mocks.settlementFindUnique.mockResolvedValue(row());
      await run().catch(() => undefined);
      expect(mocks.nameJoiners).not.toHaveBeenCalled();
      expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    });

    it("a run whose row another run has since taken stores no request, asks Xero for nothing and records no outcome", async () => {
      mocks.storeRequest.mockResolvedValueOnce({ count: 0 });
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));
      await expect(createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })).resolves.toBeNull();
      expect(mocks.storeRequest).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "op-1", status: "RUNNING", startedAt: TEST_XERO_CLAIMED_AT } }));
      expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
      expect(mocks.completeSync).not.toHaveBeenCalled();
      expect(mocks.failSync).not.toHaveBeenCalled();
    });

    it.each([
      ["still holds its row: it stores the repaired request and asks again", 1, 1],
      ["has lost its row: it does neither", 0, 0],
    ])("a run whose contact is replaced after Xero refused it, and which %s", async (_case, count, asked) => {
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));
      const { retryXeroWriteWithContactRepair } = await import("@/lib/xero-contacts");
      vi.mocked(retryXeroWriteWithContactRepair).mockImplementationOnce(async ({ operationId, buildRequestPayload, persistUpdatedOperation, run }) => {
        mocks.storeRequest.mockResolvedValueOnce({ count });
        await persistUpdatedOperation!({ operationId: operationId!, requestPayload: buildRequestPayload("contact-2") });
        return run({ contactId: "contact-2" });
      });
      const ended = createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });
      if (asked) await expect(ended).resolves.toBe("inv-1");
      else await expect(ended).rejects.toThrow("no longer holds its invoice request");
      expect(mocks.accountingApi.createInvoices).toHaveBeenCalledTimes(asked);
      expect(mocks.storeRequest).toHaveBeenLastCalledWith({
        where: { id: "op-1", status: "RUNNING", startedAt: TEST_XERO_CLAIMED_AT },
        data: { requestPayload: expect.objectContaining({ invoices: [expect.objectContaining({ contact: { contactID: "contact-2" } })], childBookingIds: ["child-1"] }) },
      });
    });

    it("names nobody on a row a later attempt has replaced", async () => {
      mocks.opCorrelationKey.current = "group-settlement:settle-1:invoice:v1";
      mocks.createRowKeys.current = ["group-settlement:settle-1:invoice:v1", "group-settlement:settle-1:invoice:attempt-1:v1"];
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));
      await run();
      expect(mocks.nameJoiners).not.toHaveBeenCalled();
    });

    it("clears what an earlier run named, and raises nothing, when the joiners total the settlement only after its first look", async () => {
      mocks.opRequest.current = { settlementId: "settle-1", namedChildBookingIds: ["child-1"] };
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));
      mocks.bookingFindMany.mockResolvedValueOnce([joiner("child-2"), joiner("child-3")]).mockResolvedValue([joiner("child-2")]);

      await expect(run()).rejects.toThrow(/its joiners changed while its invoice was being started; no invoice was raised/);
      expect(mocks.nameJoiners).toHaveBeenCalledExactlyOnceWith({
        where: { id: "op-1" },
        data: { requestPayload: { settlementId: "settle-1", namedChildBookingIds: [], namedByRunStartedAt: TEST_XERO_CLAIMED_AT.toISOString() } },
      });
      expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    });

    it("raises nothing for a joiner confirmed since, though the total is the same", async () => {
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));
      mocks.bookingFindMany.mockResolvedValueOnce([joiner("child-1")]).mockResolvedValue([joiner("child-2")]);

      await expect(run()).rejects.toThrow(/its joiners changed while its invoice was being started; no invoice was raised/);
      expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    });
  });

  it("binds the invoice with its ACTIVE link written beside the pointer, under the lock", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce(organiserFenceRead())
      .mockResolvedValueOnce(organiserFenceRead());

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBe("inv-1");

    expect(mocks.settlementUpdate).toHaveBeenCalledWith({
      where: { id: "settle-1" },
      data: { xeroInvoiceId: "inv-1", xeroInvoiceNumber: "INV-1" },
    });
    expect(mocks.upsertLink).toHaveBeenCalledWith(
      expect.objectContaining({ xeroObjectId: "inv-1", role: "GROUP_SETTLEMENT_INVOICE" }),
      { store: mocks.tx }
    );
    const link = mocks.upsertLink.mock.calls.find(([l]) => l.xeroObjectId === "inv-1")![0];
    expect(link.active).not.toBe(false);
    expect(mocks.completeSync.mock.calls.at(-1)?.[1].extraLinks).toBeUndefined();
  });

  it("abandons an invoice that arrives after the settlement already points at another one", async () => {
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce(organiserFenceRead({ xeroInvoiceId: "inv-other" }));

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.enqueueAbandonVoid).toHaveBeenCalledWith("settle-1", "inv-1", { store: mocks.tx });
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.accountingApi.emailInvoice).not.toHaveBeenCalled();
  });

  it("abandons an invoice whose attempt was superseded while Xero was raising it", async () => {
    mocks.opCorrelationKey.current = "group-settlement:settle-1:invoice:v1";
    mocks.createRowKeys.current = ["group-settlement:settle-1:invoice:v1"];
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockImplementationOnce(async () => {
        // The organiser's group changed meanwhile: attempt 1 was queued.
        mocks.createRowKeys.current = [
          "group-settlement:settle-1:invoice:v1",
          "group-settlement:settle-1:invoice:attempt-1:v1",
        ];
        return organiserFenceRead();
      });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.enqueueAbandonVoid).toHaveBeenCalledWith("settle-1", "inv-1", { store: mocks.tx });
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
  });

  it("abandons, alerts and fails an invoice Xero raised at a total different from the settlement's", async () => {
    mocks.accountingApi.createInvoices.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-1", invoiceNumber: "INV-1", total: 45.01 }] },
    });
    mocks.settlementFindUnique
      .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
      .mockResolvedValueOnce(organiserFenceRead());

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.enqueueAbandonVoid).toHaveBeenCalledWith("settle-1", "inv-1", { store: mocks.tx });
    expect(mocks.settlementUpdate).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith(
      expect.objectContaining({ settlementId: "settle-1", invoiceId: "inv-1" }),
      expect.anything()
    );
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op-1" }),
      expect.objectContaining({
        status: "FAILED",
        responsePayload: expect.objectContaining({ invoiceTotalDiffersFromSettlement: true }),
      })
    );
  });

  it("completes quietly when the abandoned invoice is already void in Xero", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });
    mocks.accountingApi.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-old", status: "VOIDED" }] },
    });

    await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", {
      syncOperation: xeroClaim("void-op-9"),
    });

    expect(mocks.accountingApi.updateInvoice).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "void-op-9" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({ invoiceAlreadyVoid: true }),
      })
    );
  });

  it("alerts once instead of voiding an abandoned invoice that has been part-paid", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });
    mocks.accountingApi.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-old", status: "AUTHORISED", amountPaid: 500 }] },
    });

    await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", {
      syncOperation: xeroClaim("void-op-9"),
    });

    expect(mocks.accountingApi.updateInvoice).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(mocks.alert.mock.calls[0][0]).toMatchObject({
      settlementId: "settle-1",
      invoiceId: "inv-old",
      errorMessage: expect.stringMatching(/\$500\.00 paid/),
    });
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "void-op-9" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({ invoiceNotVoidedCarriesMoney: true }),
      })
    );
  });

  it("alerts instead of voiding a cancelled group's invoice that carries a credit", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      id: "settle-1",
      xeroInvoiceId: "inv-old",
      xeroInvoiceNumber: "INV-OLD",
      groupBooking: { status: GroupBookingStatus.CANCELLED },
    });
    mocks.accountingApi.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-old", status: "AUTHORISED", amountCredited: 20 }] },
    });

    await voidXeroInvoiceForCancelledGroupSettlement("settle-1", {
      syncOperation: xeroClaim("void-op-1"),
    });

    expect(mocks.accountingApi.updateInvoice).not.toHaveBeenCalled();
    expect(mocks.alert.mock.calls[0][0].errorMessage).toMatch(/cancelled/);
    expect(mocks.alert.mock.calls[0][0].errorMessage).toMatch(/Refund or credit the organiser in Xero/);
  });

  it("#4042: a cancelled, settled Internet Banking group's paid invoice sends the treasurer to the hand-back task, names no figure, whatever the task holds yet", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      id: "settle-1",
      xeroInvoiceId: "inv-old",
      xeroInvoiceNumber: "INV-OLD",
      stripePaymentIntentId: null,
      status: "SUCCEEDED",
      groupBooking: { status: GroupBookingStatus.CANCELLED },
    });
    mocks.accountingApi.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-old", status: "PAID", amountPaid: 90 }] },
    });
    const messages: string[] = [];
    // The task absent, partial (one joiner's share) and complete: the wording never depends on it.
    for (const amountCents of [null, 2250, 4500]) {
      handBackAggregate.mockResolvedValue({ _sum: { amountCents } });
      mocks.alert.mockClear();
      await voidXeroInvoiceForCancelledGroupSettlement("settle-1", { syncOperation: xeroClaim("void-op-1") });
      messages.push(mocks.alert.mock.calls[0][0].errorMessage as string);
    }

    expect(new Set(messages).size).toBe(1);
    const [message] = messages;
    expect(message).toMatch(/tracked by the hand-back task on the payments board's Money to settle queue, which shows the total and grows as each joiner's cancellation completes: pay the organiser what the task shows/);
    expect(message).toMatch(/raise a credit note on this invoice for the amount you repaid and record the refund against that credit note/);
    // A cancel from before #4042 raised no task: the treasurer is sent to the bookings, never told nothing is owed.
    expect(message).toMatch(/if no hand-back task appears, check the joiners' cancelled bookings for refunds recorded to the organiser/);
    expect(message).not.toMatch(/repays the organiser nothing/);
    expect(message).not.toMatch(/Refund or credit the organiser in Xero/);
    // No figure but the invoice's own paid amount.
    expect(message.match(/\$[\d,.]+/g)).toEqual(["$90.00"]);
    expect(handBackAggregate).not.toHaveBeenCalled();
  });

  it("#4042: a card group, or an Internet Banking group never settled, keeps the old wording", async () => {
    mocks.accountingApi.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "inv-old", status: "AUTHORISED", amountPaid: 40 }] },
    });
    for (const settlement of [{ stripePaymentIntentId: "pi_1", status: "SUCCEEDED" }, { stripePaymentIntentId: null, status: "PENDING" }]) {
      mocks.settlementFindUnique.mockResolvedValue({
        id: "settle-1",
        xeroInvoiceId: "inv-old",
        xeroInvoiceNumber: "INV-OLD",
        ...settlement,
        groupBooking: { status: GroupBookingStatus.CANCELLED },
      });
      mocks.alert.mockClear();
      await voidXeroInvoiceForCancelledGroupSettlement("settle-1", { syncOperation: xeroClaim("void-op-1") });
      expect(mocks.alert.mock.calls[0][0].errorMessage).toMatch(/Refund or credit the organiser in Xero\.$/);
    }
  });

  it("releases the binding, alerts once and says so when a joiner's stored prices cannot make the invoice (#3642 D2)", async () => {
    const { buildInvoiceLineItems } = await import("@/lib/xero-booking-invoice-lines");
    // The child's final price is $45, but its night prices add up to $40.
    vi.mocked(buildInvoiceLineItems).mockReturnValueOnce([
      { description: "One lodge stay", unitAmount: 40, quantity: 1 },
    ]);
    mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBeNull();

    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    expect(mocks.tx.groupBookingSettlement.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "settle-1",
        status: "PENDING",
        xeroInvoiceId: null,
        amountCents: 4500,
      }),
      data: { status: "FAILED" },
    });
    expect(mocks.alert).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "lines_disagree_with_prices",
        settlementId: "settle-1",
        invoiceId: null,
      }),
      expect.anything()
    );
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op-1" }),
      expect.objectContaining({
        status: "FAILED",
        responsePayload: expect.objectContaining({ invoiceLinesDisagreeWithPrices: true }),
      })
    );
  });

  it("returns an invoice already raised without re-writing its link outside the lock (#3642 D7)", async () => {
    mocks.settlementFindUnique.mockResolvedValue({
      ...settlement(GroupBookingStatus.OPEN),
      xeroInvoiceId: "inv-raised",
      xeroInvoiceNumber: "INV-RAISED",
    });

    await expect(
      createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
    ).resolves.toBe("inv-raised");

    expect(mocks.upsertLink).not.toHaveBeenCalled();
    expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
  });

  it("never voids, and alerts, an abandoned invoice the connected Xero organisation does not have (#3642 D3)", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });
    mocks.accountingApi.getInvoice.mockRejectedValue(
      Object.assign(new Error("Not Found"), { response: { statusCode: 404 } })
    );

    await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", {
      syncOperation: xeroClaim("void-op-9"),
    });

    expect(mocks.accountingApi.updateInvoice).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "invoice_not_found", invoiceId: "inv-old" }),
      expect.anything()
    );
    expect(mocks.completeSync).toHaveBeenCalledWith(
      expect.objectContaining({ id: "void-op-9" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: { invoiceNotFoundInXero: true },
      })
    );
  });

  it("leaves a transient Xero failure to the retry machinery rather than calling it not found", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });
    mocks.accountingApi.getInvoice.mockRejectedValue(
      Object.assign(new Error("Service Unavailable"), { response: { statusCode: 503 } })
    );

    await expect(
      voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", {
        syncOperation: xeroClaim("void-op-9"),
      })
    ).rejects.toThrow("Service Unavailable");
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("never voids the invoice a settlement still points at", async () => {
    mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: "inv-old" });

    await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", {
      syncOperation: xeroClaim("void-op-9"),
    });

    expect(mocks.accountingApi.updateInvoice).not.toHaveBeenCalled();
    expect(mocks.completeSync).toHaveBeenCalledWith(expect.objectContaining({ id: "void-op-9" }), {
      status: "SUCCEEDED",
      responsePayload: { skippedInvoiceStillLinkedToSettlement: true },
    });
  });

  // #4525 (ALP-437): the export manifest records only an invoice the settlement
  // kept, never changes what is sent, and is released only once Xero holds the
  // invoice void or holds no such invoice.
  describe("the combined invoice's export manifest (#4525)", () => {
    const target = (providerInvoiceId: string) =>
      ({ settlementId: "settle-1", organiserBookingId: "organiser-booking-1", providerInvoiceId });
    // The transient-failure case above leaves Xero suppressed for this process.
    beforeEach(() => resetXeroRateLimitStateForTests());

    it("records a kept invoice once, from the very lines it sent, after the bind and before the email", async () => {
      mocks.settlementFindUnique.mockResolvedValue(settlement(GroupBookingStatus.OPEN));

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBe("inv-1");

      expect(mocks.recordManifest).toHaveBeenCalledTimes(1);
      const [source, recorded] = mocks.recordManifest.mock.calls[0];
      expect(recorded).toEqual(target("inv-1"));
      expect(source).toMatchObject({ kind: "BUILT", attempt: 0 });
      const sent = mocks.accountingApi.createInvoices.mock.calls[0][1].invoices[0].lineItems;
      expect(source.lines.lineItems).toBe(sent);
      expect(source.lines.byChild.map((child: { bookingId: string }) => child.bookingId)).toEqual(["child-1"]);
      expect(mocks.settlementUpdate.mock.invocationCallOrder[0]).toBeLessThan(mocks.recordManifest.mock.invocationCallOrder[0]);
      expect(mocks.recordManifest.mock.invocationCallOrder[0]).toBeLessThan(mocks.accountingApi.emailInvoice.mock.invocationCallOrder[0]);
      expect(mocks.completeSync).toHaveBeenCalledWith(expect.objectContaining({ id: "op-1" }), expect.objectContaining({ status: "SUCCEEDED" }));
    });

    it("records nothing for an invoice the settlement abandoned on arrival", async () => {
      mocks.settlementFindUnique
        .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
        .mockResolvedValueOnce({ status: "FAILED", groupBooking: { status: GroupBookingStatus.OPEN } });

      await createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") });

      expect(mocks.recordManifest).not.toHaveBeenCalled();
      expect(mocks.releaseManifest).not.toHaveBeenCalled();
    });

    /**
     * #4525: released before the VOID's row completes and once more after, and
     * the completion says the invoice ended, so a manifest recorded beside the
     * void is ended by one side or the other.
     */
    const expectReleasedAroundCompletion = (invoiceId: string, reason: "VOIDED" | "NOT_FOUND") => {
      expect(mocks.releaseManifest.mock.calls).toEqual([
        [{ settlementId: "settle-1", invoiceId, reason }],
        [{ settlementId: "settle-1", invoiceId, reason }],
      ]);
      expect(mocks.completeSync).toHaveBeenCalledTimes(1);
      const [first, last] = mocks.releaseManifest.mock.invocationCallOrder;
      const completed = mocks.completeSync.mock.invocationCallOrder[0];
      expect(first).toBeLessThan(completed);
      expect(completed).toBeLessThan(last);
      expect(groupSettlementInvoiceVoidEnded(mocks.completeSync.mock.calls[0][1].responsePayload)).toBe(reason);
    };

    it("records nothing, and releases, when the group was cancelled while Xero raised the invoice", async () => {
      mocks.settlementFindUnique
        .mockResolvedValueOnce(settlement(GroupBookingStatus.OPEN))
        .mockResolvedValueOnce({ ...settlement(GroupBookingStatus.CANCELLED) });

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBeNull();

      expect(mocks.recordManifest).not.toHaveBeenCalled();
      expectReleasedAroundCompletion("inv-1", "VOIDED");
    });

    it("records nothing when the committed children no longer total the settlement", async () => {
      mocks.settlementFindUnique.mockResolvedValue({ ...settlement(GroupBookingStatus.OPEN), amountCents: 9000 });

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).rejects.toThrow(/no invoice was raised/);
      expect(mocks.recordManifest).not.toHaveBeenCalled();
    });

    it("replays the record from the stored request on an already-bound return, sending nothing", async () => {
      mocks.settlementFindUnique.mockResolvedValue(settlementWithInvoice(GroupBookingStatus.OPEN));

      await expect(
        createXeroInvoiceForGroupSettlement("settle-1", { syncOperation: xeroClaim("op-1") })
      ).resolves.toBe("inv-existing");

      expect(mocks.recordManifest).toHaveBeenCalledWith({ kind: "REPLAY", operationId: "op-1" }, target("inv-existing"));
      expect(mocks.accountingApi.createInvoices).not.toHaveBeenCalled();
    });

    it("releases an abandoned invoice's coverage once it is voided, and once it is found void", async () => {
      mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });
      await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", { syncOperation: xeroClaim("void-op-9") });
      expect(mocks.accountingApi.updateInvoice).toHaveBeenCalledTimes(1);
      expectReleasedAroundCompletion("inv-old", "VOIDED");

      mocks.releaseManifest.mockClear();
      mocks.completeSync.mockClear();
      mocks.accountingApi.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "inv-old", status: "VOIDED" }] } });
      await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", { syncOperation: xeroClaim("void-op-9") });
      expectReleasedAroundCompletion("inv-old", "VOIDED");
    });

    it("releases the coverage of an invoice Xero does not have", async () => {
      mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });
      mocks.accountingApi.getInvoice.mockRejectedValue(Object.assign(new Error("Not Found"), { response: { statusCode: 404 } }));

      await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", { syncOperation: xeroClaim("void-op-9") });

      expectReleasedAroundCompletion("inv-old", "NOT_FOUND");
    });

    it("keeps the coverage of an invoice carrying money, which is never voided", async () => {
      mocks.settlementFindUnique.mockResolvedValue({ id: "settle-1", xeroInvoiceId: null });
      mocks.accountingApi.getInvoice.mockResolvedValue({
        body: { invoices: [{ invoiceID: "inv-old", status: "AUTHORISED", amountPaid: 500 }] },
      });

      await voidXeroInvoiceForAbandonedGroupSettlement("settle-1", "inv-old", { syncOperation: xeroClaim("void-op-9") });

      expect(mocks.releaseManifest).not.toHaveBeenCalled();
      expect(groupSettlementInvoiceVoidEnded(mocks.completeSync.mock.calls[0][1].responsePayload)).toBeNull();
    });
  });
});
