/**
 * An organiser's extra invoice whose cash Xero did not say in full (ALP-1224,
 * `INV-PAY-148`): its receipts are left as they are. What a full reading
 * records runs on PostgreSQL in `organiser-extra-netting.realdb.test.ts`.
 */
import type { Invoice } from "xero-node";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ links: vi.fn(), transaction: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroObjectLink: { findMany: mocks.links }, $transaction: mocks.transaction } }));
vi.mock("@/lib/xero-inbound/invoice-paid-effects", () => import("@/lib/xero-inbound/invoice-cash-evidence"));
vi.mock("@/lib/member-money/doors", () => ({ postOrganiserExtraReceipts: vi.fn(), resolveBookingMoneyPostingContext: vi.fn(async () => ({})) }));

import { syncOrganiserExtraInvoiceCash } from "@/lib/organiser-extra-receipt";

const sync = (cash: Record<string, unknown>) => syncOrganiserExtraInvoiceCash({ invoiceID: "extra", ...cash } as unknown as Invoice);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.links.mockResolvedValue([{ localId: "increase", metadata: { organiserBilling: true } }]);
});

describe("an organiser's extra invoice read with no payment fields (ALP-1224)", () => {
  it.each([
    ["an applied overpayment is not taken for the whole cash", { overpayments: [{ overpaymentID: "o-1", appliedAmount: 50 }] }],
    ["nothing listed is not taken for $0, which would reverse the receipts on record", {}],
  ])("MUTATION: %s", async (_name, cash) => {
    await expect(sync(cash)).rejects.toThrow("no readable cash figure");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("still records a full reading", async () => {
    await sync({ amountPaid: 0, overpayments: [{ overpaymentID: "o-1", appliedAmount: 50 }] });
    expect(mocks.transaction).toHaveBeenCalledOnce();
  });
});
