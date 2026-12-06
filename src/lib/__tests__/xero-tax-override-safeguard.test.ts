import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    xeroTaxOverrideMismatch: { create: vi.fn(), updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    tx,
    prisma: {
      xeroTaxOverrideMismatch: { findFirst: vi.fn(), findMany: vi.fn() },
      xeroSyncOperation: { findMany: vi.fn() },
      $transaction: vi.fn(async (run: (client: typeof tx) => unknown) => run(tx)),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/logger", () => ({ default: mocks.logger }));

import { lineTaxMismatches } from "@/lib/xero-line-tax-mismatches";
import { markXeroErrorAfterUnansweredTry } from "@/lib/xero-json";
import { sanitizeForJson } from "@/lib/xero-sync";
import {
  clearXeroTaxOverridePause,
  listOpenXeroTaxOverrideMismatches,
  readEarlierXeroAttempts,
  readXeroTaxOverridePause,
  recordXeroTaxOverrideMismatch,
} from "@/lib/xero-tax-override-safeguard";

/** #5208: the live safeguard on the journal's GST (owner decisions 18 and 20 Nov 2026). */

const line = (unitAmount: number, taxAmount?: number) => ({ description: "stay", quantity: 1, unitAmount, ...(taxAmount === undefined ? {} : { taxAmount }) });

describe("lineTaxMismatches", () => {
  it("pairs lines by position and compares only lines sent with a tax amount, in cents", () => {
    expect(lineTaxMismatches([line(80, 10.44), line(80), line(40, 5.22)], [line(80, 10.43), line(80, 10.43), line(40, 5.22)]))
      .toEqual([{ index: 0, sentCents: 1044, xeroCents: 1043 }]);
  });

  it("reads a float-noisy amount as the cents it means", () => {
    expect(lineTaxMismatches([line(80, 0.1 + 0.2)], [line(80, 0.3)])).toEqual([]);
  });

  it("counts a line Xero returned without tax, or did not return, as a mismatch", () => {
    expect(lineTaxMismatches([line(80, 10.44), line(80, 1)], [line(80)])).toEqual([
      { index: 0, sentCents: 1044, xeroCents: null },
      { index: 1, sentCents: 100, xeroCents: null },
    ]);
  });
});

describe("the pause", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is on while any mismatch is uncleared, and read outside a transaction", async () => {
    mocks.prisma.xeroTaxOverrideMismatch.findFirst.mockResolvedValueOnce(null);
    await expect(readXeroTaxOverridePause()).resolves.toBe("ON");
    mocks.prisma.xeroTaxOverrideMismatch.findFirst.mockResolvedValueOnce({ id: "m1" });
    await expect(readXeroTaxOverridePause()).resolves.toBe("PAUSED");
    expect(mocks.prisma.xeroTaxOverrideMismatch.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { clearedAt: null } }));
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("lists each flagged invoice's stored lines, dropping any entry that is not a line mismatch", async () => {
    const row = { id: "m1", createdAt: new Date("2026-07-01T00:00:00.000Z"), bookingId: "b1", documentRole: null, providerInvoiceId: "inv-1", invoiceNumber: "INV-1", documentKind: "CREATE" };
    mocks.prisma.xeroTaxOverrideMismatch.findMany.mockResolvedValueOnce([
      { ...row, lines: [{ index: 0, sentCents: 1044, xeroCents: 1043 }, { index: 1, sentCents: 10.5, xeroCents: 1 }, "junk", { index: 2, sentCents: 522, xeroCents: null }] },
      { ...row, id: "m2", lines: { index: 0 } },
    ]);
    await expect(listOpenXeroTaxOverrideMismatches()).resolves.toEqual([
      { ...row, lines: [{ index: 0, sentCents: 1044, xeroCents: 1043 }, { index: 2, sentCents: 522, xeroCents: null }] },
      { ...row, id: "m2", lines: [] },
    ]);
  });

  it("names each flagged document's kind, reading an old row's missing role as the primary invoice (#5473)", async () => {
    const row = { id: "m1", createdAt: new Date("2026-07-01T00:00:00.000Z"), bookingId: "b1", providerInvoiceId: "cn-1", invoiceNumber: "CN-1", documentKind: "CREATE", lines: [] };
    mocks.prisma.xeroTaxOverrideMismatch.findMany.mockResolvedValueOnce([
      { ...row, documentRole: "MODIFICATION_CREDIT_NOTE" }, { ...row, id: "m2", documentRole: null }, { ...row, id: "m3", documentRole: "REFUND_NOTE" },
    ]);
    const roles = (await listOpenXeroTaxOverrideMismatches()).map((view) => view.documentRole);
    expect(roles).toEqual(["MODIFICATION_CREDIT_NOTE", null, null]);
  });

  it("says invoices and credit notes in the one sentence every surface shows", async () => {
    const { xeroTaxOverridePauseProblem } = await import("@/lib/xero-tax-override-safeguard");
    expect(xeroTaxOverridePauseProblem(0)).toBeNull();
    expect(xeroTaxOverridePauseProblem(2)).toMatch(/^Xero changed the GST on 2 invoices and credit notes .* new invoices and credit notes go to Xero/);
  });
});

