/**
 * #5204 (`INV-PAY-169`, `INV-PAY-170`): the spend and the return worker of
 * overpayment-backed credit, step by step, against the stateful Xero fake
 * (`src/test/providers/xero-fake.ts`) behind the real client seam. The slice
 * rows are held in memory, so this runs in the ordinary unit suite. No live
 * provider.
 *
 * What only PostgreSQL can show (the ledger lock, the race with a concurrent
 * hand-back, the engine and the clearing note around the workers) is proved in
 * `xero-cash-credit-allocation.realdb.test.ts` and
 * `xero-cash-credit-spend-race.realdb.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";

type Slice = {
  id: string;
  appliedToBookingId: string;
  heldCents: number;
  returningCents: number;
  generation: number;
  xeroAllocationId: string | null;
  xeroCashCredit: { kind: "OVERPAYMENT" | "PREPAYMENT"; xeroDocumentId: string };
};
type SliceWhere = Partial<Omit<Slice, "xeroCashCredit">>;
type Booking = { id: string; memberId: string | null; payment: { id: string; xeroInvoiceId: string | null } | null };

/** The rows the workers read and write, held in memory; slices in creation order. */
const mocks = vi.hoisted(() => {
  const state = {
    slices: [] as Slice[],
    returns: [] as Array<{ restorationCreditId: string; cashAllocationId: string; amountCents: number }>,
    booking: null as Booking | null,
    running: null as { id: string } | null,
  };
  const waiting = (bookingId: string) => (slice: Slice) =>
    slice.appliedToBookingId === bookingId && slice.heldCents > 0 && slice.returningCents === 0 && slice.xeroAllocationId === null;
  const matches = (where: SliceWhere) => (slice: Slice) =>
    (Object.keys(where) as Array<keyof SliceWhere>).every((key) => slice[key] === where[key]);
  const prisma = {
    memberCreditCashAllocation: {
      findMany: vi.fn(async ({ where }: { where: { appliedToBookingId?: string; xeroAllocationId?: { in: string[] } } }) => {
        const recordedIds = where.xeroAllocationId?.in;
        if (recordedIds) {
          return state.slices.filter((slice) => slice.xeroAllocationId !== null && recordedIds.includes(slice.xeroAllocationId));
        }
        return state.slices.filter(waiting(where.appliedToBookingId!)).map((slice) => ({ ...slice }));
      }),
      count: vi.fn(async ({ where }: { where: { appliedToBookingId: string } }) => state.slices.filter(waiting(where.appliedToBookingId)).length),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const slice = state.slices.find((row) => row.id === where.id);
        return slice ? { ...slice } : null;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: SliceWhere; data: SliceWhere }) => {
        const rows = state.slices.filter(matches(where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      }),
    },
    memberCreditCashReturn: {
      findMany: vi.fn(async ({ where }: { where: { restorationCreditId: string } }) =>
        state.returns.filter((row) => row.restorationCreditId === where.restorationCreditId)),
    },
    booking: { findUnique: vi.fn(async () => state.booking) },
    xeroSyncOperation: { findFirst: vi.fn<(query: { where: unknown }) => Promise<{ id: string } | null>>(async () => state.running) },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
  };
  return {
    state,
    prisma,
    lockMemberCreditLedger: vi.fn(async () => undefined),
    completeXeroSyncOperation: vi.fn(async () => undefined),
    enqueueXeroModificationCreditNoteOperation: vi.fn(async () => ({ queueOperationId: "op_note", message: "Queued the clearing note" })),
  };
});
const state = mocks.state;

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: vi.fn(async () => undefined),
  xeroDailyBudgetAllowsDeferrableCall: vi.fn(async () => true),
}));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/club-format-settings", async () => {
  const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
  return { getClubFormat: async () => CLUB_FORMAT_TEST };
});
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: mocks.lockMemberCreditLedger }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  completeXeroSyncOperation: mocks.completeXeroSyncOperation,
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroModificationCreditNoteOperation: mocks.enqueueXeroModificationCreditNoteOperation,
}));

const { setXeroClientForTests, resetXeroClientForTests } = await import("@/lib/xero-test-client-override");
const { resetXeroRateLimitStateForTests } = await import("@/lib/xero-api-client");
const { hasUnallocatedCashSlices, returnCashCreditForBooking, spendCashSlicesForBooking } = await import("@/lib/xero-cash-credit-allocation");
const { cashSliceIdempotencyKey } = await import("@/lib/xero-cash-credit-slices");
const { CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE, XERO_CASH_CREDIT_REFUSAL_CODES, XeroCashCreditRefusalError } = await import("@/lib/xero-cash-credit-refusal");
const {
  XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES,
  XeroAppliedCreditDeallocationEventualConsistencyError,
  XeroAppliedCreditOperationBusyError,
} = await import("@/lib/xero-applied-credit-operation-serialization");
const { XERO_OUTBOX_BOOKING_INVOICE_TYPE } = await import("@/lib/xero-operation-outbox-payload");

type Api = XeroClient["accountingApi"];
type Call = { method: string; args: unknown[] };
/** Stands in for one Xero call: gets the fake's own answer to wrap, replace or follow with a concurrent write. */
type Hook = (send: () => Promise<unknown>, args: unknown[]) => Promise<unknown>;

