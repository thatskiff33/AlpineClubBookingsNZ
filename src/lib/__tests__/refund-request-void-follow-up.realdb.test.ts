/**
 * Real-PostgreSQL proof of #4391 (owner decisions 17 and 26 Oct and 11 Nov 2026,
 * option C; `INV-ADDPAY-042`, `INV-PAY-118`): a refund request's OWN Xero credit
 * note, voided in Xero, follows #4162's "undo, then ask once" rule.
 *
 * State is reached through the real writers: the approval's hand-back is raised,
 * the treasurer's completion queues the request's note, the outbox raises it
 * against a fake Xero, and the inbound sync reads it voided.
 *
 * - The first night: every note already voided is undone in one run, each in its
 *   own transaction, with the payment's own switch off; a second run moves
 *   nothing; nothing is sent to Xero, queued, emailed or told to the member.
 * - The split, the locks and a lost claim; an active voided link; spare, twice
 *   linked and hand-resolved notes.
 * - Both answers, with the fresh note's key, dates and locked period.
 * - The recount at each step, and after a rollback put the total back up.
 *
 * Ordinary Vitest runs skip the whole file. It owns and cleans its own
 * `race-4391-` fixtures on the shard's disposable loopback PostgreSQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import type { ResolvedBankRefundVoidAnswer } from "@/lib/bank-refund-void-answer";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-4391";
const MEMBER_ID = `${P}-member`;
const OFFICER_ID = `${P}-officer`;
const LODGE_ID = `${P}-lodge`;
const PAID_CENTS = 50_000;
const SLOTS = ["a", "b", "c"] as const;
type Slot = (typeof SLOTS)[number];
const bookingOf = (slot: Slot) => `${P}-booking-${slot}`;
// As long as the ids they stand for (a cuid, a Xero UUID): a key naming all three is then cut to a hash, as in production.
const paymentOf = (slot: Slot) => `${P}-payment-${slot}`.padEnd(25, "0");
const requestOf = (slot: Slot) => `${P}-request-${slot}`.padEnd(25, "0");
const invoiceOf = (slot: Slot) => `${P}-invoice-${slot}`;
const noteOf = (slot: Slot) => `${P}-cn-${slot}`.padEnd(36, "0");
const BOOKINGS = SLOTS.map(bookingOf);
const PAYMENTS = SLOTS.map(paymentOf);
/** The day each request's note was raised and dated, long before the void. */
const NOTE_DATE = "2026-03-14";
const REQUEST_ROLE = "REFUND_REQUEST_CREDIT_NOTE";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let followUp: typeof import("@/lib/bank-refund-void-follow-up");
let scan: typeof import("@/lib/bank-refund-void-scan");
let awaiting: typeof import("@/lib/bank-refund-void-awaiting");
let forAPerson: typeof import("@/lib/bank-refund-void-for-a-person");
let CLUB_FORMAT_TEST: (typeof import("@/lib/__tests__/support/club-format-fixture"))["CLUB_FORMAT_TEST"];

/** What the fake Xero was sent, and how it answers a create. */
interface FakeXero {
  notes: Array<{ key: string; date: string; cents: number }>;
  payments: Array<{ date: string; cents: number }>;
  calls: number;
}