/**
 * What `failXeroSyncOperation` leaves in `responsePayload` (`sanitizeForJson` of the error): xero-node's rejection of a
 * non-2xx reply is JSON text, and a thrown Error keeps its name, message and own fields.
 */
const storedFailure = (error: unknown) => sanitizeForJson(error);
/**
 * What a queued operation holds instead: the outbox fails the row again with what the sender rethrew, and wraps a
 * thrown string in an Error first (`processQueuedXeroOutboxOperations`), so xero-node's text ends up in `message`.
 */
const queuedFailure = (error: unknown) => storedFailure(error instanceof Error ? error : new Error(String(error)));
const xeroRejection = (statusCode: number, body: unknown = {}) => JSON.stringify({ response: { statusCode, headers: {}, body }, body });
const ZERO_ID = "00000000-0000-0000-0000-000000000000";

describe("readEarlierXeroAttempts (#5473)", () => {
  beforeEach(() => vi.clearAllMocks());
  const attempt = (responsePayload: unknown, xeroObjectId: string | null = null) => ({ requestPayload: { invoices: [{ lineItems: [line(40)] }] }, responsePayload, xeroObjectId });
  const outcomes = async (...operations: unknown[]) => {
    mocks.prisma.xeroSyncOperation.findMany.mockResolvedValueOnce(operations);
    return (await readEarlierXeroAttempts("key-1")).map(({ outcome }) => outcome);
  };

  it("reads each earlier request's invoice or credit-note lines under the key, newest first, with how the attempt ended", async () => {
    mocks.prisma.xeroSyncOperation.findMany.mockResolvedValueOnce([
      { requestPayload: { creditNotes: [{ lineItems: [line(90, 11.73)] }] }, responsePayload: { creditNote: { creditNotes: [{ creditNoteID: "cn-1" }] } }, xeroObjectId: null },
      attempt(null, "inv-1"),
      { requestPayload: { queueType: "MODIFICATION_CREDIT_NOTE" }, responsePayload: null, xeroObjectId: "cn-2" },
    ]);
    await expect(readEarlierXeroAttempts("key-1")).resolves.toEqual([{ lines: [line(90, 11.73)], outcome: "RAISED" }, { lines: [line(40)], outcome: "RAISED" }]);
    expect(mocks.prisma.xeroSyncOperation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { idempotencyKey: "key-1" }, orderBy: { createdAt: "desc" } }));
  });

  it("reads an attempt as REFUSED only when its stored response proves Xero refused it (#5473 review)", async () => {
    const validation = { ErrorNumber: 10, Type: "ValidationException", Elements: [{ InvoiceID: ZERO_ID, ValidationErrors: [{ Message: "Account code is not valid" }] }] };
    await expect(outcomes(
      attempt(storedFailure(xeroRejection(400, validation))),
      attempt(storedFailure(xeroRejection(429))),
      attempt(storedFailure(xeroRejection(403))),
      // The daily limit: minted from Xero's 429, or before any request left.
      attempt(storedFailure(Object.assign(new Error("Xero daily API limit reached."), { name: "XeroDailyLimitError", retryAfterSec: 60, preHttp: false }))),
    )).resolves.toEqual(["REFUSED", "REFUSED", "REFUSED", "REFUSED"]);
  });

  it("reads a lost reply, a timeout, a 5xx, an attempt in flight or any other error as UNKNOWN", async () => {
    await expect(outcomes(
      attempt(null),
      attempt(storedFailure(Object.assign(new Error("socket ETIMEDOUT"), { code: "ETIMEDOUT" }))),
      attempt(storedFailure(xeroRejection(500))),
      attempt(storedFailure(xeroRejection(503))),
      attempt(storedFailure(xeroRejection(408))),
      attempt(storedFailure(new Error("Failed to create supplementary Xero invoice"))),
      // A status with no xero-node rejection around it is not Xero's reply to the create.
      attempt({ statusCode: 400 }),
    )).resolves.toEqual(["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"]);
  });

  it("reads a refusal that followed an unanswered try in the same call as UNKNOWN: that try may have raised the document (#5473 review)", async () => {
    const dailyLimit = () => Object.assign(new Error("Xero daily API limit reached."), { name: "XeroDailyLimitError", retryAfterSec: 60, preHttp: false });
    await expect(outcomes(
      attempt(storedFailure(markXeroErrorAfterUnansweredTry(xeroRejection(429)))),
      attempt(storedFailure(markXeroErrorAfterUnansweredTry(xeroRejection(400)))),
      attempt(storedFailure(markXeroErrorAfterUnansweredTry({ response: { statusCode: 429 } }))),
      attempt(storedFailure(markXeroErrorAfterUnansweredTry(Object.freeze({ response: { statusCode: 429 } })))),
      attempt(storedFailure(markXeroErrorAfterUnansweredTry(dailyLimit()))),
      // The same replies without the mark still prove the refusal.
      attempt(storedFailure(xeroRejection(429))),
      attempt(storedFailure({ response: { statusCode: 429 } })),
      attempt(storedFailure(dailyLimit())),
    )).resolves.toEqual(["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "REFUSED", "REFUSED", "REFUSED"]);
    // Text that is not a JSON object holds no status and is left alone.
    expect(markXeroErrorAfterUnansweredTry("socket hang up")).toBe("socket hang up");
  });

  it("reads a response naming a real document as RAISED whatever its status, and an all-zero id as naming nothing", async () => {
    await expect(outcomes(
      attempt(storedFailure(xeroRejection(400, { Elements: [{ InvoiceID: "9f0c1d7e-0000-4000-8000-000000000001" }] }))),
      attempt({ creditNote: { creditNotes: [{ creditNoteID: "cn-1" }] }, allocationError: xeroRejection(400) }),
      attempt({ invoices: [{ invoiceID: ZERO_ID }] }),
    )).resolves.toEqual(["RAISED", "RAISED", "UNKNOWN"]);
  });

  it("reads a queued operation's failure the same way: the outbox stores xero-node's text inside an Error (#5473 review)", async () => {
    await expect(outcomes(
      attempt(queuedFailure(xeroRejection(400, { Type: "ValidationException", Elements: [{ InvoiceID: ZERO_ID }] }))),
      attempt(queuedFailure(xeroRejection(429))),
      attempt(queuedFailure(xeroRejection(503))),
      attempt(queuedFailure(markXeroErrorAfterUnansweredTry(xeroRejection(429)))),
      attempt(queuedFailure(markXeroErrorAfterUnansweredTry({ response: { statusCode: 429 } }))),
      attempt(queuedFailure(markXeroErrorAfterUnansweredTry(new Error(xeroRejection(429))))),
      attempt(queuedFailure(xeroRejection(400, { Elements: [{ InvoiceID: "9f0c1d7e-0000-4000-8000-000000000001" }] }))),
      attempt(queuedFailure("{ not json")),
    )).resolves.toEqual(["REFUSED", "REFUSED", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "RAISED", "UNKNOWN"]);
  });

  it("answers a read failure with one attempt of unknown outcome and no lines", async () => {
    mocks.prisma.xeroSyncOperation.findMany.mockRejectedValueOnce(new Error("database down"));
    await expect(readEarlierXeroAttempts("key-1")).resolves.toEqual([{ lines: [], outcome: "UNKNOWN" }]);
  });
});

describe("recordXeroTaxOverrideMismatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tx.xeroTaxOverrideMismatch.create.mockResolvedValue({ id: "m1" });
  });
  const record = (sent: ReturnType<typeof line>[], returned: ReturnType<typeof line>[]) => recordXeroTaxOverrideMismatch({
    xeroSyncOperationId: "op_1", bookingId: "b1", documentRole: "PRIMARY_BOOKING_INVOICE", providerInvoiceId: "inv_1", invoiceNumber: "INV-1", documentKind: "CREATE", sent, returned,
  });

  it("records the lines Xero changed and its audit row, in one transaction", async () => {
    await record([line(80, 10.44)], [line(80, 10.43)]);
    expect(mocks.tx.xeroTaxOverrideMismatch.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      xeroSyncOperationId: "op_1", documentRole: "PRIMARY_BOOKING_INVOICE", documentKind: "CREATE", lines: [{ index: 0, sentCents: 1044, xeroCents: 1043 }] }) }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "XERO_TAX_OVERRIDES_PAUSED", category: "xero" }) });
  });

  it("names an edit credit note's kind on its row and its audit summary (#5473)", async () => {
    await recordXeroTaxOverrideMismatch({ xeroSyncOperationId: "op_2", bookingId: "b1", documentRole: "MODIFICATION_CREDIT_NOTE", providerInvoiceId: "cn_1",
      invoiceNumber: "CN-7", documentKind: "CREATE", sent: [line(90, 11.73)], returned: [line(90, 11.74)] });
    expect(mocks.tx.xeroTaxOverrideMismatch.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ documentRole: "MODIFICATION_CREDIT_NOTE", providerInvoiceId: "cn_1" }) }));
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ summary: "Xero changed the GST on edit credit note CN-7; GST overrides are paused" }) });
  });

  it("records nothing when Xero kept every amount, or when its reply bills other lines", async () => {
    await record([line(80, 10.44)], [line(80, 10.44)]);
    await record([line(80, 10.44)], [line(79, 10.3)]);
    await record([line(80, 10.44)], []);
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
  });

  describe("a supplementary invoice or an edit's credit note after an earlier attempt under its key (#5473 review, `INV-INT-041`)", () => {
    const input = { xeroSyncOperationId: "op_1", bookingId: "b1", documentRole: "SUPPLEMENTARY_BOOKING_INVOICE" as const, providerInvoiceId: "inv_1", invoiceNumber: null, documentKind: "CREATE" as const,
      sent: [line(40, 5.21)], returned: [line(40, 5.22)] };
    const untaxed = { requestPayload: { invoices: [{ lineItems: [line(40)] }] }, xeroObjectId: null };
    /** The safeguard's own reader over the operations as stored, then the comparison: the sender's sequence. */
    const recordAfter = async (operations: unknown[], overrides: Partial<typeof input> = {}) => {
      vi.clearAllMocks();
      mocks.prisma.xeroSyncOperation.findMany.mockResolvedValueOnce(operations);
      await recordXeroTaxOverrideMismatch({ ...input, ...overrides, earlierAttempts: await readEarlierXeroAttempts("key-1") });
      return mocks.tx.xeroTaxOverrideMismatch.create.mock.calls.length;
    };

    it("does not pause after a lost reply: the paused attempt may have raised the document Xero answers with", async () => {
      await expect(recordAfter([{ ...untaxed, responsePayload: storedFailure(Object.assign(new Error("socket ETIMEDOUT"), { code: "ETIMEDOUT" })) }])).resolves.toBe(0);
      await expect(recordAfter([{ ...untaxed, responsePayload: storedFailure(xeroRejection(503)) }])).resolves.toBe(0);
      await expect(recordAfter([{ ...untaxed, responsePayload: null }])).resolves.toBe(0);
    });

    it("pauses when the paused attempt was refused, by a validation error or a 429, and Xero changes the tax on the resend", async () => {
      await expect(recordAfter([{ ...untaxed, responsePayload: storedFailure(xeroRejection(429)) }])).resolves.toBe(1);
      await expect(recordAfter([{ ...untaxed, responsePayload: storedFailure(xeroRejection(400, { Type: "ValidationException", Elements: [{ InvoiceID: ZERO_ID }] })) }])).resolves.toBe(1);
      // The same refusal as a queued operation stores it.
      await expect(recordAfter([{ ...untaxed, responsePayload: queuedFailure(xeroRejection(429)) }])).resolves.toBe(1);
    });

    it("does not pause when two attempts under one key overlap: the other is still in flight, its request stored and no response yet", async () => {
      await expect(recordAfter([{ ...untaxed, responsePayload: null, xeroObjectId: null }])).resolves.toBe(0);
      // And the other way round: the untaxed attempt's own reply is never compared, whatever the taxed one stored.
      await expect(recordAfter([{ requestPayload: { invoices: [{ lineItems: [line(40, 5.21)] }] }, responsePayload: null, xeroObjectId: null }], { sent: [line(40)] })).resolves.toBe(0);
    });

    it("compares when the earlier attempt sent the same tax, or billed another total (a restated amount)", async () => {
      await expect(recordAfter([{ requestPayload: { invoices: [{ lineItems: [line(40, 5.21)] }] }, responsePayload: null, xeroObjectId: null }])).resolves.toBe(1);
      await expect(recordAfter([{ requestPayload: { invoices: [{ lineItems: [line(30)] }] }, responsePayload: null, xeroObjectId: "inv_0" }])).resolves.toBe(1);
    });

    it("compares when the earlier attempt sent tax the reply does not hold: Xero changed one attempt's tax or the other's (#5473 review)", async () => {
      const taxedAt = (taxAmount: number) => ({ requestPayload: { invoices: [{ lineItems: [line(40, taxAmount)] }] }, responsePayload: null, xeroObjectId: null });
      // 5.20 with its reply lost, then 5.21 sent and 5.22 returned: the manifest holds this to the lines sent, so the safeguard pauses.
      await expect(recordAfter([taxedAt(5.2)])).resolves.toBe(1);
      // The reply holds the earlier attempt's 5.22: its document, nothing changed.
      await expect(recordAfter([taxedAt(5.22)])).resolves.toBe(0);
      // An earlier attempt billing the total over other lines is not the document a reply billing the lines sent holds.
      await expect(recordAfter([{ requestPayload: { invoices: [{ lineItems: [line(15), line(25)] }] }, responsePayload: null, xeroObjectId: null }])).resolves.toBe(1);
    });

    it("compares after a read failure: no stored lines bill this total", async () => {
      vi.clearAllMocks();
      mocks.prisma.xeroSyncOperation.findMany.mockRejectedValueOnce(new Error("database down"));
      await recordXeroTaxOverrideMismatch({ ...input, earlierAttempts: await readEarlierXeroAttempts("key-1") });
      expect(mocks.tx.xeroTaxOverrideMismatch.create).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps the primary invoice's rule: any earlier attempt that stored other line tax, however it ended, and none after a read failure (#5208)", async () => {
    const primary = (earlierAttempts: Parameters<typeof recordXeroTaxOverrideMismatch>[0]["earlierAttempts"]) => recordXeroTaxOverrideMismatch({
      xeroSyncOperationId: "op_1", bookingId: "b1", documentRole: "PRIMARY_BOOKING_INVOICE", providerInvoiceId: "inv_1", invoiceNumber: null, documentKind: "CREATE",
      sent: [line(80, 10.44)], returned: [line(80, 10.43)], earlierAttempts });
    await primary([{ lines: [line(80)], outcome: "REFUSED" }]);
    await primary([{ lines: [line(60)], outcome: "UNKNOWN" }]);
    mocks.prisma.xeroSyncOperation.findMany.mockRejectedValueOnce(new Error("database down"));
    await primary(await readEarlierXeroAttempts("key-1"));
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
    // An earlier attempt that sent the same tax is this request's twin: its reply is compared.
    await primary([{ lines: [line(80, 10.44)], outcome: "UNKNOWN" }]);
    expect(mocks.tx.xeroTaxOverrideMismatch.create).toHaveBeenCalledTimes(1);
  });

  it("treats a second record for the same operation as already done, and never throws", async () => {
    mocks.tx.xeroTaxOverrideMismatch.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }));
    await expect(record([line(80, 10.44)], [line(80, 10.43)])).resolves.toBeUndefined();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
    expect(mocks.logger.info).toHaveBeenCalled();

    mocks.tx.xeroTaxOverrideMismatch.create.mockRejectedValueOnce(new Error("database down"));
    await expect(record([line(80, 10.44)], [line(80, 10.43)])).resolves.toBeUndefined();
    expect(mocks.logger.error).toHaveBeenCalledWith(expect.objectContaining({ xeroSyncOperationId: "op_1" }), expect.stringContaining("Could not record"));

    // Nor on stored lines of a shape the comparison cannot read: the operation's outcome is not this check's to change.
    mocks.logger.error.mockClear();
    const unreadable = [{ lines: [null as never], outcome: "UNKNOWN" as const }];
    for (const documentRole of ["PRIMARY_BOOKING_INVOICE", "SUPPLEMENTARY_BOOKING_INVOICE"] as const) {
      await expect(recordXeroTaxOverrideMismatch({ xeroSyncOperationId: "op_1", bookingId: "b1", documentRole, providerInvoiceId: "inv_1", invoiceNumber: null, documentKind: "CREATE",
        sent: [line(80, 10.44)], returned: [line(80, 10.43)], earlierAttempts: unreadable })).resolves.toBeUndefined();
    }
    expect(mocks.logger.error).toHaveBeenCalledTimes(2);
  });
});

