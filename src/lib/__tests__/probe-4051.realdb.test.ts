import http from "node:http";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { AccountingApi } from "xero-node";
import { FROZEN_TEST_CLOCK_BASE_ISO } from "./helpers/clock";
import { declareEnvironmentRoleForSuite } from "./helpers/environment-role";
import { cleanHistories, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { fakeXero, officerRetry, paidCardBooking, runOutboxRow, xeroRefusal, drainOfficerRetries, type SentDocument } from "./support/xero-queued-request-fixtures";
const PREFIX = "race-p4051-";
const names = historyNames(PREFIX);
let prisma: PrismaClient; let seq = 0;
import { appendFileSync } from "node:fs";
const out = (l: string, v: unknown) => appendFileSync("/tmp/scratch/findings.txt", `${l}: ${JSON.stringify(v)}\n`);
describe("probe 4051", { timeout: 180_000 }, () => {
  const sent: SentDocument[] = []; const refuse = new Map<string, () => Error>();
  let role: { restore(): void };
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
    ({ prisma } = await import("@/lib/prisma"));
    await cleanHistories(prisma, PREFIX); await seedHistoryFixtures(prisma, PREFIX);
    role = declareEnvironmentRoleForSuite("production");
  }, 120_000);
  beforeEach(async () => { vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO)); sent.length = 0; refuse.clear(); await fakeXero(PREFIX, sent, refuse); });
  afterEach(async () => { vi.restoreAllMocks(); await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } }); await prisma.xeroSyncOperation.deleteMany({}); });
  afterAll(async () => { role?.restore(); await cleanHistories(prisma, PREFIX); }, 120_000);

  /** cancelled paid booking, $80 late change capture kept, its change invoice released (queued). */
  async function kept(cents = 8000) {
    const id = `${PREFIX}b${++seq}`;
    const { invoiceRow } = await paidCardBooking(prisma, names, id, 20_000);
    await runOutboxRow(prisma, invoiceRow, PREFIX);
    sent.length = 0;
    const primary = (await prisma.payment.findUniqueOrThrow({ where: { id: `${id}-payment` } })).xeroInvoiceId;
    await prisma.bookingModification.create({ data: { id: `${id}-m`, bookingId: id, memberId: names.officerId, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: cents, changeFeeCents: 0 } });
    const intent = `pi_${id}-late`;
    await prisma.paymentTransaction.create({ data: { paymentId: `${id}-payment`, kind: "ADDITIONAL", source: "STRIPE", status: "SUCCEEDED", amountCents: cents, stripePaymentIntentId: intent, bookingModificationId: `${id}-m` } });
    await prisma.booking.update({ where: { id }, data: { status: "CANCELLED" } });
    await prisma.manualRefundTask.create({ data: { id: `${id}-task`, bookingId: id, paymentId: `${id}-payment`, amountCents: cents, raisedAmountCents: cents, kind: "DELETED_BOOKING_LATE_CAPTURE", lateCaptureApprovalIntentId: intent, reason: `${id} held`, status: "DISMISSED" } });
    const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
    const q = await enqueueXeroSupplementaryInvoiceOperation({ bookingId: id, priceDiffCents: cents, changeFeeCents: 0, bookingModificationId: `${id}-m` }, { recordPayment: true, paymentIntentId: intent });
    return { id, pay: `${id}-payment`, intent, primary, invRow: q.queueOperationId! };
  }
  async function refund(k: { pay: string; intent: string }, cents: number, n = "r") {
    const t = await prisma.paymentTransaction.findFirstOrThrow({ where: { stripePaymentIntentId: k.intent } });
    await prisma.paymentRefund.create({ data: { paymentId: k.pay, paymentTransactionId: t.id, stripeRefundId: `re_${k.intent}-${n}`, stripePaymentIntentId: k.intent, amountCents: cents, currency: "nzd", status: "succeeded", stripeCreatedAt: new Date("2026-06-30T00:00:00Z") } });
    await prisma.payment.update({ where: { id: k.pay }, data: { refundedAmountCents: { increment: cents }, status: "PARTIALLY_REFUNDED" } });
  }
  const notes = (k: { pay: string }) => prisma.xeroSyncOperation.findMany({ where: { localId: k.pay, entityType: "CREDIT_NOTE", operationType: "CREATE" }, orderBy: { createdAt: "asc" } });
  const show = (r: { status: string; lastErrorCode: string | null; lastErrorMessage: string | null; xeroObjectId: string | null; requestPayload: unknown }) => {
    const p = r.requestPayload as Record<string, any>;
    return { status: r.status, code: r.lastErrorCode, msg: r.lastErrorMessage?.slice(0, 110), note: r.xeroObjectId, intent: p.paymentIntentId ?? null, creditsInvoice: p.allocation?.invoiceId ?? null, cents: p.refundAmountCents ?? (p.allocation?.amount ?? 0) * 100 };
  };
  async function noteNow(k: { pay: string; intent: string }) {
    const { noteLateCaptureRefunds } = await import("@/lib/late-capture-refund-credit-note");
    return noteLateCaptureRefunds({ paymentId: k.pay, paymentIntentId: k.intent });
  }
  const unnoted = async (k: { pay: string; intent: string }) => (await import("@/lib/late-capture-refund-credit-note")).readUnnotedLateCaptureCardRefunds(k.pay, k.intent);
  const receipt = async (k: { intent: string }) => (await import("@/lib/late-capture-xero-receipt")).readLateCaptureXeroReceipt(k.intent);
  async function standing(k: { pay: string }) { const { classifyLateCaptureCardNote } = await import("@/lib/late-capture-card-notes-in-xero"); return (await notes(k)).map((n) => ({ ...show(n), standing: classifyLateCaptureCardNote(n) })); }

  for (const legacy of [false, true]) it(`MIX legacy=${legacy}`, async () => {
    const k = await kept(); refuse.set("createInvoices", () => xeroRefusal("once")); await runOutboxRow(prisma, k.invRow, PREFIX);
    await refund(k, 3000); await noteNow(k); const n0 = (await notes(k))[0]!; await runOutboxRow(prisma, n0.id, PREFIX);
    if (legacy) await prisma.xeroSyncOperation.update({ where: { id: n0.id }, data: { status: "FAILED", lastErrorCode: null, completedAt: new Date() } });
    const own = await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: k.pay, kind: "PRIMARY" } });
    await refund({ pay: k.pay, intent: own.stripePaymentIntentId! }, 5000, "ord");
    await officerRetry(k.invRow, names.officerId); await runOutboxRow(prisma, k.invRow, PREFIX);
    out(`mix ${legacy} after send`, (await notes(k)).map(show));
    for (let night = 4; night < 7; night++) {
      vi.setSystemTime(new Date(`2026-07-0${night}T00:00:00Z`)); await prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = '2026-07-01' WHERE "id" = ${k.pay}`;
      const { reconcileCreditBalances } = await import("@/lib/cron-credit-reconciliation"); const r = await reconcileCreditBalances();
      for (const n of (await notes(k)).filter((n) => n.status === "PENDING")) await runOutboxRow(prisma, n.id, PREFIX);
      out(`mix ${legacy} night ${night} missing=${r.refundsMissingXeroCreditNotes}`, (await notes(k)).map(show));
    }
    out(`mix ${legacy} invoices`, { primary: k.primary, late: (await receipt(k)) }); out(`mix ${legacy} sent`, sent);
  });
});
