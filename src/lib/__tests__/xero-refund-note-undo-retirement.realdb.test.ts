/**
 * Real-PostgreSQL proof of #5678 (owner decision 26 Dec 2026, `INV-PAY-189`): finance undoes the retirement of a refund
 * credit note that is in Xero after all.
 *
 * Alex's $200 booking was refunded $120 by bank transfer, noted in the club's Xero. The app is connected to Xero's demo
 * company by mistake, so an officer retires the note, and the nightly follow-up takes the $120 back out of the records
 * and raises "Refund to re-confirm". The club's organisation is reconnected and the officer undoes the retirement: the
 * $120 must count once in the app and stand once in Xero, whatever runs beside it.
 *
 * Xero is the stateful fake (`src/test/providers/xero-transport.ts`), one per organisation, under its own tenant id. The
 * retirement, the follow-up, the task's own door, the undo and the inbound sync all run unchanged. Ordinary Vitest runs
 * skip the file; `scripts/ci/kept-change-realdb.sh` runs it on a disposable loopback database.
 */
import { formatBookingReference } from "@/lib/booking-reference";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import { LineAmountTypes, type CreditNote, type XeroClient } from "xero-node";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";

/** The undo's one live read of the note: `reshape` edits what Xero answers, `after` runs a rival before the undo's locks. */
const liveRead = vi.hoisted(() => ({ reshape: null as null | ((note: CreditNote) => CreditNote), after: null as null | (() => Promise<unknown>) }));
vi.mock("@/lib/xero-revived-refund-note-reader", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-revived-refund-note-reader");
  return {
    ...real,
    createPinnedXeroReader: (...args: Parameters<typeof real.createPinnedXeroReader>) => {
      const reader = real.createPinnedXeroReader(...args);
      return {
        ...reader,
        invoice: async (id: string) => {
          const invoice = await reader.invoice(id);
          const rival = liveRead.after;
          liveRead.after = null;
          if (rival) await rival();
          return invoice;
        },
        creditNote: async (id: string) => {
          const note = await reader.creditNote(id);
          return note && liveRead.reshape ? liveRead.reshape(note) : note;
        },
      };
    },
  };
});
/** Runs before each "Refund to re-confirm" the undo closes: a rival, or a failure that stops the undo there. */
const beforeClosing = vi.hoisted(() => ({ hook: null as null | ((taskId: string) => Promise<unknown>) }));
vi.mock("@/lib/manual-refund-task-resolution", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/manual-refund-task-resolution");
  return {
    ...real,
    resolveManualRefundTask: async (...args: Parameters<typeof real.resolveManualRefundTask>) => {
      const [input] = args;
      if (input.resolution === "completed" && input.bankRefundVoidAnswer?.answer === "retirement-undone") await beforeClosing.hook?.(input.taskId);
      return real.resolveManualRefundTask(...args);
    },
  };
});
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
  // The suites before this one on the shard's database share its Xero day, and can use up the app's share of it (ALP-1461).
  xeroDailyBudgetAllowsDeferrableCall: async () => true,
}));
const connected = vi.hoisted(() => ({ name: "Example Alpine Club" }));
vi.mock("@/lib/xero-organisation", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-organisation")),
  getXeroConnectedOrganisation: async () => ({ name: connected.name, financialYearEndMonth: null, shortCode: null, baseCurrency: "NZD", readFailure: null }),
}));
// On only while this suite runs.
const xeroModule = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/admin-modules", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/admin-modules");
  return { ...real, isEffectiveModuleEnabled: async (module: Parameters<typeof real.isEffectiveModuleEnabled>[0]) => (xeroModule.on && module === "xeroIntegration") || real.isEffectiveModuleEnabled(module) };
});

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-5678-";
const MEMBER_ID = `${P}member`;
const OFFICER_ID = `${P}officer`;
const LODGE_ID = `${P}lodge`;
const BOOKING_ID = `${P}booking`;
const PAYMENT_ID = `${P}payment`;
const OTHER_BOOKING_ID = `${P}other-booking`;
const OTHER_PAYMENT_ID = `${P}other-payment`;
const BOOKING_IDS = [BOOKING_ID, OTHER_BOOKING_ID];
const PAYMENT_IDS = [PAYMENT_ID, OTHER_PAYMENT_ID];
const MODIFICATION_ID = `${P}modification`;
const LATER_ID = `${P}later-hand-back`;
const CLUB = { tenantId: `${P}club-tenant`, name: "Example Alpine Club" };
const DEMO = { tenantId: `${P}demo-tenant`, name: "Demo Company (NZ)" };
const PAID = 200_00;
const REFUND = 120_00;
const NUMBER = "CN-0123";
const REASON = "Retired while connected to the demo company";
const WRITES = "XERO_ENABLE_BANK_REFUND_VOID_WRITES";

type Session = ReturnType<typeof xeroTransport>;

let db: (typeof import("@/lib/prisma"))["prisma"];
let rivalDb: PrismaClient;
let override: typeof import("@/lib/xero-test-client-override");
let retirement: typeof import("@/lib/xero-refund-note-not-found");
let undoing: typeof import("@/lib/xero-refund-note-undo-retirement");
let followUp: typeof import("@/lib/bank-refund-void-follow-up");
let fences: typeof import("@/lib/xero-resolved-in-xero-fences");
let CLUB_FORMAT_TEST: (typeof import("@/lib/__tests__/support/club-format-fixture"))["CLUB_FORMAT_TEST"];
let savedConnection: { tenantId: string | null; expiresAt: Date } | null = null;