const BOOKING_ID = "booking_1";
const PAYMENT_ID = "pay_1";
const MEMBER_ID = "member_1";
const RESTORE_ID = "restore_1";
const PRICE_CENTS = 15_000;
const DOCUMENT_CENTS = 10_000;
const SPEND = { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, invoiceId: "", syncOperationId: "op_self" };
const RETURN = { bookingId: BOOKING_ID, restorationCreditId: RESTORE_ID, clearReturnedCents: false };
const OPERATION = { id: "op_self" } as never;

let fake: XeroFake;
let contactId: string;
let invoiceId: string;
let overpaymentId: string;
let calls: Call[];
let hooks: Partial<Record<keyof Api, Hook>>;

/** Xero's non-2xx reply as xero-node rejects with it: a JSON string. */
const xeroReply = (statusCode: number, message?: string) => {
  const body = message === undefined
    ? { Message: "Xero said no" }
    : { ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: message }] }] };
  return JSON.stringify({ response: { statusCode, headers: {}, body }, body });
};
const refuse = (statusCode: number, message?: string): Hook => async () => { throw xeroReply(statusCode, message); };

const slice = (overrides: Partial<Slice> = {}): Slice => ({
  id: "slice_1",
  appliedToBookingId: BOOKING_ID,
  heldCents: 6_000,
  returningCents: 0,
  generation: 1,
  xeroAllocationId: null,
  xeroCashCredit: { kind: "OVERPAYMENT", xeroDocumentId: overpaymentId },
  ...overrides,
});
/** An allocation Xero already holds from the overpayment to the booking invoice. */
const allocated = (key: string, cents: number, documentId = overpaymentId) => fake.allocateCashCredit(key, documentId, invoiceId, cents).allocationID;
const liveAllocations = () => fake.snapshot().cashAllocations.map((allocation) => ({ id: allocation.allocationID, cents: allocation.amountCents }));
const remainingCents = (documentId = overpaymentId) => fake.snapshot().cashCredits.find((credit) => credit.cashCreditID === documentId)!.remainingCents;
const called = (method: keyof Api) => calls.filter((call) => call.method === method);
const sent = () => calls.map((call) => call.method);
const spend = () => spendCashSlicesForBooking({ ...SPEND, invoiceId });
/** The first slice, as the workers left it. */
const row = () => state.slices[0]!;

beforeEach(() => {
  vi.stubEnv("APP_ENVIRONMENT_ROLE", "non-production");
  vi.clearAllMocks();
  fake = new XeroFake();
  calls = [];
  hooks = {};
  const session = xeroTransport(fake);
  const accountingApi = new Proxy(session.xero.accountingApi, {
    get(target, property, receiver) {
      const original = Reflect.get(target, property, receiver) as unknown;
      if (typeof original !== "function") return original;
      return async (...args: unknown[]) => {
        const method = String(property);
        calls.push({ method, args });
        const send = () => (original as (...sentArgs: unknown[]) => Promise<unknown>).apply(target, args);
        const hook = hooks[method as keyof Api];
        return hook ? hook(send, args) : send();
      };
    },
  });
  setXeroClientForTests({ tenantId: session.tenantId, xero: { accountingApi } as XeroClient });
  contactId = fake.createContact("contact", MEMBER_ID).contactID;
  invoiceId = fake.createInvoice("invoice", contactId, PRICE_CENTS).invoiceID;
  overpaymentId = fake.createCashCredit("overpayment", "OVERPAYMENT", contactId, DOCUMENT_CENTS, "2026-06-01").cashCreditID;
  state.slices = [];
  state.returns = [];
  state.running = null;
  state.booking = { id: BOOKING_ID, memberId: MEMBER_ID, payment: { id: PAYMENT_ID, xeroInvoiceId: invoiceId } };
});
afterEach(() => {
  resetXeroClientForTests();
  resetXeroRateLimitStateForTests();
  vi.unstubAllEnvs();
});

