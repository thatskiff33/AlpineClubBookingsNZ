import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ row: vi.fn(), getInvoices: vi.fn(), complete: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroSyncOperation: { findUnique: mocks.row } } }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/xero-api-client", async (actual) => ({
  ...((await actual()) as object),
  getAuthenticatedXeroClient: async () => ({ xero: { accountingApi: { getInvoices: mocks.getInvoices } }, tenantId: "tenant" }),
  callXeroApi: (call: () => unknown) => call(),
}));
vi.mock("@/lib/xero-sync", async (actual) => ({ ...((await actual()) as object), completeXeroSyncOperation: mocks.complete }));

import { closeInvoiceOfCancelledBooking } from "@/lib/xero-cancelled-booking-invoice";
import { namedXeroErrorCode } from "@/lib/xero-sync-error-text";
import { xeroClaim } from "./helpers/xero-claim";

/** ALP-1270 (`INV-INT-058`, `INV-PAY-194`): nothing is owed, but what an earlier send left in Xero is found before the row closes. */
describe("closing the invoice of a cancelled booking", () => {
  const close = () => closeInvoiceOfCancelledBooking("booking_12345", "cancelled-booking-owes-no-invoice", xeroClaim("op_1"));
  const xeroHolds = (...invoices: object[]) => mocks.getInvoices.mockResolvedValue({ body: { invoices } });
  const stops = async (words: RegExp) => {
    const error = await close().catch((thrown: unknown) => thrown);
    expect((error as Error).message).toMatch(words);
    expect(namedXeroErrorCode(error), "the row stays held").toBe("XERO_WRITE_UNANSWERED");
    expect(mocks.complete).not.toHaveBeenCalled();
  };
  beforeEach(() => { vi.clearAllMocks(); });

  it.each(["XERO_WRITE_UNANSWERED", "ORPHANED_STALE_RUNNING"])("MUTATION: %s: with an invoice under the booking's reference it stays open and names it", async (lastErrorCode) => {
    mocks.row.mockResolvedValue({ lastErrorCode });
    xeroHolds({ invoiceID: "a", invoiceNumber: "INV-0041", status: "VOIDED" }, { invoiceID: "b", invoiceNumber: "INV-0042", status: "AUTHORISED" });
    await stops(/\(INV-0042\)\. Use Resolve/);
    expect(mocks.getInvoices.mock.calls[0]).toContain('Reference=="Booking booking_"');
  });

  it("MUTATION: with none there, or only a voided one, it closes", async () => {
    mocks.row.mockResolvedValue({ lastErrorCode: "XERO_WRITE_UNANSWERED" });
    for (const invoices of [[], [{ invoiceID: "a", status: "VOIDED" }]]) {
      xeroHolds(...invoices);
      await close();
    }
    expect(mocks.complete).toHaveBeenCalledTimes(2);
  });

  it("MUTATION: where Xero cannot be asked it stays open", async () => {
    mocks.row.mockResolvedValue({ lastErrorCode: "ORPHANED_STALE_RUNNING" });
    mocks.getInvoices.mockRejectedValue(new Error("503"));
    await stops(/could not ask Xero/);
  });

  it("a row Xero refused, or never sent, closes without asking Xero", async () => {
    for (const lastErrorCode of ["400", null]) {
      mocks.row.mockResolvedValue({ lastErrorCode });
      await close();
    }
    expect(mocks.getInvoices).not.toHaveBeenCalled();
    expect(mocks.complete).toHaveBeenCalledTimes(2);
  });
});
