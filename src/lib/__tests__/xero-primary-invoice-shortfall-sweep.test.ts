import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  turn: vi.fn(),
  touch: vi.fn(),
  recheck: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: mocks.turn, xeroSyncOperation: { updateMany: mocks.touch } } }));
vi.mock("@/lib/logger", () => ({ default: mocks.logger }));
vi.mock("@/lib/xero-primary-invoice-fee-gap", () => ({ recheckPrimaryInvoiceWorthGap: mocks.recheck }));

import { queueShortfallInvoicesNowPossible } from "@/lib/xero-primary-invoice-shortfall-sweep";

const task = (booking: string, id = `task_${booking}`) => ({ id, bookingId: booking, xeroInvoiceId: `inv_${booking}` });
const asked = () => mocks.recheck.mock.calls.map(([shortfall]) => shortfall.bookingId);

/** ALP-1257 (`INV-PAY-136`): "the app sends the invoice as soon as it can" needs someone to ask again. Whose turn it is: `xero-primary-invoice-shortfall-sweep.realdb.test.ts`. */
describe("asking again for a shortfall's invoice (ALP-1257)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.recheck.mockResolvedValue({ queueOperationId: null, alreadyQueued: false });
  });

  it("nothing's turn: writes nothing and asks nothing", async () => {
    mocks.turn.mockResolvedValue([]);
    await expect(queueShortfallInvoicesNowPossible()).resolves.toEqual({ asked: 0, queued: 0, failed: 0 });
    expect(mocks.touch).not.toHaveBeenCalled();
    expect(mocks.recheck).not.toHaveBeenCalled();
  });

  it("MUTATION: puts every task of the turn at the back of the line before it asks about the first", async () => {
    mocks.turn.mockResolvedValue([task("b1"), task("b2")]);
    await queueShortfallInvoicesNowPossible();
    expect(mocks.touch).toHaveBeenCalledExactlyOnceWith({ where: { id: { in: ["task_b1", "task_b2"] } }, data: { updatedAt: expect.any(Date) } });
    expect(mocks.touch.mock.invocationCallOrder[0]).toBeLessThan(mocks.recheck.mock.invocationCallOrder[0]);
    expect(mocks.recheck).toHaveBeenNthCalledWith(1, { bookingId: "b1", xeroInvoiceId: "inv_b1" });
  });

  it("two tasks for one shortfall ask once", async () => {
    mocks.turn.mockResolvedValue([task("b1"), task("b1", "task_later")]);
    await expect(queueShortfallInvoicesNowPossible()).resolves.toMatchObject({ asked: 1 });
    expect(asked()).toEqual(["b1"]);
  });

  it("MUTATION: one that fails does not stop the others, and is counted", async () => {
    mocks.turn.mockResolvedValue([task("b1"), task("b2"), task("b3")]);
    mocks.recheck.mockRejectedValueOnce(new Error("connect ECONNREFUSED")).mockResolvedValueOnce({ queueOperationId: "op_new", alreadyQueued: false }).mockResolvedValueOnce({ queueOperationId: "op_old", alreadyQueued: true });
    await expect(queueShortfallInvoicesNowPossible()).resolves.toEqual({ asked: 3, queued: 1, failed: 1 });
    expect(asked()).toEqual(["b1", "b2", "b3"]);
    expect(mocks.logger.error).toHaveBeenCalledOnce();
  });
});