describe("spending overpayment-backed credit on a booking invoice (INV-PAY-169)", () => {
  it("allocates each waiting slice from its own document, under the slice's key, and records Xero's allocation id", async () => {
    const prepaymentId = fake.createCashCredit("prepayment", "PREPAYMENT", contactId, 3_000, "2026-06-02").cashCreditID;
    state.slices = [slice(), slice({ id: "slice_2", heldCents: 2_000, generation: 4, xeroCashCredit: { kind: "PREPAYMENT", xeroDocumentId: prepaymentId } })];
    await expect(hasUnallocatedCashSlices(BOOKING_ID)).resolves.toBe(true);

    await expect(spend()).resolves.toBe(2);

    const [first, second] = fake.snapshot().cashAllocations;
    expect(first).toMatchObject({ cashCreditID: overpaymentId, invoiceID: invoiceId, amountCents: 6_000 });
    expect(second).toMatchObject({ cashCreditID: prepaymentId, invoiceID: invoiceId, amountCents: 2_000 });
    expect(state.slices.map((entry) => entry.xeroAllocationId)).toEqual([first!.allocationID, second!.allocationID]);
    // The request: the club's day (the frozen clock's, in NZ), dollars, and the slice's own key.
    expect(called("createOverpaymentAllocations")[0]!.args.slice(1)).toEqual([
      overpaymentId,
      { allocations: [{ invoice: { invoiceID: invoiceId }, amount: 60, date: "2026-07-01" }] },
      undefined,
      cashSliceIdempotencyKey("slice_1", 6_000, 1),
    ]);
    expect(called("createPrepaymentAllocations")[0]!.args[4]).toBe(cashSliceIdempotencyKey("slice_2", 2_000, 4));
    await expect(hasUnallocatedCashSlices(BOOKING_ID)).resolves.toBe(false);
    // Nothing left waiting: a second run asks Xero nothing.
    calls = [];
    await expect(spend()).resolves.toBe(0);
    expect(calls).toEqual([]);
  });

  it("leaves a slice with cents on their way back to the return worker", async () => {
    state.slices = [slice({ heldCents: 2_000, returningCents: 4_000 })];

    await expect(spend()).resolves.toBe(0);

    expect(calls).toEqual([]);
  });

  it("waits, asking Xero nothing, while another applied-credit operation runs on the payment", async () => {
    state.slices = [slice()];
    state.running = { id: "op_other" };

    const waiting = spend();

    await expect(waiting).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
    await expect(waiting).rejects.toThrow("Applied-credit operation op_other is still running on payment pay_1; the overpayment work waits for it");
    expect(mocks.prisma.xeroSyncOperation.findFirst.mock.calls[0]![0].where).toEqual({
      id: { not: "op_self" },
      localModel: "Payment",
      localId: PAYMENT_ID,
      queueType: { in: [...XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES] },
      status: "RUNNING",
    });
    expect(calls).toEqual([]);
    expect(row().xeroAllocationId).toBeNull();
  });

  it("refuses a document on another Xero contact before asking Xero to apply it", async () => {
    const otherContact = fake.createContact("other-contact", "member_2").contactID;
    const otherDocument = fake.createCashCredit("other-overpayment", "OVERPAYMENT", otherContact, DOCUMENT_CENTS, "2026-06-01").cashCreditID;
    state.slices = [slice({ xeroCashCredit: { kind: "OVERPAYMENT", xeroDocumentId: otherDocument } })];

    const refused = spend();

    await expect(refused).rejects.toBeInstanceOf(XeroCashCreditRefusalError);
    await expect(refused).rejects.toMatchObject({
      code: XERO_CASH_CREDIT_REFUSAL_CODES.contactMismatch,
      message: `The overpayment ${otherDocument} is not on the same Xero contact as invoice ${invoiceId}, so Xero would refuse to apply it. Finance needs to check the member's Xero contact; nothing was sent and no credit note was raised.`,
    });
    expect(called("createOverpaymentAllocations")).toEqual([]);
    expect(liveAllocations()).toEqual([]);
    expect(row().xeroAllocationId).toBeNull();
  });

  it("refuses when Xero names no contact on the invoice or on the document", async () => {
    state.slices = [slice()];
    hooks.getInvoice = async () => ({ body: { invoices: [{ invoiceID: invoiceId }] } });
    await expect(spend()).rejects.toMatchObject({ code: XERO_CASH_CREDIT_REFUSAL_CODES.contactMismatch });

    // A document Xero returns with nothing but its id reads as no contact, no status and nothing remaining.
    hooks = { getOverpayment: async () => ({ body: { overpayments: [{ overpaymentID: overpaymentId }] } }) };
    await expect(spend()).rejects.toMatchObject({ code: XERO_CASH_CREDIT_REFUSAL_CODES.contactMismatch });

    expect(called("createOverpaymentAllocations")).toEqual([]);
  });

  it("refuses a document Xero no longer returns, whether it answers with nothing or with not found", async () => {
    state.slices = [slice({ xeroCashCredit: { kind: "OVERPAYMENT", xeroDocumentId: "removed-in-xero" } })];
    const exhausted = {
      code: XERO_CASH_CREDIT_REFUSAL_CODES.exhausted,
      message: "Xero no longer returns the overpayment removed-in-xero this booking's credit is backed by (it was removed in Xero). Finance needs to resolve this in Xero; nothing was sent and no credit note was raised.",
    };

    await expect(spend()).rejects.toMatchObject(exhausted);
    hooks.getOverpayment = refuse(404);
    await expect(spend()).rejects.toMatchObject(exhausted);

    expect(called("createOverpaymentAllocations")).toEqual([]);
  });

  it("does not take a read Xero failed for another reason as the document being gone", async () => {
    state.slices = [slice()];
    hooks.getOverpayment = refuse(403);

    const failed = spend();

    await expect(failed).rejects.toBe(xeroReply(403));
    expect(called("createOverpaymentAllocations")).toEqual([]);
  });

  it("refuses a document that was voided, or no longer holds the slice's cents, naming the amount", async () => {
    const prepaymentId = fake.createCashCredit("prepayment", "PREPAYMENT", contactId, 5_000, "2026-06-02").cashCreditID;
    state.slices = [slice({ xeroCashCredit: { kind: "PREPAYMENT", xeroDocumentId: prepaymentId } })];

    // Short: 50.00 left for a 60.00 slice.
    await expect(spend()).rejects.toMatchObject({
      code: XERO_CASH_CREDIT_REFUSAL_CODES.exhausted,
      message: `The prepayment ${prepaymentId} no longer holds the $60.00 this booking needs from it (it was used or voided in Xero). Finance needs to resolve this in Xero; nothing was sent and no credit note was raised.`,
    });

    state.slices = [slice()];
    fake.voidCashCredit(overpaymentId);
    await expect(spend()).rejects.toMatchObject({
      code: XERO_CASH_CREDIT_REFUSAL_CODES.exhausted,
      message: `The overpayment ${overpaymentId} no longer holds the $60.00 this booking needs from it (it was used or voided in Xero). Finance needs to resolve this in Xero; nothing was sent and no credit note was raised.`,
    });

    expect([...called("createOverpaymentAllocations"), ...called("createPrepaymentAllocations")]).toEqual([]);
  });

  it("adopts the allocation a crashed run left in Xero rather than allocating twice", async () => {
    // Xero made the allocation; the run died before recording its id.
    const orphan = allocated("crashed-run", 6_000);
    state.slices = [slice()];

    await expect(spend()).resolves.toBe(1);

    expect(called("createOverpaymentAllocations")).toEqual([]);
    expect(row().xeroAllocationId).toBe(orphan);
    expect(liveAllocations()).toEqual([{ id: orphan, cents: 6_000 }]);
    expect(remainingCents()).toBe(4_000);
  });

  it("never adopts an allocation another slice recorded, one Xero lists as deleted, or one for other cents", async () => {
    const othersAllocation = allocated("other-slice", 3_000);
    allocated("other-amount", 1_000);
    state.slices = [
      slice({ id: "slice_other", heldCents: 3_000, xeroAllocationId: othersAllocation }),
      slice({ id: "slice_2", heldCents: 3_000 }),
    ];
    hooks.getOverpayment = async (send) => {
      const response = (await send()) as Awaited<ReturnType<Api["getOverpayment"]>>;
      response.body.overpayments![0]!.allocations!.push(
        { allocationID: "deleted-in-xero", invoice: { invoiceID: invoiceId }, amount: 30, isDeleted: true } as never,
        { allocationID: "bare" } as never,
      );
      return response;
    };

    await expect(spend()).resolves.toBe(1);

    expect(called("createOverpaymentAllocations")).toHaveLength(1);
    const made = state.slices[1]!.xeroAllocationId;
    expect(made).not.toBeNull();
    expect([othersAllocation, "deleted-in-xero", "bare"]).not.toContain(made);
    expect(liveAllocations()).toContainEqual({ id: made, cents: 3_000 });
    expect(liveAllocations()).toHaveLength(3);
  });

  it("records a spend Xero itself refuses with Xero's reason, as a named refusal", async () => {
    state.slices = [slice()];
    fake.lockPeriod();

    await expect(spend()).rejects.toMatchObject({
      code: XERO_CASH_CREDIT_REFUSAL_CODES.spendRefused,
      message: "Xero refused to apply this credit to the invoice: The allocation date cannot be before the period lock date. Finance needs to resolve this in Xero, then retry; nothing was applied and no credit note was raised.",
    });

    expect(row().xeroAllocationId).toBeNull();
    expect(liveAllocations()).toEqual([]);
  });

  it("passes on a failure that is not Xero's refusal, and an answer with no allocation id, unrecorded", async () => {
    state.slices = [slice()];
    hooks.createOverpaymentAllocations = refuse(403);
    const failed = spend();
    await expect(failed).rejects.toBe(xeroReply(403));

    hooks.createOverpaymentAllocations = async () => ({ body: { allocations: [] } });
    await expect(spend()).rejects.toThrow("Xero answered the overpayment allocation without an allocation id");

    expect(row().xeroAllocationId).toBeNull();
  });

  it("does not stamp a slice that changed while Xero was allocating it: the operation waits and reads it again", async () => {
    state.slices = [slice()];
    // A return ran between the read and the answer, and raised the generation.
    hooks.createOverpaymentAllocations = async (send) => {
      const made = await send();
      row().generation = 2;
      return made;
    };

    const lost = spend();

    await expect(lost).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
    await expect(lost).rejects.toThrow("Overpayment slice slice_1 changed while it was being allocated; the allocation reads it again");
    expect(row()).toMatchObject({ generation: 2, xeroAllocationId: null });
  });

  it("never overwrites an allocation another run recorded on the slice meanwhile, at the same generation", async () => {
    state.slices = [slice()];
    hooks.createOverpaymentAllocations = async (send) => {
      const made = await send();
      row().xeroAllocationId = "recorded-by-the-other-run";
      return made;
    };

    await expect(spend()).rejects.toThrow("Overpayment slice slice_1 changed while it was being allocated; the allocation reads it again");
    expect(row()).toMatchObject({ generation: 1, xeroAllocationId: "recorded-by-the-other-run" });
  });
});

