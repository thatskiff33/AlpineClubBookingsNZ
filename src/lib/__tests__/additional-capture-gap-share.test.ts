/**
 * ALP-1328 (`INV-PAY-191`): how much of a card capture the shortfall's ("gap")
 * invoice may take, whichever request collected it, and what other changes'
 * own invoices claim of it first. The PostgreSQL proofs through the real edit
 * doors are `primary-invoice-edit-race.realdb.test.ts`'s.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { gapShareLessCreditRelease, gapShareOfCapture, readOtherInvoicesClaim, type GapShareCapture } from "@/lib/additional-capture-gap-share";
import { SUPPLEMENTARY_INVOICE_TAKEN_BACK_FROM_KEY } from "@/lib/supplementary-invoice-parked-from";

const RELEASE = "credit_released_outside_app";
const capture = (over: Partial<GapShareCapture> = {}): GapShareCapture => ({ amountCents: 7_000, carriedAskCents: 5_000, reason: null, bookingCancelled: false, ...over });
const NONE = { namedCents: 0, unlinkedCents: 0, stillToComeCents: 0, waitingOnIntentIds: [] };
const share = (over: Partial<Parameters<typeof gapShareOfCapture>[0]> = {}) =>
  gapShareOfCapture({ capture: capture(), changeId: "mod_later", gapBillsChange: false, claim: NONE, ...over });

describe("gapShareOfCapture", () => {
  it("gives one of the gap's own changes all of its capture, held, whatever else is unpaid or cancelled", () => {
    const own = { gapMayTakeCents: 7_000, heldForGap: true };
    expect(share({ gapBillsChange: true, claim: null })).toEqual(own);
    expect(share({ gapBillsChange: true, capture: capture({ bookingCancelled: true, carriedAskCents: 0 }) })).toEqual(own);
  });

  it("MUTATION: gives another change's capture at most what it carried, held", () => {
    expect(share()).toEqual({ gapMayTakeCents: 5_000, heldForGap: true });
    expect(share({ capture: capture({ carriedAskCents: 0 }) })).toEqual({ gapMayTakeCents: 0, heldForGap: false });
    expect(share({ capture: capture({ carriedAskCents: 9_000 }) })).toMatchObject({ gapMayTakeCents: 7_000 });
  });

  it("MUTATION: takes out of the carried money what other changes' invoices bill, linked to the capture or not", () => {
    expect(share({ claim: { ...NONE, namedCents: 2_000, unlinkedCents: 0 } })).toMatchObject({ gapMayTakeCents: 3_000, heldForGap: true });
    expect(share({ claim: { ...NONE, namedCents: 0, unlinkedCents: 2_000 } })).toMatchObject({ gapMayTakeCents: 3_000 });
    expect(share({ claim: { ...NONE, namedCents: 3_000, unlinkedCents: 2_000 } })).toEqual({ gapMayTakeCents: 0, heldForGap: false });
  });

  it("MUTATION: gives nothing on a cancelled booking, or where an invoice's figure cannot be read", () => {
    expect(share({ capture: capture({ bookingCancelled: true }) })).toEqual({ gapMayTakeCents: 0, heldForGap: false });
    expect(share({ claim: null })).toEqual({ gapMayTakeCents: 0, heldForGap: false });
  });

  it("MUTATION: a capture naming no change may give all of it, held only where it carried some, and none beside an unlinked invoice", () => {
    const unnamed = (over: Partial<GapShareCapture>, claim = NONE) => share({ changeId: null, capture: capture(over), claim });
    expect(unnamed({ carriedAskCents: 0 })).toEqual({ gapMayTakeCents: 7_000, heldForGap: false });
    expect(unnamed({})).toEqual({ gapMayTakeCents: 7_000, heldForGap: true });
    expect(unnamed({}, { ...NONE, namedCents: 2_000 })).toMatchObject({ gapMayTakeCents: 5_000 });
    expect(unnamed({}, { ...NONE, unlinkedCents: 1 })).toEqual({ gapMayTakeCents: 0, heldForGap: false });
  });

  it("MUTATION: a credit-release request names no change but is not unnamed: only what it carried", () => {
    expect(share({ changeId: null, capture: capture({ reason: RELEASE }) })).toMatchObject({ gapMayTakeCents: 5_000 });
  });
});

describe("gapShareLessCreditRelease", () => {
  const five = { gapMayTakeCents: 5_000, heldForGap: true, gapBillsChange: false };

  it("MUTATION: takes released credit the capture carried out of the share", () => {
    expect(gapShareLessCreditRelease(five, capture(), 2_000)).toEqual({ gapMayTakeCents: 3_000, heldForGap: true });
    expect(gapShareLessCreditRelease(five, capture(), 5_000)).toEqual({ gapMayTakeCents: 0, heldForGap: false });
  });

  it("takes it out of the first invoice's limit too, where there is one", () => {
    expect(gapShareLessCreditRelease({ ...five, gapMayTakeCents: 6_000, primaryMayTakeCents: 5_000 }, capture(), 2_000)).toEqual({ gapMayTakeCents: 4_000, heldForGap: true, primaryMayTakeCents: 3_000 });
  });

  it("MUTATION: a release request's own money was never carried, so it stays out of the sum", () => {
    expect(gapShareLessCreditRelease(five, capture({ reason: RELEASE }), 2_000)).toEqual({ gapMayTakeCents: 5_000, heldForGap: true });
    expect(gapShareLessCreditRelease(five, capture({ reason: RELEASE }), 3_000)).toEqual({ gapMayTakeCents: 4_000, heldForGap: true });
  });

  it("leaves the gap's own change as it was", () => {
    expect(gapShareLessCreditRelease({ ...five, gapBillsChange: true }, capture(), 5_000)).toEqual({ gapMayTakeCents: 5_000, heldForGap: true });
  });
});

describe("readOtherInvoicesClaim", () => {
  type Row = { status?: string; localId?: string; localModel?: string; payload?: Record<string, unknown>; cents?: number };
  let rows: unknown[];
  let requests: Array<{ status: string; stripePaymentIntentId: string; bookingModificationId: string | null; reason: null }>;
  const store = {
    xeroSyncOperation: { findMany: vi.fn(async () => rows) },
    paymentTransaction: { findMany: vi.fn(async () => requests) },
  };
  const invoice = ({ status = "SUCCEEDED", localModel = "BookingModification", localId = "mod_other", cents = 2_000, payload = {} }: Row = {}) => ({
    status,
    localModel,
    localId,
    requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "booking_1", bookingModificationId: localId, priceDiffCents: cents, changeFeeCents: 0, recordPayment: true, ...payload },
  });
  const request = (intent: string, status: string, change: string | null = null) => ({ status, stripePaymentIntentId: intent, bookingModificationId: change, reason: null });
  const claim = () => readOtherInvoicesClaim({ bookingId: "booking_1", paymentIntentId: "pi_capture", changeId: "mod_later" }, store as never);

  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    requests = [request("pi_earlier", "FAILED", "mod_other"), request("pi_capture", "SUCCEEDED", "mod_later"), request("pi_next", "PENDING", "mod_next")];
  });

  it("reserves a change paid twice for the taken-back alert, not the first invoice", async () => {
    requests[0] = request("pi_earlier", "SUCCEEDED", "mod_other");
    rows = [invoice({ payload: { paymentIntentId: "pi_earlier", [SUPPLEMENTARY_INVOICE_TAKEN_BACK_FROM_KEY]: "pi_capture" } })];
    expect(await claim()).toEqual({ ...NONE, namedCents: 2_000 });
  });

  it("counts an invoice naming the capture as linked, paid or not", async () => {
    rows = [invoice({ payload: { paymentIntentId: "pi_capture" } }), invoice({ localId: "mod_second", cents: 500, payload: { paymentIntentId: "pi_capture", recordPayment: false } })];
    expect(await claim()).toMatchObject({ namedCents: 2_500, unlinkedCents: 0 });
  });

  it.each([
    ["one waiting on an earlier request that was never paid", { status: "WAITING_PAYMENT", payload: { paymentIntentId: "pi_earlier" } }],
    ["one waiting on a request the ledger does not hold", { status: "WAITING_PAYMENT", payload: { paymentIntentId: "pi_unknown" } }],
    ["one raised unpaid that names no payment", { payload: { recordPayment: false } }],
    ["one retired while it waited, with none in its place", { status: "CANCELLED", payload: { paymentIntentId: "pi_earlier" } }],
    ["a second ask of another change", { localModel: "ManualRefundTask", localId: "task_1", payload: { bookingModificationId: "mod_other", recordPayment: false } }],
  ] satisfies Array<[string, Row]>)("MUTATION: counts %s as unlinked", async (_which, row) => {
    rows = [invoice(row)];
    expect(await claim()).toMatchObject({ namedCents: 0, unlinkedCents: 2_000 });
  });

  it.each([
    ["the gap's own", { payload: { primaryInvoiceGap: true, recordPayment: false } }],
    ["the capture's own change's", { localId: "mod_later", payload: { recordPayment: false } }],
    ["one a later request will pay", { status: "WAITING_PAYMENT", payload: { paymentIntentId: "pi_next" } }],
    ["one that records a payment and names none", {}],
  ] satisfies Array<[string, Row]>)("MUTATION: does not count %s", async (_which, row) => {
    rows = [invoice(row)];
    expect(await claim()).toMatchObject({ namedCents: 0, unlinkedCents: 0 });
  });

  it("MUTATION: an earlier captured request pays the invoice naming it once released, never one still waiting on it", async () => {
    requests[0] = request("pi_earlier", "SUCCEEDED", "mod_other");
    rows = [invoice({ payload: { paymentIntentId: "pi_earlier" } })];
    expect(await claim()).toMatchObject({ namedCents: 0, unlinkedCents: 0 });
    // Superseded and then captured: that money goes back, so the invoice is still to be paid.
    rows = [invoice({ status: "WAITING_PAYMENT", payload: { paymentIntentId: "pi_earlier" } })];
    expect(await claim()).toMatchObject({ namedCents: 0, unlinkedCents: 2_000 });
  });

  it("MUTATION: an unpaid invoice naming none is its own change's captured request's to pay", async () => {
    requests[0] = request("pi_earlier", "SUCCEEDED", "mod_other");
    rows = [invoice({ payload: { recordPayment: false } })];
    expect(await claim()).toMatchObject({ namedCents: 0, unlinkedCents: 0 });
  });

  it("MUTATION: a retired invoice does not count beside a live one for the same change", async () => {
    rows = [invoice({ status: "CANCELLED", payload: { paymentIntentId: "pi_earlier" } }), invoice({ payload: { paymentIntentId: "pi_capture" } })];
    expect(await claim()).toMatchObject({ namedCents: 2_000, unlinkedCents: 0 });
  });

  it("MUTATION: a retired invoice claims its cents, but is never still to come: only its own request's capture revives it", async () => {
    for (const lastErrorCode of ["STALE_WAITING_PAYMENT", "STALE_WAITING_PAYMENT_CAPTURED"]) {
      rows = [{ ...invoice({ status: "CANCELLED", payload: { paymentIntentId: "pi_earlier" } }), lastErrorCode }];
      expect(await claim()).toEqual({ ...NONE, unlinkedCents: 2_000 });
    }
    // Naming this capture, it is the one this capture's release revives.
    rows = [invoice({ status: "CANCELLED", payload: { paymentIntentId: "pi_capture" } })];
    expect(await claim()).toEqual({ ...NONE, namedCents: 2_000 });
  });

  it("MUTATION: answers null where an invoice it must count has no readable figure", async () => {
    rows = [{ ...invoice(), requestPayload: { bookingId: "booking_1", recordPayment: false } }];
    expect(await claim()).toBeNull();
  });

  it("MUTATION: names the earlier requests those unlinked ones still wait on, so the receipt can let them follow the money", async () => {
    rows = [
      invoice({ status: "WAITING_PAYMENT", payload: { paymentIntentId: "pi_earlier" } }),
      invoice({ localId: "mod_second", status: "WAITING_PAYMENT", payload: { paymentIntentId: "pi_capture" } }),
      invoice({ localId: "mod_third", payload: { recordPayment: false } }),
    ];
    expect(await claim()).toEqual({ namedCents: 2_000, unlinkedCents: 4_000, stillToComeCents: 2_000, waitingOnIntentIds: ["pi_earlier"] });
  });

  it("asks only for live invoices of the booking and those retired while they waited", async () => {
    await claim();
    expect(store.xeroSyncOperation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          queueType: "SUPPLEMENTARY_INVOICE",
          requestPayload: { path: ["bookingId"], equals: "booking_1" },
          OR: [{ status: { not: "CANCELLED" } }, { lastErrorCode: { in: ["STALE_WAITING_PAYMENT", "STALE_WAITING_PAYMENT_CAPTURED"] } }],
        },
      }),
    );
  });
});
