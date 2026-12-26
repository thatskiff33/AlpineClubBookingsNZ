/**
 * The reading of a late bank transfer's invoice after its task is closed as never
 * arrived (ALP-1136, `INV-PAY-186`). What the reading then raises is proved on
 * PostgreSQL in `late-cash-never-arrived.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const mocks = vi.hoisted(() => ({ paymentFind: vi.fn(), reconcileXeroInvoice: vi.fn(), clubFormatValues: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { payment: { findUnique: mocks.paymentFind } } }));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: mocks.clubFormatValues }));
vi.mock("@/lib/logger", () => ({ default: { warn: mocks.warn } }));
vi.mock("@/lib/xero-inbound/invoice", () => ({ reconcileXeroInvoice: mocks.reconcileXeroInvoice }));

import { rereadInvoiceOfNeverArrivedTask } from "@/lib/late-cash-reread";

const TASK = { id: "task-1", paymentId: "payment-1", lateCashXeroPaymentIds: ["xero-1", "xero-2"] };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.clubFormatValues.mockResolvedValue(CLUB_FORMAT_TEST);
  mocks.paymentFind.mockResolvedValue({ xeroInvoiceId: "invoice-1" });
});

describe("reading the invoice again after a late transfer's task is closed as never arrived", () => {
  it("reads the payment's own invoice once", async () => {
    await rereadInvoiceOfNeverArrivedTask(TASK);
    expect(mocks.paymentFind).toHaveBeenCalledExactlyOnceWith({ where: { id: "payment-1" }, select: { xeroInvoiceId: true } });
    expect(mocks.reconcileXeroInvoice).toHaveBeenCalledExactlyOnceWith("invoice-1", CLUB_FORMAT_TEST);
  });

  it("MUTATION: never for a task that recorded no payments, whose mistake may still be in Xero and would read as new money", async () => {
    await rereadInvoiceOfNeverArrivedTask({ ...TASK, lateCashXeroPaymentIds: [] });
    expect(mocks.reconcileXeroInvoice).not.toHaveBeenCalled();
  });

  it("MUTATION: reads nothing with no payment, or no invoice in Xero", async () => {
    await rereadInvoiceOfNeverArrivedTask({ ...TASK, paymentId: null });
    mocks.paymentFind.mockResolvedValue({ xeroInvoiceId: null });
    await rereadInvoiceOfNeverArrivedTask(TASK);
    expect(mocks.reconcileXeroInvoice).not.toHaveBeenCalled();
  });

  it("MUTATION: the close stands when Xero cannot be reached: the failure is logged, never thrown", async () => {
    mocks.reconcileXeroInvoice.mockRejectedValue(new Error("Xero is not connected"));
    await expect(rereadInvoiceOfNeverArrivedTask(TASK)).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: "task-1", paymentId: "payment-1" }), expect.any(String));
  });
});
