import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  operations: vi.fn(),
  bookings: vi.fn(),
  recheck: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroSyncOperation: { findMany: mocks.operations }, booking: { findMany: mocks.bookings } } }));
vi.mock("@/lib/logger", () => ({ default: mocks.logger }));
vi.mock("@/lib/xero-primary-invoice-fee-gap", () => ({ recheckPrimaryInvoiceWorthGap: mocks.recheck }));

import { APP_SENDS_INVOICE_REASON_PREFIX } from "@/lib/xero-operation-resolution";
import { queueShortfallInvoicesNowPossible } from "@/lib/xero-primary-invoice-shortfall-sweep";

const CLOSED_AT = new Date("2026-06-30T00:00:00.000Z");
const task = (booking: string, over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) => ({
  localId: booking,
  requestPayload: { kind: "UNDERBILLED", bookingId: booking, xeroInvoiceId: `inv_${booking}`, gapCents: 10_000, ...payload },
  responsePayload: null,
  manuallyResolvedAt: null,
  manuallyResolvedById: null,
  manuallyResolvedReason: null,
  ...over,
});
const closedByTheApp = (operation: string) => ({ manuallyResolvedAt: CLOSED_AT, manuallyResolvedReason: `${APP_SENDS_INVOICE_REASON_PREFIX}, as Xero operation ${operation}.`, responsePayload: { queueOperationId: operation } });

/** `going`: the named operations the database answers as on their way or in Xero. */
function stage(tasks: ReturnType<typeof task>[], going: string[] = [], invoiceOf: Record<string, string> = {}) {
  mocks.operations.mockResolvedValueOnce(tasks).mockResolvedValue(going.map((id) => ({ id })));
  mocks.bookings.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id, payment: { xeroInvoiceId: invoiceOf[id] ?? `inv_${id}` } })));
}
const asked = () => mocks.recheck.mock.calls.map(([shortfall]) => shortfall.bookingId);

/** ALP-1257 (`INV-PAY-136`): "the app sends the invoice as soon as it can" needs someone to ask again. */
describe("asking again for a shortfall's invoice (ALP-1257)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.recheck.mockResolvedValue({ queueOperationId: null, alreadyQueued: false });
  });

  it("reads only shortfall tasks no person closed, and only bookings not cancelled or deleted", async () => {
    stage([task("b1")]);
    await queueShortfallInvoicesNowPossible();
    expect(mocks.operations).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "FAILED", entityType: "REVIEW", operationType: "PRIMARY_INVOICE_WORTH_GAP", localModel: "Booking", lastErrorCode: "PRIMARY_INVOICE_UNDERBILLED", manuallyResolvedById: null },
    }));
    expect(mocks.bookings).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["b1"] }, status: { not: "CANCELLED" }, deletedAt: null } }));
    expect(mocks.recheck).toHaveBeenCalledExactlyOnceWith({ bookingId: "b1", xeroInvoiceId: "inv_b1" });
  });

  it("MUTATION: a person's Resolve whose member record is gone is still a person's: never asked about", async () => {
    stage([task("b1", { manuallyResolvedAt: CLOSED_AT, manuallyResolvedReason: "Billed by hand" })]);
    await expect(queueShortfallInvoicesNowPossible()).resolves.toEqual({ asked: 0, queued: 0, failed: 0 });
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it("MUTATION: one the app closed is asked about only while its invoice is not on its way or in Xero", async () => {
    stage([task("sent", closedByTheApp("op_sent")), task("gone", closedByTheApp("op_gone")), task("open")], ["op_sent"]);
    await queueShortfallInvoicesNowPossible();
    expect(asked()).toEqual(["gone", "open"]);
    expect(mocks.operations).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ["op_sent", "op_gone"] } }) }));
  });

  it("MUTATION: a shortfall with no stored figures, or against an invoice since replaced, is not asked about", async () => {
    stage([task("worth", {}, { measuredOn: "worth-now" }), task("moved"), task("open")], [], { moved: "inv_later" });
    await queueShortfallInvoicesNowPossible();
    expect(asked()).toEqual(["open"]);
  });

  it("two tasks for one shortfall ask once", async () => {
    stage([task("b1"), task("b1")]);
    await expect(queueShortfallInvoicesNowPossible()).resolves.toMatchObject({ asked: 1 });
  });

  it("MUTATION: one that fails does not stop the others, and is counted", async () => {
    stage([task("b1"), task("b2"), task("b3")]);
    mocks.recheck.mockRejectedValueOnce(new Error("connect ECONNREFUSED")).mockResolvedValueOnce({ queueOperationId: "op_new", alreadyQueued: false }).mockResolvedValueOnce({ queueOperationId: "op_old", alreadyQueued: true });
    await expect(queueShortfallInvoicesNowPossible()).resolves.toEqual({ asked: 3, queued: 1, failed: 1 });
    expect(asked()).toEqual(["b1", "b2", "b3"]);
    expect(mocks.logger.error).toHaveBeenCalledOnce();
  });
});
