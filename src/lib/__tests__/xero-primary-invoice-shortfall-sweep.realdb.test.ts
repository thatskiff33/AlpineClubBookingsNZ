/**
 * Real-PostgreSQL proof for ALP-1257 (`INV-PAY-136`): whose turn it is in the
 * scheduled run's look at the open shortfalls
 * (`queueShortfallInvoicesNowPossible`). Which tasks take a place is decided in
 * the query itself, so only a real database can say. The check it hands each
 * one to is stood in for; `primary-invoice-edit-race.realdb.test.ts` runs both.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881) and cleans its own
 * `race-1257-` fixtures.
 */
import type { Prisma, PrismaClient, XeroSyncOperation } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";

const recheck = vi.hoisted(() => vi.fn());
vi.mock("@/lib/xero-primary-invoice-fee-gap", () => ({ recheckPrimaryInvoiceWorthGap: recheck }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-1257-";
const OWNER = `${PREFIX}owner`;
const LODGE = `${PREFIX}lodge`;
/** Every status an outbox row can end or wait in. */
const STATUSES = ["PENDING", "RUNNING", "WAITING_PAYMENT", "PARTIAL", "SUCCEEDED", "FAILED", "CANCELLED", "SKIPPED"];
const OURS = { startsWith: PREFIX };
/** Before the frozen clock, so a task just asked about is always behind one that was not. */
const leftSince = (minute: number) => new Date(Date.UTC(2026, 5, 1, 0, minute));

let prisma: PrismaClient;
let sweep: typeof import("@/lib/xero-primary-invoice-shortfall-sweep");
let resolution: typeof import("@/lib/xero-operation-resolution");
let reviewTask: typeof import("@/lib/xero-primary-invoice-review-task");
let attempts: typeof import("@/lib/xero-supplementary-invoice-attempts");

async function clean() {
  await prisma.xeroSyncOperation.deleteMany({ where: { id: OURS } });
  await prisma.payment.deleteMany({ where: { id: OURS } });
  await prisma.booking.deleteMany({ where: { id: OURS } });
  await prisma.lodge.deleteMany({ where: { id: LODGE } });
  await prisma.member.deleteMany({ where: { id: OWNER } });
}

type Shortfall = {
  minute?: number;
  task?: Partial<Prisma.XeroSyncOperationUncheckedCreateInput>;
  figures?: Prisma.InputJsonObject;
  booking?: Partial<Prisma.BookingUncheckedCreateInput>;
  /** The invoice the booking has now. */
  invoice?: string;
};

/** A booking whose invoice bills too little, and the treasurer's task for it. */
async function shortfall(name: string, { minute = 0, task, figures, booking, invoice }: Shortfall = {}) {
  const id = `${PREFIX}${name}`;
  await prisma.booking.create({ data: {
    id, memberId: OWNER, lodgeId: LODGE, status: "CONFIRMED",
    checkIn: new Date("2026-09-10T00:00:00.000Z"), checkOut: new Date("2026-09-12T00:00:00.000Z"),
    totalPriceCents: 20_000, finalPriceCents: 20_000, ...booking,
  } });
  await prisma.payment.create({ data: { id: `${id}-payment`, bookingId: id, amountCents: 0, source: "STRIPE", status: "PENDING", xeroInvoiceId: invoice ?? `${id}-invoice` } });
  await prisma.xeroSyncOperation.create({ data: {
    id: `${id}-task`, direction: "OUTBOUND", entityType: "REVIEW", operationType: "PRIMARY_INVOICE_WORTH_GAP",
    localModel: "Booking", localId: id, status: "FAILED", replayable: false, lastErrorCode: "PRIMARY_INVOICE_UNDERBILLED",
    requestPayload: { kind: "UNDERBILLED", bookingId: id, xeroInvoiceId: `${id}-invoice`, gapCents: 10_000, ...figures },
    updatedAt: leftSince(minute), ...task,
  } });
}

/** The app closed `name`'s task for an invoice operation, as {@link closeShortfallTasksForInvoice} leaves it. */
async function closedFor(name: string, invoice: Pick<XeroSyncOperation, "status" | "xeroObjectId"> | null) {
  const operation = `${PREFIX}${name}-gap`;
  await shortfall(name, { task: {
    manuallyResolvedAt: leftSince(0), manuallyResolvedReason: `${resolution.APP_SENDS_INVOICE_REASON_PREFIX}, as Xero operation ${operation}.`,
    responsePayload: { queueOperationId: operation },
  } });
  if (invoice) await prisma.xeroSyncOperation.create({ data: { id: operation, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", ...invoice } });
}

/** The bookings one run asked about, in turn. */
async function aRunAsks() {
  recheck.mockClear();
  await sweep.queueShortfallInvoicesNowPossible();
  return recheck.mock.calls.map(([{ bookingId }]) => (bookingId as string).slice(PREFIX.length));
}

/** The bookings a card receipt waits for, asked of every task: it must be the ones the run asks about, or it waits for an invoice never sent. */
async function aReceiptWaitsFor() {
  const tasks = await prisma.xeroSyncOperation.findMany({ where: { id: OURS, entityType: "REVIEW" }, orderBy: { id: "asc" }, select: { id: true, localId: true } });
  const waits: string[] = [];
  for (const task of tasks) if (await reviewTask.appMayStillBillShortfall(task.id)) waits.push(task.localId!.slice(PREFIX.length));
  return waits;
}

(RUN ? describe : describe.skip)("whose turn it is in the shortfall check, on PostgreSQL (ALP-1257)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Shortfall sweep");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    sweep = await import("@/lib/xero-primary-invoice-shortfall-sweep");
    resolution = await import("@/lib/xero-operation-resolution");
    reviewTask = await import("@/lib/xero-primary-invoice-review-task");
    attempts = await import("@/lib/xero-supplementary-invoice-attempts");
  }, 120_000);

  beforeEach(async () => {
    await clean();
    recheck.mockReset().mockResolvedValue({ queueOperationId: null, alreadyQueued: false });
    await prisma.member.create({ data: { id: OWNER, email: `${OWNER}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Shortfall", lastName: "Proof", ageTier: "ADULT", canLogin: true } });
    await prisma.lodge.create({ data: { id: LODGE, name: "Shortfall Proof", slug: "race-1257" } });
  });

  afterAll(async () => {
    if (prisma) await clean();
  });

  it("MUTATION: one run asks about 25 at most, longest left first; the next reaches the newer ones though every check failed", async () => {
    const limit = sweep.SHORTFALLS_ASKED_PER_RUN;
    expect(limit).toBe(25);
    const names = Array.from({ length: limit + 3 }, (_, index) => `line-${String(index).padStart(2, "0")}`);
    // Written newest first, and named against the order they were left in.
    for (const [index, name] of names.entries()) await shortfall(name, { minute: names.length - index });
    const longestLeftFirst = [...names].reverse();
    recheck.mockRejectedValue(new Error("connect ECONNREFUSED"));

    expect(await aRunAsks()).toEqual(longestLeftFirst.slice(0, limit));
    const second = await aRunAsks();
    expect(second.slice(0, 3)).toEqual(longestLeftFirst.slice(limit));
    expect(second).toHaveLength(limit);
  });

  it("MUTATION: one the app closed takes a turn only while its invoice is neither on its way nor in Xero, as the app's own rule reads every status", async () => {
    const cases = STATUSES.flatMap((status) => [
      { name: `closed-${status}-none`, invoice: { status, xeroObjectId: null } },
      { name: `closed-${status}-empty`, invoice: { status, xeroObjectId: "" } },
      { name: `closed-${status}-number`, invoice: { status, xeroObjectId: "in-xero" } },
    ]);
    for (const { name, invoice } of cases) await closedFor(name, invoice);
    await closedFor("closed-gone", null);
    const bills = (invoice: (typeof cases)[number]["invoice"]) => attempts.isActiveAttempt(invoice) || attempts.reachedXero(invoice);

    const asked = await aRunAsks();
    expect([...asked].sort()).toEqual([...cases.filter(({ invoice }) => !bills(invoice)).map(({ name }) => name), "closed-gone"].sort());
    expect(asked).toContain("closed-CANCELLED-none");
    expect(asked).toContain("closed-FAILED-none");
    expect(asked).not.toContain("closed-SUCCEEDED-number");
  });

  it("MUTATION: a refused invoice's Retry that is on its way or in Xero ends the turns; one refused again, another change's, or one beside a withdrawn invoice does not", async () => {
    const besideIts = async (name: string, own: string, retry: Partial<Prisma.XeroSyncOperationUncheckedCreateInput>) => {
      await closedFor(name, { status: own, xeroObjectId: null });
      const key = { correlationKey: `${PREFIX}${name}-key`, localModel: "BookingModification", localId: `${PREFIX}${name}-change` };
      await prisma.xeroSyncOperation.update({ where: { id: `${PREFIX}${name}-gap` }, data: key });
      await prisma.xeroSyncOperation.create({ data: { id: `${PREFIX}${name}-retry`, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", ...key, status: "SUCCEEDED", xeroObjectId: "in-xero", ...retry } });
    };
    await besideIts("retry-sent", "FAILED", {});
    await besideIts("retry-running", "FAILED", { status: "RUNNING", xeroObjectId: null });
    await besideIts("retry-refused", "FAILED", { status: "FAILED", xeroObjectId: null });
    await besideIts("other-change", "FAILED", { localId: `${PREFIX}another-change` });
    await besideIts("other-key", "FAILED", { correlationKey: `${PREFIX}another-key` });
    await besideIts("withdrawn", "CANCELLED", {});
    expect((await aRunAsks()).sort()).toEqual(["other-change", "other-key", "retry-refused", "withdrawn"]);
  });

  it("MUTATION: a person's Resolve is never asked about, though it names no member or uses the app's own words", async () => {
    await shortfall("gone", { task: { manuallyResolvedAt: leftSince(0), manuallyResolvedReason: "Billed by hand" } });
    await shortfall("wordless", { task: { manuallyResolvedAt: leftSince(0) } });
    await shortfall("named", { task: { manuallyResolvedAt: leftSince(0), manuallyResolvedReason: resolution.APP_SENDS_INVOICE_REASON_PREFIX, manuallyResolvedById: OWNER } });
    await shortfall("open");
    expect(await aRunAsks()).toEqual(["open"]);
    expect(await aReceiptWaitsFor()).toEqual(["open"]);
  });

  it("MUTATION: what the app will never bill takes no turn, and is left as it was", async () => {
    await shortfall("cancelled", { booking: { status: "CANCELLED" } });
    await shortfall("deleted", { booking: { deletedAt: leftSince(0) } });
    await shortfall("replaced", { invoice: `${PREFIX}later-invoice` });
    await shortfall("worth-now", { figures: { measuredOn: "worth-now" } });
    await shortfall("no-change", { figures: { noChangeCarriesShortfall: true } });
    await shortfall("overcharged", { task: { lastErrorCode: "PRIMARY_INVOICE_OVERBILLED" } });
    await shortfall("open");
    expect(await aRunAsks()).toEqual(["open"]);
    const untouched = await prisma.xeroSyncOperation.count({ where: { id: OURS, updatedAt: leftSince(0) } });
    expect(untouched).toBe(6);
    // A receipt's check only ever answers with the task for the invoice the booking has now.
    await prisma.xeroSyncOperation.delete({ where: { id: `${PREFIX}replaced-task` } });
    expect(await aReceiptWaitsFor()).toEqual(["open"]);
  });
});