(RUN ? describe : describe.skip)("Undoing a refund note's retirement - real PostgreSQL (#5678)", { timeout: 90_000 }, () => {
  let club: XeroFake;
  let demo: XeroFake;
  let clubXero: Session;
  let demoXero: Session;
  let contactId: string;
  let invoiceId: string;

  /** Connect the app to one organisation: its Xero, its tenant id and its name. */
  async function connect(to: typeof CLUB, session: Session) {
    override.setXeroClientForTests({ tenantId: to.tenantId, xero: session.xero as unknown as XeroClient });
    connected.name = to.name;
    const row = { tenantId: to.tenantId, expiresAt: new Date("2099-01-01T00:00:00.000Z") };
    await db.xeroConnection.upsert({ where: { id: "default" }, create: { id: "default", ...row }, update: row });
  }
  const connectClub = () => connect(CLUB, clubXero);
  const connectDemo = () => connect(DEMO, demoXero);

  async function clearRun() {
    await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: BOOKING_IDS } }, { memberId: OFFICER_ID }] } });
    await db.xeroSyncOperation.deleteMany({ where: { localId: { in: [...PAYMENT_IDS, MODIFICATION_ID] } } });
    await db.xeroObjectLink.deleteMany({ where: { localId: { in: [...PAYMENT_IDS, MODIFICATION_ID] } } });
    await releaseBookingJournalForTeardown(db, BOOKING_IDS);
    await db.bookingLedgerLine.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
    await db.manualRefundTask.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
    await db.bookingEvent.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
    await db.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
    await db.paymentRefund.deleteMany({ where: { paymentId: { in: PAYMENT_IDS } } });
    await db.paymentRecoveryOperation.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
    await db.paymentTransaction.deleteMany({ where: { paymentId: { in: PAYMENT_IDS } } });
    await db.payment.deleteMany({ where: { id: { in: PAYMENT_IDS } } });
  }

  async function deleteFixtures() {
    await clearRun();
    await db.booking.deleteMany({ where: { id: { in: BOOKING_IDS } } });
    await db.lodge.deleteMany({ where: { id: LODGE_ID } });
    await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
  }

  const linkData = (noteId: string, cents: number, metadata: Record<string, unknown> = {}) => ({
    localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: NUMBER, role: "REFUND_CREDIT_NOTE", active: true,
    createdAt: new Date("2026-06-02T00:00:00.000Z"),
    metadata: { amountCents: cents, watermarkCents: cents, status: "AUTHORISED", total: cents / 100, ...metadata },
  });

  async function paid(options: { source?: "INTERNET_BANKING" | "STRIPE"; bookingId?: string; paymentId?: string; paymentInvoiceId?: string; cents?: number } = {}) {
    const paymentId = options.paymentId ?? PAYMENT_ID;
    const source = options.source ?? "INTERNET_BANKING";
    const xeroInvoiceId = options.paymentInvoiceId ?? invoiceId;
    const amountCents = options.cents ?? PAID;
    await db.payment.create({ data: { id: paymentId, bookingId: options.bookingId ?? BOOKING_ID, amountCents, source, status: "SUCCEEDED", xeroInvoiceId } });
    await db.paymentTransaction.create({ data: { id: `${paymentId}-txn`, paymentId, kind: "PRIMARY", source, amountCents, status: "SUCCEEDED", ...(source === "STRIPE" ? { stripePaymentIntentId: `${paymentId}-intent` } : { xeroInvoiceId }) } });
  }

  /** A refund handed back by bank transfer, as the real writers record it: the closed task, its allocation and bank line. */
  async function handBack(taskId: string, cents: number, at: { bookingId?: string; paymentId?: string; occurrenceKey?: string; kind?: "EDIT_FINANCIAL_REVIEW" } = {}) {
    const bookingId = at.bookingId ?? BOOKING_ID;
    const paymentId = at.paymentId ?? PAYMENT_ID;
    const { applyLocalRefundAllocation } = await import("@/lib/payment-transactions");
    const { postHandBackLedgerLine } = await import("@/lib/booking-ledger-hand-back");
    await db.$transaction(async (tx) => {
      await tx.manualRefundTask.create({ data: {
        id: taskId, bookingId, paymentId, kind: at.kind ?? "CANCELLED_BOOKING_HAND_BACK", amountCents: cents, raisedAmountCents: cents, occurrenceKey: at.occurrenceKey ?? null,
        status: "COMPLETED", completedAt: new Date(), completedByMemberId: OFFICER_ID, reason: P, ...(at.kind ? { settlementDirection: "REFUND_TO_MEMBER" as const } : {}),
      } });
      await applyLocalRefundAllocation({ paymentId, amountCents: cents, store: tx });
      await postHandBackLedgerLine({ bookingId, lodgeId: LODGE_ID, manualRefundTaskId: taskId, amountCents: cents, refundMethod: "internet-banking", paymentSource: "INTERNET_BANKING", officerMemberId: OFFICER_ID, store: tx });
    });
  }

  /** The create row and link the app wrote when it raised the refund's note in Xero. */
  async function noted(noteId: string, cents: number, handBackTaskId: string | null, link: { perDelta?: boolean } = {}) {
    const { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } = await import("@/lib/xero-operation-outbox-payload");
    const key = `payment:${PAYMENT_ID}:refund-credit-note:${cents}:v1:${noteId}`;
    await db.xeroSyncOperation.create({ data: {
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "SUCCEEDED",
      xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: NUMBER, correlationKey: key, idempotencyKey: key,
      queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE, completedAt: new Date("2026-06-01T00:00:00.000Z"),
      requestPayload: { refundMethod: "internet-banking", refundAmountCents: cents, watermarkCents: cents, allocation: { invoiceId, amount: cents / 100 }, ...(handBackTaskId ? { handBackTaskId } : {}) },
    } });
    await db.xeroObjectLink.create({ data: linkData(noteId, cents, link) });
    if (!link.perDelta) await db.payment.update({ where: { id: PAYMENT_ID }, data: { xeroRefundCreditNoteId: noteId } });
  }

  /** A credit note in the club's Xero, numbered as Xero numbers one, for Alex unless told otherwise. */
  async function clubNote(key: string, cents: number, options: { number?: string; contact?: string } = {}) {
    const input = { type: "ACCRECCREDIT", lineAmountTypes: LineAmountTypes.NoTax, contact: { contactID: options.contact ?? contactId }, creditNoteNumber: options.number ?? NUMBER, lineItems: [{ description: "Refund", quantity: 1, unitAmount: cents / 100, lineAmount: cents / 100 }] };
    const { body } = await clubXero.xero.accountingApi.createCreditNotes(CLUB.tenantId, { creditNotes: [input as unknown as CreditNote] }, undefined, undefined, `${P}${key}`);
    return body.creditNotes![0].creditNoteID!;
  }

  /** Alex's $120 refund, noted in the club's Xero. */
  async function alexsRefund({ cents = REFUND, paidCents = PAID, handedBackCents = cents }: { cents?: number; paidCents?: number; handedBackCents?: number } = {}) {
    if (paidCents !== PAID) invoiceId = club.createInvoice(`${P}invoice-${paidCents}`, contactId, paidCents).invoiceID;
    await paid({ cents: paidCents });
    const noteId = await clubNote("alex", cents);
    await handBack(`${P}hand-back`, handedBackCents);
    await noted(noteId, cents, `${P}hand-back`);
    return noteId;
  }

  /** The officer retires the note while the app is connected to the demo company. */
  async function retireAgainstDemo(noteId: string, role: "REFUND_CREDIT_NOTE" | "REFUND_REQUEST_CREDIT_NOTE" = "REFUND_CREDIT_NOTE") {
    await connectDemo();
    await retirement.retireRefundNoteXeroCannotFind({ bookingId: BOOKING_ID, paymentId: PAYMENT_ID, creditNoteId: noteId, role, confirmedTenantId: DEMO.tenantId, actorId: OFFICER_ID });
  }

  const linkOf = (noteId: string, where: { localId?: string; role?: string } = {}) =>
    db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, ...where } });

  /** The nightly follow-up on one note. */
  const nightly = async (noteId: string) => followUp.followUpVoidedBankRefundNote((await linkOf(noteId)).id);

  /** Retired against the demo company, followed up overnight, then the club's organisation reconnected. */
  async function retiredFollowedUpAndReconnected(noteId: string) {
    await retireAgainstDemo(noteId);
    const item = await nightly(noteId);
    expect(item).toMatchObject({ outcome: "undone", amountCents: REFUND });
    await connectClub();
    return item!.followUpTaskId!;
  }

  const undo = (target: { taskId: string } | { linkId: string }, confirmedTenantId = CLUB.tenantId) =>
    undoing.undoRefundNoteRetirement({ target, confirmedTenantId, reason: REASON, actorId: OFFICER_ID, format: CLUB_FORMAT_TEST });
  const undoLink = async (noteId: string) => undo({ linkId: (await linkOf(noteId)).id });

  /** The refusal the officer reads, unwrapped from the undo's audit carrier. */
  async function refusal(run: Promise<unknown>) {
    const caught = await run.then(() => null, (error: unknown) => error);
    if (!(caught instanceof undoing.UndoRetirementError)) throw caught ?? new Error("The undo was not refused");
    const original = caught.original as { message: string; status?: number };
    return { message: original.message, status: original.status, audit: caught.audit };
  }

  /** What the app says of the payment, in cents, with every credit note and follow-up named. Statuses are sorted: on the frozen clock two items share one `createdAt`. */
  async function books(paymentId = PAYMENT_ID, bookingId = BOOKING_ID) {
    const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { refundedAmountCents: true, status: true } });
    const detail = await db.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
    const lines = await db.bookingLedgerLine.aggregate({ where: { bookingId, kind: "BANK_REFUND" }, _sum: { amountCents: true } });
    const tasks = await db.manualRefundTask.findMany({ where: { bookingId, occurrenceKey: { startsWith: "bank-refund-void:" } }, select: { status: true } });
    const links = await db.xeroObjectLink.findMany({ where: { localId: paymentId, xeroObjectType: "CREDIT_NOTE", active: true }, orderBy: { xeroObjectId: "asc" }, select: { xeroObjectId: true } });
    return {
      refunded: payment.refundedAmountCents, status: payment.status, detail: detail._sum.refundedAmountCents ?? 0, bankLines: lines._sum.amountCents ?? 0,
      noted: await fences.sumRefundCreditNoteCoverageCents(paymentId, await fences.readResolvedRefundCreditNoteCoverage(paymentId)),
      liveNotes: links.map((link) => link.xeroObjectId), followUps: tasks.map((task) => task.status).sort(),
    };
  }

  /** What each organisation holds: every note's total and status. */
  const inXero = (fake: XeroFake) => Object.values(fake.snapshot().creditNotes).map((note) => ({ cents: note.totalCents, status: note.status }));
  const queuedCreates = () => db.xeroSyncOperation.count({ where: { localId: PAYMENT_ID, status: { not: "SUCCEEDED" } } });

  /** $120 refunded once, noted once, in the app and in Xero. */
  async function expectOneRefund(noteId: string, followUps: string[]) {
    expect(await books()).toEqual({ refunded: REFUND, status: "PARTIALLY_REFUNDED", detail: REFUND, bankLines: -REFUND, noted: REFUND, liveNotes: [noteId], followUps });
    expect(inXero(club)).toEqual([{ cents: REFUND, status: "AUTHORISED" }]);
    expect(inXero(demo)).toEqual([]);
    expect(await queuedCreates()).toBe(0);
  }
  /** The refund out of the records, its note retired and one item open: what a refused undo leaves. */
  async function expectStillAsking(followUps = ["OPEN"]) {
    expect(await books()).toEqual({ refunded: 0, status: "SUCCEEDED", detail: 0, bankLines: 0, noted: 0, liveNotes: [], followUps });
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Undoing a refund note's retirement");
    process.env.DATABASE_URL = DB_URL;
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    retirement = await import("@/lib/xero-refund-note-not-found");
    undoing = await import("@/lib/xero-refund-note-undo-retirement");
    followUp = await import("@/lib/bank-refund-void-follow-up");
    fences = await import("@/lib/xero-resolved-in-xero-fences");
    ({ CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture"));
    const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
    rivalDb = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(DB_URL) }));
    await deleteFixtures();
    savedConnection = await db.xeroConnection.findUnique({ where: { id: "default" }, select: { tenantId: true, expiresAt: true } });
    for (const [id, role] of [[MEMBER_ID, "USER"], [OFFICER_ID, "ADMIN"]] as const) {
      await db.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Alex", lastName: "Example", role, ageTier: "ADULT" } });
    }
    await db.lodge.create({ data: { id: LODGE_ID, name: "Race 5678 Lodge", slug: "race-5678" } });
    for (const [index, id] of BOOKING_IDS.entries()) {
      await db.booking.create({ data: {
        id, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date(Date.UTC(2026, 7, 1 + index * 3)), checkOut: new Date(Date.UTC(2026, 7, 3 + index * 3)),
        status: "CANCELLED", totalPriceCents: PAID, finalPriceCents: PAID,
      } });
    }
  }, 120_000);

  beforeEach(async () => {
    await clearRun();
    xeroModule.on = true;
    vi.stubEnv(WRITES, "true");
    club = new XeroFake(P);
    demo = new XeroFake(`${P}demo-`);
    clubXero = xeroTransport(club);
    demoXero = xeroTransport(demo);
    contactId = club.createContact(`${P}contact`, "Alex Example").contactID;
    invoiceId = club.createInvoice(`${P}invoice`, contactId, PAID).invoiceID;
    await connectClub();
  });

  afterEach(() => {
    xeroModule.on = false;
    liveRead.reshape = null;
    liveRead.after = null;
    beforeClosing.hook = null;
    vi.unstubAllEnvs();
    override.resetXeroClientForTests();
  });

  afterAll(async () => {
    if (!db) return;
    await rivalDb.$disconnect();
    await deleteFixtures();
    if (savedConnection) await db.xeroConnection.update({ where: { id: "default" }, data: savedConnection });
    else await db.xeroConnection.deleteMany({ where: { id: "default" } });
  }, 90_000);

  describe("the $120 case", () => {
    it("MUTATION: undoing from the open item puts Alex's $120 back once, closes the item and makes nothing in Xero", async () => {
      const noteId = await alexsRefund();
      await expectOneRefund(noteId, []);
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      await expectStillAsking();

      const result = await undo({ taskId });

      await expectOneRefund(noteId, ["COMPLETED"]);
      expect(result).toMatchObject({
        paymentId: PAYMENT_ID, bookingId: BOOKING_ID, number: NUMBER, amountCents: REFUND, organisationName: CLUB.name, tenantId: CLUB.tenantId,
        before: { refundedAmountCents: 0, coverageCents: 0 }, after: { refundedAmountCents: REFUND, coverageCents: REFUND }, closedTaskIds: [taskId], recounted: true, otherPayments: [],
      });
      expect(result.message).toBe(`Credit note ${NUMBER} counts again, for $120.00 refunded. The payment shows $120.00 refunded. The "Refund to re-confirm" item is closed.`);
      const link = await linkOf(noteId);
      expect(link).toMatchObject({ active: true, metadata: { status: "AUTHORISED", handBackTaskId: taskId, amountCents: REFUND } });
      expect(link.metadata).not.toHaveProperty("retiredNotFoundInXero");
      expect(await db.manualRefundTask.findUniqueOrThrow({ where: { id: taskId }, select: { note: true, completedByMemberId: true } })).toEqual({ note: REASON, completedByMemberId: OFFICER_ID });
      // The nightly run has nothing left to ask.
      expect(await nightly(noteId)).toMatchObject({ outcome: expect.not.stringMatching(/^undone$/) });
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it("undoing from the booking's Sync from Xero now list, by its link, does the same", async () => {
      const noteId = await alexsRefund();
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      expect(await undoLink(noteId)).toMatchObject({ closedTaskIds: [taskId] });
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it("MUTATION: with no item raised yet (the follow-up not run, or switched off) the link alone comes back", async () => {
      const noteId = await alexsRefund();
      await retireAgainstDemo(noteId);
      await connectClub();
      expect(await undoLink(noteId)).toMatchObject({ closedTaskIds: [], recounted: true });
      await expectOneRefund(noteId, []);
      expect(await db.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroRefundCreditNoteId: true } })).toEqual({ xeroRefundCreditNoteId: noteId });
      expect((await nightly(noteId))?.outcome).not.toBe("undone");
      await expectOneRefund(noteId, []);
    });

    it("MUTATION (freed key): retired, undone, then retired again, the follow-up asks again and a second undo still counts $120 once", async () => {
      const noteId = await alexsRefund();
      await undo({ taskId: await retiredFollowedUpAndReconnected(noteId) });
      const second = await retiredFollowedUpAndReconnected(noteId);
      await expectStillAsking(["COMPLETED", "OPEN"]);
      await undo({ taskId: second });
      await expectOneRefund(noteId, ["COMPLETED", "COMPLETED"]);
    });
  });

  async function completeItem(taskId: string, bankRefundVoidAnswer: { answer: "fresh-note" }) {
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    return resolveManualRefundTask({ taskId, resolution: "completed", note: null, actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: null, recordedNightPrices: null, bankRefundVoidAnswer }, CLUB_FORMAT_TEST);
  }
  async function clubKeepsIt(taskId: string, dismissReason?: "raised-in-error") {
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    return resolveManualRefundTask({ taskId, resolution: "dismissed", note: "The transfer bounced", actingMemberId: OFFICER_ID, recordedNightPrices: null, dismissReason }, CLUB_FORMAT_TEST);
  }
  /** The treasurer sends the money and marks the item paid back. */
  async function markPaid(taskId: string) {
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    return resolveManualRefundTask({ taskId, resolution: "completed", note: "Sent by bank transfer", actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);
  }
  /** The officer puts a dismissed item back on the queue. */
  async function reopen(taskId: string) {
    const { reopenManualRefundTask } = await import("@/lib/manual-refund-task-reopen");
    return reopenManualRefundTask({ taskId, actingMemberId: OFFICER_ID, note: "Still owed" });
  }
  /** The inbound sync's own reading of a note, as a webhook brings it. */
  async function webhook(noteId: string) {
    const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
    await reconcileXeroCreditNote(noteId);
  }
  /** Xero voids the note. `voidCreditNote` is the fake's own; the webhook that follows is the app's. */
  async function voidedByWebhook(noteId: string) {
    club.voidCreditNote(noteId);
    await webhook(noteId);
  }

  /** Xero makes the one credit note waiting for the payment, as the outbox run records it. */
  async function xeroMakesTheWaitingNote() {
    const waiting = await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: PAYMENT_ID, status: { not: "SUCCEEDED" } }, select: { id: true, requestPayload: true } });
    const { refundAmountCents: cents, refundRequestId } = waiting.requestPayload as { refundAmountCents: number; refundRequestId?: string };
    // A refund request's note has a role of its own.
    const own = refundRequestId ? { role: "REFUND_REQUEST_CREDIT_NOTE" } : {};
    const number = `CN-${cents}`;
    const madeId = await clubNote(number, cents, { number });
    await db.xeroSyncOperation.update({ where: { id: waiting.id }, data: { status: "SUCCEEDED", xeroObjectType: "CREDIT_NOTE", xeroObjectId: madeId, xeroObjectNumber: number, completedAt: new Date() } });
    await db.xeroObjectLink.create({ data: { ...linkData(madeId, cents, refundRequestId ? { refundRequestId } : { perDelta: true }), ...own, xeroObjectNumber: number, createdAt: new Date() } });
    return cents;
  }

  /** A hand-back someone worked out and has not settled. */
  const openHandBack = (occurrenceKey: string | null, { createdAt = new Date(), cents = REFUND, reason = P } = {}) => db.manualRefundTask.create({ data: {
    id: LATER_ID, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey, amountCents: cents, raisedAmountCents: cents, status: "OPEN", reason, createdAt,
  } });
  const taskStatus = async (id: string) => (await db.manualRefundTask.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
  /** Alex's $120 refunded to a card, noted CN-0123. */
  async function cardRefund() {
    await paid({ source: "STRIPE" });
    const noteId = await clubNote("card", REFUND);
    await db.paymentRefund.create({ data: { paymentId: PAYMENT_ID, paymentTransactionId: `${PAYMENT_ID}-txn`, stripeRefundId: `${P}refund`, stripePaymentIntentId: `${PAYMENT_ID}-intent`, amountCents: REFUND, currency: "nzd", status: "succeeded", stripeCreatedAt: new Date("2026-06-01T00:00:00.000Z") } });
    await db.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: REFUND, status: "PARTIALLY_REFUNDED" } });
    await db.paymentTransaction.updateMany({ where: { paymentId: PAYMENT_ID }, data: { refundedAmountCents: REFUND, status: "PARTIALLY_REFUNDED" } });
    await noted(noteId, REFUND, null);
    return noteId;
  }
  /** Alex's note recorded on a second booking's payment too, for the same $120. */
  async function onTwoPayments() {
    const noteId = await alexsRefund();
    const otherInvoice = club.createInvoice(`${P}other-invoice`, contactId, PAID).invoiceID;
    await paid({ bookingId: OTHER_BOOKING_ID, paymentId: OTHER_PAYMENT_ID, paymentInvoiceId: otherInvoice });
    await handBack(`${P}other-hand-back`, REFUND, { bookingId: OTHER_BOOKING_ID, paymentId: OTHER_PAYMENT_ID });
    await db.xeroObjectLink.create({ data: { ...linkData(noteId, REFUND, { handBackTaskId: `${P}other-hand-back` }), localId: OTHER_PAYMENT_ID } });
    return noteId;
  }

  describe("refusals", () => {
    let noteId: string;
    let taskId: string;
    beforeEach(async () => {
      noteId = await alexsRefund();
      taskId = await retiredFollowedUpAndReconnected(noteId);
    });
    const untouched = async (xero = club.snapshot()) => { await expectStillAsking(); expect(club.snapshot()).toEqual(xero); };

    it("MUTATION (held): a connected organisation that does not hold the note", async () => {
      await connectDemo();
      const refused = await refusal(undo({ taskId }, DEMO.tenantId));
      expect(refused).toMatchObject({ status: 409, message: `Credit note ${NUMBER} is not in ${DEMO.name}, the Xero organisation connected now, so its retirement stands. Nothing was changed.` });
      expect(refused.audit).toMatchObject({ paymentId: PAYMENT_ID, bookingId: BOOKING_ID, number: NUMBER, organisationName: DEMO.name, after: null, closedTaskIds: [] });
      await untouched();
    });

    it("MUTATION (organisation): another organisation than the officer confirmed, before the read or during it", async () => {
      expect((await refusal(undo({ taskId }, DEMO.tenantId))).message).toMatch(/connection changed/i);
      await untouched();
      liveRead.after = () => db.xeroConnection.update({ where: { id: "default" }, data: { tenantId: DEMO.tenantId } });
      expect((await refusal(undo({ taskId }))).message).toMatch(/connection changed/i);
      await untouched();
    });

    it("MUTATION (live): a note Xero holds voided", async () => {
      club.voidCreditNote(noteId);
      expect(await refusal(undo({ taskId }))).toMatchObject({ status: 409, message: `Credit note ${NUMBER} is voided in Xero, not approved or paid, so its retirement stands. Nothing was changed.` });
      await untouched();
    });

    it.each([
      ["amount", (note: CreditNote) => ({ ...note, total: 100 }), /\$100\.00/],
      ["currency", (note: CreditNote) => ({ ...note, currencyCode: "AUD" }), /AUD|currency/i],
      ["contact", (note: CreditNote) => ({ ...note, contact: { contactID: `${P}someone-else` } }), /contact|member|someone/i],
      ["type", (note: CreditNote) => ({ ...note, type: "ACCPAYCREDIT" }), /supplier|sales|customer/i],
      ["draft", (note: CreditNote) => ({ ...note, status: "DRAFT" }), /draft in Xero/],
    ] as const)("MUTATION (%s): a note that is not this payment's refund", async (_name, reshape, message) => {
      liveRead.reshape = reshape as unknown as (note: CreditNote) => CreditNote;
      const refused = await refusal(undo({ taskId }));
      expect(refused.message).toMatch(message);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      await untouched();
    });

    it("MUTATION (invoice): an organisation that holds the note but not the payment's invoice", async () => {
      await db.payment.update({ where: { id: PAYMENT_ID }, data: { xeroInvoiceId: `${P}not-held` } });
      expect((await refusal(undo({ taskId }))).message).toContain("does not hold this payment's Xero invoice");
      await untouched();
    });

    it("MUTATION (answered): an item already answered with a fresh credit note leaves one refund and one queued note", async () => {
      await completeItem(taskId, { answer: "fresh-note" });
      const before = await books();
      expect(before).toMatchObject({ refunded: REFUND, followUps: ["COMPLETED"] });
      expect((await refusal(undoLink(noteId))).message).toContain("was replaced after it was retired");
      expect(await books()).toEqual(before);
      expect(await queuedCreates()).toBe(1);
    });

    it("MUTATION (club keeps it): an item dismissed goes back on the queue first", async () => {
      await clubKeepsIt(taskId);
      expect((await refusal(undoLink(noteId))).message).toContain("An officer answered that the club keeps the refund");
      await expectStillAsking(["DISMISSED"]);
    });

    it("MUTATION (create waiting): another note for the payment still queued", async () => {
      const { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } = await import("@/lib/xero-operation-outbox-payload");
      const key = [P, "queued"].join("");
      await db.xeroSyncOperation.create({ data: {
        direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "PENDING", queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE,
        correlationKey: key, idempotencyKey: key, requestPayload: { refundMethod: "internet-banking", refundAmountCents: REFUND, watermarkCents: REFUND },
      } });
      expect((await refusal(undo({ taskId }))).message).toContain("Another credit note for this payment is waiting to be made in Xero");
      await untouched();
    });

    it("MUTATION (cover): another live note already covers the refund", async () => {
      await handBack(`${P}again`, REFUND);
      const second = await clubNote("second", REFUND, { number: "CN-0124" });
      await noted(second, REFUND, `${P}again`);
      // $120 is open and $120 is noted by the new note: the cash is $240, so a third note of $120 is one too many.
      const third = await clubNote("third", REFUND, { number: "CN-0125" });
      await db.xeroObjectLink.create({ data: linkData(third, REFUND, { perDelta: true }) });
      const before = await books();
      expect((await refusal(undo({ taskId }))).message).toContain("this payment's other credit notes already cover the refunds its records show");
      expect(await books()).toEqual(before);
    });

    it("MUTATION (standing): a note never retired, and one whose retirement was already undone", async () => {
      await undo({ taskId });
      await expectOneRefund(noteId, ["COMPLETED"]);
      expect(await refusal(undo({ taskId }))).toMatchObject({ status: 409, message: `Credit note ${NUMBER} is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now.` });
      expect((await refusal(undoLink(noteId))).status).toBe(409);
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it("MUTATION (target): an item or link that is not a retired refund note", async () => {
      expect(await refusal(undo({ taskId: `${P}hand-back` }))).toMatchObject({ status: 404 });
      expect(await refusal(undo({ taskId: `${P}no-such-task` }))).toMatchObject({ status: 404 });
      expect(await refusal(undo({ linkId: `${P}no-such-link` }))).toMatchObject({ status: 404 });
      // An account-credit note is never retired (`REFUND_NOTE_LINK_ROLES`), so its link is not one the undo takes.
      const { ACCOUNT_CREDIT_NOTE_ROLE } = await import("@/lib/xero-booking-credit-note-link-roles");
      const credit = await db.xeroObjectLink.create({ data: { ...linkData(`${P}account-credit`, REFUND), role: ACCOUNT_CREDIT_NOTE_ROLE }, select: { id: true } });
      expect(await refusal(undo({ linkId: credit.id }))).toMatchObject({ status: 404 });
    });
  });

  describe("every shape a note can be retired in", () => {
    /** The Payment's modification-note twin: the booking change's own link, and its allocation to the invoice. */
    async function alsoModificationNote(noteId: string) {
      const { buildSyntheticAllocationLinkId } = await import("@/lib/xero-inbound/amounts");
      await db.xeroObjectLink.create({ data: {
        localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: NUMBER, role: "MODIFICATION_CREDIT_NOTE", active: true,
        metadata: { status: "AUTHORISED", total: REFUND / 100, appliedAmount: REFUND / 100, remainingCredit: 0 },
      } });
      await db.xeroObjectLink.create({ data: {
        localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "ALLOCATION", xeroObjectId: buildSyntheticAllocationLinkId(noteId, invoiceId, REFUND), role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active: true,
        metadata: { creditNoteId: noteId, invoiceId, amountCents: REFUND },
      } });
    }
    const activeRoles = async (noteId: string) => (await db.xeroObjectLink.findMany({ where: { OR: [{ xeroObjectId: noteId }, { xeroObjectType: "ALLOCATION", metadata: { path: ["creditNoteId"], equals: noteId } }], active: true }, orderBy: { role: "asc" }, select: { role: true } })).map((row) => row.role);

    it.each([["with", true], ["without", false]] as const)("MUTATION: a booking change's note, %s an open item, comes back on both records with its allocation", async (_name, followedUp) => {
      const noteId = await alexsRefund();
      club.allocate(`${P}allocate`, noteId, invoiceId, REFUND);
      await alsoModificationNote(noteId);
      await retireAgainstDemo(noteId);
      if (followedUp) expect(await nightly(noteId)).toMatchObject({ outcome: "undone" });
      expect(await activeRoles(noteId)).toEqual(["MODIFICATION_CREDIT_NOTE"]);
      expect((await linkOf(noteId, { localId: MODIFICATION_ID })).metadata).toMatchObject({ status: "DELETED" });
      await connectClub();
      const xero = club.snapshot();
      await undoLink(noteId);
      expect(await activeRoles(noteId)).toEqual(["CREDIT_NOTE_ALLOCATION", "MODIFICATION_CREDIT_NOTE", "MODIFICATION_CREDIT_NOTE_ALLOCATION", "REFUND_CREDIT_NOTE"]);
      expect(await books()).toEqual({ refunded: REFUND, status: "PARTIALLY_REFUNDED", detail: REFUND, bankLines: -REFUND, noted: REFUND, liveNotes: [noteId], followUps: followedUp ? ["COMPLETED"] : [] });
      expect(club.snapshot()).toEqual(xero);
    });

    it("MUTATION (scope): a review's own note on the same booking change does not stop the edit's note coming back; a fresh one for the edit does", async () => {
      const noteId = await alexsRefund();
      await alsoModificationNote(noteId);
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      const beside = (id: string, metadata: Record<string, unknown>) => db.xeroObjectLink.create({ data: {
        localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}${id}`, xeroObjectNumber: "CN-0130", role: "MODIFICATION_CREDIT_NOTE", active: true,
        createdAt: new Date(), metadata: { status: "AUTHORISED", total: 30, ...metadata },
      } });
      const fresh = await beside("fresh", {});
      expect((await refusal(undo({ taskId }))).message).toContain("another credit note was recorded for the same booking change");
      await db.xeroObjectLink.delete({ where: { id: fresh.id } });
      await beside("review", { reviewTaskId: `${P}review` });
      await undo({ taskId });
      expect((await linkOf(noteId, { localId: MODIFICATION_ID })).metadata).toMatchObject({ status: "AUTHORISED" });
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it.each(["PENDING", "FAILED"])("MUTATION (%s create): a second note still to be made for the booking change stops the undo until it is settled", async (status) => {
      const noteId = await alexsRefund();
      await alsoModificationNote(noteId);
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      const { XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE } = await import("@/lib/xero-operation-outbox-payload");
      const waiting = await db.xeroSyncOperation.create({ data: {
        direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "BookingModification", localId: MODIFICATION_ID, status,
        queueType: XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE, requestPayload: { queueType: XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE, refundAmountCents: REFUND },
      } });
      expect((await refusal(undo({ taskId }))).message).toContain("Another credit note for this booking change is waiting to be made in Xero");
      await expectStillAsking();
      await db.xeroSyncOperation.update({ where: { id: waiting.id }, data: { status: "FAILED", manuallyResolvedAt: new Date() } });
      await undo({ taskId });
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it("MUTATION (refund request): the note a refund request made for itself", async () => {
      await paid();
      const noteId = await clubNote("request", REFUND);
      await handBack(`${P}hand-back`, REFUND);
      await db.xeroObjectLink.create({ data: { ...linkData(noteId, REFUND, { refundRequestId: `${P}request` }), role: "REFUND_REQUEST_CREDIT_NOTE" } });
      const before = await books();
      await retireAgainstDemo(noteId, "REFUND_REQUEST_CREDIT_NOTE");
      expect((await linkOf(noteId)).active).toBe(false);
      await connectClub();
      await undoLink(noteId);
      expect(await books()).toEqual(before);
      expect(await linkOf(noteId)).toMatchObject({ active: true, role: "REFUND_REQUEST_CREDIT_NOTE", metadata: { status: "AUTHORISED", refundRequestId: `${P}request` } });
      // A second note for the same request replaces it.
      await retireAgainstDemo(noteId, "REFUND_REQUEST_CREDIT_NOTE");
      const second = await clubNote("request-again", REFUND, { number: "CN-0124" });
      await db.xeroObjectLink.create({ data: { ...linkData(second, REFUND, { refundRequestId: `${P}request` }), role: "REFUND_REQUEST_CREDIT_NOTE" } });
      await connectClub();
      expect((await refusal(undoLink(noteId))).message).toContain("its refund request has another credit note");
    });

    it("MUTATION (#4391): a refund request's note retired and undone overnight comes back with its refund, on either button, as that request's own", async () => {
      await paid();
      const requestId = `${P}request`;
      await handBack(`${P}hand-back`, REFUND);
      await db.manualRefundTask.update({ where: { id: `${P}hand-back` }, data: { occurrenceKey: `refund-request-hand-back:${requestId}` } });
      const noteId = await clubNote("request", REFUND);
      await db.xeroObjectLink.create({ data: { ...linkData(noteId, REFUND, { refundRequestId: requestId }), role: "REFUND_REQUEST_CREDIT_NOTE" } });
      const before = await books();
      for (const [by, followUps] of [["item", ["COMPLETED"]], ["link", ["COMPLETED", "COMPLETED"]]] as const) {
        await retireAgainstDemo(noteId, "REFUND_REQUEST_CREDIT_NOTE");
        // The switch for the payment's own notes is off: a request's is undone all the same.
        vi.stubEnv(WRITES, "");
        const item = await nightly(noteId);
        expect(item).toMatchObject({ outcome: "undone", role: "REFUND_REQUEST_CREDIT_NOTE", amountCents: REFUND });
        expect(await books()).toMatchObject({ refunded: 0, detail: 0, bankLines: 0, liveNotes: [] });
        await connectClub();
        await (by === "item" ? undo({ taskId: item!.followUpTaskId! }) : undoLink(noteId));
        expect(await books()).toEqual({ ...before, followUps: [...followUps] });
        const [link] = await db.xeroObjectLink.findMany({ where: { xeroObjectId: noteId } });
        expect(link).toMatchObject({ active: true, role: "REFUND_REQUEST_CREDIT_NOTE", metadata: { status: "AUTHORISED", refundRequestId: requestId } });
        expect(link!.metadata).not.toHaveProperty("perDelta");
        expect(await db.xeroObjectLink.count({ where: { xeroObjectId: noteId } })).toBe(1);
        expect(await queuedCreates()).toBe(0);
      }
    });

    it("MUTATION (card): a card refund's note covers its refund again and no money moves", async () => {
      const noteId = await cardRefund();
      const before = await books();
      const { listCardRefundVoidsToAnswer } = await import("@/lib/card-refund-void-scan");
      const asked = async () => (await listCardRefundVoidsToAnswer()).filter((row) => row.paymentId === PAYMENT_ID).length;
      await retireAgainstDemo(noteId);
      expect(await asked()).toBe(1);
      expect(await books()).toMatchObject({ refunded: REFUND, noted: 0 });
      await connectClub();
      const xero = club.snapshot();
      await undoLink(noteId);
      expect(await asked()).toBe(0);
      expect(await books()).toEqual(before);
      expect(club.snapshot()).toEqual(xero);
    });

    /** One $120 note for two hand-backs of $70 and $50: a person picks each refund. */
    async function pickedInTwo() {
      await paid();
      const noteId = await clubNote("both", REFUND);
      await handBack(`${P}seventy`, 70_00);
      await handBack(`${P}fifty`, 50_00);
      await db.xeroObjectLink.create({ data: linkData(noteId, REFUND, { perDelta: true }) });
      await retireAgainstDemo(noteId);
      expect(await nightly(noteId)).toMatchObject({ outcome: "unmatched" });
      const linkId = (await linkOf(noteId)).id;
      const pick = async (taskId: string) => {
        const line = await db.bookingLedgerLine.findFirstOrThrow({ where: { bookingId: BOOKING_ID, postingKey: `handback:${taskId}` }, select: { id: true } });
        return (await followUp.pickRefundForUnmatchedVoid({ linkId, lineId: line.id, actingMemberId: OFFICER_ID })).followUpTaskId;
      };
      return { noteId, pick };
    }

    it("MUTATION (voided since): Stuck States lists a retired note as retired, and as voided once Xero voids it", async () => {
      const { noteId } = await pickedInTwo();
      const { listBankRefundVoidsForAPerson } = await import("@/lib/bank-refund-void-for-a-person");
      const listed = async () => (await listBankRefundVoidsForAPerson(db)).filter((item) => item.paymentId === PAYMENT_ID).map(({ creditNoteId, retiredNotFoundInXero }) => ({ creditNoteId, retiredNotFoundInXero }));
      expect(await listed()).toEqual([{ creditNoteId: noteId, retiredNotFoundInXero: true }]);
      await connectClub();
      await voidedByWebhook(noteId);
      expect(await listed()).toEqual([{ creditNoteId: noteId, retiredNotFoundInXero: false }]);
    });

    it("MUTATION (picks): one note that recorded two refunds closes both items and counts each refund once", async () => {
      const { noteId, pick } = await pickedInTwo();
      const items = [await pick(`${P}seventy`), await pick(`${P}fifty`)];
      expect(await books()).toMatchObject({ refunded: 0, followUps: ["OPEN", "OPEN"] });
      await connectClub();
      const result = await undo({ taskId: items[0] });
      expect([...result.closedTaskIds].sort()).toEqual([...items].sort());
      await expectOneRefund(noteId, ["COMPLETED", "COMPLETED"]);
      expect((await linkOf(noteId)).metadata).toHaveProperty("handBackTaskId", null);
      await expectBothRefundsNoted();
    });

    /** Both refunds are recorded by the shared note, so neither is offered to pick for another note, nor paid out again. */
    async function expectBothRefundsNoted() {
      const { readPartlyCoveredHandBackLines, readPickableHandBackLines } = await import("@/lib/bank-refund-void-for-a-person");
      const { readPaidAnotherWayCash } = await import("@/lib/card-refund-paid-another-way-cash");
      // Asked for any of the payment's own notes.
      const note = { paymentId: PAYMENT_ID, link: await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, role: "REFUND_CREDIT_NOTE" } }) };
      expect(await readPickableHandBackLines(db, note, BOOKING_ID, null)).toEqual([]);
      expect(await readPartlyCoveredHandBackLines(db, note, BOOKING_ID)).toEqual([]);
      expect(await readPaidAnotherWayCash(db, PAYMENT_ID)).toMatchObject({ notedCents: REFUND, unnotedCents: 0 });
    }

    /** The undo stops after closing one of the two items, as a crash would leave it. */
    async function undoneInPart() {
      const { noteId, pick } = await pickedInTwo();
      const items = [await pick(`${P}seventy`), await pick(`${P}fifty`)];
      await connectClub();
      let closed = 0;
      beforeClosing.hook = async () => { if ((closed += 1) > 1) throw new Error("stopped part way"); };
      const stopped = await refusal(undo({ taskId: items[0] }));
      beforeClosing.hook = null;
      expect(stopped.message).toBe("stopped part way");
      const [doneId] = stopped.audit.closedTaskIds as string[];
      const done = await db.manualRefundTask.findUniqueOrThrow({ where: { id: doneId }, select: { amountCents: true } });
      return { noteId, doneId, doneCents: done.amountCents!, openId: items.find((id) => id !== doneId)!, audit: stopped.audit };
    }

    it.each([false, true])("an undo stopped between the two items is finished by a second press (the nightly job ran between: %s)", async (nightlyRan) => {
      const { noteId, openId, doneCents, audit } = await undoneInPart();
      expect(audit.after).toMatchObject({ refundedAmountCents: doneCents });
      if (nightlyRan) expect(await nightly(noteId)).toMatchObject({ outcome: "unmatched" });
      expect(await books()).toMatchObject({ refunded: doneCents, detail: doneCents, noted: 0, liveNotes: [] });
      await undo({ taskId: openId });
      await expectOneRefund(noteId, ["COMPLETED", "COMPLETED"]);
      await expectBothRefundsNoted();
    });

    it("MUTATION (stopped part way): the refund already put back can be picked again once the other item is answered with a fresh note", async () => {
      const { noteId, doneId, doneCents, openId } = await undoneInPart();
      await completeItem(openId, { answer: "fresh-note" });
      expect(await xeroMakesTheWaitingNote()).toBe(REFUND - doneCents);
      // The old note now stands replaced, so no undo can bring it back for the refund it put back.
      expect((await refusal(undoLink(noteId))).message).toContain("was replaced after it was retired");
      const link = await linkOf(noteId);
      expect(await followUp.listBankRefundVoidsToAnswerRows()).toEqual(expect.arrayContaining([expect.objectContaining({ linkId: link.id })]));
      const line = await db.bookingLedgerLine.findFirstOrThrow({ where: { bookingId: BOOKING_ID, postingKey: `handback:${doneId}` }, select: { id: true } });
      const { followUpTaskId } = await followUp.pickRefundForUnmatchedVoid({ linkId: link.id, lineId: line.id, actingMemberId: OFFICER_ID });
      expect(await db.manualRefundTask.findUniqueOrThrow({ where: { id: followUpTaskId }, select: { amountCents: true, status: true } })).toEqual({ amountCents: doneCents, status: "OPEN" });
      await completeItem(followUpTaskId, { answer: "fresh-note" });
      expect(await xeroMakesTheWaitingNote()).toBe(doneCents);
      // $120 refunded once in the app, and a note in Xero for each part of it.
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, bankLines: -REFUND, noted: REFUND });
      expect(await queuedCreates()).toBe(0);
    });

    it("a note picked only in part puts back the part that was taken out", async () => {
      const { noteId, pick } = await pickedInTwo();
      await pick(`${P}seventy`);
      expect(await books()).toMatchObject({ refunded: 50_00, followUps: ["OPEN"] });
      await connectClub();
      await undoLink(noteId);
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it("MUTATION (two payments): one note on two bookings' payments comes back on both", async () => {
      const noteId = await alexsRefund();
      const otherInvoice = club.createInvoice(`${P}other-invoice`, contactId, PAID).invoiceID;
      await paid({ bookingId: OTHER_BOOKING_ID, paymentId: OTHER_PAYMENT_ID, paymentInvoiceId: otherInvoice });
      await handBack(`${P}other-hand-back`, REFUND, { bookingId: OTHER_BOOKING_ID, paymentId: OTHER_PAYMENT_ID });
      await db.xeroObjectLink.create({ data: { ...linkData(noteId, REFUND), localId: OTHER_PAYMENT_ID } });
      await db.payment.update({ where: { id: OTHER_PAYMENT_ID }, data: { xeroRefundCreditNoteId: noteId } });
      const before = [await books(), await books(OTHER_PAYMENT_ID, OTHER_BOOKING_ID)];
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      expect((await linkOf(noteId, { localId: OTHER_PAYMENT_ID })).active).toBe(false);
      await undo({ taskId });
      expect([{ ...(await books()), followUps: [] }, { ...(await books(OTHER_PAYMENT_ID, OTHER_BOOKING_ID)), followUps: [] }]).toEqual(before);
    });

    it("MUTATION (recount): a closing re-read that fails says so, and the refund still counts once", async () => {
      const noteId = await alexsRefund();
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      liveRead.after = async () => clubXero.failNext({ statusCode: 400, body: {} });
      const result = await undo({ taskId });
      expect(result.recounted).toBe(false);
      expect(result.message).toContain("Open the booking and use Sync from Xero now.");
      await expectOneRefund(noteId, ["COMPLETED"]);
    });
  });

  describe("a refund never counted twice beside the payment's other refunds and notes", () => {
    const otherNote = (id: string, number: string, cents: number, metadata: Record<string, unknown> = {}, createdAt = new Date()) =>
      db.xeroObjectLink.create({ data: { ...linkData(id, cents, { perDelta: true, ...metadata }), xeroObjectNumber: number, createdAt } });
    const openItem = (taskId: string) => db.manualRefundTask.findUniqueOrThrow({ where: { id: taskId }, select: { status: true } });

    /** Two $60 refunds on the $200 payment: one no refund note answers, and the cancellation's, noted CN-0123, then retired and followed up. */
    async function besideAnotherRefund(refund: () => Promise<void>) {
      await paid();
      await refund();
      const noteId = await clubNote("cancellation", 60_00);
      await handBack(`${P}hand-back`, 60_00);
      await noted(noteId, 60_00, `${P}hand-back`);
      await retireAgainstDemo(noteId);
      const item = await nightly(noteId);
      expect(item).toMatchObject({ outcome: "undone", amountCents: 60_00 });
      await connectClub();
      return { noteId, taskId: item!.followUpTaskId! };
    }
    const accountCredit = async () => {
      const { applyLocalRefundAllocation } = await import("@/lib/payment-transactions");
      await db.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 60_00, type: "CANCELLATION_REFUND", description: P, sourceBookingId: BOOKING_ID } });
      await db.$transaction((tx) => applyLocalRefundAllocation({ paymentId: PAYMENT_ID, amountCents: 60_00, store: tx }));
    };
    /** A superseded card payment that captured anyway and was refunded in full: its money never reached Xero, so it gets no note. */
    const cardRefundXeroNeverHad = async (cents = 60_00) => {
      const intent = `${P}superseded-intent`;
      await db.paymentTransaction.create({ data: { id: `${P}superseded-txn`, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", amountCents: cents, refundedAmountCents: cents, status: "REFUNDED", stripePaymentIntentId: intent } });
      await db.paymentRefund.create({ data: { paymentId: PAYMENT_ID, paymentTransactionId: `${P}superseded-txn`, stripeRefundId: `${P}superseded-refund`, stripePaymentIntentId: intent, amountCents: cents, currency: "nzd", status: "succeeded", stripeCreatedAt: new Date("2026-06-01T00:00:00.000Z") } });
      await db.paymentRecoveryOperation.create({ data: { type: "REFUND_SUPERSEDED_PAYMENT", status: "SUCCEEDED", bookingId: BOOKING_ID, paymentId: PAYMENT_ID, paymentIntentId: intent, amountCents: cents, idempotencyKey: `${P}superseded` } });
      await db.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: { increment: cents }, status: "PARTIALLY_REFUNDED" } });
    };
    const REFUNDS_NO_REFUND_NOTE_ANSWERS = [
      ["an edit's refund", (cents = 60_00) => handBack(`${P}beside`, cents, { occurrenceKey: `edit-refund-hand-back:${MODIFICATION_ID}` })],
      ["an appeal's refund", (cents = 60_00) => handBack(`${P}beside`, cents, { occurrenceKey: `refund-request-hand-back:${P}request` })],
      ["a review's refund", (cents = 60_00) => handBack(`${P}beside`, cents, { kind: "EDIT_FINANCIAL_REVIEW", occurrenceKey: `${P}review` })],
      ["account credit", accountCredit],
      ["a card refund Xero never had", cardRefundXeroNeverHad],
    ] as const;

    it.each(REFUNDS_NO_REFUND_NOTE_ANSWERS)("MUTATION (cash by role): %s makes no room for a note that was replaced by hand", async (_name, refund) => {
      const { taskId } = await besideAnotherRefund(refund);
      // CN-0200 for the same $60, recorded by an officer on a failed refund-note job.
      await otherNote(await clubNote("by-hand", 60_00, { number: "CN-0200" }), "CN-0200", 60_00);
      const before = await books();
      expect(before).toMatchObject({ refunded: 60_00 });
      expect((await refusal(undo({ taskId }))).message).toContain("another credit note was recorded for this payment");
      expect(await books()).toEqual(before);
    });

    it.each(REFUNDS_NO_REFUND_NOTE_ANSWERS)("beside %s, a later separate refund with its own note does not stop the undo", async (_name, refund) => {
      const { taskId } = await besideAnotherRefund(refund);
      await handBack(`${P}later`, 40_00);
      await otherNote(await clubNote("later", 40_00, { number: "CN-0200" }), "CN-0200", 40_00, { handBackTaskId: `${P}later` });
      await undo({ taskId });
      expect(await books()).toMatchObject({ refunded: 160_00, detail: 160_00, noted: 100_00, followUps: ["COMPLETED"] });
    });

    /** Alex's one $120 refund with two notes: CN-0123 and a duplicate, CN-0124, which may or may not name the refund. */
    async function withDuplicate(named: boolean) {
      await paid();
      await handBack(`${P}hand-back`, REFUND);
      const noteId = await clubNote("alex", REFUND);
      await noted(noteId, REFUND, named ? `${P}hand-back` : null);
      const duplicateId = await clubNote("duplicate", REFUND, { number: "CN-0124" });
      await otherNote(duplicateId, "CN-0124", REFUND, named ? { handBackTaskId: `${P}hand-back` } : {}, new Date("2026-06-03T00:00:00.000Z"));
      return { noteId, duplicateId };
    }
    /** The duplicate voided in Xero and CN-0123 retired, then the nightly job raises the refund under the duplicate. */
    async function raisedUnderTheDuplicate(named: boolean) {
      const { noteId, duplicateId } = await withDuplicate(named);
      await voidedByWebhook(duplicateId);
      await retireAgainstDemo(noteId);
      const item = await nightly(duplicateId);
      expect(item).toMatchObject({ outcome: "undone", amountCents: REFUND });
      await connectClub();
      return { noteId, duplicateId, taskId: item!.followUpTaskId! };
    }
    async function expectOnceUnder(noteId: string, duplicateId: string, taskId: string) {
      expect(await books()).toEqual({ refunded: REFUND, status: "PARTIALLY_REFUNDED", detail: REFUND, bankLines: -REFUND, noted: REFUND, liveNotes: [noteId], followUps: ["COMPLETED"] });
      expect(await openItem(taskId)).toEqual({ status: "COMPLETED" });
      expect(await nightly(duplicateId)).toMatchObject({ outcome: expect.not.stringMatching(/^undone$/) });
      expect(await books()).toMatchObject({ refunded: REFUND, followUps: ["COMPLETED"] });
      expect(await queuedCreates()).toBe(0);
    }

    it("MUTATION (same refund): an item raised under a duplicate note is closed with the note that comes back", async () => {
      const { noteId, duplicateId, taskId } = await raisedUnderTheDuplicate(true);
      expect(await undoLink(noteId)).toMatchObject({ closedTaskIds: [taskId] });
      await expectOnceUnder(noteId, duplicateId, taskId);
    });

    it("MUTATION (same refund, kept): the duplicate's item answered that the club keeps the refund stops the undo until it is back on the queue", async () => {
      const { noteId, taskId } = await raisedUnderTheDuplicate(true);
      await clubKeepsIt(taskId);
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toContain("An officer answered that the club keeps the refund");
      expect(await books()).toEqual(before);
    });

    it("MUTATION (not proved the same refund): the undo refuses, names the item, and the route it gives settles the refund once", async () => {
      const { noteId, taskId } = await raisedUnderTheDuplicate(false);
      const before = await books();
      const refused = await refusal(undoLink(noteId));
      expect(refused).toMatchObject({ status: 409 });
      expect(refused.message).toContain('"Refund to re-confirm" item raised for credit note CN-0124');
      expect(refused.message).toContain(`void ${NUMBER} in Xero`);
      expect(await books()).toEqual(before);
      await voidedByWebhook(noteId);
      await completeItem(taskId, { answer: "fresh-note" });
      expect(await xeroMakesTheWaitingNote()).toBe(REFUND);
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, noted: REFUND, followUps: ["COMPLETED"] });
    });

    it("MUTATION (two refunds): another refund's open item neither stops the undo nor is closed by it", async () => {
      await paid();
      await handBack(`${P}hand-back`, 60_00);
      const noteId = await clubNote("one", 60_00);
      await noted(noteId, 60_00, `${P}hand-back`);
      await handBack(`${P}two`, 60_00);
      const otherId = await clubNote("two", 60_00, { number: "CN-0124" });
      await otherNote(otherId, "CN-0124", 60_00, { handBackTaskId: `${P}two` }, new Date("2026-06-03T00:00:00.000Z"));
      await voidedByWebhook(otherId);
      const other = (await nightly(otherId))!.followUpTaskId!;
      await retireAgainstDemo(noteId);
      const own = (await nightly(noteId))!.followUpTaskId!;
      await connectClub();
      expect(await undoLink(noteId)).toMatchObject({ closedTaskIds: [own] });
      expect(await openItem(other)).toEqual({ status: "OPEN" });
      expect(await books()).toMatchObject({ refunded: 60_00, detail: 60_00, noted: 60_00, liveNotes: [noteId] });
    });

    it.each(REFUNDS_NO_REFUND_NOTE_ANSWERS)("MUTATION (not proved the same, cash by role): %s makes no room beside an item raised under a duplicate note", async (_name, refund) => {
      await paid();
      await refund(100_00);
      await handBack(`${P}hand-back`, 60_00);
      const noteId = await clubNote("one", 60_00);
      await noted(noteId, 60_00, null);
      const duplicateId = await clubNote("duplicate", 60_00, { number: "CN-0124" });
      await otherNote(duplicateId, "CN-0124", 60_00, {}, new Date("2026-06-03T00:00:00.000Z"));
      await voidedByWebhook(duplicateId);
      await retireAgainstDemo(noteId);
      expect(await nightly(duplicateId)).toMatchObject({ outcome: "undone", amountCents: 60_00 });
      await connectClub();
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toContain('"Refund to re-confirm" item raised for credit note CN-0124');
      expect(await books()).toEqual(before);
    });

    it("MUTATION (both retired): beside another retired note's item, the officer is sent to undo that one, and the refund counts once", async () => {
      const { noteId, duplicateId } = await withDuplicate(false);
      await retireAgainstDemo(duplicateId);
      await retireAgainstDemo(noteId);
      expect(await nightly(duplicateId)).toMatchObject({ outcome: "undone", amountCents: REFUND });
      await connectClub();
      const { message } = await refusal(undoLink(noteId));
      expect(message).toContain("undo the retirement of CN-0124 instead");
      expect(message).not.toContain("answer that item with a new credit note");
      await undoLink(duplicateId);
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, noted: REFUND, liveNotes: [duplicateId], followUps: ["COMPLETED"] });
    });

    it("MUTATION (answered, then that note voided): the undo names the item now open, and the route it gives settles the refund once", async () => {
      const noteId = await alexsRefund();
      await completeItem(await retiredFollowedUpAndReconnected(noteId), { answer: "fresh-note" });
      await xeroMakesTheWaitingNote();
      const fresh = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectNumber: `CN-${REFUND}` }, select: { xeroObjectId: true } });
      await voidedByWebhook(fresh.xeroObjectId);
      const asked = (await nightly(fresh.xeroObjectId))!.followUpTaskId!;
      const before = await books();
      const { message } = await refusal(undoLink(noteId));
      expect(message).toContain(`"Refund to re-confirm" item raised for credit note CN-${REFUND} is open`);
      expect(message).toContain(`void ${NUMBER} in Xero, then answer that item with a new credit note`);
      expect(await books()).toEqual(before);
      await voidedByWebhook(noteId);
      await completeItem(asked, { answer: "fresh-note" });
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND });
      expect(await queuedCreates()).toBe(1);
    });

    it("MUTATION (credit outside the refund records): account credit no refund record holds does not refuse a separate refund", async () => {
      await paid();
      await db.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 40_00, type: "CANCELLATION_REFUND", description: P, sourceBookingId: BOOKING_ID } });
      const noteId = await clubNote("cancellation", 60_00);
      await handBack(`${P}hand-back`, 60_00);
      await noted(noteId, 60_00, `${P}hand-back`);
      await retireAgainstDemo(noteId);
      const taskId = (await nightly(noteId))!.followUpTaskId!;
      await connectClub();
      await handBack(`${P}later`, 40_00);
      await otherNote(await clubNote("later", 40_00, { number: "CN-0200" }), "CN-0200", 40_00, { handBackTaskId: `${P}later` });
      await undo({ taskId });
      expect(await books()).toMatchObject({ refunded: 100_00, detail: 100_00, noted: 100_00, followUps: ["COMPLETED"] });
    });

    /** One hand-back of `cents` noted twice, CN-0123 and CN-0124, each naming it for $60, beside an edit's $60 with a note of its own. */
    async function twoNotesNaming(cents: number) {
      await paid();
      await handBack(`${P}edit`, 60_00, { occurrenceKey: `edit-refund-hand-back:${MODIFICATION_ID}` });
      await handBack(`${P}hand-back`, cents);
      const noteId = await clubNote("one", 60_00);
      await noted(noteId, 60_00, `${P}hand-back`);
      await otherNote(await clubNote("two", 60_00, { number: "CN-0124" }), "CN-0124", 60_00, { handBackTaskId: `${P}hand-back` }, new Date("2026-06-03T00:00:00.000Z"));
      await retireAgainstDemo(noteId);
      await connectClub();
      return noteId;
    }
    it("MUTATION (one hand-back, two notes): a duplicate naming the same hand-back does not come back, whatever room another refund makes", async () => {
      const noteId = await twoNotesNaming(60_00);
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toBe(`Credit note ${NUMBER} cannot be counted again: credit note CN-0124 already records the same refund. Nothing was changed. Void whichever of the two is the duplicate in Xero. If that is CN-0124, then undo the retirement of ${NUMBER} again.`);
      expect(await books()).toEqual(before);
    });
    it("two notes that share one hand-back between them both count", async () => {
      const noteId = await twoNotesNaming(REFUND);
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: 180_00, detail: 180_00, noted: REFUND });
    });

    it("MUTATION (answered, then that note retired too): the officer is sent to undo the newer note's retirement, never to a third note", async () => {
      const noteId = await alexsRefund();
      await completeItem(await retiredFollowedUpAndReconnected(noteId), { answer: "fresh-note" });
      await xeroMakesTheWaitingNote();
      const fresh = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectNumber: `CN-${REFUND}` }, select: { xeroObjectId: true } });
      await retireAgainstDemo(fresh.xeroObjectId);
      expect(await nightly(fresh.xeroObjectId)).toMatchObject({ outcome: "undone" });
      await connectClub();
      const { message } = await refusal(undoLink(noteId));
      expect(message).toContain(`undo the retirement of CN-${REFUND} instead`);
      expect(message).not.toContain("answer that item with a new credit note");
      await undoLink(fresh.xeroObjectId);
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, noted: REFUND, liveNotes: [fresh.xeroObjectId] });
      expect(await queuedCreates()).toBe(0);
    });

    it("MUTATION (card refund on a bank payment): it is not taken for the account credit the records do not hold", async () => {
      await paid();
      // $40 went back to a card and is noted; $40 of account credit was written with no refund record.
      await db.paymentTransaction.create({ data: { id: `${P}card-txn`, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", amountCents: 40_00, refundedAmountCents: 40_00, status: "REFUNDED", stripePaymentIntentId: `${P}card-intent` } });
      await db.paymentRefund.create({ data: { paymentId: PAYMENT_ID, paymentTransactionId: `${P}card-txn`, stripeRefundId: `${P}refund`, stripePaymentIntentId: `${P}card-intent`, amountCents: 40_00, currency: "nzd", status: "succeeded", stripeCreatedAt: new Date("2026-06-01T00:00:00.000Z") } });
      await db.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 40_00, type: "CANCELLATION_REFUND", description: P, sourceBookingId: BOOKING_ID } });
      await handBack(`${P}hand-back`, 60_00);
      expect(await books()).toMatchObject({ detail: 100_00 });
      const { bankRefundsOfOtherNotesCents } = await import("@/lib/bank-refund-void-scan");
      expect(await bankRefundsOfOtherNotesCents(db, { id: PAYMENT_ID, bookingId: BOOKING_ID, refundedAmountCents: 100_00 }, 100_00)).toBe(0);
    });
    it("MUTATION (card refund Xero never had): it is left out once, never again as account credit the records do not hold", async () => {
      await paid();
      await cardRefundXeroNeverHad(40_00);
      await db.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 40_00, type: "CANCELLATION_REFUND", description: P, sourceBookingId: BOOKING_ID } });
      await handBack(`${P}hand-back`, 60_00);
      expect(await books()).toMatchObject({ detail: 100_00 });
      const { bankRefundsOfOtherNotesCents } = await import("@/lib/bank-refund-void-scan");
      expect(await bankRefundsOfOtherNotesCents(db, { id: PAYMENT_ID, bookingId: BOOKING_ID, refundedAmountCents: 100_00 }, 100_00)).toBe(40_00);
    });

    /** CN-0123 retired while CN-0124 covers the refund, so the nightly job marks it spare. */
    async function markedSpare() {
      const { noteId, duplicateId } = await withDuplicate(true);
      await retireAgainstDemo(noteId);
      expect(await nightly(noteId)).toMatchObject({ outcome: "spare" });
      await connectClub();
      return { noteId, duplicateId };
    }
    it("MUTATION (spare): a note whose cover still stands does not come back", async () => {
      const { noteId, duplicateId } = await markedSpare();
      expect((await refusal(undoLink(noteId))).message).toContain("credit note CN-0124 already records the same refund");
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [duplicateId] });
    });
    it.each([["its item open", true], ["no item yet", false]] as const)("MUTATION (spare no longer): the covering note voided since, with %s, the note comes back and the refund counts once", async (_name, followedUp) => {
      const { noteId, duplicateId } = await markedSpare();
      await voidedByWebhook(duplicateId);
      const taskId = followedUp ? (await nightly(duplicateId))!.followUpTaskId! : null;
      expect(await undoLink(noteId)).toMatchObject({ closedTaskIds: taskId ? [taskId] : [] });
      if (taskId) return expectOnceUnder(noteId, duplicateId, taskId);
      expect(await nightly(duplicateId)).toMatchObject({ outcome: expect.not.stringMatching(/^undone$/) });
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId], followUps: [] });
    });
  });

  /** $120 credited to the invoice by CN-0123, with no hand-back in the app: the total comes from the note alone. */
  async function knownFromItsNote({ cents = REFUND, paidCents = PAID } = {}) {
    if (paidCents !== PAID) invoiceId = club.createInvoice(`${P}invoice-${paidCents}`, contactId, paidCents).invoiceID;
    await paid({ cents: paidCents });
    const noteId = await clubNote("alex", cents);
    club.allocate(`${P}allocate`, noteId, invoiceId, cents);
    await noted(noteId, cents, null);
    await webhook(noteId);
    expect(await books()).toMatchObject({ refunded: cents, detail: 0, noted: cents });
    await retireAgainstDemo(noteId);
    expect(await books()).toMatchObject({ refunded: 0 });
    await connectClub();
    return noteId;
  }

  describe("a refund known only from its note", () => {
    it.each([["a cancellation's", null], ["an appeal's", `refund-request-hand-back:${P}request`]] as const)(
      "MUTATION (raised since): %s hand-back worked out without the refund stops the undo until it is declined", async (_name, occurrenceKey) => {
        const noteId = await knownFromItsNote();
        // No more than is left, so only when it was raised says it may leave the refund out.
        await openHandBack(occurrenceKey, { cents: PAID - REFUND });
        const refused = await refusal(undoLink(noteId));
        expect(refused).toMatchObject({ status: 409 });
        const item = occurrenceKey ? "a refund of $80.00 from a refund request on" : "a hand-back of $80.00 for cancelled";
        expect(refused.message).toContain(`Credit note ${NUMBER} cannot be counted again yet: ${item} booking ${formatBookingReference(BOOKING_ID)} was put on the refund list after the note was retired and is still open`);
        expect(refused.message).toContain("may leave out the note's refund");
        expect(refused.message).toContain('Dismiss that item on the refund list (if it asks why, as "Raised in error")');
        expect(await books()).toMatchObject({ refunded: 0 });
        // The route it gives: declined, undone, and back on the queue only if it is still owed.
        await clubKeepsIt(LATER_ID, "raised-in-error");
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
      });

    it("MUTATION (late transfer): a later bank transfer's own hand-back does not stop the undo, and stays owed", async () => {
      const { laterCashHandBackOccurrenceKey } = await import("@/lib/late-cash-task-marks");
      const noteId = await knownFromItsNote();
      await openHandBack(laterCashHandBackOccurrenceKey(PAYMENT_ID, PAID + REFUND, null));
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
      expect(await db.manualRefundTask.findUniqueOrThrow({ where: { id: LATER_ID }, select: { status: true } })).toEqual({ status: "OPEN" });
    });

    /** CN-0123's $120, known only from the note, and a separate refund the app recorded, with its own note CN-0200 for `cents`. */
    async function besideASeparateRefund(cents: number, named = true) {
      await paid();
      const noteId = await clubNote("alex", REFUND);
      club.allocate(`${P}allocate`, noteId, invoiceId, REFUND);
      await noted(noteId, REFUND, null);
      await handBack(`${P}separate`, cents);
      const separateId = await clubNote("separate", cents, { number: "CN-0200" });
      await db.xeroObjectLink.create({ data: { ...linkData(separateId, cents, { perDelta: true, ...(named ? { handBackTaskId: `${P}separate` } : {}) }), xeroObjectNumber: "CN-0200", createdAt: new Date("2026-06-03T00:00:00.000Z") } });
      await webhook(noteId);
      const before = await books();
      await retireAgainstDemo(noteId);
      const answered = await nightly(noteId);
      await connectClub();
      return { noteId, separateId, before, answered };
    }
    it("MUTATION (known from its note, beside a separate refund): the note comes back and the totals are what they were", async () => {
      const { noteId, before, answered } = await besideASeparateRefund(50_00);
      expect(before).toMatchObject({ refunded: 170_00, detail: 50_00, noted: 170_00 });
      expect(answered).toMatchObject({ outcome: "spare" });
      await undoLink(noteId);
      expect(await books()).toEqual(before);
    });
    it("MUTATION (known from its note, maybe a duplicate): beside a refund of the same amount it stays retired, and the reason given is true", async () => {
      const { noteId } = await besideASeparateRefund(REFUND);
      const { message } = await refusal(undoLink(noteId));
      expect(message).toContain("this payment's other credit notes already cover the refunds its records show");
      expect(message).not.toContain("was replaced");
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND });
    });

    it("MUTATION (known from its note, separate refund since): a separate refund noted after the retirement does not stop it", async () => {
      const noteId = await knownFromItsNote();
      await handBack(`${P}separate`, 50_00);
      const separateId = await clubNote("separate", 50_00, { number: "CN-0200" });
      await db.xeroObjectLink.create({ data: { ...linkData(separateId, 50_00, { perDelta: true, handBackTaskId: `${P}separate` }), xeroObjectNumber: "CN-0200", createdAt: new Date() } });
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: 170_00, detail: 50_00, noted: 170_00 });
    });
    it.each([["names the refund it answers", true], ["names none", false]] as const)("MUTATION (two known from their notes, separate refund since): the note comes back only where the newer note %s", async (_name, named) => {
      // $30 more is known only from CN-0150, so the notes that stand already pass the refunds on record.
      const noteId = await knownFromItsNote();
      const olderId = await clubNote("older", 30_00, { number: "CN-0150" });
      await db.xeroObjectLink.create({ data: { ...linkData(olderId, 30_00, { perDelta: true }), xeroObjectNumber: "CN-0150" } });
      await handBack(`${P}separate`, 40_00);
      const separateId = await clubNote("separate", 40_00, { number: "CN-0200" });
      await db.xeroObjectLink.create({ data: { ...linkData(separateId, 40_00, { perDelta: true, ...(named ? { handBackTaskId: `${P}separate` } : {}) }), xeroObjectNumber: "CN-0200", createdAt: new Date() } });
      if (named) {
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: 190_00, detail: 40_00, noted: 190_00 });
      } else {
        const { message } = await refusal(undoLink(noteId));
        expect(message).toContain("another credit note was recorded for this payment");
        expect(message).toContain("If it records a refund of its own, have the payment's records checked first.");
      }
    });
    it("MUTATION (known from its note, more than was paid): it stays retired where the total would pass what the member paid", async () => {
      const noteId = await knownFromItsNote();
      await handBack(`${P}separate`, 100_00);
      const separateId = await clubNote("separate", 100_00, { number: "CN-0200" });
      await db.xeroObjectLink.create({ data: { ...linkData(separateId, 100_00, { perDelta: true, handBackTaskId: `${P}separate` }), xeroObjectNumber: "CN-0200", createdAt: new Date() } });
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toContain("with it, this payment would show more refunded than was paid");
      expect(await books()).toEqual(before);
    });
    it("MUTATION (known from its note, another refund's item): an open item for a different amount is a different refund, and stays open", async () => {
      const { noteId, separateId } = await besideASeparateRefund(50_00);
      await voidedByWebhook(separateId);
      const other = (await nightly(separateId))!.followUpTaskId!;
      expect(other).toBeTruthy();
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, detail: 0, noted: REFUND, liveNotes: [noteId] });
      expect(await db.manualRefundTask.findUniqueOrThrow({ where: { id: other }, select: { status: true } })).toEqual({ status: "OPEN" });
    });

    it("known from its note, another refund's item, answered: with that refund re-confirmed by a new note, the note still comes back", async () => {
      const { noteId, separateId } = await besideASeparateRefund(50_00);
      await voidedByWebhook(separateId);
      await completeItem((await nightly(separateId))!.followUpTaskId!, { answer: "fresh-note" });
      expect(await xeroMakesTheWaitingNote()).toBe(50_00);
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND + 50_00, detail: 50_00, noted: REFUND + 50_00, followUps: ["COMPLETED"] });
    });

    /** Alex's $120, on record and noted CN-0123, beside an older $30 (or `olderCents`) known only from CN-0150, as it stood before CN-0123 was retired. */
    async function besideAnOlderNote({ olderCents = 30_00, paidCents = PAID, handedBackCents = REFUND } = {}) {
      const noteId = await alexsRefund({ paidCents, handedBackCents });
      const olderId = await clubNote("older", olderCents, { number: "CN-0150" });
      club.allocate(`${P}allocate-older`, olderId, invoiceId, olderCents);
      await db.xeroObjectLink.create({ data: { ...linkData(olderId, olderCents, { perDelta: true }), xeroObjectNumber: "CN-0150" } });
      await webhook(olderId);
      const before = await books();
      return { noteId, olderId, before };
    }
    /** CN-0200 for `cents`, beside them: `named`, for a hand-back of its own; else for one it does not name, or none (`handedBack: false`). */
    async function alsoNoted(cents: number, options: { named?: boolean; handedBack?: boolean; createdAt?: Date } = {}) {
      if (options.handedBack !== false) await handBack(`${P}separate`, cents);
      const id = await clubNote("separate", cents, { number: "CN-0200" });
      await db.xeroObjectLink.create({ data: { ...linkData(id, cents, { perDelta: true, ...(options.named ? { handBackTaskId: `${P}separate` } : {}) }), xeroObjectNumber: "CN-0200", createdAt: options.createdAt ?? new Date() } });
      await webhook(id);
    }
    const EARLIER = new Date("2026-06-03T00:00:00.000Z");
    const ITEM = [["no item yet", false], ["its item open", true]] as const;
    /** Retired by mistake, asked about overnight or not, then the club's organisation reconnected. */
    async function retiredByMistake(noteId: string, asked: boolean) {
      await retireAgainstDemo(noteId);
      if (asked) expect(await nightly(noteId)).toMatchObject({ outcome: "undone", amountCents: REFUND });
      await connectClub();
    }

    it.each(ITEM)("MUTATION (its own hand-back, beside an older note): with %s, the note comes back and the totals are what they were", async (_name, asked) => {
      const { noteId, before } = await besideAnOlderNote();
      expect(before).toMatchObject({ refunded: 150_00, detail: REFUND, noted: 150_00 });
      await retiredByMistake(noteId, asked);
      await undoLink(noteId);
      expect(await books()).toEqual({ ...before, followUps: asked ? ["COMPLETED"] : [] });
    });
    it.each(ITEM)("MUTATION (its own hand-back, total with the link): with %s, the whole total is back before the recount", async (_name, asked) => {
      const { noteId } = await besideAnOlderNote();
      await retiredByMistake(noteId, asked);
      liveRead.after = async () => clubXero.failNext({ statusCode: 400, body: {} });
      expect(await undoLink(noteId)).toMatchObject({ recounted: false });
      expect(await books()).toMatchObject({ refunded: 150_00, detail: REFUND, noted: 150_00 });
    });
    it("its own hand-back: beside another refund on record whose note names none, before the retirement or a named one since, the note comes back", async () => {
      const { noteId } = await besideAnOlderNote({ olderCents: 10_00 });
      await alsoNoted(40_00, { createdAt: EARLIER });
      const before = await books();
      expect(before).toMatchObject({ refunded: 170_00, detail: 160_00, noted: 170_00 });
      await retiredByMistake(noteId, false);
      await undoLink(noteId);
      expect(await books()).toEqual(before);
    });
    it("MUTATION (its own hand-back, separate refund since): a newer note stops it only where it names no refund of its own", async () => {
      const { noteId } = await besideAnOlderNote();
      await retiredByMistake(noteId, false);
      await alsoNoted(40_00);
      expect((await refusal(undoLink(noteId))).message).toContain("another credit note was recorded for this payment");
      await db.xeroObjectLink.updateMany({ where: { localId: PAYMENT_ID, xeroObjectNumber: "CN-0200" }, data: { metadata: linkData("", 40_00, { perDelta: true, handBackTaskId: `${P}separate` }).metadata } });
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: 190_00, detail: 160_00, noted: 190_00 });
    });
    it.each([["before", false], ["after", true]] as const)("MUTATION (its own hand-back, maybe a copy): %s the nightly job, beside an older note for the same amount it stays retired", async (_name, asked) => {
      const { noteId } = await besideAnOlderNote({ olderCents: REFUND, paidCents: 400_00 });
      await retireAgainstDemo(noteId);
      // The job finds the refund still noted, so it asks nothing.
      if (asked) expect(await nightly(noteId)).toMatchObject({ outcome: "spare" });
      await connectClub();
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toContain("this payment's other credit notes already cover the refunds its records show");
      expect(await books()).toEqual(before);
    });
    it("MUTATION (its own hand-back, maybe a copy of two): beside a note as large as it and another refund on record together, it stays retired", async () => {
      const { noteId } = await besideAnOlderNote({ olderCents: 160_00, paidCents: 400_00 });
      await handBack(`${P}separate`, 40_00);
      await retiredByMistake(noteId, false);
      expect((await refusal(undoLink(noteId))).message).toContain("this payment's other credit notes already cover the refunds its records show");
    });
    it("MUTATION (its own hand-back, more than was paid): it stays retired where the total would pass what the member paid", async () => {
      const { noteId } = await besideAnOlderNote({ olderCents: 90_00 });
      await retiredByMistake(noteId, false);
      expect((await refusal(undoLink(noteId))).message).toContain("with it, this payment would show more refunded than was paid");
    });
    it("MUTATION (its own hand-back, less than the note): a note for more than its hand-back paid stays retired", async () => {
      const { noteId } = await besideAnOlderNote({ handedBackCents: 100_00 });
      await handBack(`${P}separate`, 20_00);
      await retiredByMistake(noteId, false);
      expect((await refusal(undoLink(noteId))).message).toContain("would come to more than was refunded");
    });
    it.each([
      ["it names no hand-back itself", async (noteId: string) => {
        await db.xeroSyncOperation.updateMany({ where: { localId: PAYMENT_ID, xeroObjectId: noteId }, data: { requestPayload: { refundMethod: "internet-banking", refundAmountCents: REFUND } } });
      }],
      ["another note names a refund the records do not hold", async () => {
        await db.xeroObjectLink.create({ data: { ...linkData(`${P}gone-note`, 40_00, { perDelta: true, handBackTaskId: `${P}gone` }), xeroObjectNumber: "CN-0200" } });
      }],
      ["another note's amount cannot be read", async () => {
        await db.xeroObjectLink.create({ data: { ...linkData(`${P}unread-note`, 0), xeroObjectNumber: "CN-0200", metadata: { perDelta: true, status: "AUTHORISED" } } });
      }],
    ] as const)("MUTATION (its own hand-back, not proved): it stays retired where %s", async (_name, spoil) => {
      const { noteId } = await besideAnOlderNote();
      await spoil(noteId);
      await retireAgainstDemo(noteId);
      await connectClub();
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toContain("would come to more than was refunded");
      expect(await books()).toEqual(before);
    });
    it("MUTATION (its own hand-back, raised since): a cancellation's hand-back sized without the older note's $30 stops it until it is declined", async () => {
      const { noteId, before } = await besideAnOlderNote();
      await retiredByMistake(noteId, false);
      await openHandBack(null, { cents: 80_00 });
      expect((await refusal(undoLink(noteId))).message).toContain("cannot be counted again while a hand-back of $80.00 for cancelled booking");
      await clubKeepsIt(LATER_ID, "raised-in-error");
      await undoLink(noteId);
      expect(await books()).toEqual(before);
    });
    it.each([["the note that names its hand-back", 0], ["the older one", 1]] as const)("both retired by mistake: undoing %s first, then the other, brings both back once", async (_name, first) => {
      const { noteId, olderId, before } = await besideAnOlderNote();
      await retireAgainstDemo(noteId);
      await retireAgainstDemo(olderId);
      await connectClub();
      for (const id of first === 0 ? [noteId, olderId] : [olderId, noteId]) await undoLink(id);
      expect(await books()).toEqual(before);
    });

    it("MUTATION (records hold the refund): a hand-back worked out while a bank refund was still in the records does not stop the undo", async () => {
      const noteId = await alexsRefund();
      await retireAgainstDemo(noteId);
      await openHandBack(null, { cents: PAID - REFUND });
      await connectClub();
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, noted: REFUND, liveNotes: [noteId] });
    });
    it("MUTATION (card): a hand-back raised after a card note was retired does not stop the undo, since Stripe still shows the refund", async () => {
      const noteId = await cardRefund();
      await retireAgainstDemo(noteId);
      await openHandBack(null);
      await connectClub();
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
    });

    it("a hand-back raised before the retirement, which counted the refund, does not stop the undo", async () => {
      const noteId = await knownFromItsNote();
      await openHandBack(null, { createdAt: new Date("2026-06-15T00:00:00.000Z"), cents: PAID - REFUND });
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND });
    });

    const mark = async (noteId: string) => ((await linkOf(noteId)).metadata as { retirementUndone?: { recountOwed?: boolean } }).retirementUndone;
    it("MUTATION (recount owed): an undo stopped after the note came back is finished by a second press", async () => {
      const noteId = await knownFromItsNote();
      liveRead.after = async () => clubXero.failNext({ statusCode: 400, body: {} });
      expect(await undoLink(noteId)).toMatchObject({ recounted: false });
      // The total came back with the note; its pointer and allocations wait for the recount.
      expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
      expect(await mark(noteId)).toMatchObject({ recountOwed: true });
      const finished = await undoLink(noteId);
      expect(finished).toMatchObject({ recounted: true, amountCents: REFUND, closedTaskIds: [], before: { refundedAmountCents: REFUND }, after: { refundedAmountCents: REFUND } });
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
      expect(await db.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroRefundCreditNoteId: true } })).toEqual({ xeroRefundCreditNoteId: noteId });
      expect(await mark(noteId)).toMatchObject({ recountOwed: false });
      // Nothing is owed any more, so a third press is the ordinary refusal.
      expect((await refusal(undoLink(noteId))).message).toContain("its retirement was already undone");
    });

    it("MUTATION (recount only, wrong organisation): the officer is not told a retirement stands, and is sent to Sync from Xero now", async () => {
      const noteId = await knownFromItsNote();
      liveRead.after = async () => clubXero.failNext({ statusCode: 400, body: {} });
      await undoLink(noteId);
      await connectDemo();
      const { message } = await refusal(undo({ linkId: (await linkOf(noteId)).id }, DEMO.tenantId));
      expect(message).toBe(`Credit note ${NUMBER} is not in ${DEMO.name}, the Xero organisation connected now, so its totals could not be checked. Connect the organisation that holds it, then open the booking and use Sync from Xero now. Nothing was changed.`);
    });

    it("Sync from Xero now repairs a missed recount too", async () => {
      const noteId = await knownFromItsNote();
      liveRead.after = async () => clubXero.failNext({ statusCode: 400, body: {} });
      await undoLink(noteId);
      const { syncBookingFromXeroNow } = await import("@/lib/xero-sync-now");
      await syncBookingFromXeroNow(BOOKING_ID);
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
    });
  });

  describe("money given back between the undo's commit and its recount", () => {
    beforeEach(async () => {
      await db.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 } });
      await db.member.update({ where: { id: OFFICER_ID }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    });
    afterEach(async () => {
      raceSession.current = null;
      await db.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: null } });
      await db.refundRequest.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
      await db.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await db.booking.updateMany({ where: { id: { in: BOOKING_IDS } }, data: { status: "CANCELLED" } });
    });

    /** Alex's $200 booking, not cancelled, $120 of it refunded. */
    const stillBooked = () => db.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAID" } });
    const cancel = async () => (await import("@/lib/booking-cancel")).cancelBooking(BOOKING_ID, MEMBER_ID, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "credit");
    /** The first read after the undo's own of the note (`invoiced`: and of the invoice) fails, so only the undo's transaction has counted the note. */
    const recountFails = (invoiced = true) => {
      const fail = () => clubXero.failNext({ statusCode: 400, body: {} });
      if (invoiced) liveRead.after = async () => fail();
      else liveRead.reshape = (note) => { fail(); return note; };
    };
    const creditedCents = async () => (await db.memberCredit.aggregate({ where: { memberId: MEMBER_ID }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;

    /** `rival` queued on `lock(1)` right behind the undo, so it reads what the undo's commit leaves. */
    const queuedBehindUndo = <T>(target: { taskId: string } | { linkId: string }, rival: () => Promise<T>) => queuedBehind(() => undo(target), rival);
    /** `rival` queued on `lock(1)` right behind `first`: each starts before the other has committed. */
    async function queuedBehind<T>(first: () => Promise<unknown>, rival: () => Promise<T>): Promise<T> {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      let locked = () => {};
      const ready = new Promise<void>((resolve) => { locked = resolve; });
      const holding = rivalDb.$transaction(async (tx) => { await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`; locked(); await held; }, { timeout: 60_000 });
      await Promise.race([ready, holding]);
      const waitingFor = (count: number) => vi.waitFor(async () => {
        const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory' AND l.classid = 0 AND l.objid = 1 AND NOT l.granted`;
        expect(Number(waiting)).toBe(count);
      }, { timeout: 15_000, interval: 50 });
      const settled: Promise<unknown>[] = [];
      try {
        const ahead = first();
        settled.push(ahead);
        ahead.catch(() => undefined);
        await waitingFor(1);
        const after = rival();
        settled.push(after);
        after.catch(() => undefined);
        await waitingFor(2);
        release();
        await ahead;
        return await after;
      } finally {
        release();
        await holding;
        await Promise.allSettled(settled);
      }
    }

    it("MUTATION (total with the link, queued cancel): a cancel queued behind the undo credits only the $80 left", async () => {
      const noteId = await knownFromItsNote();
      await stillBooked();
      const result = await queuedBehindUndo({ linkId: (await linkOf(noteId)).id }, cancel);
      expect(result).toMatchObject({ status: 200, data: { refundAmountCents: PAID - REFUND } });
      expect(await creditedCents()).toBe(PAID - REFUND);
      expect(await books()).toMatchObject({ refunded: PAID });
    });

    it.each([["its own invoice", true], ["no invoice on record", false]] as const)("MUTATION (total with the link, recount failed): with %s, a cancel before anyone finishes the recount credits only what is left", async (_name, invoiced) => {
      const noteId = await knownFromItsNote();
      if (!invoiced) {
        await db.payment.update({ where: { id: PAYMENT_ID }, data: { xeroInvoiceId: null } });
        await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: contactId } });
      }
      await stillBooked();
      recountFails(invoiced);
      expect(await undoLink(noteId)).toMatchObject({ recounted: false });
      expect(await books()).toMatchObject({ refunded: REFUND, status: "PARTIALLY_REFUNDED", liveNotes: [noteId] });
      expect(await cancel()).toMatchObject({ status: 200, data: { refundAmountCents: PAID - REFUND } });
      expect(await creditedCents()).toBe(PAID - REFUND);
    });

    /** Alex appeals the cancellation, and finance approves `cents` through the admin route. */
    async function approveAppeal(cents: number) {
      const { id } = await db.refundRequest.create({ data: { bookingId: BOOKING_ID, memberId: MEMBER_ID, requestedAmountCents: cents, reason: "We could not travel" } });
      return approveRequest(id, cents);
    }
    const asOfficer = async () => {
      vi.spyOn(await import("@/lib/email"), "sendEmail").mockResolvedValue(undefined as never);
      raceSession.current = { user: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], active: true } };
    };
    async function approveRequest(id: string, cents: number) {
      const { NextRequest } = await import("next/server");
      const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
      await asOfficer();
      const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${id}`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "APPROVED", approvedAmountCents: cents, notifyMember: false }),
      }), { params: Promise.resolve({ id }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    }

    it("MUTATION (total with the link, queued appeal): an appeal for the full $200 approved behind the undo is refused, and one for the $80 left is not", async () => {
      const noteId = await knownFromItsNote();
      const refused = await queuedBehindUndo({ linkId: (await linkOf(noteId)).id }, () => approveAppeal(PAID));
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain("80.00");
      await db.refundRequest.deleteMany({ where: { bookingId: BOOKING_ID } });
      expect((await approveAppeal(PAID - REFUND)).status).toBe(200);
    });

    it("MUTATION (total with the link, recount failed): an appeal approved before the recount is finished is held to the $80 left", async () => {
      const noteId = await knownFromItsNote();
      recountFails();
      await undoLink(noteId);
      expect((await approveAppeal(PAID)).status).toBe(400);
      expect(await books()).toMatchObject({ refunded: REFUND });
    });

    // Closing a "Refund to re-confirm" item decides the payment's total in the undo's own transaction too
    // (`recordRetirementUndoneInTransaction`). The records must hold the note's whole refund first, so the total is never
    // left waiting on a recount for part of the note.
    it("an item for less than its note is refused, so an item never leaves part of the note to the recount", async () => {
      await paid();
      const noteId = await clubNote("alex", REFUND);
      club.allocate(`${P}allocate`, noteId, invoiceId, REFUND);
      // $120 noted, $70 of it on record as a hand-back: the other $50 is known only from the note.
      await handBack(`${P}hand-back`, 70_00);
      await noted(noteId, REFUND, null);
      await webhook(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, detail: 70_00 });
      await retireAgainstDemo(noteId);
      // The nightly job cannot tell which refund it was, so an officer picks the $70 on Stuck States.
      expect(await nightly(noteId)).toMatchObject({ outcome: "unmatched" });
      const line = await db.bookingLedgerLine.findFirstOrThrow({ where: { bookingId: BOOKING_ID, postingKey: `handback:${P}hand-back` }, select: { id: true } });
      const { followUpTaskId: taskId } = await followUp.pickRefundForUnmatchedVoid({ linkId: (await linkOf(noteId)).id, lineId: line.id, actingMemberId: OFFICER_ID });
      await connectClub();
      const before = await books();
      expect((await refusal(undo({ taskId }))).message).toContain("would come to more than was refunded");
      expect(await books()).toEqual(before);
    });

    it("an item for the whole refund: a cancel queued behind the undo credits only the $80 left", async () => {
      const noteId = await alexsRefund();
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      await stillBooked();
      expect(await queuedBehindUndo({ taskId }, cancel)).toMatchObject({ status: 200, data: { refundAmountCents: PAID - REFUND } });
      expect(await creditedCents()).toBe(PAID - REFUND);
    });

    /**
     * A cancellation that gives back half. $400 paid, $120 of it refunded and known only from CN-0123: half of the $280 left
     * is $140, so $260 goes back in all. Cancelled while the note was retired, the app hands back half of $400, and those
     * $200 fit beside the $120: only when the item was put on the list says it may be too much.
     */
    describe("a cancellation that gives back half (`INV-PAY-189`)", () => {
      const [PAID_400, HALF_OF_PAID, HALF_OF_LEFT] = [400_00, 200_00, 140_00];
      /** The two kinds of bank payment a cancellation hands back by hand. */
      const PAYMENTS = {
        "paid by the group's organiser": () => db.booking.update({ where: { id: BOOKING_ID }, data: { organiserSettled: true, parentBookingId: OTHER_BOOKING_ID } }),
        "marked paid by hand": () => db.payment.update({ where: { id: PAYMENT_ID }, data: { manuallyMarkedPaidAt: new Date("2026-06-01T00:00:00.000Z") } }),
      } as const;
      type PaymentKind = keyof typeof PAYMENTS;
      const [BY_ORGANISER, BY_HAND] = Object.keys(PAYMENTS) as [PaymentKind, PaymentKind];

      beforeEach(async () => {
        await db.cancellationPolicy.updateMany({ where: { lodgeId: LODGE_ID }, data: { refundPercentage: 50 } });
        await db.booking.update({ where: { id: BOOKING_ID }, data: { totalPriceCents: PAID_400, finalPriceCents: PAID_400 } });
      });
      afterEach(async () => {
        vi.restoreAllMocks();
        await db.booking.update({ where: { id: BOOKING_ID }, data: { totalPriceCents: PAID, finalPriceCents: PAID, organiserSettled: false, parentBookingId: null } });
        await db.member.update({ where: { id: MEMBER_ID }, data: { canLogin: false } });
      });

      /** The $400 payment with its note retired, or counted again first; then the booking cancelled. */
      async function cancelled(kind: PaymentKind, { counted = false } = {}) {
        const noteId = await knownFromItsNote({ paidCents: PAID_400 });
        if (counted) await undoLink(noteId);
        await stillBooked();
        await PAYMENTS[kind]();
        expect(await cancel()).toMatchObject({ status: 200 });
        return noteId;
      }
      const own = () => db.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID, occurrenceKey: null }, select: { id: true, status: true, amountCents: true } });
      const sentByHand = async () => (await db.manualRefundTask.aggregate({ where: { bookingId: BOOKING_ID, status: "COMPLETED" }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
      /** The member asks for the amount on the booking's page, as the message says, and finance approves it. */
      async function requestAndApprove(cents: number) {
        const { NextRequest } = await import("next/server");
        const { POST } = await import("@/app/api/bookings/[id]/refund-request/route");
        await db.member.update({ where: { id: MEMBER_ID }, data: { canLogin: true } });
        vi.spyOn(await import("@/lib/email"), "sendEmail").mockResolvedValue(undefined as never);
        raceSession.current = { user: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, role: "USER", accessRoles: [{ role: "USER" }], active: true } };
        const made = await POST(new NextRequest(`http://localhost/api/bookings/${BOOKING_ID}/refund-request`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "Half of what was left", requestedAmountCents: cents }),
        }), { params: Promise.resolve({ id: BOOKING_ID }) });
        expect(made.status).toBe(201);
        return approveRequest(((await made.json()) as { id: string }).id, cents);
      }
      const PUT_BACK_ADVICE = "Then have the treasurer work out what is owed now that the note's refund counts. Put back on the queue, the item returns at its old amount, or at what the payment still holds if that is less, so put it back only if that is the amount owed.";

      it.each([BY_ORGANISER, BY_HAND])("the control, %s: with the note counted all along the cancellation hands back 140 dollars, and 260 dollars goes back in all", async (kind) => {
        await cancelled(kind, { counted: true });
        const item = await own();
        expect(item).toMatchObject({ status: "OPEN", amountCents: HALF_OF_LEFT });
        await markPaid(item.id);
        expect(REFUND + (await sentByHand())).toBe(260_00);
      });

      it.each([BY_ORGANISER, BY_HAND])("MUTATION (gives back half), %s: the 200 dollars stops the undo, and comes back at 200 dollars, so a smaller amount goes the way the message gives", async (kind) => {
        const noteId = await cancelled(kind);
        const item = await own();
        expect(item).toMatchObject({ status: "OPEN", amountCents: HALF_OF_PAID });
        const { message } = await refusal(undoLink(noteId));
        expect(message).toContain(`cannot be counted again yet: a hand-back of $200.00 for cancelled booking ${formatBookingReference(BOOKING_ID)} was put on the refund list after the note was retired`);
        expect(message).toContain(PUT_BACK_ADVICE);

        await clubKeepsIt(item.id, "raised-in-error");
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
        // What it says of a put-back: the payment holds $280, so nothing is taken off, and $320 would go back in all.
        await reopen(item.id);
        expect(await own()).toMatchObject({ status: "OPEN", amountCents: HALF_OF_PAID });
        await clubKeepsIt(item.id, "raised-in-error");

        const approved = await requestAndApprove(HALF_OF_LEFT);
        if (kind === BY_HAND) {
          // The stated limit: the app has no way to pay a smaller amount here, so the treasurer settles it.
          expect(message).toContain("If less is owed, leave it dismissed and have the treasurer settle it, because a refund appeal cannot be approved on a payment marked paid by hand.");
          expect(approved.status).toBe(409);
          expect(await sentByHand()).toBe(0);
          return;
        }
        expect(message).toContain("If less is owed, leave it dismissed and have the member, or a Full Admin for them, use Request Refund Appeal on the booking for the amount owed, then approve it.");
        expect(approved.status).toBe(200);
        const request = await db.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID, status: "OPEN" }, select: { id: true, occurrenceKey: true, amountCents: true } });
        expect(request).toMatchObject({ occurrenceKey: expect.stringMatching(/^refund-request-hand-back:/), amountCents: HALF_OF_LEFT });
        await markPaid(request.id);
        expect(await sentByHand()).toBe(HALF_OF_LEFT);
        expect(REFUND + (await sentByHand())).toBe(260_00);
        // One note for each refund, each counted once.
        await xeroMakesTheWaitingNote();
        expect(inXero(club).map((note) => note.cents).sort()).toEqual([REFUND, HALF_OF_LEFT].sort());
        expect(await books()).toMatchObject({ detail: HALF_OF_LEFT, liveNotes: expect.arrayContaining([noteId]) });
        expect(await taskStatus(item.id)).toBe("DISMISSED");
      });

      it("MUTATION (put back in a second retirement): the 200 dollars stops the undo again, though it was raised before, and the way out ends", async () => {
        const noteId = await cancelled(BY_HAND);
        const { id } = await own();
        await db.manualRefundTask.update({ where: { id }, data: { createdAt: new Date("2026-06-15T00:00:00.000Z") } });
        await clubKeepsIt(id, "raised-in-error");
        await undoLink(noteId);
        await retireAgainstDemo(noteId);
        await connectClub();
        await reopen(id);
        expect(await own()).toMatchObject({ status: "OPEN", amountCents: HALF_OF_PAID });

        const before = await books();
        expect((await refusal(undoLink(noteId))).message).toContain("a hand-back of $200.00 for cancelled booking");
        expect(await books()).toEqual(before);

        // Dismissed, undone, then put back while the note counts: nothing is left to undo, and a later retirement does not
        // ask about it again. The frozen clock gives every step one time, so the put-back is dated before that retirement.
        await clubKeepsIt(id, "raised-in-error");
        await undoLink(noteId);
        await reopen(id);
        await db.auditLog.updateMany({ where: { entityId: id, action: (await import("@/lib/manual-refund-task-reopen-audit")).MANUAL_REFUND_TASK_REOPEN_ACTION }, data: { createdAt: new Date("2026-06-25T00:00:00.000Z") } });
        await retireAgainstDemo(noteId);
        await connectClub();
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
        await markPaid(id);
        expect(await own()).toMatchObject({ status: "COMPLETED", amountCents: HALF_OF_PAID });
      });
    });

    /**
     * Alex's booking still on, two guests for two nights at $100: $400 paid. Cutting a night, or taking a guest off, is worth $200.
     * The edit is the real one (`modifyBookingBatch`) and sizes its own refund; what it sends to Xero is drained before the next step.
     */
    describe("a booking edit's hand-back beside the note (`INV-PAY-189`)", () => {
      const [STAY, CUT] = [{ checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z") }, { checkIn: "2026-08-01", checkOut: "2026-08-02" }];
      const [NIGHT, PAID_400, REFUND_360] = [100_00, 400_00, 360_00];
      const GUESTS = [`${P}guest-1`, `${P}guest-2`];
      const EDITS = [["a night cut", CUT], ["a guest taken off", { removeGuestIds: [GUESTS[1]] }]] as const;
      const sentToXero: Promise<unknown>[] = [];
      let restoreQueue = () => {};

      async function clearEdits() {
        await Promise.allSettled(sentToXero.splice(0));
        const own = { bookingId: BOOKING_ID };
        const changes = (await db.bookingModification.findMany({ where: own, select: { id: true } })).map((row) => row.id);
        await db.xeroSyncOperation.deleteMany({ where: { localId: { in: [BOOKING_ID, ...changes] } } });
        await db.xeroObjectLink.deleteMany({ where: { localId: { in: [BOOKING_ID, ...changes] } } });
        await db.emailLog.deleteMany({ where: own });
        await db.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING_ID }, { entityId: { in: [BOOKING_ID, PAYMENT_ID] } }, { subjectMemberId: MEMBER_ID }] } });
        await clearRun();
        await db.bookingModification.deleteMany({ where: own });
        await db.hostingCoverageReevaluation.deleteMany({ where: { memberId: MEMBER_ID } });
        await db.hostingCoverageIncident.deleteMany({ where: own });
        await db.bedAllocation.deleteMany({ where: own });
        await db.bookingGuestNight.deleteMany({ where: { bookingGuest: own } });
        await db.bookingGuest.deleteMany({ where: own });
        await db.membershipTypeSeasonRate.deleteMany({ where: { seasonId: `${P}season` } });
        await db.season.deleteMany({ where: { id: `${P}season` } });
        await db.lodgeSettings.deleteMany({ where: { id: LODGE_ID } });
        await db.booking.update({ where: { id: BOOKING_ID }, data: { ...STAY, totalPriceCents: PAID, finalPriceCents: PAID } });
      }

      beforeEach(async () => {
        const settlement = await import("@/lib/xero-booking-edit-settlement");
        const queue = settlement.queueXeroBookingEditSettlement;
        const spy = vi.spyOn(settlement, "queueXeroBookingEditSettlement").mockImplementation((input) => {
          const sent = queue(input);
          sentToXero.push(sent);
          return sent;
        });
        restoreQueue = () => spy.mockRestore();
        await clearEdits();
        await db.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
        const { id: membershipTypeId } = await db.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
        await db.season.create({ data: {
          id: `${P}season`, name: "Race 5678 winter", type: "WINTER", startDate: new Date("2026-06-01T00:00:00.000Z"), endDate: new Date("2026-08-31T00:00:00.000Z"), active: true, lodgeId: LODGE_ID,
          membershipTypeRates: { create: (["ADULT", null] as const).map((ageTier) => ({ membershipTypeId, ageTier, pricePerNightCents: NIGHT })) },
        } });
        await db.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAID", totalPriceCents: PAID_400, finalPriceCents: PAID_400 } });
        for (const id of GUESTS) {
          await db.bookingGuest.create({ data: {
            id, bookingId: BOOKING_ID, firstName: "Alex", lastName: id, ageTier: "ADULT", isMember: false, stayStart: STAY.checkIn, stayEnd: STAY.checkOut, priceCents: 2 * NIGHT,
            nights: { create: ["2026-08-01", "2026-08-02"].map((day) => ({ stayDate: new Date(`${day}T00:00:00.000Z`), priceCents: NIGHT, priceSource: "SOLD" as const })) },
          } });
        }
      });
      afterEach(async () => { await clearEdits(); restoreQueue(); });

      async function edit(change: object) {
        const { modifyBookingBatch } = await import("@/lib/booking-batch-modification-service");
        const saved = await modifyBookingBatch({
          bookingId: BOOKING_ID, actor: { id: OFFICER_ID, role: "ADMIN" }, input: { ...change, settlementMethod: "card" } as never, ipAddress: "127.0.0.1", todayAtClub: "2026-07-01" as never, format: CLUB_FORMAT_TEST,
        });
        await Promise.allSettled(sentToXero.splice(0));
        return saved;
      }
      const editItem = () => db.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "edit-refund-hand-back:" } }, select: { id: true, status: true, amountCents: true } });
      /** $360 of the $400 refunded, known only from CN-0123, which is retired: the payment shows nothing refunded. */
      const mostOfItRefunded = () => knownFromItsNote({ cents: REFUND_360, paidCents: PAID_400 });

      /** The sentence the refusal opens with, once the app has worked out what the other refunds come to. */
      const pastPaid = (item: string, others: string) =>
        `Credit note ${NUMBER} cannot be counted again while a refund of ${item} from a change to booking ${formatBookingReference(BOOKING_ID)} is open on the refund list. With the note, the payment's other refunds, sent or still to send, come to ${others} of the $400.00 paid, so sending that ${item} too would give back more than was paid.`;

      it.each(EDITS)("MUTATION (edit past what was paid): %s while the note was retired hands back 200 dollars, and the undo is refused while that is open", async (_name, change) => {
        const noteId = await mostOfItRefunded();
        await edit(change);
        const item = await editItem();
        expect(item).toMatchObject({ status: "OPEN", amountCents: 200_00 });
        const before = await books();
        const refused = await refusal(undoLink(noteId));
        expect(refused).toMatchObject({ status: 409 });
        expect(refused.message).toBe(`${pastPaid("$200.00", "$360.00")} Dismiss that item on the refund list (if it asks why, as "Raised in error"), then undo the retirement. The item cannot go back on the queue unless the payment still holds that much, so have the treasurer check whether any of it is still owed. Nothing was changed.`);
        expect(await books()).toEqual(before);
        // The way out it gives, and what it says of the item afterwards.
        await clubKeepsIt(item.id, "raised-in-error");
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND_360, noted: REFUND_360, liveNotes: [noteId] });
        await expect(reopen(item.id)).rejects.toMatchObject({ status: 409 });
        expect(await taskStatus(item.id)).toBe("DISMISSED");
      });

      it.each(EDITS)("the twin that fits: %s with the note counted hands back only the 40 dollars left, and a retirement since is undone with it open, then paid", async (_name, change) => {
        const noteId = await mostOfItRefunded();
        await undoLink(noteId);
        await edit(change);
        const item = await editItem();
        expect(item).toMatchObject({ status: "OPEN", amountCents: 40_00 });
        await retireAgainstDemo(noteId);
        expect(await books()).toMatchObject({ refunded: 0 });
        await connectClub();
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND_360, liveNotes: [noteId] });
        expect(await taskStatus(item.id)).toBe("OPEN");
        await markPaid(item.id);
        expect(await books()).toMatchObject({ detail: 40_00, liveNotes: [noteId] });
      });

      it("MUTATION (edit past what was paid, under the locks): an edit that commits while the undo waits for its lock stops it", async () => {
        const noteId = await mostOfItRefunded();
        const refused = await refusal(queuedBehind(() => edit(CUT), () => undoLink(noteId)));
        expect(refused.message).toContain(pastPaid("$200.00", "$360.00"));
        expect(await books()).toMatchObject({ refunded: 0, liveNotes: [] });
      });

      it("an edit queued behind the undo hands back only the 40 dollars the note leaves", async () => {
        const noteId = await mostOfItRefunded();
        await queuedBehindUndo({ linkId: (await linkOf(noteId)).id }, () => edit(CUT));
        expect(await editItem()).toMatchObject({ status: "OPEN", amountCents: 40_00 });
        expect(await books()).toMatchObject({ refunded: REFUND_360, liveNotes: [noteId] });
      });

      it.each([["and the nightly job has asked about it", true], ["before the nightly job asks about it", false]] as const)("a refund held in the app's own records, %s: the edit hands back only the 40 dollars left, and does not stop the undo", async (_name, asked) => {
        const noteId = await alexsRefund({ cents: REFUND_360, paidCents: PAID_400 });
        await retireAgainstDemo(noteId);
        if (asked) expect(await nightly(noteId)).toMatchObject({ outcome: "undone", amountCents: REFUND_360 });
        await connectClub();
        await edit(CUT);
        const item = await editItem();
        expect(item).toMatchObject({ status: "OPEN", amountCents: 40_00 });
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND_360, detail: REFUND_360, liveNotes: [noteId] });
        await markPaid(item.id);
        expect(await books()).toMatchObject({ refunded: PAID_400, detail: PAID_400 });
      });

      it("a refund held in the app's own records whose item was declined: an edit then takes the room, and the item cannot come back beside it", async () => {
        const noteId = await alexsRefund({ cents: REFUND_360, paidCents: PAID_400 });
        await retireAgainstDemo(noteId);
        const { followUpTaskId } = (await nightly(noteId))!;
        await connectClub();
        await clubKeepsIt(followUpTaskId!);
        await edit(CUT);
        const item = await editItem();
        expect(item).toMatchObject({ status: "OPEN", amountCents: 200_00 });
        expect((await refusal(undoLink(noteId))).message).toContain("Put that item back on the queue on the refund list first");
        await expect(reopen(followUpTaskId!)).rejects.toMatchObject({ status: 409 });
        // The edit's item declined, the refund's comes back, and the undo goes through.
        await clubKeepsIt(item.id, "raised-in-error");
        await reopen(followUpTaskId!);
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND_360, detail: REFUND_360, liveNotes: [noteId] });
      });

      it.each([["raised since the retirement", false], ["put back since the retirement", true]] as const)("MUTATION (which item): a cancellation's hand-back %s is named, not the edit's correct 200 dollars, and 400 dollars goes back in all", async (_name, putBack) => {
        const noteId = await knownFromItsNote({ paidCents: PAID_400 });
        await undoLink(noteId);
        // Worked out with the note's $120 counted: $280 was left, so the edit's $200 is right.
        await edit(CUT);
        const edited = await editItem();
        expect(edited).toMatchObject({ status: "OPEN", amountCents: 200_00 });
        await db.manualRefundTask.update({ where: { id: edited.id }, data: { createdAt: new Date("2026-06-20T00:00:00.000Z") } });
        await db.payment.update({ where: { id: PAYMENT_ID }, data: { manuallyMarkedPaidAt: new Date("2026-06-01T00:00:00.000Z") } });
        await retireAgainstDemo(noteId);
        await connectClub();
        expect((await cancel()).status).toBe(200);
        const own = () => db.manualRefundTask.findFirstOrThrow({ where: { bookingId: BOOKING_ID, occurrenceKey: null }, select: { id: true, status: true, amountCents: true } });
        const cancelled = await own();
        expect(cancelled).toMatchObject({ status: "OPEN", amountCents: 200_00 });
        if (putBack) {
          await db.manualRefundTask.update({ where: { id: cancelled.id }, data: { createdAt: new Date("2026-06-10T00:00:00.000Z") } });
          await clubKeepsIt(cancelled.id, "raised-in-error");
          await reopen(cancelled.id);
        }

        const { message } = await refusal(undoLink(noteId));
        expect(message).toContain(`cannot be counted again while a hand-back of $200.00 for cancelled booking ${formatBookingReference(BOOKING_ID)} is open`);
        expect(message).toContain("come to $320.00 of the $400.00 paid");
        for (const wrong of ["from a change to", "Do not send it"]) expect(message).not.toContain(wrong);

        // The way out it gives: $120 + $200 + $80 = $400.
        await clubKeepsIt(cancelled.id, "raised-in-error");
        await undoLink(noteId);
        await reopen(cancelled.id);
        expect(await own()).toMatchObject({ status: "OPEN", amountCents: 80_00 });
        expect(await editItem()).toMatchObject({ status: "OPEN", amountCents: 200_00 });
        await markPaid(edited.id);
        await markPaid(cancelled.id);
        expect(await books()).toMatchObject({ detail: 280_00, liveNotes: expect.arrayContaining([noteId]) });
        const back = await db.manualRefundTask.aggregate({ where: { bookingId: BOOKING_ID, status: "COMPLETED" }, _sum: { amountCents: true } });
        expect(REFUND + (back._sum.amountCents ?? 0)).toBe(PAID_400);
      });

      it("MUTATION (edit past what was paid, cancelled since): the refusal does not send the officer to a dismissal the refund list refuses", async () => {
        const noteId = await mostOfItRefunded();
        await edit(CUT);
        const { id } = await editItem();
        // The policy gives nothing back, so the edit's is the only refund this booking still has to send.
        await db.cancellationPolicy.updateMany({ where: { lodgeId: LODGE_ID }, data: { refundPercentage: 0 } });
        expect((await cancel()).status).toBe(200);
        const { message } = await refusal(undoLink(noteId));
        expect(message).toContain(`while a refund of $200.00 from a change to booking ${formatBookingReference(BOOKING_ID)} is open`);
        expect(message).toContain("The booking has been cancelled since, so that item cannot be dismissed. Do not send it: take it to the treasurer to correct the cancelled booking first. The note stays retired until then. Nothing was changed.");
        expect(message).not.toContain("Dismiss that item");
        // What it says of the refund list is so.
        await expect(clubKeepsIt(id, "raised-in-error")).rejects.toMatchObject({ status: 409 });
      });
    });
  });

  /**
   * WHICH OPEN HAND-BACK STOPS THE UNDO, one row a kind. $200 paid, $120 of it refunded and known only from CN-0123, so
   * $80 is left; while the note was retired the app read $200 left. `since` and `tooMuch`: an item raised since the
   * retirement for the $80, or for the whole $200. A "Refund to re-confirm" item is the refund itself, not a new one:
   * - the note's OWN never stops the undo, which closes it ("undoing from the open item"). Answered, it does: that is a second note.
   * - ANOTHER note's stops it only where the two may be one refund, or both would pass what was paid ("not proved the
   *   same refund", "more than was paid"). For a different amount it stays open ("another refund's item"), and once
   *   answered the undo still goes through ("another refund's item, answered").
   */
  describe("which open hand-back stops the undo (`INV-PAY-189`)", () => {
    const [LEFT, STOPS, PASSES] = [PAID - REFUND, true, false];
    const KINDS = [
      { kind: "a cancellation's", key: () => null, reason: undefined, since: STOPS, tooMuch: STOPS, why: "worked out from what is left to refund, which left the note's refund out" },
      { kind: "a refund request's", key: () => `refund-request-hand-back:${P}request`, reason: undefined, since: STOPS, tooMuch: STOPS, why: "held to what is left to refund, which left the note's refund out" },
      { kind: "an organisation's first late transfer's", key: () => null, reason: "Return the money by hand (#3369).", since: STOPS, tooMuch: STOPS, why: "with no amount from Xero, worked out from the refunds the payment shows" },
      { kind: "a booking edit's", key: () => `edit-refund-hand-back:${P}change`, reason: undefined, since: PASSES, tooMuch: STOPS, why: "held to what was paid, so right while everything promised still fits" },
      { kind: "a later bank transfer's", key: () => `later-cash-hand-back:${PAYMENT_ID}:${PAID + PAID}`, reason: undefined, since: PASSES, tooMuch: PASSES, why: "worked out from the new cash alone" },
    ] as const;

    it.each(KINDS)("$kind: $why", async ({ key, reason, since, tooMuch }) => {
      for (const [cents, stops] of [[LEFT, since], [PAID, tooMuch]] as const) {
        await clearRun();
        const noteId = await knownFromItsNote();
        await openHandBack(key(), { cents, reason });
        const before = await books();
        if (stops) {
          expect((await refusal(undoLink(noteId))).message).toMatch(cents === LEFT ? /cannot be counted again yet: / : /cannot be counted again while /);
          expect(await books()).toEqual(before);
        } else {
          await undoLink(noteId);
          expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
        }
        expect(await taskStatus(LATER_ID)).toBe("OPEN");
      }
    });

    it.each(KINDS)("the paid twin: $kind for the 80 dollars left, once paid, no longer stops it", async ({ key, reason }) => {
      const noteId = await knownFromItsNote();
      await openHandBack(key(), { cents: LEFT, reason });
      await markPaid(LATER_ID);
      if (await queuedCreates()) await xeroMakesTheWaitingNote();
      await undoLink(noteId);
      // An edit's refund joins the total with the change's own credit note, retirement or none.
      const refunded = key()?.startsWith("edit-refund-hand-back:") ? REFUND : PAID;
      expect(await books()).toMatchObject({ refunded, detail: LEFT, liveNotes: expect.arrayContaining([noteId]) });
    });

    /**
     * A put-back keeps the date the item was first raised, so only what it adds up to can say it leaves the refund out.
     * Each was worked out at the whole $200 and dismissed, and is put back while the note is retired.
     */
    const PUT_BACK = [KINDS[0], KINDS[1], KINDS[2]].flatMap((row) => ([["one retirement", false], ["two", true]] as const).map(([times, twice]) => ({ ...row, times, twice })));
    it.each(PUT_BACK)("MUTATION (put back while retired): $kind, over $times, stops the undo until it is dismissed, and 200 dollars goes back in all", async ({ kind, key, reason, twice }) => {
      const noteId = await knownFromItsNote();
      await openHandBack(key(), { cents: PAID, reason, createdAt: new Date("2026-06-15T00:00:00.000Z") });
      if (twice) expect((await refusal(undoLink(noteId))).message).toContain("cannot be counted again while ");
      await clubKeepsIt(LATER_ID, "raised-in-error");
      if (twice) {
        await undoLink(noteId);
        expect(await books()).toMatchObject({ refunded: REFUND });
        await retireAgainstDemo(noteId);
        await connectClub();
      }
      await reopen(LATER_ID);
      const item = () => db.manualRefundTask.findUniqueOrThrow({ where: { id: LATER_ID }, select: { status: true, amountCents: true } });
      expect(await item()).toEqual({ status: "OPEN", amountCents: PAID });

      const before = await books();
      const { message } = await refusal(undoLink(noteId));
      expect(message).toContain("come to $120.00 of the $200.00 paid, so sending that $200.00 too would give back more than was paid.");
      expect(await books()).toEqual(before);

      // The way out it gives, and what it says of the item afterwards.
      await clubKeepsIt(LATER_ID, "raised-in-error");
      await undoLink(noteId);
      if (kind === "a refund request's") {
        expect(message).toContain("The item cannot go back on the queue unless the payment still holds that much, so have the treasurer check");
        await expect(reopen(LATER_ID)).rejects.toMatchObject({ status: 409 });
        expect(await item()).toMatchObject({ status: "DISMISSED" });
        // What is still owed goes on an item of its own.
        await db.manualRefundTask.update({ where: { id: LATER_ID }, data: { id: `${P}declined`, occurrenceKey: `${key()}-declined` } });
        await openHandBack(key(), { cents: LEFT });
      } else {
        expect(message).toContain("Put back on the queue, the item returns at its old amount, or at what the payment still holds if that is less, so put it back only if that is the amount owed.");
        await reopen(LATER_ID);
      }
      expect(await item()).toEqual({ status: "OPEN", amountCents: LEFT });
      await markPaid(LATER_ID);
      await xeroMakesTheWaitingNote();
      // The payment's total takes in the $80 as Xero reports the note made for it, as it does with no retirement.
      await webhook((await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectNumber: `CN-${LEFT}` }, select: { xeroObjectId: true } })).xeroObjectId);
      // A refund request's note is counted under a role of its own.
      expect(await books()).toMatchObject({ refunded: PAID, detail: LEFT, noted: kind === "a refund request's" ? REFUND : PAID });
      expect(inXero(club).map((note) => note.cents).sort()).toEqual([REFUND, LEFT].sort());
    });

    it("the re-confirm item open: a cancellation's item put back beside it returns for the 80 dollars left, and does not stop the undo", async () => {
      const noteId = await alexsRefund();
      await openHandBack(null, { cents: PAID, createdAt: new Date("2026-06-15T00:00:00.000Z") });
      await clubKeepsIt(LATER_ID, "raised-in-error");
      const followUpId = await retiredFollowedUpAndReconnected(noteId);
      await reopen(LATER_ID);
      expect(await db.manualRefundTask.findUniqueOrThrow({ where: { id: LATER_ID }, select: { status: true, amountCents: true } })).toEqual({ status: "OPEN", amountCents: LEFT });
      await undo({ taskId: followUpId });
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, liveNotes: [noteId] });
      expect(await taskStatus(LATER_ID)).toBe("OPEN");
    });

    const EDIT = `edit-refund-hand-back:${P}change`;
    it.each([
      ["raised since", new Date(), false],
      ["raised before it and put back since", new Date("2026-06-10T00:00:00.000Z"), true],
    ] as const)("MUTATION (which item): a refund request's item %s the retirement is named, not the older edit's, which is right", async (_name, createdAt, putBack) => {
      const noteId = await knownFromItsNote();
      const REQUEST = `refund-request-hand-back:${P}request`;
      await openHandBack(REQUEST, { cents: PAID, createdAt });
      if (putBack) {
        await clubKeepsIt(LATER_ID, "raised-in-error");
        await reopen(LATER_ID);
      }
      await db.manualRefundTask.create({ data: {
        id: `${P}beside-edit`, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: EDIT, amountCents: 60_00, raisedAmountCents: 60_00, status: "OPEN", reason: P,
        createdAt: new Date("2026-06-20T00:00:00.000Z"),
      } });
      await db.booking.update({ where: { id: BOOKING_ID }, data: { status: "PAID" } });
      try {
        const { message } = await refusal(undoLink(noteId));
        expect(message).toContain("cannot be counted again while a refund of $200.00 from a refund request on booking");
        expect(message).not.toContain("from a change to");
        await clubKeepsIt(LATER_ID, "raised-in-error");
        // The edit's $60.00 fits beside the note's $120.00, so it stays to be paid.
        await undoLink(noteId);
        expect(await taskStatus(`${P}beside-edit`)).toBe("OPEN");
        expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
      } finally {
        await db.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
      }
    });

    /** Which refunds the records hold with the note, and the note that comes back. */
    const ON_RECORD = [
      ["the refund still on record", async () => {
        const noteId = await alexsRefund();
        await retireAgainstDemo(noteId);
        return noteId;
      }],
      ["the refund asked about by the nightly job", async () => {
        const noteId = await alexsRefund();
        await retireAgainstDemo(noteId);
        await nightly(noteId);
        return noteId;
      }],
      ["a refund request's note", async () => {
        await paid();
        const noteId = await clubNote("request", REFUND);
        await handBack(`${P}hand-back`, REFUND, { occurrenceKey: `refund-request-hand-back:${P}request` });
        await db.xeroObjectLink.create({ data: { ...linkData(noteId, REFUND, { refundRequestId: `${P}request` }), role: "REFUND_REQUEST_CREDIT_NOTE" } });
        await retireAgainstDemo(noteId, "REFUND_REQUEST_CREDIT_NOTE");
        return noteId;
      }],
    ] as const;
    it.each(ON_RECORD)("MUTATION (edit past what was paid, records hold the refund): with %s, an edit's 80 dollars passes and a cent more does not", async (_name, retired) => {
      const noteId = await retired();
      await connectClub();
      await openHandBack(EDIT, { cents: LEFT + 1 });
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toContain("come to $120.00 of the $200.00 paid, so sending that $80.01 too");
      expect(await books()).toEqual(before);
      await db.manualRefundTask.update({ where: { id: LATER_ID }, data: { amountCents: LEFT } });
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, liveNotes: [noteId] });
      expect(await taskStatus(LATER_ID)).toBe("OPEN");
    });

    it("MUTATION (every promise): every open hand-back counts beside the others, a later transfer's against the cash that came with it", async () => {
      const noteId = await knownFromItsNote();
      await openHandBack(EDIT, { cents: 60_00 });
      const beside = async (occurrenceKey: string | null) => db.manualRefundTask.create({ data: {
        id: `${P}beside-edit`, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey, amountCents: 50_00, raisedAmountCents: 50_00, status: "OPEN", reason: P,
        // Raised before the retirement, so only what is promised is asked about.
        createdAt: new Date("2026-06-15T00:00:00.000Z"),
      } });
      await beside(null);
      // The edit's fits by itself and cannot be dismissed on a cancelled booking, so the other one is named.
      expect((await refusal(undoLink(noteId))).message).toContain("come to $180.00 of the $200.00 paid, so sending that $50.00 too");
      await db.manualRefundTask.delete({ where: { id: `${P}beside-edit` } });
      await beside(`later-cash-hand-back:${PAYMENT_ID}:${PAID + 50_00}`);
      expect((await refusal(undoLink(noteId))).message).toContain("a refund of $60.00 from a change to booking");
      await db.payment.update({ where: { id: PAYMENT_ID }, data: { amountCents: PAID + 50_00 } });
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
    });

    it("MUTATION (card): an edit's hand-back does not stop a card note's undo, since Stripe still shows the refund", async () => {
      const noteId = await cardRefund();
      await retireAgainstDemo(noteId);
      await connectClub();
      await openHandBack(EDIT, { cents: PAID });
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
    });
  });

  /** The real inbound settle: Xero reports a bank transfer on the invoice of a booking already cancelled. */
  describe("a bank transfer that arrives after the cancel, beside the note (`INV-PAY-189`)", () => {
    const ORGANISATION_ID = `${P}organisation`;
    beforeEach(async () => {
      const email = await import("@/lib/email");
      vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(undefined as never);
      vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
      vi.spyOn(email, "sendAdminLateCashAfterCancelAlert").mockResolvedValue("sent");
      await db.organisation.create({ data: { id: ORGANISATION_ID, name: "Race 5678 School", email: `${ORGANISATION_ID}@example.invalid` } });
      await db.booking.update({ where: { id: BOOKING_ID }, data: { memberId: null, organisationId: ORGANISATION_ID } });
    });
    afterEach(async () => {
      await db.booking.update({ where: { id: BOOKING_ID }, data: { memberId: MEMBER_ID, organisationId: null } });
      await clearRun();
      await db.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
    });

    const unpaid = async () => {
      await db.payment.update({ where: { id: PAYMENT_ID }, data: { status: "PENDING" } });
      await db.paymentTransaction.updateMany({ where: { paymentId: PAYMENT_ID }, data: { status: "PENDING" } });
    };
    /** `listed`: each transfer Xero lists, in cents, or `null` for one whose amount it does not give. */
    async function deliver(listed: ReadonlyArray<number | null>) {
      const { syncInternetBankingPaymentsForPaidInvoice } = await import("@/lib/xero-inbound/invoice-paid-effects");
      const read = listed.every((cents) => cents !== null);
      const invoice = {
        invoiceID: invoiceId, invoiceNumber: "INV-5678", status: "PAID", total: PAID / 100, creditNotes: [],
        ...(read ? { amountPaid: listed.reduce<number>((sum, cents) => sum + (cents ?? 0), 0) / 100 } : {}),
        payments: listed.map((cents, index) => ({ paymentID: `${P}transfer-${index}`, amount: cents === null ? "unreadable" : cents / 100, status: "AUTHORISED" })),
      };
      await syncInternetBankingPaymentsForPaidInvoice(invoice as never, [PAYMENT_ID], CLUB_FORMAT_TEST);
    }
    const items = () => db.manualRefundTask.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: { createdAt: "asc" }, select: { id: true, status: true, amountCents: true, occurrenceKey: true } });

    it("MUTATION (organisation's first transfer): one raised while the note was retired is sized without its refund, and stops the undo", async () => {
      const noteId = await knownFromItsNote();
      await unpaid();
      await deliver([null]);
      const [item] = await items();
      expect(item).toMatchObject({ status: "OPEN", amountCents: PAID, occurrenceKey: null });
      const before = await books();
      expect((await refusal(undoLink(noteId))).message).toContain("cannot be counted again while a hand-back of $200.00 for cancelled booking");
      expect(await books()).toEqual(before);
      // The way out it gives.
      await clubKeepsIt(item.id, "raised-in-error");
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
      // Put back, it is held to the $80 the note leaves.
      await reopen(item.id);
      expect(await items()).toMatchObject([{ status: "OPEN", amountCents: PAID - REFUND }]);
      // Xero reporting the same transfer again raises nothing more.
      await deliver([null]);
      expect(await items()).toHaveLength(1);
    });

    it("the twin that fits: one raised with the note counted is for the $80 left, and a retirement since is undone with it open, then paid", async () => {
      const noteId = await knownFromItsNote();
      await undoLink(noteId);
      await unpaid();
      await deliver([null]);
      const [item] = await items();
      expect(item).toMatchObject({ status: "OPEN", amountCents: PAID - REFUND, occurrenceKey: null });
      await retireAgainstDemo(noteId);
      await connectClub();
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [noteId] });
      expect(await taskStatus(item.id)).toBe("OPEN");
      await markPaid(item.id);
      expect(await books()).toMatchObject({ refunded: PAID, status: "REFUNDED", liveNotes: [noteId] });
    });

    it("MUTATION (later transfer): a second transfer's own item, raised while the note was retired, stays open through the undo and is paid in full", async () => {
      const noteId = await knownFromItsNote();
      await undoLink(noteId);
      await unpaid();
      await deliver([PAID]);
      const [first] = await items();
      // The app sizes it for the $80 the note leaves (ALP-1245).
      expect(first).toMatchObject({ status: "OPEN", amountCents: PAID - REFUND });
      // Raised before the retirement (the frozen clock gives both one time), so only the sum is asked.
      await db.manualRefundTask.update({ where: { id: first.id }, data: { createdAt: new Date("2026-06-15T00:00:00.000Z") } });
      await retireAgainstDemo(noteId);
      await connectClub();
      await deliver([PAID, 50_00]);
      const later = (await items())[1];
      expect(later).toMatchObject({ status: "OPEN", amountCents: 50_00 });
      // The first transfer's settle wrote the $120 to the receipt beside its $80 item, so a retirement leaves it there.
      expect(await books()).toMatchObject({ refunded: REFUND, detail: REFUND, noted: 0 });
      // The second transfer raised what was paid to $250.00, so $120.00 + $80.00 + $50.00 fits to the cent.
      await undoLink(noteId);
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
      expect(await taskStatus(later.id)).toBe("OPEN");
      await markPaid(later.id);
      expect(await items()).toMatchObject([{ status: "OPEN" }, { status: "COMPLETED", amountCents: 50_00 }]);
    });

    /** ALP-1245 (`INV-PAY-192`): the $80 item from a first transfer nobody could read, and the note retired since. */
    async function firstTransferThenRetired(): Promise<string> {
      const noteId = await knownFromItsNote();
      await undoLink(noteId);
      await unpaid();
      await deliver([null]);
      const [first] = await items();
      expect(first).toMatchObject({ status: "OPEN", amountCents: PAID - REFUND });
      await db.manualRefundTask.update({ where: { id: first.id }, data: { createdAt: new Date("2026-06-15T00:00:00.000Z") } });
      await retireAgainstDemo(noteId);
      await connectClub();
      return noteId;
    }
    /** What the officers are told beside a refund only its note records: why, and how much. */
    const told = async () => (await db.bookingEvent.findMany({ where: { bookingId: BOOKING_ID, snapshot: { path: ["kind"], equals: "ib_late_cash_unproved" } }, select: { amountCents: true, snapshot: true } }))
      .map((row) => ({ cents: row.amountCents, why: (row.snapshot as { noteRefund?: { reason: string } }).noteRefund?.reason }));
    const amounts = async () => (await items()).map((item) => item.amountCents ?? 0).sort((a, b) => a - b);

    it("MUTATION (retired, later transfer, undone): the second transfer owes its own $50, officers hear once of the $120 in doubt, and the undo leaves both as they are", async () => {
      const noteId = await firstTransferThenRetired();
      await deliver([PAID, 50_00]);
      await deliver([PAID, 50_00]);
      expect(await amounts()).toEqual([50_00, PAID - REFUND]);
      expect(await told()).toEqual([{ cents: REFUND, why: "retired" }]);
      await undoLink(noteId);
      await deliver([PAID, 50_00]);
      expect(await amounts()).toEqual([50_00, PAID - REFUND]);
      expect(await told()).toHaveLength(1);
      // $120.00 + $80.00 + $50.00 on $250.00 received.
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
    });

    /** `first` stopped at the Payment row with `lock(1)` taken, `second` queued behind it, then both let go. */
    async function queued(first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<void> {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const blocked = (count: number) => vi.waitFor(async () => {
        const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        expect(Number(waiting)).toBeGreaterThanOrEqual(count);
      }, { timeout: 15_000, interval: 50 });
      let locked = () => {};
      const ready = new Promise<void>((resolve) => { locked = resolve; });
      const holding = rivalDb.$transaction(async (tx) => { await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${PAYMENT_ID} FOR UPDATE`; locked(); await held; }, { timeout: 60_000 });
      await Promise.race([ready, holding]);
      const runs: Array<Promise<unknown>> = [];
      try {
        for (const [index, run] of [first, second].entries()) {
          const started = run();
          started.catch(() => undefined);
          runs.push(started);
          await blocked(index + 1);
        }
      } finally {
        release();
        await holding;
      }
      await Promise.all(runs);
    }

    it.each(["the transfer first", "the undo first"] as const)("MUTATION (undo queued beside a later transfer, %s): one item for 50 dollars, and 250 in all", async (order) => {
      const noteId = await firstTransferThenRetired();
      const [transfer, undone] = [() => deliver([PAID, 50_00]), () => undoLink(noteId)];
      if (order === "the transfer first") await queued(transfer, undone);
      else await queued(undone, transfer);
      expect(await told()).toEqual(order === "the transfer first" ? [{ cents: REFUND, why: "retired" }] : []);
      await deliver([PAID, 50_00]);
      expect(await amounts()).toEqual([50_00, PAID - REFUND]);
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [noteId] });
    });
  });

  describe("what an undo leaves on record, and what a stopped one can pick up", () => {
    const undoneRows = () => db.auditLog.findMany({ where: { action: "xero.refund_note.retirement_undone", targetId: BOOKING_ID } });

    it("MUTATION (audit): with no item to close, the officer, reason, organisation and note are recorded with the links", async () => {
      const noteId = await alexsRefund();
      await retireAgainstDemo(noteId);
      const { retiredNotFoundInXero: retired } = (await linkOf(noteId)).metadata as { retiredNotFoundInXero: { retiredAt: string } };
      await connectClub();
      await undoLink(noteId);
      // The route writes its own row, with the final figures, only after this.
      const rows = await undoneRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        memberId: OFFICER_ID, entityType: "Booking", entityId: BOOKING_ID, category: "xero",
        metadata: { reason: REASON, organisationName: CLUB.name, tenantId: CLUB.tenantId, creditNoteId: noteId, number: NUMBER, amountCents: REFUND, retirements: [expect.objectContaining({ actorId: OFFICER_ID, tenantId: DEMO.tenantId, retiredAt: retired.retiredAt })] },
      });
    });

    it.each([["the item already closed", true], ["the restored payment's link", false]] as const)("MUTATION (two payments, stopped): a second press on %s goes on to the payment still retired", async (_name, byTask) => {
      const noteId = await onTwoPayments();
      const before = [await books(), await books(OTHER_PAYMENT_ID, OTHER_BOOKING_ID)];
      await retireAgainstDemo(noteId);
      const items = [];
      for (const localId of PAYMENT_IDS) items.push((await followUp.followUpVoidedBankRefundNote((await linkOf(noteId, { localId })).id))!.followUpTaskId!);
      await connectClub();
      let closing = 0;
      beforeClosing.hook = async () => { if ((closing += 1) > 1) throw new Error("stopped part way"); };
      const stopped = await refusal(undo({ taskId: items[0] }));
      beforeClosing.hook = null;
      const [doneId] = stopped.audit.closedTaskIds as string[];
      const done = await db.manualRefundTask.findUniqueOrThrow({ where: { id: doneId }, select: { paymentId: true } });
      const target = byTask ? { taskId: doneId } : { linkId: (await linkOf(noteId, { localId: done.paymentId! })).id };
      const stillRetired = PAYMENT_IDS.find((id) => id !== done.paymentId);
      expect(await undo(target)).toMatchObject({ paymentId: stillRetired, closedTaskIds: items.filter((id) => id !== doneId) });
      expect([{ ...(await books()), followUps: [] }, { ...(await books(OTHER_PAYMENT_ID, OTHER_BOOKING_ID)), followUps: [] }]).toEqual(before);
    });
  });

  describe("one note on two payments", () => {
    const otherLink = (noteId: string) => linkOf(noteId, { localId: OTHER_PAYMENT_ID });
    async function undoneWithRecountOwed() {
      const noteId = await onTwoPayments();
      await retireAgainstDemo(noteId);
      await connectClub();
      liveRead.after = async () => clubXero.failNext({ statusCode: 400, body: {} });
      expect(await undoLink(noteId)).toMatchObject({ recounted: false });
      return noteId;
    }
    const owed = async (noteId: string) => Promise.all([linkOf(noteId), otherLink(noteId)].map(async (row) => ((await row).metadata as { retirementUndone: { recountOwed: boolean } }).retirementUndone.recountOwed));

    it("MUTATION (audit by booking): each booking's own history shows the undo, with that booking's record", async () => {
      const noteId = await onTwoPayments();
      await retireAgainstDemo(noteId);
      await connectClub();
      await undoLink(noteId);
      for (const [bookingId, link] of [[BOOKING_ID, await linkOf(noteId)], [OTHER_BOOKING_ID, await otherLink(noteId)]] as const) {
        const rows = await db.auditLog.findMany({ where: { action: "xero.refund_note.retirement_undone", targetId: bookingId } });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ memberId: OFFICER_ID, entityId: bookingId, metadata: { reason: REASON, retirements: [expect.objectContaining({ linkId: link.id })] } });
        expect((rows[0].metadata as { retirements: unknown[] }).retirements).toHaveLength(1);
      }
    });

    it("MUTATION (recount owed elsewhere): a press on the payment that owes nothing finishes the other's recount", async () => {
      const noteId = await undoneWithRecountOwed();
      const { id, metadata } = await linkOf(noteId);
      const settled = metadata as { retirementUndone: Record<string, unknown> };
      await db.xeroObjectLink.update({ where: { id }, data: { metadata: { ...settled, retirementUndone: { ...settled.retirementUndone, recountOwed: false } } as object } });
      expect(await undo({ linkId: id })).toMatchObject({ recounted: true, recountOnly: true, closedTaskIds: [] });
      expect(await owed(noteId)).toEqual([false, false]);
    });

    it("MUTATION (one link at a time): clearing the owed recount never holds one link while it waits for another", async () => {
      const noteId = await undoneWithRecountOwed();
      const { clearRecountOwed, storedRefundNoteLinks } = await import("@/lib/xero-refund-note-retirement-claim");
      const links = await storedRefundNoteLinks(noteId, db);
      // The rival holds the link one statement over both would reach second, so that statement would hold the first.
      const [{ id: held }, { id: then }] = await db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "XeroObjectLink" WHERE "xeroObjectId" = ${noteId} ORDER BY ctid DESC`;
      let clearing: Promise<void> | undefined;
      await rivalDb.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" = ${held} FOR UPDATE`;
        clearing = clearRecountOwed(db, links);
        clearing.catch(() => undefined);
        await vi.waitFor(async () => {
          const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          expect(Number(waiting)).toBeGreaterThan(0);
        }, { timeout: 15_000, interval: 50 });
        // An undo's claims take the links one after another, in their own order.
        await tx.$executeRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" = ${then} FOR UPDATE`;
      }, { timeout: 60_000 });
      await clearing;
      expect(await owed(noteId)).toEqual([false, false]);
    });
  });

  describe("a note retired, then really voided", () => {
    it("MUTATION (one rule): a card note's refund can be answered with a new credit note again", async () => {
      await paid({ source: "STRIPE" });
      const noteId = await clubNote("card", REFUND);
      await db.paymentRefund.create({ data: { paymentId: PAYMENT_ID, paymentTransactionId: `${PAYMENT_ID}-txn`, stripeRefundId: `${P}refund`, stripePaymentIntentId: `${PAYMENT_ID}-intent`, amountCents: REFUND, currency: "nzd", status: "succeeded", stripeCreatedAt: new Date("2026-06-01T00:00:00.000Z") } });
      await db.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: REFUND, status: "PARTIALLY_REFUNDED" } });
      await db.paymentTransaction.updateMany({ where: { paymentId: PAYMENT_ID }, data: { refundedAmountCents: REFUND, status: "PARTIALLY_REFUNDED" } });
      await noted(noteId, REFUND, null);
      await retireAgainstDemo(noteId);
      const { listCardRefundVoidsToAnswer } = await import("@/lib/card-refund-void-scan");
      const row = async () => (await listCardRefundVoidsToAnswer()).find((one) => one.paymentId === PAYMENT_ID);
      expect(await row()).toMatchObject({ retiredNotFoundInXero: true });
      await connectClub();
      await voidedByWebhook(noteId);
      expect((await refusal(undoLink(noteId))).message).toContain("has since been voided in Xero");
      expect(await row()).toMatchObject({ retiredNotFoundInXero: false, heldCents: REFUND });
      const { answerVoidedCardRefundNote } = await import("@/lib/card-refund-void-answer");
      await answerVoidedCardRefundNote({ linkId: (await linkOf(noteId)).id, expectedHeldCents: REFUND, actingMemberId: OFFICER_ID, answer: "fresh-note" });
      expect(await xeroMakesTheWaitingNote()).toBe(REFUND);
    });
  });

  describe("races, in both orders", () => {
    let noteId: string;
    beforeEach(async () => { noteId = await alexsRefund(); });

    it("MUTATION (follow-up first): the nightly follow-up lands between the undo's read and its locks, and its item is closed", async () => {
      await retireAgainstDemo(noteId);
      await connectClub();
      liveRead.after = async () => expect(await nightly(noteId)).toMatchObject({ outcome: "undone" });
      expect((await undoLink(noteId)).closedTaskIds).toHaveLength(1);
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it("undo beside the nightly follow-up, at once: whichever wins, $120 counts once and nothing is left open", async () => {
      await retireAgainstDemo(noteId);
      await connectClub();
      await Promise.all([undoLink(noteId), nightly(noteId)]);
      const tasks = await db.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID, occurrenceKey: { startsWith: "bank-refund-void:" } }, select: { status: true } });
      await expectOneRefund(noteId, tasks.map(() => "COMPLETED"));
    });

    it("MUTATION (answer first): a fresh note asked for beside the undo wins, and the undo refuses", async () => {
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      liveRead.after = () => completeItem(taskId, { answer: "fresh-note" });
      expect((await refusal(undo({ taskId }))).message).toContain("was replaced after it was retired");
      expect(await books()).toMatchObject({ refunded: REFUND, liveNotes: [], followUps: ["COMPLETED"] });
      expect(await queuedCreates()).toBe(1);
    });

    it("undo first: the answer is told the item is closed and queues nothing", async () => {
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      await undo({ taskId });
      await expect(completeItem(taskId, { answer: "fresh-note" })).rejects.toMatchObject({ status: 409, message: "This refund task has already been closed." });
      await expect(clubKeepsIt(taskId)).rejects.toMatchObject({ status: 409 });
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it("MUTATION (club keeps it, first): the dismissal wins and the undo refuses", async () => {
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      liveRead.after = () => clubKeepsIt(taskId);
      expect((await refusal(undo({ taskId }))).message).toContain("An officer answered that the club keeps the refund");
      await expectStillAsking(["DISMISSED"]);
    });

    it.each([["an open item", true], ["no item", false]] as const)("two undos at once, with %s: one restores, the other is refused, and the refund counts once", async (_name, followedUp) => {
      if (followedUp) await retiredFollowedUpAndReconnected(noteId);
      else { await retireAgainstDemo(noteId); await connectClub(); }
      const settled = await Promise.allSettled([undoLink(noteId), undoLink(noteId)]);
      expect(settled.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
      await expectOneRefund(noteId, followedUp ? ["COMPLETED"] : []);
    });

    it("MUTATION (second undo first): the later undo, past its read, finds nothing retired", async () => {
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      liveRead.after = () => undo({ taskId });
      expect((await refusal(undo({ taskId }))).message).toContain("its retirement was already undone");
      await expectOneRefund(noteId, ["COMPLETED"]);
    });

    it.each([["an open item", true], ["no item", false]] as const)("MUTATION (void first): Xero's void lands before the undo's locks, with %s: the undo refuses", async (_name, followedUp) => {
      if (followedUp) await retiredFollowedUpAndReconnected(noteId);
      else { await retireAgainstDemo(noteId); await connectClub(); }
      const before = await books();
      liveRead.after = () => voidedByWebhook(noteId);
      expect((await refusal(undoLink(noteId))).message).toBe(`Credit note ${NUMBER} has since been voided in Xero, so its retirement cannot be undone. Nothing was changed.`);
      expect(await books()).toEqual(before);
      expect((await linkOf(noteId)).active).toBe(false);
    });

    it("with an open item, a void still open on the Payment row holds the item's completion until it commits, then wins", async () => {
      await retiredFollowedUpAndReconnected(noteId);
      const { lockPaymentForRefundedTotal } = await import("@/lib/payment-transactions");
      const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
      const { xeroCreditNoteSnapshotMetadata } = await import("@/lib/xero-refund-note-status");
      let commit = () => {};
      const held = new Promise<void>((resolve) => { commit = resolve; });
      let locked = () => {};
      const ready = new Promise<void>((resolve) => { locked = resolve; });
      const voiding = rivalDb.$transaction(async (tx) => {
        await lockPaymentForRefundedTotal(tx, PAYMENT_ID);
        await upsertXeroObjectLink({ localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: NUMBER, role: "REFUND_CREDIT_NOTE", active: false, metadata: { ...xeroCreditNoteSnapshotMetadata({ status: "VOIDED", total: 120, updatedDateUTC: null }) }, mergeMetadata: true }, { store: tx });
        locked();
        await held;
      }, { timeout: 60_000 });
      await ready;
      const undone = refusal(undoLink(noteId));
      await vi.waitFor(async () => {
        const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        expect(Number(waiting)).toBeGreaterThan(0);
      }, { timeout: 30_000, interval: 50 });
      await expectStillAsking();
      commit();
      await voiding;
      expect((await undone).message).toContain("has since been voided in Xero");
      await expectStillAsking();
    });

    /** A rival that holds its locks with its writes unseen until the undo waits behind it, then commits. */
    async function undoBehind(noteId: string, rival: (tx: Prisma.TransactionClient) => Promise<unknown>) {
      let commit = () => {};
      const held = new Promise<void>((resolve) => { commit = resolve; });
      let locked = () => {};
      const ready = new Promise<void>((resolve) => { locked = resolve; });
      const holding = rivalDb.$transaction(async (tx) => { await rival(tx); locked(); await held; }, { timeout: 60_000 });
      await Promise.race([ready, holding]);
      const undone = refusal(undoLink(noteId));
      undone.catch(() => undefined);
      try {
        await vi.waitFor(async () => {
          const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          expect(Number(waiting)).toBeGreaterThan(0);
        }, { timeout: 15_000, interval: 50 });
      } finally {
        commit();
        await holding;
      }
      return undone;
    }

    it.each([
      ["lock(1)", (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`],
      ["the Payment row", async (tx: Prisma.TransactionClient) => (await import("@/lib/payment-transactions")).lockPaymentForRefundedTotal(tx, PAYMENT_ID)],
    ] as const)("MUTATION (restore's %s, and the replacement check under it): a note recorded by a writer holding only that lock replaces this one", async (_name, lock) => {
      await retireAgainstDemo(noteId);
      await connectClub();
      const replacement = `${P}replacement`;
      const refused = await undoBehind(noteId, async (tx) => {
        await lock(tx);
        await tx.xeroObjectLink.create({ data: { ...linkData(replacement, REFUND, { perDelta: true }), xeroObjectNumber: "CN-0124", createdAt: new Date() } });
      });
      expect(refused.message).toContain("was replaced after it was retired");
      expect(await books()).toMatchObject({ refunded: REFUND, noted: REFUND, liveNotes: [replacement] });
      expect(await linkOf(noteId)).toMatchObject({ active: false, metadata: { status: "DELETED" } });
    });

    it("MUTATION (claim): a refund request's note voided by a writer holding only its link row stays voided", async () => {
      await db.xeroSyncOperation.deleteMany({ where: { localId: PAYMENT_ID } });
      await db.payment.update({ where: { id: PAYMENT_ID }, data: { xeroRefundCreditNoteId: null } });
      const role = "REFUND_REQUEST_CREDIT_NOTE";
      await db.xeroObjectLink.update({ where: { id: (await linkOf(noteId)).id }, data: { role, metadata: { ...linkData(noteId, REFUND, { refundRequestId: `${P}request` }).metadata } } });
      await retireAgainstDemo(noteId, role);
      await connectClub();
      const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
      const { xeroCreditNoteSnapshotMetadata } = await import("@/lib/xero-refund-note-status");
      const refused = await undoBehind(noteId, (tx) => upsertXeroObjectLink({
        localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: NUMBER, role, active: false,
        metadata: { ...xeroCreditNoteSnapshotMetadata({ status: "VOIDED", total: 120, updatedDateUTC: null }) }, mergeMetadata: true,
      }, { store: tx }));
      expect(refused.message).toBe(`Credit note ${NUMBER} changed while its retirement was being undone, so nothing was changed. Refresh the page and try again.`);
      expect(await linkOf(noteId)).toMatchObject({ active: false, metadata: { status: "VOIDED", retiredNotFoundInXero: { actorId: OFFICER_ID } } });
      // The next press names the void.
      expect((await refusal(undoLink(noteId))).message).toContain("has since been voided in Xero");
    });

    it("MUTATION (void before the recount): Xero voids the note after the check, and the officer is told it does not count", async () => {
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      liveRead.after = async () => club.voidCreditNote(noteId);
      const result = await undo({ taskId });
      expect(result.message).toContain(`Credit note ${NUMBER} was voided in Xero while its retirement was being undone, so it does not count.`);
      expect(await books()).toMatchObject({ liveNotes: [], noted: 0 });
      // As the officer was told, the refund is asked about again.
      expect(await nightly(noteId)).toMatchObject({ outcome: "undone", amountCents: REFUND });
      await expectStillAsking(["COMPLETED", "OPEN"]);
    });

    it("undo first: a later void takes the refund out again and the nightly follow-up asks again", async () => {
      await undo({ taskId: await retiredFollowedUpAndReconnected(noteId) });
      await voidedByWebhook(noteId);
      expect(await nightly(noteId)).toMatchObject({ outcome: "undone", amountCents: REFUND });
      await expectStillAsking(["COMPLETED", "OPEN"]);
    });

    it("a late live webhook, before or after the undo, changes nothing", async () => {
      const taskId = await retiredFollowedUpAndReconnected(noteId);
      liveRead.after = () => webhook(noteId);
      await undo({ taskId });
      await expectOneRefund(noteId, ["COMPLETED"]);
      await webhook(noteId);
      await expectOneRefund(noteId, ["COMPLETED"]);
    });
  });
});
