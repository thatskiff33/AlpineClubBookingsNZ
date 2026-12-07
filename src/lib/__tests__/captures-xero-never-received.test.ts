import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

/**
 * #4322 (`INV-PAY-110`, `INV-SSOT`): the one classifier of the card captures a
 * booking's Xero invoice never received. Positive evidence first, the
 * recorder's veto last, and no read where there is nothing to decide. The
 * real-PostgreSQL proof is `unreceived-capture-refund-note.realdb.test.ts`.
 */
const { duplicates, recorder, receiptInvoice, sweepInvoice, feeAtLink, warn } = vi.hoisted(() => ({
  duplicates: vi.fn(), recorder: vi.fn(), receiptInvoice: vi.fn(), sweepInvoice: vi.fn(), feeAtLink: vi.fn(), warn: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { warn } }));
vi.mock("@/lib/duplicate-capture-ownership", () => ({ listDuplicateCaptureRefundIntentIds: duplicates }));
vi.mock("@/lib/additional-capture-recorder", () => ({ readCaptureRecorder: recorder }));
vi.mock("@/lib/additional-capture-receipt-link", () => ({
  findAdditionalCaptureReceiptInvoiceId: receiptInvoice,
  captureChangeId: (row: { bookingModificationId: string | null }) => row.bookingModificationId,
}));
vi.mock("@/lib/credit-release-xero-payment", () => ({ readCreditReleaseReceiptInvoiceId: sweepInvoice }));
vi.mock("@/lib/xero-primary-invoice-gap-anchors", () => ({ readPrimaryInvoiceFeeAtLink: feeAtLink }));

import { findCapturesXeroNeverReceived } from "@/lib/captures-xero-never-received";

const PAYMENT = { id: "payment_1", bookingId: "booking_1" };
type Capture = { stripePaymentIntentId: string; kind: string; source: string; bookingModificationId: string | null; reason: string | null };

const state = {
  payment: { source: "STRIPE", xeroInvoiceId: "inv_primary" as string | null },
  captures: [] as Capture[],
  superseded: [] as string[],
  createQueuedAt: new Date("2026-06-30T00:00:00.000Z"),
  refundsRecordedAt: [] as Date[],
};
const paymentFindUnique = vi.fn(async () => state.payment);
const captureFindMany = vi.fn(async ({ where }: { where: { stripePaymentIntentId: { in: string[] } } }) =>
  state.captures.filter((row) => where.stripePaymentIntentId.in.includes(row.stripePaymentIntentId)),
);
const supersededFindMany = vi.fn(async ({ where }: { where: { paymentIntentId: { in: string[] } } }) =>
  state.superseded.filter((intent) => where.paymentIntentId.in.includes(intent)).map((paymentIntentId) => ({ paymentIntentId })),
);
const createFindUnique = vi.fn(async () => ({ createdAt: state.createQueuedAt }));
const refundFindMany = vi.fn(async () => state.refundsRecordedAt.map((createdAt) => ({ createdAt })));
const db = {
  payment: { findUnique: paymentFindUnique },
  xeroSyncOperation: { findUnique: createFindUnique },
  paymentRefund: { findMany: refundFindMany },
  paymentTransaction: { findMany: captureFindMany },
  paymentRecoveryOperation: { findMany: supersededFindMany },
} as unknown as Prisma.TransactionClient;

const primary = (stripePaymentIntentId: string): Capture => ({ stripePaymentIntentId, kind: "PRIMARY", source: "STRIPE", bookingModificationId: null, reason: null });
const ask = async (...intents: string[]) => [...(await findCapturesXeroNeverReceived(PAYMENT, intents, db))];

beforeEach(() => {
  state.payment = { source: "STRIPE", xeroInvoiceId: "inv_primary" };
  state.captures = [primary("pi_settling"), primary("pi_other")];
  state.superseded = [];
  state.refundsRecordedAt = [];
  for (const mock of [paymentFindUnique, captureFindMany, supersededFindMany, createFindUnique, refundFindMany]) mock.mockClear();
  duplicates.mockReset().mockResolvedValue([]);
  recorder.mockReset().mockResolvedValue({ kind: "receipt", alreadyRecordedCents: 0 });
  receiptInvoice.mockReset().mockResolvedValue(null);
  sweepInvoice.mockReset().mockResolvedValue(null);
  feeAtLink.mockReset().mockResolvedValue({ operationId: "op_create", atLink: { paymentIntentIdsRecordedAtLink: ["pi_settling"] } });
  warn.mockReset();
});

