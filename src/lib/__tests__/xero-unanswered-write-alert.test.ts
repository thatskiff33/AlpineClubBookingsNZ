/**
 * ALP-1198 (`INV-INT-058`): the officers are told once, and the first time, of
 * each money document Xero never answered for. Driven through the real
 * `failXeroSyncOperation` and `completeXeroSyncOperation`; the once-ever helper
 * is doubled, because its own suite proves a repeated key sends nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroSyncOperation } from "@prisma/client";
import { xeroClaim } from "./helpers/xero-claim";

const mocks = vi.hoisted(() => ({ write: vi.fn(), row: vi.fn(), alert: vi.fn(async () => true), repeated: vi.fn(async () => undefined) }));
const store = { xeroSyncOperation: { updateMany: mocks.write, findUniqueOrThrow: mocks.row, findUnique: mocks.row } };
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: async (run: (tx: typeof store) => unknown) => run(store), xeroSyncOperation: { updateManyAndReturn: async ({ data }: { data: object }) => [{ ...(await mocks.row()), ...data }] } },
}));
vi.mock("@/lib/admin-alert-once-replayable", () => ({ sendReplayableAdminAlertOnceEver: mocks.alert }));
vi.mock("@/lib/xero-hardening", () => ({ maybeNotifyXeroRepeatedFailure: mocks.repeated }));

import { XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";
import { completeXeroSyncOperation, failXeroSyncOperation } from "@/lib/xero-sync";

const cut = () => new XeroRequestTimedOutError(60_000, true);
const operation = (over: Partial<XeroSyncOperation> = {}) =>
  ({ id: "op-1", entityType: "INVOICE", operationType: "CREATE", localModel: "Booking", localId: "booking-1", queueType: "BOOKING_INVOICE", status: "RUNNING", lastErrorCode: null, manuallyResolvedAt: null, xeroObjectId: null, xeroObjectNumber: null, ...over }) as XeroSyncOperation;
const fail = async (over: Partial<XeroSyncOperation>, error: unknown = cut()) => {
  mocks.row.mockResolvedValue(operation(over));
  await failXeroSyncOperation(xeroClaim("op-1"), error);
};

describe("one alert for each money document Xero never answered for (ALP-1198)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.write.mockImplementation(async ({ data }: { data: object }) => {
      mocks.row.mockResolvedValue({ ...(await mocks.row()), ...data });
      return { count: 1 };
    });
  });

  it("tells the officers of the first unanswered invoice, under a key of its own row", async () => {
    await fail({});
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({
      key: "xero-write-unanswered:op-1",
      alert: expect.objectContaining({
        kind: "xero-sync-error",
        errorType: "XERO_WRITE_UNANSWERED",
        operation: "CREATE INVOICE for Booking booking-1 (outbox operation op-1)",
        errorMessage: expect.stringMatching(/^Xero did not answer in time when the app sent this invoice, so it may or may not be there\. Check it in Xero before anything is sent again/),
      }),
    }));
    expect(mocks.repeated).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["CREDIT_NOTE", "CREATE", null, "credit note"],
    ["ALLOCATION", "ALLOCATE", "CREDIT_NOTE_ALLOCATION", "credit allocation"],
    ["PAYMENT", "CREATE", "ADDITIONAL_CAPTURE_RECEIPT", "payment"],
    ["BANK_TRANSACTION", "CREATE", "STRIPE_FEE", "bank transaction"],
  ])("tells them of an unanswered %s", async (entityType, operationType, queueType, noun) => {
    await fail({ entityType, operationType, queueType });
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ alert: expect.objectContaining({ errorMessage: expect.stringContaining(`sent this ${noun}`) }) }));
  });

  it("says what is in doubt when the document was made and its payment went unanswered", async () => {
    mocks.row.mockResolvedValue(operation());
    await completeXeroSyncOperation(xeroClaim("op-1"), { status: "PARTIAL", xeroObjectType: "INVOICE", xeroObjectId: "inv-1", xeroObjectNumber: "INV-0001", responsePayload: { invoice: {}, paymentError: cut() } });
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ alert: expect.objectContaining({ errorMessage: expect.stringMatching(/^Xero made invoice INV-0001 but did not answer the payment or allocation/) }) }));
  });

  it.each<[string, Partial<XeroSyncOperation>, unknown?]>([
    ["a contact", { entityType: "CONTACT", queueType: null }],
    ["a repeated update", { operationType: "UPDATE" }],
    ["a payment inside a larger job, whose own row is told", { entityType: "PAYMENT", queueType: null }],
    ["an allocation inside a larger job", { entityType: "ALLOCATION", operationType: "ALLOCATE", queueType: null }],
    ["a failure Xero did answer", {}, new Error("Xero refused it")],
    ["a read that timed out", {}, new XeroRequestTimedOutError(60_000, false)],
  ])("sends none for %s", async (_name, over, error) => {
    await fail(over, error);
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.repeated).toHaveBeenCalledTimes(1);
  });
});
