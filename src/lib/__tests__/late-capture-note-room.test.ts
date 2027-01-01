import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5343 (`INV-PAY-110`): A CARD REFUND'S OWN NOTE NAMING A LATE CAPTURE IS
 * HELD TO WHAT THE CAPTURE'S RECEIPT RECORDED, whichever order the notes are
 * sent in. An $80 capture on a bank transfer whose receipt recorded $50 is
 * refunded $20 (r1) then $60 (r2); each refund's note is a row of its own
 * (`cardRefundId`).
 *
 * The cap (`capLateCaptureCardRefundNoteCents`) and the noted sum
 * (`sumLateCaptureNotedCents`) are the real ones, over an in-memory store of
 * the payment's note rows; so is the note writer's ask
 * (`noteLateCaptureRefunds`). ONE SEAM IS A MODEL: a note's send, which bills
 * min(asked, the cap over the refund's own share) and records that amount on
 * its row as the executed payload does. `late-capture-refund-execution-cap.test.ts`
 * pins the real executor's call to the cap, and
 * `late-capture-card-refund-note-cap.realdb.test.ts` the enqueue and the send
 * on PostgreSQL.
 */

type NoteRow = {
  id: string;
  createdAt: Date;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  queueType: string | null;
  xeroObjectId: string | null;
  lastErrorCode: string | null;
  manuallyResolvedAt: Date | null;
  correlationKey: string | null;
  requestPayload: Record<string, unknown>;
};

const state = vi.hoisted(() => ({
  notes: [] as NoteRow[],
  refunds: [] as Array<{ stripeRefundId: string; amountCents: number }>,
  recordedCents: 5000 as number | null,
  lateCapture: true,
  links: [] as Array<{ localId: string; xeroObjectId: string; xeroObjectNumber: string | null; active: boolean; metadata: Record<string, unknown> }>,
}));

function matchesNoteWhere(row: NoteRow, where: Record<string, unknown>): boolean {
  if (row.status === "CANCELLED") return false;
  const or = where.OR as Array<{ queueType: string | null }> | undefined;
  const queueTypes = or ? or.map((branch) => branch.queueType) : [where.queueType as string];
  if (!queueTypes.includes(row.queueType)) return false;
  const intent = where.requestPayload as { equals?: string } | undefined;
  return intent?.equals === undefined || row.requestPayload.paymentIntentId === intent.equals;
}

vi.mock("@/lib/prisma", () => ({
  prisma: {
    payment: { findUnique: async () => ({ source: "INTERNET_BANKING" }) },
    paymentRefund: {
      findMany: async () =>
        state.refunds.map((refund, index) => ({
          ...refund,
          status: "succeeded",
          stripeCreatedAt: new Date(Date.UTC(2026, 5, 20 + index)),
          createdAt: new Date(Date.UTC(2026, 5, 20 + index)),
        })),
    },
    xeroSyncOperation: { findMany: async ({ where }: { where: Record<string, unknown> }) => state.notes.filter((row) => matchesNoteWhere(row, where)) },
    xeroObjectLink: { findMany: async () => state.links },
  },
}));
vi.mock("@/lib/late-capture-xero-receipt", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/late-capture-xero-receipt")),
  findLateCapturePaymentIntents: async (intents: string[]) => new Set(state.lateCapture ? intents : []),
  readLateCaptureXeroReceipt: async () => ({ kind: "recorded", invoiceId: "inv_receipt", recordedCents: state.recordedCents }),
}));
vi.mock("@/lib/card-refund-own-note-share", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-own-note-share")),
  cardRefundNoteCutoverSeconds: async () => null,
}));
const enqueue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroRefundCreditNoteOperation: enqueue,
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn(),
}));
vi.mock("@/lib/xero-token-store", () => ({ isXeroConnected: async () => false }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { capLateCaptureCardRefundNoteCents, sumLateCaptureNotedCents } from "@/lib/late-capture-note-room";
import { noteLateCaptureRefunds } from "@/lib/late-capture-refund-credit-note";
import { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { prisma } from "@/lib/prisma";

const R1 = "re_1";
const R2 = "re_2";

/** A refund's own note row as the enqueue queues it. */
function queue(cardRefundId: string, cents: number): NoteRow {
  const row: NoteRow = {
    id: `op_${state.notes.length + 1}`,
    createdAt: new Date(Date.UTC(2026, 5, 20, 0, state.notes.length)),
    status: "PENDING",
    queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE,
    xeroObjectId: null,
    lastErrorCode: null,
    manuallyResolvedAt: null,
    correlationKey: `payment:payment_1:refund-credit-note:card-refund:${cardRefundId}:0:v3`,
    requestPayload: { queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE, refundAmountCents: cents, paymentIntentId: "pi_late", cardRefundId },
  };
  state.notes.push(row);
  return row;
}

/** An officer's Retry of a failed row: a new row with no queue type, carrying the same refund and capture. */
function retryOf(failed: NoteRow): NoteRow {
  const row: NoteRow = { ...failed, id: `op_${state.notes.length + 1}`, createdAt: new Date(Date.UTC(2026, 5, 20, 0, state.notes.length)), status: "PENDING", queueType: null };
  state.notes.push(row);
  return row;
}

/** The refund's own share, as `readCardRefundNoteShare` reads it: its amount less its own notes in Xero. */
function shareOf(cardRefundId: string) {
  const amountCents = state.refunds.find((refund) => refund.stripeRefundId === cardRefundId)?.amountCents ?? 0;
  const coveredCents = state.notes
    .filter((row) => row.requestPayload.cardRefundId === cardRefundId && row.xeroObjectId)
    .reduce((sum, row) => sum + Math.round(((row.requestPayload.allocation as { amount: number }).amount) * 100), 0);
  return { coveredCents, uncoveredCents: Math.max(0, amountCents - coveredCents) };
}

/** THE MODEL: a row's send - what it bills, recorded on the row as the executed payload records it. */
async function send(row: NoteRow): Promise<number> {
  const cardRefundId = row.requestPayload.cardRefundId as string;
  const asked = row.requestPayload.refundAmountCents as number;
  const room = await capLateCaptureCardRefundNoteCents(prisma as never, "payment_1", "pi_late", cardRefundId, shareOf(cardRefundId));
  const cents = Math.min(asked, room);
  row.status = "SUCCEEDED";
  if (cents > 0) {
    row.xeroObjectId = `cn_${row.id}`;
    row.requestPayload = { allocation: { amount: cents / 100 }, paymentIntentId: "pi_late", cardRefundId };
  } else {
    row.requestPayload = { ...row.requestPayload, skippedNothingUncovered: true };
  }
  return cents;
}

const sentCents = () =>
  state.notes.filter((row) => row.xeroObjectId).reduce((sum, row) => sum + Math.round(((row.requestPayload.allocation as { amount: number }).amount) * 100), 0);

beforeEach(() => {
  state.notes = [];
  state.refunds = [
    { stripeRefundId: R1, amountCents: 2000 },
    { stripeRefundId: R2, amountCents: 6000 },
  ];
  state.recordedCents = 5000;
  state.lateCapture = true;
  state.links = [];
  enqueue.mockReset().mockResolvedValue({ queueOperationId: "op_new" });
});

describe("capLateCaptureCardRefundNoteCents: a capture recorded as $50 of $80 (#5343)", () => {
  for (const order of [[R2, R1], [R1, R2]]) {
    it(`MUTATION: r2's note queued for $50 before r1 was visible, r1's for $20 beside it - sent ${order.join(" then ")}, Xero gets $50 in all`, async () => {
      // Two note calls at once: one saw only r2 (capped at $50), the other only r1.
      const rows = new Map([
        [R2, queue(R2, 5000)],
        [R1, queue(R1, 2000)],
      ]);
      for (const refund of order) await send(rows.get(refund)!);
      expect(sentCents()).toBe(5000);
    });
  }

  it("a note queued before the cap for its whole $60 refund sends $50", async () => {
    await expect(send(queue(R2, 6000))).resolves.toBe(5000);
  });

  it("MUTATION: the row being sent never holds its own refund back - an officer's retry of r1's failed note sends its $20", async () => {
    const failed = queue(R1, 2000);
    await send(queue(R2, 3000));
    failed.status = "FAILED";
    await expect(send(retryOf(failed))).resolves.toBe(2000);
    expect(sentCents()).toBe(5000);
  });

  it("MUTATION: an uncapped receipt leaves the refund's own share as it was, whatever else names the capture", async () => {
    state.recordedCents = null;
    // An older release's capture-wide note answered more than r1 (the planner takes that off r2's ask, not the cap).
    const legacy = queue(R1, 4000);
    legacy.requestPayload = { queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE, refundAmountCents: 4000, paymentIntentId: "pi_late" };
    legacy.correlationKey = "payment:payment_1:refund-credit-note:4000:v2";
    await expect(capLateCaptureCardRefundNoteCents(prisma as never, "payment_1", "pi_late", R2, { coveredCents: 0, uncoveredCents: 6000 })).resolves.toBe(6000);
  });

  it("a payment intent that is no late capture is never capped", async () => {
    state.lateCapture = false;
    await expect(capLateCaptureCardRefundNoteCents(prisma as never, "payment_1", "pi_late", R2, { coveredCents: 0, uncoveredCents: 6000 })).resolves.toBe(6000);
  });
});

describe("a sibling's note that never lands is still asked for (#5343, owner note 6)", () => {
  async function r2SentCappedBesideR1() {
    const r1 = queue(R1, 2000);
    await expect(send(queue(R2, 5000))).resolves.toBe(3000);
    return r1;
  }

  it("r1's row CANCELLED: the capture's next note call asks $20 on r1", async () => {
    const r1 = await r2SentCappedBesideR1();
    r1.status = "CANCELLED";
    await expect(sumLateCaptureNotedCents(prisma as never, "payment_1", "pi_late")).resolves.toBe(3000);
    await expect(noteLateCaptureRefunds({ paymentId: "payment_1", paymentIntentId: "pi_late" })).resolves.toBe("queued");
    expect(enqueue.mock.calls.map(([, cents, options]) => [options.cardRefundId, cents])).toEqual([[R1, 2000]]);
  });

  it("r1's row FAILED: it still counts as asked for, so nothing new is queued, and its retry sends $20", async () => {
    const r1 = await r2SentCappedBesideR1();
    r1.status = "FAILED";
    await expect(noteLateCaptureRefunds({ paymentId: "payment_1", paymentIntentId: "pi_late" })).resolves.toBe("nothing-owed");
    expect(enqueue).not.toHaveBeenCalled();
    await expect(send(retryOf(r1))).resolves.toBe(2000);
    expect(sentCents()).toBe(5000);
  });
});

describe("#6010: the note writer never asks again for a note Xero voided", () => {
  /** r1's own $20 note sent, then Xero moved it to `status`; `active` is whether its link is still on. */
  async function r1NoteLinked(status: string, active: boolean) {
    state.refunds = [{ stripeRefundId: R1, amountCents: 2000 }];
    const r1 = queue(R1, 2000);
    await expect(send(r1)).resolves.toBe(2000);
    state.links = [{ localId: "payment_1", xeroObjectId: r1.xeroObjectId!, xeroObjectNumber: null, active, metadata: { amountCents: 2000, paymentIntentId: "pi_late", cardRefundId: R1, status } }];
  }

  it.each([
    ["voided, its link switched off", "VOIDED", false],
    ["voided, its link still active before the nightly cleanup", "VOIDED", true],
    ["live", "AUTHORISED", true],
  ] as const)("MUTATION: a note %s still counts as asked, by the noted sum and the plan alike", async (_name, status, active) => {
    await r1NoteLinked(status, active);
    await expect(sumLateCaptureNotedCents(prisma as never, "payment_1", "pi_late")).resolves.toBe(2000);
    await expect(noteLateCaptureRefunds({ paymentId: "payment_1", paymentIntentId: "pi_late" })).resolves.toBe("nothing-owed");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("MUTATION: nor is it raised with a later refund of the same capture, which asks for its own amount only", async () => {
    await r1NoteLinked("VOIDED", false);
    state.refunds.push({ stripeRefundId: R2, amountCents: 1000 });
    await expect(noteLateCaptureRefunds({ paymentId: "payment_1", paymentIntentId: "pi_late" })).resolves.toBe("queued");
    expect(enqueue.mock.calls.map(([, cents, options]) => [options.cardRefundId, cents])).toEqual([[R2, 1000]]);
  });

  it("MUTATION: a FAILED original whose retry's note Xero voided still counts as asked: a later refund's room is its own", async () => {
    // A capture recorded as $30 of its $80: r1's $20 leaves $10 of room, which is r2's.
    state.recordedCents = 3000;
    state.refunds = [{ stripeRefundId: R1, amountCents: 2000 }];
    const failed = queue(R1, 2000);
    failed.status = "FAILED";
    const retried = retryOf(failed);
    await expect(send(retried)).resolves.toBe(2000);
    state.links = [{ localId: "payment_1", xeroObjectId: retried.xeroObjectId!, xeroObjectNumber: null, active: false, metadata: { amountCents: 2000, paymentIntentId: "pi_late", cardRefundId: R1, status: "VOIDED" } }];
    state.refunds.push({ stripeRefundId: R2, amountCents: 1000 });
    await expect(noteLateCaptureRefunds({ paymentId: "payment_1", paymentIntentId: "pi_late" })).resolves.toBe("queued");
    expect(enqueue.mock.calls.map(([, cents, options]) => [options.cardRefundId, cents])).toEqual([[R2, 1000]]);
  });
});