describe("findCapturesXeroNeverReceived", () => {
  it("reads nothing where no capture is asked about", async () => {
    expect(await ask()).toEqual([]);
    expect(paymentFindUnique).not.toHaveBeenCalled();
    expect(duplicates).not.toHaveBeenCalled();
    expect(captureFindMany).not.toHaveBeenCalled();
  });

  describe("positive evidence", () => {
    it("names a capture a duplicate-capture refund owns, at any status, and only if asked about", async () => {
      duplicates.mockResolvedValue(["pi_other", "pi_elsewhere"]);
      expect(await ask("pi_other", "pi_settling")).toEqual([["pi_other", "duplicate-refund"]]);
      expect(duplicates).toHaveBeenCalledExactlyOnceWith({ bookingId: "booking_1", store: db });
    });

    it("names a superseded intent's refund on a bank transfer, with or without an invoice", async () => {
      state.payment = { source: "INTERNET_BANKING", xeroInvoiceId: null };
      state.superseded = ["pi_other"];
      expect(await ask("pi_other")).toEqual([["pi_other", "superseded-on-bank-transfer"]]);
      expect(supersededFindMany).toHaveBeenCalledExactlyOnceWith({
        where: { bookingId: "booking_1", type: "REFUND_SUPERSEDED_PAYMENT", paymentIntentId: { in: ["pi_other"] } },
        select: { paymentIntentId: true },
      });
      expect(feeAtLink).not.toHaveBeenCalled();
    });

    it("does not read a superseded-intent refund as evidence on a card payment", async () => {
      state.payment = { source: "STRIPE", xeroInvoiceId: null };
      state.superseded = ["pi_other"];
      expect(await ask("pi_other")).toEqual([]);
      expect(supersededFindMany).not.toHaveBeenCalled();
    });

    it("names a primary card capture absent from the list of captures the invoice's payment recorded", async () => {
      expect(await ask("pi_settling", "pi_other")).toEqual([["pi_other", "not-on-invoice"]]);
      expect(feeAtLink).toHaveBeenCalledExactlyOnceWith("booking_1", "inv_primary", db);
    });

    it("names the more specific reason first: duplicate refund, then superseded intent, then the list", async () => {
      state.payment = { source: "INTERNET_BANKING", xeroInvoiceId: "inv_primary" };
      state.captures = [primary("pi_duplicate"), primary("pi_superseded"), primary("pi_other")];
      state.superseded = ["pi_duplicate", "pi_superseded"];
      duplicates.mockResolvedValue(["pi_duplicate"]);
      feeAtLink.mockResolvedValue({ atLink: { paymentIntentIdsRecordedAtLink: [] } });
      expect(await ask("pi_duplicate", "pi_superseded", "pi_other")).toEqual([
        ["pi_duplicate", "duplicate-refund"],
        ["pi_superseded", "superseded-on-bank-transfer"],
        ["pi_other", "not-on-invoice"],
      ]);
    });
  });

  describe("no evidence: read as before", () => {
    it("an invoice linked with no stored list", async () => {
      feeAtLink.mockResolvedValue({ atLink: {} });
      expect(await ask("pi_other")).toEqual([]);
      feeAtLink.mockResolvedValue(null);
      expect(await ask("pi_other")).toEqual([]);
    });

    it("no invoice at all: the list is not looked for", async () => {
      state.payment = { source: "STRIPE", xeroInvoiceId: null };
      expect(await ask("pi_other")).toEqual([]);
      expect(feeAtLink).not.toHaveBeenCalled();
    });

    it("a change payment's capture, and a capture with no row on the payment", async () => {
      state.captures = [{ ...primary("pi_change"), kind: "ADDITIONAL", bookingModificationId: "mod_1" }];
      expect(await ask("pi_change", "pi_unknown")).toEqual([]);
      expect(feeAtLink).not.toHaveBeenCalled();
    });

    it("no candidate: the recorder is never read", async () => {
      expect(await ask("pi_settling")).toEqual([]);
      expect(recorder).not.toHaveBeenCalled();
      expect(receiptInvoice).not.toHaveBeenCalled();
      expect(sweepInvoice).not.toHaveBeenCalled();
    });
  });

  describe("the recorder's veto", () => {
    it("asks the recorder about each candidate, on the caller's client", async () => {
      await ask("pi_other");
      expect(recorder).toHaveBeenCalledExactlyOnceWith(
        { bookingId: "booking_1", primaryInvoiceId: "inv_primary", paymentIntentId: "pi_other", bookingModificationId: null },
        db,
      );
      expect(receiptInvoice).toHaveBeenCalledExactlyOnceWith("pi_other", db);
      expect(sweepInvoice).toHaveBeenCalledExactlyOnceWith("pi_other", db);
    });

    it("asks with no invoice id where the payment has none", async () => {
      state.payment = { source: "STRIPE", xeroInvoiceId: null };
      duplicates.mockResolvedValue(["pi_other"]);
      expect(await ask("pi_other")).toEqual([["pi_other", "duplicate-refund"]]);
      expect(recorder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ primaryInvoiceId: "" }), db);
    });

    it.each(["primary-invoice", "credit-release-sweep", "supplementary-invoice", "kept-late-capture-invoice"])(
      "MUTATION: drops a candidate %s recorded",
      async (kind) => {
        duplicates.mockResolvedValue(["pi_other"]);
        recorder.mockResolvedValue({ kind });
        expect(await ask("pi_other")).toEqual([]);
        expect(warn).not.toHaveBeenCalled();
      },
    );

    describe("a duplicate refunded before the invoice was built (on its list at nothing)", () => {
      beforeEach(() => {
        duplicates.mockResolvedValue(["pi_other"]);
        recorder.mockResolvedValue({ kind: "primary-invoice" });
      });

      it("MUTATION: keeps it where the link stored it as refunded in full at the build", async () => {
        feeAtLink.mockResolvedValue({
          operationId: "op_create",
          atLink: { paymentIntentIdsRecordedAtLink: ["pi_settling", "pi_other"], paymentIntentIdsRefundedAtBuild: ["pi_other"] },
        });
        expect(await ask("pi_other")).toEqual([["pi_other", "duplicate-refund"]]);
      });

      it("MUTATION: keeps it on an older link where every refund was recorded before the create was queued", async () => {
        state.refundsRecordedAt = [new Date("2026-06-29T23:59:00.000Z")];
        expect(await ask("pi_other")).toEqual([["pi_other", "duplicate-refund"]]);
        expect(createFindUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: "op_create" }, select: { createdAt: true } });
      });

      it("MUTATION: a stored list that leaves it off is the whole answer, empty too: no timestamp is read", async () => {
        state.refundsRecordedAt = [new Date("2026-06-29T23:59:00.000Z")];
        for (const refundedAtBuild of [[], ["pi_third"]]) {
          feeAtLink.mockResolvedValue({
            operationId: "op_create",
            atLink: { paymentIntentIdsRecordedAtLink: ["pi_settling", "pi_other"], paymentIntentIdsRefundedAtBuild: refundedAtBuild },
          });
          expect(await ask("pi_other")).toEqual([]);
        }
        expect(createFindUnique).not.toHaveBeenCalled();
        expect(refundFindMany).not.toHaveBeenCalled();
      });

      it("drops it where any refund was recorded after the create was queued", async () => {
        state.refundsRecordedAt = [new Date("2026-06-29T23:59:00.000Z"), new Date("2026-06-30T00:00:00.000Z")];
        expect(await ask("pi_other")).toEqual([]);
      });

      it("drops it where the link's figures cannot be read", async () => {
        feeAtLink.mockResolvedValue(null);
        state.refundsRecordedAt = [new Date("2026-06-29T23:59:00.000Z")];
        expect(await ask("pi_other")).toEqual([]);
      });

      it("still drops it where its receipt is linked", async () => {
        state.refundsRecordedAt = [new Date("2026-06-29T23:59:00.000Z")];
        receiptInvoice.mockResolvedValue("inv_receipt");
        expect(await ask("pi_other")).toEqual([]);
      });
    });

    it("MUTATION: drops a candidate whose receipt is linked or planned", async () => {
      receiptInvoice.mockResolvedValue("inv_primary");
      expect(await ask("pi_other")).toEqual([]);
    });

    it("MUTATION: drops a candidate the credit-release sweep recorded", async () => {
      sweepInvoice.mockResolvedValue("inv_primary");
      expect(await ask("pi_other")).toEqual([]);
    });

    it("drops and logs a capture another writer recorded part of: the split is never guessed", async () => {
      recorder.mockResolvedValue({ kind: "receipt", alreadyRecordedCents: 2500 });
      expect(await ask("pi_other")).toEqual([]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { bookingId: "booking_1", paymentId: "payment_1", paymentIntentId: "pi_other", reason: "not-on-invoice", alreadyRecordedCents: 2500 },
        expect.stringContaining("the split is not guessed"),
      );
    });

    it("drops and logs a capture whose recorded share cannot be read", async () => {
      recorder.mockResolvedValue({ kind: "receipt", alreadyRecordedCents: 0, namingUnreadable: true });
      expect(await ask("pi_other")).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