(RUN ? describe : describe.skip)("a refund request's own voided note is undone, then asked about once - real PostgreSQL (#4391)", { timeout: 90_000 }, () => {
  async function clearRun() {
    await prisma.auditLog.deleteMany({ where: { targetId: { in: BOOKINGS } } });
    await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: PAYMENTS } } });
    await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: PAYMENTS } } });
    await releaseBookingJournalForTeardown(prisma, [...BOOKINGS]);
    await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
    await prisma.manualRefundTask.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
    await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
    await prisma.refundRequest.deleteMany({ where: { bookingId: { in: BOOKINGS } } });
    await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: PAYMENTS } } });
    await prisma.payment.deleteMany({ where: { id: { in: PAYMENTS } } });
  }
  async function deleteFixtures() {
    await clearRun();
    await prisma.booking.deleteMany({ where: { id: { in: BOOKINGS } } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
  }

  /** Swap in a fake Xero for the length of `run`; `refuse` is what a create throws. */
  async function withXero<T>(
    options: { noteId?: string; refuse?: unknown; reading?: Record<string, unknown>; byNumber?: Array<Record<string, unknown>> },
    run: (sent: FakeXero) => Promise<T>,
  ): Promise<T> {
    const sent: FakeXero = { notes: [], payments: [], calls: 0 };
    const accountingApi = {
      createCreditNotes: async (_t: string, body: { creditNotes: Array<{ date: string; lineItems: Array<{ unitAmount: number }> }> }, _s?: unknown, _u?: unknown, key?: string) => {
        const [note] = body.creditNotes;
        const total = note!.lineItems[0]!.unitAmount;
        sent.notes.push({ key: key!, date: note!.date, cents: Math.round(total * 100) });
        if (options.refuse) throw options.refuse;
        return { body: { creditNotes: [{ creditNoteID: options.noteId, creditNoteNumber: `CN-${options.noteId}`, total, remainingCredit: total, status: "AUTHORISED", date: note!.date, payments: [] }] } };
      },
      createPayments: async (_t: string, body: { payments: Array<{ date: string; amount: number }> }) => {
        const [payment] = body.payments;
        sent.payments.push({ date: payment!.date, cents: Math.round(payment!.amount * 100) });
        return { body: { payments: [{ paymentID: `${options.noteId}-paid`, amount: payment!.amount, status: "AUTHORISED" }] } };
      },
      getCreditNote: async () => ({ body: { creditNotes: options.reading ? [options.reading] : [] } }),
      getCreditNotes: async () => ({ body: { creditNotes: options.byNumber ?? [] } }),
      getInvoice: async () => ({ body: { invoices: [{ contact: { contactID: `${P}-contact` } }] } }),
    };
    const apiClient = await import("@/lib/xero-api-client");
    const contacts = await import("@/lib/xero-contacts");
    const invoicedParty = await import("@/lib/organisation-xero-contacts");
    const invoicePayments = await import("@/lib/xero-invoice-payments");
    const spies = [
      vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero: { accountingApi }, tenantId: `${P}-tenant` } as never),
      vi.spyOn(apiClient, "callXeroApi").mockImplementation(((call: () => unknown) => {
        sent.calls += 1;
        return call();
      }) as never),
      vi.spyOn(invoicedParty, "findOrCreateXeroContactForInvoicedParty").mockResolvedValue(`${P}-contact`),
      vi.spyOn(contacts, "retryXeroWriteWithContactRepair").mockImplementation((async (opts: { run: (input: { contactId: string }) => unknown; currentContactId: string }) =>
        opts.run({ contactId: opts.currentContactId })) as never),
      vi.spyOn(invoicePayments, "resolveRefundSettlement").mockResolvedValue({ kind: "record", bankCode: "090" }),
    ];
    try {
      return await run(sent);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  /** The outbox worker, run on the payment's one queued note. */
  async function raiseQueued(slot: Slot, options: { noteId?: string; refuse?: unknown }) {
    const { id } = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: paymentOf(slot), status: "PENDING" }, select: { id: true } });
    await prisma.$executeRaw`UPDATE "XeroSyncOperation" SET "createdAt" = ${new Date("2000-01-01T00:00:00.000Z")} WHERE "id" = ${id}`;
    const sent = await withXero(options, async (fake) => {
      const { processQueuedXeroOutboxOperations } = await import("@/lib/xero-operation-outbox");
      await processQueuedXeroOutboxOperations({ limit: 1 });
      return fake;
    });
    return { operationId: id, sent };
  }

  const complete = async (taskId: string, answer: ResolvedBankRefundVoidAnswer | null) => {
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    return resolveManualRefundTask(
      { taskId, resolution: "completed", note: null, actingMemberId: OFFICER_ID, confirmedAmountCents: null, direction: null, recordedNightPrices: null, bankRefundVoidAnswer: answer },
      CLUB_FORMAT_TEST,
    );
  };

  async function paidBankTransfer(slot: Slot) {
    await prisma.payment.create({ data: { id: paymentOf(slot), bookingId: bookingOf(slot), amountCents: PAID_CENTS, source: "INTERNET_BANKING", status: "SUCCEEDED", xeroInvoiceId: invoiceOf(slot) } });
    await prisma.paymentTransaction.create({ data: { id: `${paymentOf(slot)}-txn`, paymentId: paymentOf(slot), kind: "PRIMARY", source: "INTERNET_BANKING", amountCents: PAID_CENTS, status: "SUCCEEDED", xeroInvoiceId: invoiceOf(slot) } });
  }

  /** An approved refund request paid back by bank transfer, its own note raised in Xero on `NOTE_DATE`. */
  async function refundedRequest(slot: Slot, cents: number, { requestId = requestOf(slot), noteId = noteOf(slot) } = {}) {
    const { raiseRefundRequestHandBack } = await import("@/lib/edit-refund-hand-back");
    const { refundRequestHandBackOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
    await prisma.refundRequest.create({ data: { id: requestId, bookingId: bookingOf(slot), memberId: MEMBER_ID, reason: P, status: "APPROVED", approvedAmountCents: cents, reviewedAt: new Date() } });
    await prisma.$transaction((tx) => raiseRefundRequestHandBack(tx, { bookingId: bookingOf(slot), paymentId: paymentOf(slot), refundRequestId: requestId, amountCents: cents, booking: {} as never }));
    const task = await prisma.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: refundRequestHandBackOccurrenceKey(requestId) }, select: { id: true } });
    await complete(task.id, null);
    const { operationId } = await raiseQueued(slot, { noteId });
    // The app dated it the club's today; this one went out months ago.
    await prisma.$executeRaw`UPDATE "XeroSyncOperation" SET "requestPayload" = jsonb_set("requestPayload", '{creditNotes,0,date}', to_jsonb(${NOTE_DATE}::text)) WHERE "id" = ${operationId}`;
    return task.id;
  }

  /** The inbound sync reads the note as Xero holds it. */
  async function inbound(noteId: string, cents: number, status: string) {
    const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
    await withXero({ reading: { creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, status, total: cents / 100, appliedAmount: 0, remainingCredit: 0, allocations: [], payments: [] } }, () => reconcileXeroCreditNote(noteId));
  }
  const voidInXero = async (slot: Slot, cents: number, noteId = noteOf(slot)) => {
    await inbound(noteId, cents, "VOIDED");
    return (await linkOf(slot, noteId)).id;
  };
  const linkOf = (slot: Slot, noteId: string, role = REQUEST_ROLE) => prisma.xeroObjectLink.findFirstOrThrow({ where: { localId: paymentOf(slot), xeroObjectId: noteId, role } });

  /** The refund as each of the app's records holds it: the total, its detail and the live bank line. */
  async function money(slot: Slot) {
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentOf(slot) }, select: { refundedAmountCents: true } });
    const detail = await prisma.paymentTransaction.aggregate({ where: { paymentId: paymentOf(slot) }, _sum: { refundedAmountCents: true } });
    const lines = await prisma.bookingLedgerLine.aggregate({ where: { bookingId: bookingOf(slot), kind: "BANK_REFUND" }, _sum: { amountCents: true } });
    return { total: payment.refundedAmountCents, detail: detail._sum.refundedAmountCents ?? 0, paidOut: 0 - (lines._sum.amountCents ?? 0) };
  }
  const all = (cents: number) => ({ total: cents, detail: cents, paidOut: cents });
  const followUps = (slot: Slot) =>
    prisma.manualRefundTask.findMany({ where: { bookingId: bookingOf(slot), occurrenceKey: { startsWith: "bank-refund-void:" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, status: true, amountCents: true, occurrenceKey: true, reviewContext: true } });
  const mine = <T extends { paymentId: string }>(result: { items: T[] }) => result.items.filter((item) => PAYMENTS.includes(item.paymentId));
  const notesOf = async (slot: Slot) =>
    (await prisma.xeroObjectLink.findMany({ where: { localId: paymentOf(slot), xeroObjectType: "CREDIT_NOTE" }, orderBy: [{ createdAt: "asc" }, { xeroObjectId: "asc" }], select: { xeroObjectId: true, role: true, active: true } })).map((link) => `${link.xeroObjectId}:${link.role}:${link.active ? "live" : "off"}`);
  /** The route's half of an answer, then the completion it feeds. */
  async function answer(taskId: string, body: { answer: "fresh-note" } | { answer: "recorded-in-xero"; creditNoteNumber: string }) {
    const { prepareBankRefundVoidAnswer } = await import("@/lib/bank-refund-void-answer");
    const prepare = () => prepareBankRefundVoidAnswer({ taskId, answer: body, format: CLUB_FORMAT_TEST });
    // A fresh note's day is read from Xero, which still holds the voided one.
    return complete(taskId, body.answer === "fresh-note" ? await withXero({ reading: { status: "VOIDED", date: `${NOTE_DATE}T00:00:00` } }, prepare) : await prepare());
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Refund-request void follow-up");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    followUp = await import("@/lib/bank-refund-void-follow-up");
    scan = await import("@/lib/bank-refund-void-scan");
    awaiting = await import("@/lib/bank-refund-void-awaiting");
    forAPerson = await import("@/lib/bank-refund-void-for-a-person");
    ({ CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture"));
    await deleteFixtures();
    for (const [id, role] of [[MEMBER_ID, "USER"], [OFFICER_ID, "ADMIN"]] as const) {
      await prisma.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Request", lastName: "Void", role, ageTier: "ADULT" } });
    }
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4391 Lodge", slug: P } });
    for (const [index, id] of BOOKINGS.entries()) {
      await prisma.booking.create({
        data: { id, memberId: MEMBER_ID, lodgeId: LODGE_ID, status: "CANCELLED", totalPriceCents: PAID_CENTS, finalPriceCents: PAID_CENTS, checkIn: new Date(Date.UTC(2026, 7, 1 + index * 3)), checkOut: new Date(Date.UTC(2026, 7, 3 + index * 3)) },
      });
    }
  }, 90_000);

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("XERO_ENABLE_BANK_REFUND_VOID_WRITES", "");
    await clearRun();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (prisma) await deleteFixtures();
  }, 90_000);

  it("MUTATION (first night): $350, $120 and $80 voided before the upgrade are undone in one run with the switch off, each in its own transaction; a second run moves nothing, and nobody and nothing outside is told", async () => {
    const refunds = { a: 35_000, b: 12_000, c: 8_000 } as const;
    for (const slot of SLOTS) {
      await paidBankTransfer(slot);
      await refundedRequest(slot, refunds[slot]);
      await voidInXero(slot, refunds[slot]);
      // The void alone moves nothing (#4195).
      expect(await money(slot)).toEqual(all(refunds[slot]));
    }
    const outside = async () => ({
      operations: await prisma.xeroSyncOperation.count({ where: { localId: { in: PAYMENTS } } }),
      emails: await prisma.emailLog.count(),
      events: await prisma.bookingEvent.count({ where: { bookingId: { in: BOOKINGS } } }),
    });
    const before = await outside();

    const [first, calls] = await withXero({}, async (sent) => [await followUp.runBankRefundVoidFollowUp(), sent] as const);

    expect(first.modes).toEqual({ paymentNotes: "report-only", refundRequestNotes: "writes" });
    expect(mine(first).map((item) => item.outcome)).toEqual(["undone", "undone", "undone"]);
    for (const slot of SLOTS) {
      expect(await money(slot)).toEqual(all(0));
      expect(await followUps(slot)).toEqual([expect.objectContaining({ status: "OPEN", amountCents: refunds[slot], occurrenceKey: `bank-refund-void:${paymentOf(slot)}:${noteOf(slot)}`, reviewContext: { refundRequestVoidFollowUp: expect.objectContaining({ refundRequestId: requestOf(slot), voidedCreditNoteId: noteOf(slot) }) } })]);
    }
    const committedBy = await prisma.$queryRaw<Array<{ transactions: number }>>`
      SELECT COUNT(DISTINCT xmin::text)::int AS "transactions" FROM "ManualRefundTask" WHERE "bookingId" = ANY(${[...BOOKINGS]}) AND "occurrenceKey" LIKE 'bank-refund-void:%'`;
    expect(committedBy[0]!.transactions).toBe(3);
    expect(calls.calls).toBe(0);
    expect(await outside()).toEqual(before);

    const second = await followUp.runBankRefundVoidFollowUp();
    expect(mine(second)).toEqual([]);
    for (const slot of SLOTS) {
      expect(await money(slot)).toEqual(all(0));
      expect(await followUps(slot)).toHaveLength(1);
    }
  });

  it("MUTATION (one fails): a note that fails is counted, stops none of the others, and is undone the next night", async () => {
    for (const slot of ["a", "b"] as const) {
      await paidBankTransfer(slot);
      await refundedRequest(slot, 10_000);
      await voidInXero(slot, 10_000);
    }
    const unwind = await import("@/lib/refund-allocation-unwind");
    const real = unwind.unwindLocalRefundAllocation;
    vi.spyOn(unwind, "unwindLocalRefundAllocation").mockImplementation(async (input) => {
      if (input.paymentId === paymentOf("a")) throw new Error("the database went away");
      return real(input);
    });
    const first = await followUp.runBankRefundVoidFollowUp();
    expect(first.counts.failed).toBe(1);
    expect(await money("a")).toEqual(all(10_000));
    expect(await followUps("a")).toEqual([]);
    expect(await money("b")).toEqual(all(0));
    vi.restoreAllMocks();
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(0));
  });

  it("MUTATION (the split): with the switch off a payment's own voided $100 note is untouched and its pick refused, beside a $350 request note that is undone", async () => {
    await paidBankTransfer("a");
    // A cancellation's own refund, noted in the payment's role, as the completion and the outbox record it.
    const own = await prisma.manualRefundTask.create({ data: { bookingId: bookingOf("a"), paymentId: paymentOf("a"), kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 10_000, raisedAmountCents: 10_000, reason: P }, select: { id: true } });
    await complete(own.id, null);
    await raiseQueued("a", { noteId: `${P}-own` });
    await refundedRequest("a", 35_000);
    await voidInXero("a", 35_000);
    await inbound(`${P}-own`, 10_000, "VOIDED");
    const ownLink = await linkOf("a", `${P}-own`, "REFUND_CREDIT_NOTE");
    const ownLine = await prisma.bookingLedgerLine.findFirstOrThrow({ where: { bookingId: bookingOf("a"), anchorId: own.id }, select: { id: true } });

    const result = await followUp.runBankRefundVoidFollowUp();

    expect(result.modes.paymentNotes).toBe("report-only");
    expect(await money("a")).toEqual(all(10_000));
    expect((await followUps("a")).map((task) => task.amountCents)).toEqual([35_000]);
    expect(await linkOf("a", `${P}-own`, "REFUND_CREDIT_NOTE")).toEqual(ownLink);
    await expect(followUp.pickRefundForUnmatchedVoid({ linkId: ownLink.id, lineId: ownLine.id, actingMemberId: OFFICER_ID })).rejects.toMatchObject({ status: 409, message: followUp.BANK_REFUND_VOID_REPORT_ONLY_MESSAGE });
    expect(await money("a")).toEqual(all(10_000));
    // With the switch on, the payment's own is undone too, and only its own refund.
    vi.stubEnv("XERO_ENABLE_BANK_REFUND_VOID_WRITES", "true");
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(0));
    expect((await followUps("a")).map((task) => Object.keys(task.reviewContext as object)[0]).sort()).toEqual(["bankRefundVoidFollowUp", "refundRequestVoidFollowUp"]);
  });

  it("MUTATION (no heal): a voided request link still marked active is undone on its recorded status", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const linkId = await voidInXero("a", 35_000);
    // As one from before #4195 was left.
    await prisma.xeroObjectLink.update({ where: { id: linkId }, data: { active: true } });
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(0));
    expect(await followUps("a")).toHaveLength(1);
  });

  it("two runs at once: one undo, one follow-up; the lost claim moves nothing", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const linkId = await voidInXero("a", 35_000);
    const outcomes = await Promise.all([followUp.followUpVoidedBankRefundNote(linkId), followUp.followUpVoidedBankRefundNote(linkId)]);
    expect(outcomes.map((item) => item!.outcome).sort()).toEqual(["handled", "undone"]);
    expect(await money("a")).toEqual(all(0));
    expect(await followUps("a")).toHaveLength(1);
  });

  it("a request its other live note still covers is a spare; the payment's own live note is no cover for it", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const linkId = await voidInXero("a", 35_000);
    const live = await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: paymentOf("a"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-second`, role: REQUEST_ROLE, active: true, metadata: { amountCents: 35_000, refundRequestId: requestOf("a") } },
    });
    expect((await scan.classifyVoidedBankRefundNote(prisma, linkId))?.classification).toMatchObject({ kind: "spare" });
    await prisma.xeroObjectLink.update({ where: { id: live.id }, data: { role: "REFUND_CREDIT_NOTE" } });
    expect((await scan.classifyVoidedBankRefundNote(prisma, linkId))?.classification).toMatchObject({ kind: "undo", amountCents: 35_000, refundRequestId: requestOf("a") });
    await prisma.xeroObjectLink.update({ where: { id: live.id }, data: { role: REQUEST_ROLE } });
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(35_000));
    expect(await followUps("a")).toEqual([]);
  });

  it("MUTATION (linked twice): one note linked under both roles goes to a person from either, who picks the request's refund with the switch off", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const linkId = await voidInXero("a", 35_000);
    const twin = await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: paymentOf("a"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteOf("a"), role: "REFUND_CREDIT_NOTE", active: false, metadata: { amountCents: 35_000, status: "VOIDED" } },
    });
    vi.stubEnv("XERO_ENABLE_BANK_REFUND_VOID_WRITES", "true");
    await followUp.runBankRefundVoidFollowUp();
    for (const id of [linkId, twin.id]) expect((await scan.classifyVoidedBankRefundNote(prisma, id))?.classification).toMatchObject({ kind: "unmatched", reason: "linked-twice" });
    expect(await money("a")).toEqual(all(35_000));

    vi.stubEnv("XERO_ENABLE_BANK_REFUND_VOID_WRITES", "");
    const rows = (await followUp.listBankRefundVoidsToAnswerRows()).filter((row) => row.bookingId === bookingOf("a"));
    expect(new Map(rows.map((row) => [row.linkId, row.mayAct]))).toEqual(new Map([[linkId, true], [twin.id, false]]));
    const row = rows.find((candidate) => candidate.linkId === linkId)!;
    expect(row.pickableLines).toEqual([expect.objectContaining({ amountCents: 35_000, matchesNote: true })]);
    await followUp.pickRefundForUnmatchedVoid({ linkId, lineId: row.pickableLines[0]!.lineId, actingMemberId: OFFICER_ID });
    expect(await money("a")).toEqual(all(0));
    expect((await followUps("a")).map((task) => (task.reviewContext as Record<string, { refundRequestId: string }>).refundRequestVoidFollowUp?.refundRequestId)).toEqual([requestOf("a")]);
    // Answered once, for both links.
    expect((await followUp.listBankRefundVoidsToAnswerRows()).filter((candidate) => candidate.bookingId === bookingOf("a"))).toEqual([]);
  });

  it("MUTATION (the other row): a request row with nothing to pick takes no answer while the payment's own row of the same note still has a refund, and one pick there settles both", async () => {
    await paidBankTransfer("a");
    const own = await prisma.manualRefundTask.create({ data: { bookingId: bookingOf("a"), paymentId: paymentOf("a"), kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 20_000, raisedAmountCents: 20_000, reason: P }, select: { id: true } });
    await complete(own.id, null);
    await raiseQueued("a", { noteId: `${P}-own` });
    await inbound(`${P}-own`, 20_000, "VOIDED");
    const ownLink = await linkOf("a", `${P}-own`, "REFUND_CREDIT_NOTE");
    const stray = await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: paymentOf("a"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-own`, role: REQUEST_ROLE, active: false, metadata: { amountCents: 20_000, status: "VOIDED", refundRequestId: requestOf("a") } },
    });
    const rows = new Map((await followUp.listBankRefundVoidsToAnswerRows()).map((row) => [row.linkId, row]));
    expect(rows.get(stray.id)).toMatchObject({ mayAct: true, reason: "linked-twice", pickableLines: [] });
    expect(rows.get(ownLink.id)).toMatchObject({ mayAct: false, reason: "linked-twice", pickableLines: [expect.objectContaining({ amountCents: 20_000 })] });

    const refused = () => expect(followUp.markUnmatchedBankRefundVoidAnswered({ linkId: stray.id, note: "Checked", actingMemberId: OFFICER_ID })).rejects.toMatchObject({ status: 409, message: followUp.BANK_REFUND_VOID_OTHER_ROW_MESSAGE });
    await refused();
    // Nor where the stray link records less than the refund, or no amount anywhere: the other row's own amount decides.
    await prisma.xeroObjectLink.update({ where: { id: stray.id }, data: { metadata: { amountCents: 5_000, status: "VOIDED", refundRequestId: requestOf("a") } } });
    await refused();
    await prisma.xeroObjectLink.update({ where: { id: stray.id }, data: { metadata: { status: "VOIDED", refundRequestId: requestOf("a") } } });
    const row = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: paymentOf("a"), xeroObjectId: `${P}-own` } });
    await prisma.xeroSyncOperation.delete({ where: { id: row.id } });
    expect((await scan.classifyVoidedBankRefundNote(prisma, stray.id))?.classification).toMatchObject({ kind: "unmatched", reason: "amount-unknown" });
    await refused();
    // The payment's own row takes no action while the switch is off, so the inbound recount stays quiet; once it does, both wait on a person.
    expect(await awaiting.hasVoidAwaitingFollowUp(prisma, paymentOf("a"))).toBe(true);

    vi.stubEnv("XERO_ENABLE_BANK_REFUND_VOID_WRITES", "true");
    expect(await awaiting.hasVoidAwaitingFollowUp(prisma, paymentOf("a"))).toBe(false);
    await followUp.pickRefundForUnmatchedVoid({ linkId: ownLink.id, lineId: rows.get(ownLink.id)!.pickableLines[0]!.lineId, actingMemberId: OFFICER_ID });
    expect(await money("a")).toEqual(all(0));
    expect((await followUp.listBankRefundVoidsToAnswerRows()).filter((row) => row.bookingId === bookingOf("a"))).toEqual([]);
    expect(await awaiting.hasVoidAwaitingFollowUp(prisma, paymentOf("a"))).toBe(false);
  });

  it("MUTATION (no other row): a note's second link that was never recorded voided is not listed, so it does not stop the answer", async () => {
    await paidBankTransfer("a");
    const own = await prisma.manualRefundTask.create({ data: { bookingId: bookingOf("a"), paymentId: paymentOf("a"), kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 20_000, raisedAmountCents: 20_000, reason: P }, select: { id: true } });
    await complete(own.id, null);
    await raiseQueued("a", { noteId: `${P}-own` });
    const ownLink = await linkOf("a", `${P}-own`, "REFUND_CREDIT_NOTE");
    await prisma.xeroObjectLink.update({ where: { id: ownLink.id }, data: { active: false } });
    const stray = await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: paymentOf("a"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-own`, role: REQUEST_ROLE, active: false, metadata: { amountCents: 20_000, status: "VOIDED", refundRequestId: requestOf("a") } },
    });
    expect((await followUp.listBankRefundVoidsToAnswerRows()).filter((row) => row.bookingId === bookingOf("a")).map((row) => row.linkId)).toEqual([stray.id]);
    await followUp.markUnmatchedBankRefundVoidAnswered({ linkId: stray.id, note: "Checked", actingMemberId: OFFICER_ID });
    expect((await followUp.listBankRefundVoidsToAnswerRows()).filter((row) => row.bookingId === bookingOf("a"))).toEqual([]);
    expect(await money("a")).toEqual(all(20_000));
  });

  it("a request whose note was also resolved by hand, or is still being made, or whose refund it does not match, waits or goes to a person", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const linkId = await voidInXero("a", 35_000);
    const classify = async () => (await scan.classifyVoidedBankRefundNote(prisma, linkId))?.classification;
    const key = `payment:${paymentOf("a")}:refund-request-credit-note:${requestOf("a")}:v1`;
    const copy = await prisma.xeroSyncOperation.create({
      data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: paymentOf("a"), status: "PENDING", queueType: "REFUND_CREDIT_NOTE", correlationKey: `${key}:copy`, idempotencyKey: `${key}:copy`, requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 35_000, refundRequestId: requestOf("a") } },
    });
    expect(await classify()).toMatchObject({ kind: "deferred", blockingOperationId: copy.id });
    // A failed one can raise nothing once the request's note is voided, so it holds nothing back...
    await prisma.xeroSyncOperation.update({ where: { id: copy.id }, data: { status: "FAILED" } });
    expect(await classify()).toMatchObject({ kind: "undo" });
    // ...but one an officer marked fixed in Xero may have a note there.
    await prisma.xeroSyncOperation.update({ where: { id: copy.id }, data: { manuallyResolvedAt: new Date() } });
    expect(await classify()).toMatchObject({ kind: "unmatched", reason: "resolved-by-hand" });
    await prisma.xeroSyncOperation.delete({ where: { id: copy.id } });
    const link = await prisma.xeroObjectLink.findUniqueOrThrow({ where: { id: linkId } });
    await prisma.xeroObjectLink.update({ where: { id: linkId }, data: { metadata: { ...(link.metadata as object), amountCents: 30_000 } } });
    expect(await classify()).toMatchObject({ kind: "unmatched", reason: "no-line" });
  });

  it("MUTATION (fresh note): one new note under the request's after-void key, dated with its payment on the voided note's own day; a later void of it is undone in its turn", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    const [item] = await followUps("a");

    const eventsBefore = await prisma.bookingEvent.count({ where: { bookingId: bookingOf("a") } });
    await answer(item!.id, { answer: "fresh-note" });
    expect(await money("a")).toEqual(all(35_000));
    expect(await prisma.bookingEvent.count({ where: { bookingId: bookingOf("a") } })).toBe(eventsBefore);
    const fresh = `${P}-fresh`;
    const { refundRequestCreditNoteKey } = await import("@/lib/xero-credit-notes");
    const key = refundRequestCreditNoteKey(paymentOf("a"), requestOf("a"), ["after-void", noteOf("a")]);
    expect(key).toHaveLength(120);
    // The queued row names the note it replaces: an outage before the send leaves it as it is, and its Retry reads this.
    expect((await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: paymentOf("a"), status: "PENDING" }, select: { requestPayload: true } })).requestPayload).toMatchObject({ documentDate: NOTE_DATE, afterVoidCreditNoteIds: [noteOf("a")] });
    const { sent, operationId } = await raiseQueued("a", { noteId: fresh });
    expect(sent.notes).toEqual([{ key, date: NOTE_DATE, cents: 35_000 }]);
    expect(sent.payments).toEqual([{ date: NOTE_DATE, cents: 35_000 }]);
    expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId }, select: { status: true, correlationKey: true } })).toEqual({ status: "SUCCEEDED", correlationKey: key });
    expect(await notesOf("a")).toEqual([`${noteOf("a")}:${REQUEST_ROLE}:off`, `${fresh}:${REQUEST_ROLE}:live`]);
    // Nothing payment-wide took it, and no second note can be queued for it.
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: paymentOf("a") } })).xeroRefundCreditNoteId).toBeNull();
    const { enqueueXeroRefundRequestCreditNoteOperation } = await import("@/lib/xero-refund-request-credit-note-outbox");
    // Asked again, it queues nothing and says so, rather than report the first as a new one; nor for a voided note the key cannot name.
    const again = (voidedCreditNoteId: string) => enqueueXeroRefundRequestCreditNoteOperation({ paymentId: paymentOf("a"), refundRequestId: requestOf("a"), amountCents: 35_000, reRaise: { documentDate: NOTE_DATE, voidedCreditNoteId } });
    await expect(again(noteOf("a"))).resolves.toMatchObject({ queueOperationId: null, message: expect.stringContaining("queued before") });
    await expect(again(`${P}-unnamed`)).resolves.toMatchObject({ queueOperationId: null, message: expect.stringContaining("does not say which refund request") });
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(35_000));

    await voidInXero("a", 35_000, fresh);
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(0));
    const tasks = await followUps("a");
    expect(tasks.map((task) => task.status)).toEqual(["COMPLETED", "OPEN"]);
    expect(tasks[1]!.reviewContext).toMatchObject({ refundRequestVoidFollowUp: { originalTaskId: item!.id, refundRequestId: requestOf("a") } });
  });

  it("MUTATION (locked period): Xero refuses the day, the row fails saying raise it by hand, and its Retry keeps the same day and key", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    await answer((await followUps("a"))[0]!.id, { answer: "fresh-note" });
    const refuse = Object.assign(new Error(JSON.stringify({ response: { statusCode: 400 }, body: { Elements: [{ ValidationErrors: [{ Message: "The document date cannot be before the period lock date." }] }] } })), { statusCode: 400 });
    const { operationId } = await raiseQueued("a", { refuse });
    const failed = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } });
    expect(failed).toMatchObject({ status: "FAILED", lastErrorCode: "REFUND_NOTE_DATE_LOCKED", lastErrorMessage: expect.stringContaining(`its date, ${NOTE_DATE}, is in a locked period`) });
    expect(failed.lastErrorMessage).toContain("Look in Xero first: if the note is not there, raise the credit note by hand in Xero");
    const payload = failed.requestPayload as Prisma.JsonObject;
    expect(payload.afterVoidCreditNoteIds).toEqual([noteOf("a")]);
    // While it may still be retried, another voided note of the request is held back, never asked about beside it.
    const second = await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: paymentOf("a"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-cn-0`, role: REQUEST_ROLE, active: false, createdAt: new Date("2026-03-01T00:00:00.000Z"), metadata: { refundRequestId: requestOf("a"), amountCents: 35_000, status: "VOIDED" } } });
    await prisma.xeroSyncOperation.update({ where: { id: operationId }, data: { requestPayload: { ...payload, afterVoidCreditNoteIds: [noteOf("a"), `${P}-cn-0`] } } });
    expect((await scan.classifyVoidedBankRefundNote(prisma, second.id))?.classification).toEqual({ kind: "deferred", blockingOperationId: operationId });
    // Not once it can never run again, nor once a retry raised its note on another row.
    await prisma.xeroSyncOperation.update({ where: { id: operationId }, data: { replayable: false } });
    expect((await scan.classifyVoidedBankRefundNote(prisma, second.id))?.classification).toMatchObject({ kind: "unmatched", reason: "no-line" });
    await prisma.xeroSyncOperation.update({ where: { id: operationId }, data: { replayable: true } });
    const retried = await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: paymentOf("a"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-cn-live`, role: REQUEST_ROLE, active: true, metadata: { refundRequestId: requestOf("a"), amountCents: 35_000, status: "AUTHORISED" } } });
    expect((await scan.classifyVoidedBankRefundNote(prisma, second.id))?.classification.kind).toBe("spare");
    await prisma.xeroObjectLink.delete({ where: { id: retried.id } });
    await prisma.xeroSyncOperation.update({ where: { id: operationId }, data: { requestPayload: payload } });
    await prisma.xeroObjectLink.delete({ where: { id: second.id } });
    // It is the note a person asked for, so Retry is not refused; once the period is open it goes out as it was.
    const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
    const sent = await withXero({ noteId: `${P}-fresh` }, async (fake) => {
      await retryXeroSyncOperation(operationId, CLUB_FORMAT_TEST);
      return fake;
    });
    expect(sent.notes).toEqual([{ key: failed.idempotencyKey, date: NOTE_DATE, cents: 35_000 }]);
    expect(await notesOf("a")).toEqual([`${noteOf("a")}:${REQUEST_ROLE}:off`, `${P}-fresh:${REQUEST_ROLE}:live`]);
  });

  it("MUTATION (hand-made): the treasurer's own note is checked, then tracked as the request's, and its own void is caught; a note another record tracks is refused", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    const [item] = await followUps("a");
    const hand = { creditNoteID: `${P}-hand`, creditNoteNumber: "CN-HAND", status: "AUTHORISED", type: "ACCRECCREDIT", total: 350, contact: { contactID: `${P}-contact` }, allocations: [] };
    const byHand = () => withXero({ byNumber: [hand], reading: hand }, () => answer(item!.id, { answer: "recorded-in-xero", creditNoteNumber: "CN-HAND" }));
    const elsewhere = await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: paymentOf("b"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-hand`, role: "REFUND_CREDIT_NOTE", active: true, metadata: {} } });
    await expect(byHand()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already recorded") });
    expect(await money("a")).toEqual(all(0));
    await prisma.xeroObjectLink.delete({ where: { id: elsewhere.id } });

    await byHand();

    expect(await money("a")).toEqual(all(35_000));
    const link = await linkOf("a", `${P}-hand`);
    expect(link).toMatchObject({ active: true, xeroObjectNumber: "CN-HAND", metadata: { refundRequestId: requestOf("a"), amountCents: 35_000, recordedByHand: true, handBackTaskId: item!.id } });
    expect(link.metadata).not.toHaveProperty("perDelta");
    expect(await prisma.xeroSyncOperation.count({ where: { localId: paymentOf("a"), status: "PENDING" } })).toBe(0);
    const { sumCoveredRefundCreditNoteCents } = await import("@/lib/xero-sync");
    expect(await sumCoveredRefundCreditNoteCents(paymentOf("a"), prisma)).toBe(0);

    await voidInXero("a", 35_000, `${P}-hand`);
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(0));
    // Its fresh note is dated as Xero dates the hand-made one, which no row here raised.
    const { prepareBankRefundVoidAnswer } = await import("@/lib/bank-refund-void-answer");
    const open = (await followUps("a")).find((task) => task.status === "OPEN")!;
    await expect(withXero({ reading: { ...hand, status: "VOIDED", date: "2026-05-02T00:00:00" } }, () => prepareBankRefundVoidAnswer({ taskId: open.id, answer: { answer: "fresh-note" }, format: CLUB_FORMAT_TEST }))).resolves.toEqual({ answer: "fresh-note", documentDate: "2026-05-02" });
  });

  it("the club keeps it: the undo stands and no note is raised", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask({ taskId: (await followUps("a"))[0]!.id, resolution: "dismissed", note: "The member declined it", actingMemberId: OFFICER_ID, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    await followUp.runBankRefundVoidFollowUp();
    expect(await money("a")).toEqual(all(0));
    expect((await followUps("a")).map((task) => task.status)).toEqual(["DISMISSED"]);
    expect(await prisma.xeroSyncOperation.count({ where: { localId: paymentOf("a"), status: "PENDING" } })).toBe(0);
  });

  it("MUTATION (recount): the undone cash stays out of the inbound recount and the repair tool until the follow-up is completed, then counts once; a total a rolled-back version put back up comes down at the next recount", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 5_000, { requestId: `${P}-request-other`, noteId: `${P}-cn-other` });
    await refundedRequest("a", 35_000);
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    const { readPaidBackRefundRequests } = await import("@/lib/xero-inbound/refund-request-paid-back");
    const paidBack = async () => (await readPaidBackRefundRequests([paymentOf("a")])).map((request) => request.amountCents).sort((x, y) => x - y);
    /** The payment's other refund note is synced again, which recounts it. */
    const { decideBankTransferRefundedTotal } = await import("@/lib/xero-inbound/retire-unlisted-credit-note-allocations");
    const recount = () => prisma.$transaction((tx) => decideBankTransferRefundedTotal(tx, { id: paymentOf("a"), invoiceId: null, creditNoteId: `${P}-cn-other` }, true));

    await recount();
    expect(await money("a")).toEqual(all(5_000));
    expect(await paidBack()).toEqual([5_000]);
    // The previous version's reader counted the undone $350 again at its own recount.
    await prisma.payment.update({ where: { id: paymentOf("a") }, data: { refundedAmountCents: 40_000 } });
    await recount();
    expect(await money("a")).toEqual(all(5_000));

    await answer((await followUps("a"))[0]!.id, { answer: "fresh-note" });
    await recount();
    expect(await money("a")).toEqual(all(40_000));
    expect(await paidBack()).toEqual([5_000, 35_000]);
  });

  it("MUTATION (never the payment's): a request's refund is another role's before, between and after the undo, so it makes no room for and takes none from the payment's own notes", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const otherRoles = async () => {
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentOf("a") }, select: { id: true, bookingId: true, refundedAmountCents: true } });
      return { payments: (await scan.refundNoteHandBackTasks(prisma, payment.id)).size, others: await scan.bankRefundsOfOtherNotesCents(prisma, payment, (await money("a")).detail) };
    };
    expect(await otherRoles()).toEqual({ payments: 0, others: 35_000 });
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    expect(await otherRoles()).toEqual({ payments: 0, others: 0 });
    await answer((await followUps("a"))[0]!.id, { answer: "fresh-note" });
    expect(await otherRoles()).toEqual({ payments: 0, others: 35_000 });
  });

  it("the ledger census explains an undone appeal while it waits and once it is answered", async () => {
    const { readBookingLedgerCensusRow } = await import("@/lib/booking-ledger-projection-census-store");
    const { evaluateWithJournal } = await import("@/lib/booking-ledger-projection-census-store");
    const census = async () => {
      const evaluation = evaluateWithJournal((await readBookingLedgerCensusRow(prisma, bookingOf("a"), { handBacks: true }))!);
      return { disagree: evaluation.identities.filter((identity) => identity.status === "DISAGREE").map((identity) => identity.identity), integrity: evaluation.integrity.map((finding) => finding.kind) };
    };
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const paid = await census();
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    const undone = await census();
    await answer((await followUps("a"))[0]!.id, { answer: "fresh-note" });
    expect(await census()).toEqual(paid);
    // The fixture holds no charge lines, so what it already disagrees about is the baseline: the undo adds nothing to it.
    expect(undone.disagree.filter((identity) => !paid.disagree.includes(identity))).toEqual([]);
    expect(undone.integrity).toEqual(paid.integrity);
  });

  it("MUTATION (the journal): on a booking in the journal, a question still open or answered adds nothing to the census; one the club kept is named, as the journal still holds the bank payment", async () => {
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    const { evaluateWithJournal, readBookingLedgerCensusRow } = await import("@/lib/booking-ledger-projection-census-store");
    const { memberMoneyEventKeys, postMemberMoneyEvent } = await import("@/lib/member-money");
    const { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } = await import("./support/member-money-fixtures");
    const census = async () => evaluateWithJournal((await readBookingLedgerCensusRow(prisma, bookingOf("a"), { handBacks: true }))!).integrity.map((finding) => finding.kind).sort();
    await paidBankTransfer("a");
    const id = bookingOf("a");
    const booking = { bookingId: id, lodgeId: LODGE_ID };
    const debtor = { kind: "MEMBER", memberId: MEMBER_ID } as const;
    await prisma.$transaction((tx) => postMemberMoneyEvent(tx, memberMoneyTestContext(), {
      kind: "CHARGE", eventKey: memberMoneyEventKeys.bookingCharge(id), origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "Synthetic R01",
      obligations: [{ key: memberMoneyEventKeys.bookingCharge(id), kind: "CHARGE", debtor, faceCents: PAID_CENTS, evidence: {} }],
      legs: [
        { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: PAID_CENTS, booking, debtor, obligationKey: memberMoneyEventKeys.bookingCharge(id), evidence: {} },
        { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: PAID_CENTS, booking, chargeIdentity: `booking:${id}:test`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
      ] }));
    const handBack = await refundedRequest("a", 35_000);
    expect(await prisma.memberMoneyEvent.count({ where: { eventKey: memberMoneyEventKeys.handBackPaid(handBack) } })).toBe(1);
    const paid = await census();
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    expect(await census()).toEqual(paid);
    await answer((await followUps("a"))[0]!.id, { answer: "fresh-note" });
    expect(await census()).toEqual(paid);
    await raiseQueued("a", { noteId: `${P}-fresh` });
    await voidInXero("a", 35_000, `${P}-fresh`);
    await followUp.runBankRefundVoidFollowUp();
    await resolveManualRefundTask({ taskId: (await followUps("a"))[1]!.id, resolution: "dismissed", note: "The transfer bounced", actingMemberId: OFFICER_ID, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    expect(await census()).toEqual([...paid, "UNDONE_HAND_BACK_STILL_POSTED"].sort());
  });

  it("MUTATION (what the member is told): an undone appeal reads as owed, then as its re-confirmation ended, never as refunded while it is not", async () => {
    const { readAppealHandBacks } = await import("@/lib/refund-appeal-outcome");
    const { paysAppeal } = await import("@/lib/refund-request-hand-backs");
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    const { readBookingLedgerCensusRow } = await import("@/lib/booking-ledger-projection-census-store");
    const outcome = async () => (await readAppealHandBacks(prisma, [{ id: requestOf("a"), status: "APPROVED" }])).get(requestOf("a"));
    const cents = (completedCents: number, handBackOwedCents: number, handBackDismissedCents: number) => ({ completedCents, handBackOwedCents, handBackDismissedCents, handBackDeclinedCents: 0 });
    const { cancelledOwedComponents } = await import("@/lib/booking-ledger-projection-census-classes");
    /** The census reads the appeal the same way, and counts its re-confirmation as no debt of the cancellation's. */
    const appealPaid = async () => {
      const row = (await readBookingLedgerCensusRow(prisma, bookingOf("a"), { handBacks: true }))!;
      const named = cancelledOwedComponents(row)[0]!.filter(({ name }) => ["IN_FLIGHT_HAND_BACK", "D2_DISMISSED_HAND_BACK", "REFUND_APPEAL_PAID"].includes(name));
      return named.map(({ cents }) => Math.abs(cents));
    };
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    expect(await outcome()).toEqual(cents(35_000, 0, 0));
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    expect(await outcome()).toEqual(cents(0, 35_000, 0));
    expect(await appealPaid()).toEqual([0, 0, 0]);
    const [item] = await followUps("a");
    expect(paysAppeal(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: item!.id } }))).toBe(true);
    await resolveManualRefundTask({ taskId: item!.id, resolution: "dismissed", note: "The transfer bounced", actingMemberId: OFFICER_ID, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    expect(await outcome()).toEqual(cents(0, 0, 35_000));
    expect(await appealPaid()).toEqual([0, 0, 0]);
  });

  it("MUTATION (nothing to take back): a refund the payment's detail no longer holds is not offered, so the row takes an answer instead of staying for good", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const linkId = await voidInXero("a", 35_000);
    await prisma.paymentTransaction.updateMany({ where: { paymentId: paymentOf("a") }, data: { refundedAmountCents: 0 } });
    const row = (await forAPerson.listBankRefundVoidsForAPerson(prisma)).find((item) => item.linkId === linkId);
    expect(row).toMatchObject({ reason: "detail-short", pickableLines: [] });
    await followUp.markUnmatchedBankRefundVoidAnswered({ linkId, note: "Checked in Xero", actingMemberId: OFFICER_ID });
    expect((await forAPerson.listBankRefundVoidsForAPerson(prisma)).map((item) => item.linkId)).not.toContain(linkId);
  });

  it("MUTATION (one place): a request's second voided note is listed nowhere while its refund is being asked about, and no longer keeps the inbound recount quiet; once the club keeps it, a person answers the second", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const first = await voidInXero("a", 35_000);
    const second = await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: paymentOf("a"), xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-cn-second`, role: REQUEST_ROLE, active: false, createdAt: new Date("2026-03-01T00:00:00.000Z"), metadata: { refundRequestId: requestOf("a"), amountCents: 35_000, status: "VOIDED" } } });
    expect(await awaiting.hasVoidAwaitingFollowUp(prisma, paymentOf("a"))).toBe(true);
    const night = mine(await followUp.runBankRefundVoidFollowUp());
    expect(night.map((item) => [item.linkId, item.outcome])).toEqual([[first, "undone"], [second.id, "asked"]]);
    const [question] = await followUps("a");
    expect((await scan.classifyVoidedBankRefundNote(prisma, second.id))?.classification).toEqual({ kind: "asked", followUpTaskId: question!.id, amountCents: 35_000 });
    // However long the question waits, the second note is not listed beside it.
    const listed = async () => (await forAPerson.listBankRefundVoidsForAPerson(prisma, new Date("2030-01-01T00:00:00.000Z"))).filter((row) => row.paymentId === paymentOf("a")).map((row) => row.linkId);
    expect(await listed()).toEqual([]);
    expect(await awaiting.hasVoidAwaitingFollowUp(prisma, paymentOf("a"))).toBe(false);

    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask({ taskId: question!.id, resolution: "dismissed", note: "The club keeps it", actingMemberId: OFFICER_ID, recordedNightPrices: null }, CLUB_FORMAT_TEST);
    expect(await listed()).toEqual([second.id]);
    expect(await awaiting.hasVoidAwaitingFollowUp(prisma, paymentOf("a"))).toBe(false);
    await followUp.markUnmatchedBankRefundVoidAnswered({ linkId: second.id, note: "Checked in Xero", actingMemberId: OFFICER_ID });
    expect(await listed()).toEqual([]);
    expect(await money("a")).toEqual(all(0));
  });

  it("the previous version's reader finds no context on the follow-up, so it can only leave or dismiss it", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    await voidInXero("a", 35_000);
    await followUp.runBankRefundVoidFollowUp();
    const [item] = await followUps("a");
    // v0.15's `readBankRefundVoidFollowUpContext`: this key, or null - and a null refuses the answer with a 400.
    expect((item!.reviewContext as Record<string, unknown>).bankRefundVoidFollowUp).toBeUndefined();
  });

  it("the count reports the request's void on its own line, whatever the switch says", async () => {
    await paidBankTransfer("a");
    await refundedRequest("a", 35_000);
    const linkId = await voidInXero("a", 35_000);
    const { countBankRefundVoids, formatBankRefundVoidCount } = await import("@/lib/bank-refund-void-count");
    const count = await countBankRefundVoids(prisma as never);
    expect(count.requestNotes.buckets["undo-total-equal-detail"]?.linkIds).toContain(linkId);
    expect(Object.values(count.buckets).flatMap((bucket) => bucket.linkIds)).not.toContain(linkId);
    expect(formatBankRefundVoidCount(count)).toMatch(/Voided refund-request credit notes \(the nightly run follows these up whatever XERO_ENABLE_BANK_REFUND_VOID_WRITES says\): \d+/);
  });
});