describe("returning overpayment-backed credit to its document (INV-PAY-169, INV-PAY-170)", () => {
  /** The whole 60.00 slice handed back by the restoration, its allocation recorded. */
  const handedBackInFull = () => {
    const allocationId = allocated("spend", 6_000);
    state.slices = [slice({ heldCents: 0, returningCents: 6_000, xeroAllocationId: allocationId })];
    state.returns = [{ restorationCreditId: RESTORE_ID, cashAllocationId: "slice_1", amountCents: 6_000 }];
    return allocationId;
  };
  /** 40.00 handed back, 20.00 kept as the cancellation fee. */
  const handedBackKeepingFee = () => {
    const allocationId = allocated("spend", 6_000);
    state.slices = [slice({ heldCents: 2_000, returningCents: 4_000, xeroAllocationId: allocationId })];
    state.returns = [{ restorationCreditId: RESTORE_ID, cashAllocationId: "slice_1", amountCents: 4_000 }];
    return allocationId;
  };

  it("reads the document, removes the allocation, confirms it by reading back, then clears the slice under the ledger lock", async () => {
    const allocationId = handedBackInFull();

    await returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    expect(sent()).toEqual(["getOverpayment", "deleteOverpaymentAllocations", "getOverpayment"]);
    expect(called("deleteOverpaymentAllocations")[0]!.args.slice(1)).toEqual([overpaymentId, allocationId]);
    expect(liveAllocations()).toEqual([]);
    expect(remainingCents()).toBe(DOCUMENT_CENTS);
    expect(row()).toMatchObject({ heldCents: 0, returningCents: 0, generation: 2, xeroAllocationId: null });
    expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith(MEMBER_ID, mocks.prisma);
    // It waits for the card invoice operation too, which allocates slices under no operation of its own.
    expect(mocks.prisma.xeroSyncOperation.findFirst.mock.calls[0]![0].where).toEqual({
      id: { not: "op_self" },
      localModel: "Payment",
      localId: PAYMENT_ID,
      queueType: { in: [...XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES, XERO_OUTBOX_BOOKING_INVOICE_TYPE] },
      status: "RUNNING",
    });
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(OPERATION, {
      responsePayload: { bookingId: BOOKING_ID, restorationCreditId: RESTORE_ID, returnedCents: 6_000, returnedSlices: 1, clearingNote: null },
    });
  });

  it("allocates again the cents the club keeps, under the next generation's key, and records the new allocation", async () => {
    const removed = handedBackKeepingFee();

    await returnCashCreditForBooking(RETURN);

    expect(sent()).toEqual(["getOverpayment", "deleteOverpaymentAllocations", "getOverpayment", "createOverpaymentAllocations"]);
    expect(called("createOverpaymentAllocations")[0]!.args.slice(1)).toEqual([
      overpaymentId,
      { allocations: [{ invoice: { invoiceID: invoiceId }, amount: 20, date: "2026-07-01" }] },
      undefined,
      cashSliceIdempotencyKey("slice_1", 2_000, 2),
    ]);
    const kept = row().xeroAllocationId;
    expect(kept).not.toBeNull();
    expect(kept).not.toBe(removed);
    expect(liveAllocations()).toEqual([{ id: kept, cents: 2_000 }]);
    expect(remainingCents()).toBe(8_000);
    expect(row()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2 });
    // Run outside an operation (a repair): there is no claim to complete.
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("returns a prepayment through the prepayment endpoints", async () => {
    const prepaymentId = fake.createCashCredit("prepayment", "PREPAYMENT", contactId, 6_000, "2026-06-02").cashCreditID;
    const allocationId = allocated("spend", 6_000, prepaymentId);
    state.slices = [slice({ heldCents: 1_000, returningCents: 5_000, xeroAllocationId: allocationId, xeroCashCredit: { kind: "PREPAYMENT", xeroDocumentId: prepaymentId } })];
    state.returns = [{ restorationCreditId: RESTORE_ID, cashAllocationId: "slice_1", amountCents: 5_000 }];

    await returnCashCreditForBooking(RETURN);

    expect(sent()).toEqual(["getPrepayment", "deletePrepaymentAllocations", "getPrepayment", "createPrepaymentAllocations"]);
    expect(remainingCents(prepaymentId)).toBe(5_000);
    expect(row()).toMatchObject({ heldCents: 1_000, returningCents: 0, generation: 2 });
  });

  it("queues the clearing note for the returned cents itself when asked, scoped to the restoration", async () => {
    handedBackInFull();

    await returnCashCreditForBooking({ ...RETURN, clearReturnedCents: true }, { syncOperation: OPERATION, createdByMemberId: "admin_1" });

    expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      { bookingId: BOOKING_ID, refundAmountCents: 6_000, clearsUnpaidInvoice: true, reviewTaskId: `cash-credit-return:${RESTORE_ID}` },
      { createdByMemberId: "admin_1" },
    );
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(OPERATION, {
      responsePayload: expect.objectContaining({ returnedCents: 6_000, clearingNote: { queueOperationId: "op_note", message: "Queued the clearing note" } }),
    });
  });

  it("passes a slice with nothing returning, asks Xero nothing for it, and queues no note for no cents", async () => {
    // slice_1 was already returned by an earlier run; the other row's slice is gone.
    state.slices = [slice({ heldCents: 0, returningCents: 0, generation: 2 })];
    state.returns = [{ restorationCreditId: "restore_other", cashAllocationId: "slice_1", amountCents: 6_000 }];

    await returnCashCreditForBooking({ ...RETURN, clearReturnedCents: true }, { syncOperation: OPERATION });

    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    state.returns = [
      { restorationCreditId: RESTORE_ID, cashAllocationId: "slice_1", amountCents: 6_000 },
      { restorationCreditId: RESTORE_ID, cashAllocationId: "slice_gone", amountCents: 500 },
    ];
    await returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    expect(calls).toEqual([]);
    expect(row()).toMatchObject({ generation: 2, returningCents: 0 });
    expect(mocks.completeXeroSyncOperation).toHaveBeenLastCalledWith(OPERATION, {
      responsePayload: expect.objectContaining({ returnedCents: 6_500, returnedSlices: 0 }),
    });
  });

  it("refuses a booking with no member invoice to return from", async () => {
    handedBackInFull();
    const noInvoice = "Booking booking_1 has no member invoice to return overpayment cents from";

    state.booking = null;
    await expect(returnCashCreditForBooking(RETURN)).rejects.toThrow(noInvoice);
    state.booking = { id: BOOKING_ID, memberId: MEMBER_ID, payment: { id: PAYMENT_ID, xeroInvoiceId: null } };
    await expect(returnCashCreditForBooking(RETURN)).rejects.toThrow(noInvoice);
    state.booking = { id: BOOKING_ID, memberId: null, payment: { id: PAYMENT_ID, xeroInvoiceId: invoiceId } };
    await expect(returnCashCreditForBooking(RETURN)).rejects.toThrow(noInvoice);

    expect(calls).toEqual([]);
  });

  it("waits, changing nothing, while another operation runs on the payment", async () => {
    const allocationId = handedBackInFull();
    state.running = { id: "op_invoice" };

    await expect(returnCashCreditForBooking(RETURN)).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);

    // Run outside an operation, it excludes no id of its own.
    expect(mocks.prisma.xeroSyncOperation.findFirst.mock.calls[0]![0].where).not.toHaveProperty("id");
    expect(calls).toEqual([]);
    expect(liveAllocations()).toEqual([{ id: allocationId, cents: 6_000 }]);
  });

  it("fails, clearing nothing, when Xero no longer returns the document", async () => {
    handedBackInFull();
    hooks.getOverpayment = refuse(404);

    await expect(returnCashCreditForBooking({ ...RETURN, clearReturnedCents: true }, { syncOperation: OPERATION })).rejects.toThrow(
      `Xero no longer returns overpayment ${overpaymentId}, so the return of this credit cannot be confirmed. Finance needs to check it in Xero, then retry. The invoice has not been cleared.`,
    );

    expect(called("deleteOverpaymentAllocations")).toEqual([]);
    expect(row()).toMatchObject({ returningCents: 6_000, generation: 1 });
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("waits when Xero's read still lists the allocation it just removed, then finishes on the next run", async () => {
    const allocationId = handedBackKeepingFee();
    // Xero's reads can trail its writes: the confirming read answers as before the delete.
    let stale: unknown;
    hooks.getOverpayment = async (send) => (stale ??= await send());

    const trailing = returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    await expect(trailing).rejects.toBeInstanceOf(XeroAppliedCreditDeallocationEventualConsistencyError);
    await expect(trailing).rejects.toThrow(`Xero still lists allocation ${allocationId} on overpayment ${overpaymentId} after removing it; reading again shortly`);
    // Nothing recreated and nothing recorded on an unconfirmed removal.
    expect(called("createOverpaymentAllocations")).toEqual([]);
    expect(row()).toMatchObject({ heldCents: 2_000, returningCents: 4_000, generation: 1, xeroAllocationId: allocationId });
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();

    // Next run: Xero answers the repeated delete with a 400 "not found", which the read back shows is no refusal.
    hooks = {};
    await returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    expect(liveAllocations()).toEqual([{ id: row().xeroAllocationId, cents: 2_000 }]);
    expect(row()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2 });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledTimes(1);
  });

  it("takes Xero's 404 for an allocation already gone as removed, once the read back agrees", async () => {
    const allocationId = handedBackInFull();
    fake.deleteCashAllocation(overpaymentId, allocationId);
    hooks.deleteOverpaymentAllocations = refuse(404);

    await returnCashCreditForBooking(RETURN);

    expect(row()).toMatchObject({ returningCents: 0, generation: 2, xeroAllocationId: null });
  });

  it("fails with exactly the owner's words when a locked period stops the removal, and succeeds once finance unlocks it", async () => {
    const allocationId = handedBackInFull();
    fake.lockPeriod();

    const locked = returnCashCreditForBooking({ ...RETURN, clearReturnedCents: true }, { syncOperation: OPERATION });

    await expect(locked).rejects.toBeInstanceOf(XeroCashCreditRefusalError);
    await expect(locked).rejects.toMatchObject({
      code: XERO_CASH_CREDIT_REFUSAL_CODES.returnPeriodLocked,
      message: "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.",
    });
    await expect(locked).rejects.toMatchObject({ message: CASH_CREDIT_RETURN_PERIOD_LOCKED_MESSAGE });
    expect(liveAllocations()).toEqual([{ id: allocationId, cents: 6_000 }]);
    expect(row()).toMatchObject({ returningCents: 6_000, generation: 1, xeroAllocationId: allocationId });
    // The invoice has not been cleared: no note, and the operation is not completed.
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();

    fake.lockPeriod(false);
    await returnCashCreditForBooking({ ...RETURN, clearReturnedCents: true }, { syncOperation: OPERATION });

    expect(liveAllocations()).toEqual([]);
    expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledTimes(1);
  });

  it("stores Xero's own reason for any other refusal to remove the allocation", async () => {
    const allocationId = handedBackInFull();
    hooks.deleteOverpaymentAllocations = refuse(400, "This allocation is part of a reconciled statement line and cannot be removed");

    await expect(returnCashCreditForBooking(RETURN, { syncOperation: OPERATION })).rejects.toMatchObject({
      code: XERO_CASH_CREDIT_REFUSAL_CODES.returnRefused,
      message: "Xero refused to return this credit: This allocation is part of a reconciled statement line and cannot be removed",
    });

    expect(row()).toMatchObject({ returningCents: 6_000, generation: 1, xeroAllocationId: allocationId });
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("passes on a failed removal that is not Xero's refusal, without reading it as gone", async () => {
    handedBackInFull();
    hooks.deleteOverpaymentAllocations = refuse(403);

    const failed = returnCashCreditForBooking(RETURN);

    await expect(failed).rejects.toBe(xeroReply(403));
    expect(row()).toMatchObject({ returningCents: 6_000, generation: 1 });
  });

  it("says the credit is back but the kept part was refused when Xero refuses the re-allocation", async () => {
    handedBackKeepingFee();
    hooks.createOverpaymentAllocations = refuse(400, "Document not of valid status for allocation.");

    await expect(returnCashCreditForBooking(RETURN, { syncOperation: OPERATION })).rejects.toMatchObject({
      code: XERO_CASH_CREDIT_REFUSAL_CODES.returnRefused,
      message: "Xero returned this credit but refused to apply again the part the club keeps: Document not of valid status for allocation. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.",
    });

    // The removal stands and is recorded; the kept cents wait, held by nothing in Xero.
    expect(liveAllocations()).toEqual([]);
    expect(row()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2, xeroAllocationId: null });
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();

    hooks.createOverpaymentAllocations = refuse(403);
    const failed = returnCashCreditForBooking(RETURN);
    await expect(failed).rejects.toBe(xeroReply(403));

    // The retry resumes at the re-allocation: nothing is removed twice, and the key is the one already asked under.
    hooks = {};
    calls = [];
    await returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    expect(sent()).toEqual(["getOverpayment", "createOverpaymentAllocations"]);
    expect(called("createOverpaymentAllocations")[0]!.args[4]).toBe(cashSliceIdempotencyKey("slice_1", 2_000, 2));
    expect(liveAllocations()).toEqual([{ id: row().xeroAllocationId, cents: 2_000 }]);
    expect(row()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2 });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledTimes(1);
  });

  it("removes an allocation the spend never recorded, found by its invoice and cents", async () => {
    // The spend died after Xero allocated; the cancel then handed the cents back.
    const orphan = allocated("crashed-spend", 6_000);
    state.slices = [slice({ heldCents: 0, returningCents: 6_000 })];
    state.returns = [{ restorationCreditId: RESTORE_ID, cashAllocationId: "slice_1", amountCents: 6_000 }];

    await returnCashCreditForBooking(RETURN);

    expect(called("deleteOverpaymentAllocations")[0]!.args[2]).toBe(orphan);
    expect(liveAllocations()).toEqual([]);
    expect(row()).toMatchObject({ returningCents: 0, generation: 2, xeroAllocationId: null });
  });

  it("removes nothing for a slice Xero never held, and still clears it", async () => {
    state.slices = [slice({ heldCents: 0, returningCents: 6_000 })];
    state.returns = [{ restorationCreditId: RESTORE_ID, cashAllocationId: "slice_1", amountCents: 6_000 }];

    await returnCashCreditForBooking(RETURN);

    expect(sent()).toEqual(["getOverpayment"]);
    expect(row()).toMatchObject({ returningCents: 0, generation: 2, xeroAllocationId: null });
  });

  /** An earlier run removed the old allocation, recorded that and made the kept one, then died before recording it. */
  const diedBeforeRecordingTheKeptAllocation = () => {
    const removed = handedBackKeepingFee();
    fake.deleteCashAllocation(overpaymentId, removed);
    Object.assign(row(), { returningCents: 0, generation: 2, xeroAllocationId: null });
    return allocated("crashed-recreate", 2_000);
  };

  it("adopts the re-allocation a crashed run left in Xero rather than keeping the fee twice", async () => {
    const kept = diedBeforeRecordingTheKeptAllocation();

    await returnCashCreditForBooking(RETURN);

    expect(sent()).toEqual(["getOverpayment"]);
    expect(liveAllocations()).toEqual([{ id: kept, cents: 2_000 }]);
    expect(row()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2, xeroAllocationId: kept });
  });

  it("removes the kept allocation a crashed run never recorded when more of it is handed back before the next run", async () => {
    // The removal is recorded before anything is allocated again, so what Xero
    // holds unrecorded is still the slice's held plus returning cents. Recorded
    // after, the slice would read 10.00 + 50.00 here and the 20.00 would stay
    // in Xero for good beside a second 10.00.
    const orphan = diedBeforeRecordingTheKeptAllocation();
    Object.assign(row(), { heldCents: 1_000, returningCents: 1_000 });
    state.returns.push({ restorationCreditId: "restore_2", cashAllocationId: "slice_1", amountCents: 1_000 });

    await returnCashCreditForBooking({ ...RETURN, restorationCreditId: "restore_2" });

    expect(called("deleteOverpaymentAllocations")[0]!.args[2]).toBe(orphan);
    expect(called("createOverpaymentAllocations")[0]!.args[4]).toBe(cashSliceIdempotencyKey("slice_1", 1_000, 3));
    expect(liveAllocations()).toEqual([{ id: row().xeroAllocationId, cents: 1_000 }]);
    expect(row()).toMatchObject({ heldCents: 1_000, returningCents: 0, generation: 3 });
    expect(remainingCents()).toBe(9_000);
  });

  it("goes back to wait, recording and allocating nothing, when a hand-back lands before the removal is recorded", async () => {
    const removed = handedBackKeepingFee();
    // A second restoration moves another 10.00 to returning while Xero removes the allocation.
    hooks.deleteOverpaymentAllocations = async (send) => {
      const gone = await send();
      Object.assign(row(), { heldCents: 1_000, returningCents: 5_000 });
      return gone;
    };

    const lost = returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    await expect(lost).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);
    await expect(lost).rejects.toThrow("Overpayment slice slice_1 changed while its cents were being returned; the return reads it again");
    expect(called("createOverpaymentAllocations")).toEqual([]);
    expect(liveAllocations()).toEqual([]);
    expect(row()).toMatchObject({ heldCents: 1_000, returningCents: 5_000, generation: 1, xeroAllocationId: removed });
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();

    // The next run finds the allocation gone, records that and keeps 10.00.
    hooks = {};
    calls = [];
    await returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    expect(called("createOverpaymentAllocations")[0]!.args[4]).toBe(cashSliceIdempotencyKey("slice_1", 1_000, 2));
    expect(liveAllocations()).toEqual([{ id: row().xeroAllocationId, cents: 1_000 }]);
    expect(row()).toMatchObject({ heldCents: 1_000, returningCents: 0, generation: 2 });
    expect(remainingCents()).toBe(9_000);
  });

  it("records the kept allocation it made when a hand-back lands meanwhile, so that restoration's return removes it by id", async () => {
    handedBackKeepingFee();
    // A second restoration moves another 10.00 to returning while Xero makes the kept allocation.
    hooks.createOverpaymentAllocations = async (send) => {
      const made = await send();
      Object.assign(row(), { heldCents: 1_000, returningCents: 1_000 });
      state.returns.push({ restorationCreditId: "restore_2", cashAllocationId: "slice_1", amountCents: 1_000 });
      return made;
    };

    await returnCashCreditForBooking(RETURN, { syncOperation: OPERATION });

    const interim = row().xeroAllocationId;
    expect(liveAllocations()).toEqual([{ id: interim, cents: 2_000 }]);
    // The new returning cents are NOT cleared: they are the second restoration's to return.
    expect(row()).toMatchObject({ heldCents: 1_000, returningCents: 1_000, generation: 2 });

    hooks = {};
    calls = [];
    await returnCashCreditForBooking({ ...RETURN, restorationCreditId: "restore_2" }, { syncOperation: OPERATION });

    expect(called("deleteOverpaymentAllocations")[0]!.args[2]).toBe(interim);
    expect(called("createOverpaymentAllocations")[0]!.args[4]).toBe(cashSliceIdempotencyKey("slice_1", 1_000, 3));
    expect(liveAllocations()).toEqual([{ id: row().xeroAllocationId, cents: 1_000 }]);
    expect(row().xeroAllocationId).not.toBe(interim);
    expect(row()).toMatchObject({ heldCents: 1_000, returningCents: 0, generation: 3 });
    expect(remainingCents()).toBe(9_000);
  });

  it("goes back to wait, raising no generation, when another run finished the slice first", async () => {
    handedBackInFull();
    hooks.deleteOverpaymentAllocations = async (send) => {
      const removed = await send();
      Object.assign(row(), { returningCents: 0, generation: 2, xeroAllocationId: null });
      return removed;
    };

    await expect(returnCashCreditForBooking(RETURN, { syncOperation: OPERATION })).rejects.toBeInstanceOf(XeroAppliedCreditOperationBusyError);

    expect(row()).toMatchObject({ heldCents: 0, returningCents: 0, generation: 2, xeroAllocationId: null });
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
  });
});