describe("clearXeroTaxOverridePause", () => {
  beforeEach(() => vi.clearAllMocks());

  it("claims only the named rows still open, and audits the claim", async () => {
    mocks.tx.xeroTaxOverrideMismatch.updateMany.mockResolvedValueOnce({ count: 2 });
    await expect(clearXeroTaxOverridePause("admin_1", ["m1", "m2"], "checked in Xero")).resolves.toEqual({ cleared: 2 });
    expect(mocks.tx.xeroTaxOverrideMismatch.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["m1", "m2"] }, clearedAt: null },
      data: expect.objectContaining({ clearedByMemberId: "admin_1", clearNote: "checked in Xero", clearedAt: expect.any(Date) }),
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      action: "XERO_TAX_OVERRIDE_PAUSE_CLEARED", memberId: "admin_1", category: "admin", severity: "important" }) });
  });

  it("writes no audit row for a lost claim, and touches nothing for an empty list", async () => {
    mocks.tx.xeroTaxOverrideMismatch.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(clearXeroTaxOverridePause("admin_1", ["m1"], "checked")).resolves.toEqual({ cleared: 0 });
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
    await expect(clearXeroTaxOverridePause("admin_1", [], "checked")).resolves.toEqual({ cleared: 0 });
    expect(mocks.tx.xeroTaxOverrideMismatch.updateMany).toHaveBeenCalledTimes(1);
  });
});
