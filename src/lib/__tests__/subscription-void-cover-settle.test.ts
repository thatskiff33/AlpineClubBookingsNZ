import { Invoice } from "xero-node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { matchesWhere, type WhereInput } from "./support/prisma-where";

/**
 * ALP-1396 (`INV-MONEY-062`): every decision about a voided bill another invoice may
 * cover, over a small in-memory set of rows and a scripted Xero. The journal's own
 * entries are proved in `member-money-subscription-posting.test.ts`, and the whole
 * journey on PostgreSQL in `subscription-void-cover.realdb.test.ts`.
 */
type Read = Invoice | "down" | "missing" | (() => Invoice);
const world = vi.hoisted(() => ({
  charges: [] as Record<string, unknown>[], rows: [] as Record<string, unknown>[], links: [] as Record<string, unknown>[],
  xero: new Map<string, unknown>(), connected: true, inTransaction: false, order: [] as string[], sql: [] as string[], openTasks: new Set<string>(),
}));
const database = vi.hoisted(() => {
  const delegate = (table: "charges" | "rows" | "links") => ({ findMany: vi.fn() as ReturnType<typeof vi.fn> & { table?: string }, table });
  return { membershipSubscriptionCharge: delegate("charges"), memberSubscription: delegate("rows"), xeroObjectLink: delegate("links"), $transaction: vi.fn(), $executeRaw: vi.fn() };
});
const raiseTask = vi.hoisted(() => vi.fn(async (_tx: unknown, _task: { message: string }) => true));
const closeTasks = vi.hoisted(() => vi.fn(async (_tx: unknown, _task: unknown) => undefined));
const callOptions = vi.hoisted(() => vi.fn((_options: { maxRetries?: number }) => undefined));
const paused = vi.hoisted(() => ({ now: false }));
const settleReceipt = vi.hoisted(() => vi.fn(async (_tx: unknown, _journal: unknown, _input: unknown) => undefined));
const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: database }));
vi.mock("@/lib/logger", () => ({ default: log }));
vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
vi.mock("@/lib/financial-year-server", () => ({ refreshFinancialYearConfig: async () => 3 }));
vi.mock("@/lib/membership-lockout-settings", () => ({ loadMembershipLockoutSettings: async () => ({ useFeeScheduleItemCodes: true, textFallbackEnabled: true }) }));
vi.mock("@/lib/xero-mappings", () => ({ getResolvedAccountMapping: async () => ({ code: "203", itemCode: null }), getSubscriptionItemCodes: async () => ["SHARED"] }));
vi.mock("@/lib/subscription-journal-postings", () => ({ postManualSubscriptionReceiptWhenSettled: settleReceipt }));
vi.mock("@/lib/xero-primary-invoice-review-task", async (importOriginal) => ({ ...(await importOriginal<object>()), raiseStandingReviewTask: raiseTask, closeStandingReviewTasks: closeTasks,
  openStandingReviewTasks: async (_db: unknown, { correlationKeys }: { correlationKeys: string[] }) => new Set(correlationKeys.filter((key) => world.openTasks.has(key))) }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAuthenticatedXeroClient: vi.fn(async () => {
    if (!world.connected) throw new Error("not connected");
    return { tenantId: "tenant", xero: { accountingApi: { getInvoice: async (_tenant: string, id: string) => {
      expect(world.inTransaction, "Xero is read while a transaction is open").toBe(false);
      world.order.push(`read ${id}`);
      const answer = world.xero.get(id) as Read | undefined;
      if (answer === "down") throw new Error("Xero is down");
      if (answer === "missing") throw Object.assign(new Error("Not found"), { response: { statusCode: 404 } });
      return { body: { invoices: answer ? [typeof answer === "function" ? answer() : answer] : [] } };
    } } } };
  }),
  callXeroApi: async (call: () => Promise<unknown>, options: { maxRetries?: number }) => { callOptions(options); return call(); },
  xeroCallsArePaused: () => paused.now,
}));

import { getXeroSyncCursorMetadata, type VoidedBillsToAskAgain } from "@/lib/xero-sync-cursors";
import { isReplacedByLaterCharge, readCoverCandidates } from "@/lib/subscription-cover-facts";
import {
  judgeChargeCover, judgeInvoiceCover, settleVoidedChargesOfRow, settleVoidedChargesOfSeason, settleVoidedChargesOnInvoice,
} from "@/lib/subscription-void-cover-settle";
import { clearCoveredVoidedCharge, lockSubscriptionCharges, restoreClearedVoidedCharge, resolveSubscriptionMoneyPostingContext, voidedChargeBooks } from "./support/subscription-doors-double";

const SEASON = 2026;
const match = { yearEndMonth: 3, accountCode: "203", itemCodes: ["SHARED"], primaryItemCode: null, textFallbackEnabled: true };
const invoice = (over: Partial<Invoice> = {}): Invoice => ({
  invoiceID: "family", type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.AUTHORISED, date: "2026-06-20", total: 300, amountCredited: 0,
  contact: { contactID: "sams" }, lineItems: [{ accountCode: "203" }], ...over,
});

describe("whether one invoice covers one member for the season", () => {
  const judge = (over: Partial<Invoice> | null, contactId: string | null = "sams") => judgeInvoiceCover(over && invoice(over), { seasonYear: SEASON, contactId, match });

  it.each<[string, Partial<Invoice>]>([
    ["approved and unpaid", {}],
    ["paid", { status: Invoice.StatusEnum.PAID }],
    ["for less than the voided bill, because amounts are never compared", { total: 1 }],
    ["credited in part", { amountCredited: 299.99 }],
    ["settled by an overpayment, which is money paid", { status: Invoice.StatusEnum.PAID, amountCredited: 300, overpayments: [{ appliedAmount: 300 }] }],
    ["settled by a prepayment and part credited", { status: Invoice.StatusEnum.PAID, amountCredited: 300, prepayments: [{ appliedAmount: 100 }] }],
    ["known only by its words", { lineItems: [{ accountCode: "999", description: "Member subscription" }] }],
  ])("covered: %s", (_name, over) => expect(judge(over)).toBe("covered"));

  it.each<[string, Partial<Invoice>]>([
    ["a supplier's bill", { type: Invoice.TypeEnum.ACCPAY }],
    ["a draft", { status: Invoice.StatusEnum.DRAFT }],
    ["submitted, not approved", { status: Invoice.StatusEnum.SUBMITTED }],
    ["voided", { status: Invoice.StatusEnum.VOIDED }],
    ["deleted", { status: Invoice.StatusEnum.DELETED }],
    ["for nothing", { total: 0 }],
    ["credited in full", { status: Invoice.StatusEnum.PAID, amountCredited: 300 }],
    ["credited in full beside a part overpayment", { amountCredited: 400, overpayments: [{ appliedAmount: 100 }] }],
    ["last season's", { date: "2026-03-31" }],
    ["one that only shares a fee code with subscriptions", { lineItems: [{ accountCode: "301", itemCode: "SHARED" }] }],
    ["nothing to do with subscriptions", { lineItems: [{ accountCode: "301" }] }],
    ["on a parent's contact", { contact: { contactID: "anns" } }],
  ])("not covered: %s", (_name, over) => expect(judge(over)).toBe("not-covered"));

  it.each<[string, Partial<Invoice>]>([
    ["no status", { status: undefined }],
    ["no type", { type: undefined }],
    ["no total", { total: undefined }],
    ["no credited amount", { amountCredited: undefined }],
    ["an overpayment with no amount", { overpayments: [{}] }],
    ["no contact", { contact: undefined }],
  ])("not known: %s", (_name, over) => expect(judge(over)).toBe("unknown"));

  it("not covered: one the app raised itself, whoever's contact it is on, even with an amount nobody can read", () => {
    const own = (over: Partial<Invoice> = {}) => judgeInvoiceCover(invoice(over), { seasonYear: SEASON, contactId: "sams", match, raisedByApp: true });
    expect([own(), own({ total: undefined })]).toEqual(["not-covered", "not-covered"]);
  });
  it("not known: never read, or for a member with no Xero contact", () => {
    expect([judge(null), judge({}, null), judge({}, "")]).toEqual(["unknown", "unknown", "unknown"]);
  });
});

describe("whether a whole bill is covered", () => {
  const on = (candidates: string[], contactId = "sams", markedByHand = false, left = false) => ({ rowId: "row", contactId, markedByHand, left, candidates });
  const books = { state: "owed" as const, holdsPayment: false };
  const readings = { match, raisedByApp: new Set<string>(), invoices: new Map<string, Invoice | null>([["family", invoice()], ["gone", invoice({ status: Invoice.StatusEnum.VOIDED })], ["unread", null], ["anns", invoice({ contact: { contactID: "anns" } })]]) };
  const judge = (...members: ReturnType<typeof on>[]) => judgeChargeCover({ seasonYear: SEASON, books, members }, readings);

  it("needs every member covered, by any one invoice each", () => {
    expect(judge(on(["gone", "family"]))).toBe("covered");
    expect(judge(on(["family"]), on(["anns"], "anns"))).toBe("covered");
    expect(judge(on(["family"]), on([]))).toBe("part-covered");
    expect(judge(on([]), on(["gone"]))).toBe("not-covered");
  });
  it("doubt about one is not cover, unless another of theirs covers them; and one plain no decides", () => {
    expect(judge(on(["unread"]))).toBe("unknown");
    expect(judge(on(["family"]), on(["unread", "gone"]))).toBe("unknown");
    expect(judge(on(["unread", "family"]))).toBe("covered");
    expect(judge(on(["unread"]), on(["gone"]))).toBe("not-covered");
    expect(judge(on(["linked-since"]))).toBe("unknown");
    expect(judgeChargeCover({ seasonYear: SEASON, books, members: [on(["family"])] }, null)).toBe("unknown");
  });
  it("does not bring a cleared bill back because one of them left, nor clear one for it", () => {
    const leaver = on(["gone"], "sams", false, true);
    const cleared = (...members: ReturnType<typeof on>[]) => judgeChargeCover({ seasonYear: SEASON, books: { ...books, state: "cleared" }, members }, readings);
    expect([cleared(leaver), cleared(on([], "sams", false, true)), cleared(on(["family"]), leaver)]).toEqual(["unknown", "unknown", "unknown"]);
    expect(cleared(leaver, on(["gone"]))).toBe("not-covered");
    expect(judge(leaver)).toBe("not-covered");
  });
  it("is not asked of a bill that holds a payment, or one a member is marked paid by hand on", () => {
    expect(judgeChargeCover({ seasonYear: SEASON, books: { ...books, holdsPayment: true }, members: [on(["family"])] }, readings)).toBe("kept");
    expect(judge(on(["family"]), on(["anns"], "anns", true))).toBe("kept");
  });
});

/** A voided, released bill covering these members, each with a row, a contact and what the row names. */
type Covered = { row?: string; contact?: string | null; onInvoice?: string | null; marked?: boolean; claimHeld?: boolean; newest?: string; left?: boolean };
let books: Map<string, { state: "owed" | "cleared"; holdsPayment: boolean }>;
function voidedBill(id: string, covered: Covered[] = [{}], over: Record<string, unknown> = {}, state: "owed" | "cleared" | null = "owed") {
  const rows = covered.map(({ row = `${id}-row`, contact = "sams", onInvoice = null, marked, claimHeld, newest = id, left }) => {
    world.rows.push({ id: row, xeroInvoiceId: onInvoice });
    return { subscriptionId: row, releasedAt: claimHeld ? null : new Date(0),
      subscription: { id: row, memberId: `${row}-member`, seasonYear: SEASON, xeroInvoiceId: onInvoice, manuallyMarkedPaidAt: marked ? new Date(0) : null, member: { xeroContactId: contact, cancelledAt: left ? new Date(0) : null }, chargeCoverage: [{ chargeId: newest }] } };
  });
  world.charges.push({ id, status: "VOIDED", appOnly: false, seasonYear: SEASON, xeroInvoiceId: `${id}-own`, xeroInvoiceNumber: "INV-0202", coverage: rows, ...over });
  if (state) books.set(id, { state, holdsPayment: false });
}
const otherLink = (localId: string, xeroObjectId: string, active = true, role = "OTHER_SUBSCRIPTION_INVOICE") =>
  world.links.push({ localId, xeroObjectId, active, localModel: "MemberSubscription", xeroObjectType: "SUBSCRIPTION", role });
const cleared = () => clearCoveredVoidedCharge.mock.calls.map((call) => (call[2] as { chargeId: string }).chargeId);
const restored = () => restoreClearedVoidedCharge.mock.calls.map((call) => (call[2] as { chargeId: string }).chargeId);

const RELATIONS: Record<string, string> = { coverage: "many", subscription: "one" };
const holds = (row: Record<string, unknown>, where: object | undefined): boolean => matchesWhere(row, where as WhereInput | undefined, {
  label: "settle rows", column: (_, key) => !(key in RELATIONS),
  relation: (r, key) => (key in RELATIONS ? { related: r[key], matches: (related, nested) => holds(related, nested) } : undefined),
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(world, { charges: [], rows: [], links: [], xero: new Map([["family", invoice()]]), connected: true, inTransaction: false, order: [], sql: [], openTasks: new Set() });
  books = new Map();
  paused.now = false;
  for (const delegate of [database.membershipSubscriptionCharge, database.memberSubscription, database.xeroObjectLink]) {
    delegate.findMany.mockImplementation(async ({ where, select }: { where?: object; select?: object } = {}) => {
      if (world.inTransaction && select && "coverage" in select) world.order.push("read facts");
      return world[delegate.table].filter((row) => holds(row, where));
    });
  }
  database.$executeRaw.mockImplementation(async (sql: TemplateStringsArray) => { world.order.push(sql.join("?")); return 1; });
  database.$transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
    world.inTransaction = true;
    try { return await work(database); } finally { world.inTransaction = false; world.order.push("commit"); }
  });
  lockSubscriptionCharges.mockImplementation(async (_tx, ids) => { world.order.push(`lock ${ids.join()}`); });
  voidedChargeBooks.mockImplementation(async (_db, ids) => new Map([...books].filter(([id]) => ids.includes(id))));
  clearCoveredVoidedCharge.mockImplementation(async (_tx, _journal, input) => { books.set((input as { chargeId: string }).chargeId, { state: "cleared", holdsPayment: false }); return 11_500; });
  restoreClearedVoidedCharge.mockImplementation(async (_tx, _journal, input) => { books.set((input as { chargeId: string }).chargeId, { state: "owed", holdsPayment: false }); return 11_500; });
});
const seasonLook = (askAgain?: VoidedBillsToAskAgain, year = SEASON, uncheckedMemberIds: string[] = []) => settleVoidedChargesOfSeason(year, { pause: async () => { world.order.push("pause"); }, uncheckedMemberIds, askAgain });
const readsOf = () => world.order.filter((step) => step.startsWith("read ") && step !== "read facts");
const settleRow = (id = "sam") => settleVoidedChargesOfRow({ id });

describe("settling a voided bill", () => {
  it("reads Xero first, then takes the global lock, the charge, and every fact again, then looks at Xero once more", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    await settleRow();
    expect(cleared()).toEqual(["c"]);
    expect(world.order).toEqual(["read family", "SELECT pg_advisory_xact_lock(1)", "lock c", "read facts", "commit", "read family"]);
    // Settled: a repeat finds the cover still there and opens nothing.
    await settleRow();
    expect(cleared()).toEqual(["c"]);
    expect(database.$transaction).toHaveBeenCalledTimes(1);
    // The officer's task, if any, closes with the debt.
    expect(closeTasks).toHaveBeenCalledExactlyOnceWith(database, expect.objectContaining({ correlationKeys: ["voided-family-bill-part-covered:c"] }));
  });

  it("a family's one invoice is read once, for all their bills", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }, { row: "kid", onInvoice: "family" }], {}, "cleared");
    voidedBill("d", [{ row: "tom", onInvoice: "family" }], {}, "cleared");
    expect(await seasonLook()).toEqual({});
    expect(world.order).toEqual(["pause", "read family"]);
  });

  it("brings the debt back when nothing covers it any more, asking Xero nothing where the app already knows", async () => {
    voidedBill("c", [{ row: "sam" }], {}, "cleared");
    await settleRow();
    expect([restored(), world.order.filter((step) => step.startsWith("read f") && step !== "read facts")]).toEqual([["c"], []]);
    voidedBill("d", [{ row: "tom", onInvoice: "family" }], {}, "cleared");
    world.xero.set("family", invoice({ status: Invoice.StatusEnum.VOIDED }));
    await settleRow("tom");
    expect(restored()).toEqual(["c", "d"]);
    await settleRow("tom");
    expect(restored()).toEqual(["c", "d"]);
  });

  it.each<[string, readonly string[], () => void]>([
    ["the read fails", ["c", "d"], () => world.xero.set("family", "down")],
    ["Xero is not connected", ["c", "d"], () => { world.connected = false; }],
    ["Xero holds no such invoice", [], () => world.xero.delete("family")],
    ["Xero answers 404", [], () => world.xero.set("family", "missing")],
  ])("changes nothing when %s, owed or cleared, and says which to ask about again: %s", async (_name, again, fault) => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    voidedBill("d", [{ row: "sam2", onInvoice: "family" }], {}, "cleared");
    fault();
    expect(await seasonLook()).toEqual(Object.fromEntries(again.map((id) => [id, { asked: 1, invoiceIds: ["family"] }])));
    expect([cleared(), restored(), database.$transaction.mock.calls]).toEqual([[], [], []]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("the second look brings back a debt whose cover went while it was being cleared", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    const answers = [invoice(), invoice({ status: Invoice.StatusEnum.PAID, amountCredited: 300 })];
    world.xero.set("family", () => answers.shift()!);
    await settleRow();
    expect([cleared(), restored()]).toEqual([["c"], ["c"]]);
  });

  it("does nothing when a fact changed before the locks were held", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    // The row moved to an invoice nobody has read; then, a later bill replaced this one.
    lockSubscriptionCharges.mockImplementationOnce(async () => { world.rows[0]!.xeroInvoiceId = "another"; });
    await settleRow();
    world.rows[0]!.xeroInvoiceId = "family";
    lockSubscriptionCharges.mockImplementationOnce(async () => { (world.charges[0]!.coverage as { subscription: { chargeCoverage: object[] } }[])[0]!.subscription.chargeCoverage = [{ chargeId: "later" }]; });
    await settleRow();
    expect([cleared(), database.$transaction.mock.calls.length]).toEqual([[], 2]);
  });

  it.each<[string, () => void]>([
    ["one still live", () => voidedBill("c", [{ row: "sam", onInvoice: "family" }], { status: "EMAILED" })],
    ["one closed as already paid", () => voidedBill("c", [{ row: "sam", onInvoice: "family" }], { status: "NOT_REQUIRED" })],
    ["one billed in the app only", () => voidedBill("c", [{ row: "sam", onInvoice: "family" }], { appOnly: true })],
    ["one that covers nobody", () => voidedBill("c", [])],
    ["one with a claim not yet released", () => voidedBill("c", [{ row: "sam", onInvoice: "family" }, { row: "kid", onInvoice: "family", claimHeld: true }])],
    ["one a later bill replaced for any of them", () => voidedBill("c", [{ row: "sam", onInvoice: "family" }, { row: "kid", onInvoice: "family", newest: "later" }])],
    ["one the journal never held, or let off", () => voidedBill("c", [{ row: "sam", onInvoice: "family" }], {}, null)],
    ["one that holds a payment", () => { voidedBill("c", [{ row: "sam", onInvoice: "family" }]); books.set("c", { state: "owed", holdsPayment: true }); }],
    ["one a member is marked paid by hand on", () => voidedBill("c", [{ row: "sam", onInvoice: "family", marked: true }])],
  ])("never clears %s", async (_name, given) => {
    given();
    await seasonLook();
    await settleRow();
    expect([cleared(), restored(), raiseTask.mock.calls]).toEqual([[], [], []]);
  });

  it("a replaced bill is not brought back either: the new bill is what they owe", async () => {
    voidedBill("c", [{ row: "sam", newest: "later" }], {}, "cleared");
    await settleRow();
    expect(restored()).toEqual([]);
  });

  it("a mark made while the bill was cleared brings the debt back and records the cash on it, together", async () => {
    voidedBill("c", [{ row: "kid", onInvoice: "family" }, { row: "sam", marked: true }], {}, "cleared");
    settleReceipt.mockImplementationOnce(async () => { expect(world.inTransaction).toBe(true); expect(restored()).toEqual(["c"]); });
    await settleRow();
    expect(settleReceipt).toHaveBeenCalledExactlyOnceWith(database, expect.anything(), { subscriptionId: "sam", heldChargeIds: ["c"], marking: false });
  });

  it("a family only partly covered stays owed, and an officer is told, under the charge's row and without the global lock", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }, { row: "ann", contact: "anns" }]);
    // An event about Sam says nothing: his family's next member may be about to be checked.
    await settleRow();
    expect([raiseTask.mock.calls, database.$transaction.mock.calls]).toEqual([[], []]);
    world.order = [];
    expect(await seasonLook()).toEqual({});
    expect([cleared(), restored()]).toEqual([[], []]);
    expect(raiseTask).toHaveBeenCalledExactlyOnceWith(database, expect.objectContaining({ code: "VOIDED_FAMILY_BILL_PART_COVERED", correlationKey: "voided-family-bill-part-covered:c", localId: "c" }));
    expect(world.order).toEqual(["pause", "read family", "lock c", "read facts", "commit"]);
    // Told already: the next look reports no change of its own.
    expect(log.info).toHaveBeenCalledOnce();
    raiseTask.mockResolvedValueOnce(false);
    await seasonLook();
    expect(log.info).toHaveBeenCalledOnce();
    // Cleared once, then part covered: the debt is brought back first.
    books.set("c", { state: "cleared", holdsPayment: false });
    await settleRow();
    expect(restored()).toEqual(["c"]);
  });

  it("counts only members still with the club, and tells nobody where only one who has left has no invoice", async () => {
    const [covered, left] = [{ row: "sam", onInvoice: "family" }, { row: "tom", contact: "toms", left: true }];
    voidedBill("c", [covered, left]);
    await seasonLook();
    expect([raiseTask.mock.calls, cleared()]).toEqual([[], []]);
    voidedBill("d", [covered, left, { row: "ann", contact: "anns" }]);
    await seasonLook();
    expect(raiseTask).toHaveBeenCalledOnce();
    expect(raiseTask.mock.calls[0]![1].message).toContain("found none for 1 member who is still with the club");
  });

  describe("closes the open task once it asks for nothing", () => {
    const partCovered = (...ann: Covered[]) => { voidedBill("c", [{ row: "sam", onInvoice: "family" }, ...ann]); world.openTasks.add("voided-family-bill-part-covered:c"); };
    const ann = { row: "ann", contact: "anns" };

    it.each<[string, () => void]>([
      ["the one left out is marked paid by hand", () => partCovered({ ...ann, marked: true })],
      ["the one left out has left", () => partCovered({ ...ann, left: true })],
      ["nobody is covered any more", () => { partCovered(ann); world.xero.set("family", invoice({ status: Invoice.StatusEnum.VOIDED })); }],
    ])("%s: under the charge's row, only in the season's look, and the debt is not touched", async (_name, given) => {
      given();
      await settleRow();
      expect([closeTasks.mock.calls, database.$transaction.mock.calls]).toEqual([[], []]);
      world.order = [];
      await seasonLook();
      expect(closeTasks).toHaveBeenCalledExactlyOnceWith(database, expect.objectContaining({ correlationKeys: ["voided-family-bill-part-covered:c"] }));
      expect(world.order.filter((step) => step !== "pause" && step !== "read family")).toEqual(["lock c", "read facts", "commit"]);
      expect([cleared(), restored(), raiseTask.mock.calls]).toEqual([[], [], []]);
      // Closed: a later look opens nothing for it.
      world.openTasks.clear();
      await seasonLook();
      expect(database.$transaction).toHaveBeenCalledOnce();
    });

    it("but not while it still asks for something, or one of them is not known", async () => {
      partCovered(ann);
      await seasonLook();
      world.xero.set("family", "down");
      await seasonLook();
      expect(closeTasks).not.toHaveBeenCalled();
    });

    it("nor when the one left out is unmarked before the charge is held", async () => {
      partCovered({ ...ann, marked: true });
      lockSubscriptionCharges.mockImplementationOnce(async () => { (world.charges[0]!.coverage as { subscription: Record<string, unknown> }[])[1]!.subscription.manuallyMarkedPaidAt = null; });
      await seasonLook();
      expect(closeTasks).not.toHaveBeenCalled();
    });
  });

  it("neither raises nor closes a task about a member whose own check failed in this refresh, but still settles the debt", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }, { row: "ann", contact: "anns" }]);
    voidedBill("d", [{ row: "tom", onInvoice: "family" }, { row: "kid", contact: "kids", left: true }]);
    voidedBill("e", [{ row: "joe", onInvoice: "family" }]);
    world.openTasks.add("voided-family-bill-part-covered:d");
    await seasonLook(undefined, SEASON, ["ann-member", "tom-member", "joe-member"]);
    expect([raiseTask.mock.calls, closeTasks.mock.calls.length, cleared()]).toEqual([[], 1, ["e"]]);
    await seasonLook(undefined, SEASON, ["somebody-else"]);
    expect([raiseTask.mock.calls.length, closeTasks.mock.calls.length]).toEqual([1, 2]);
  });

  it("says when each look that failed is made again: a member's at the day's look, the season's at the next refresh", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    clearCoveredVoidedCharge.mockRejectedValue(new Error("deadlock"));
    await settleRow();
    expect(log.error.mock.lastCall![1]).toContain("the season's next daily look asks again");
    await seasonLook();
    expect(log.error.mock.lastCall![1]).toContain("the next membership refresh asks again");
  });

  it("asks Xero nothing about a bill marked paid by hand or holding a payment, and still brings a cleared one back for the mark", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family", marked: true }]);
    voidedBill("d", [{ row: "ann", onInvoice: "family", marked: true }], {}, "cleared");
    voidedBill("e", [{ row: "tom", onInvoice: "family" }]);
    books.set("e", { state: "owed", holdsPayment: true });
    expect(await seasonLook()).toEqual({});
    expect([readsOf(), cleared(), restored()]).toEqual([[], [], ["d"]]);
  });

  it("an invoice the app raised for a charge or a joining fee, its id never saved, is known by the reference Xero shows", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    world.charges.push({ id: "anns", xeroInvoiceId: null, invoiceReference: "MEMSUB-anns", coverage: [] });
    for (const reference of ["MEMSUB-anns", "Entrance fee (Adult) - ann"]) {
      world.xero.set("family", invoice({ reference }));
      await settleRow();
      expect(cleared()).toEqual([]);
    }
    world.xero.set("family", invoice({ reference: "Family subscription" }));
    await settleRow();
    expect(cleared()).toEqual(["c"]);
  });

  it("tells nobody where no member is covered", async () => {
    voidedBill("c", [{ row: "sam" }, { row: "ann", contact: "anns" }]);
    await seasonLook();
    expect([raiseTask.mock.calls, database.$transaction.mock.calls]).toEqual([[], []]);
  });

  it("finds the bills an invoice may touch by the row that names it, and by any link, retired ones too", async () => {
    voidedBill("named", [{ row: "a", onInvoice: "family" }]);
    voidedBill("linked", [{ row: "b" }]);
    otherLink("b", "family");
    voidedBill("retired", [{ row: "c" }], {}, "cleared");
    otherLink("c", "family", false);
    voidedBill("unrelated", [{ row: "d", onInvoice: "else" }]);
    world.xero.set("else", invoice());
    await settleVoidedChargesOnInvoice("family");
    expect([cleared().sort(), restored()]).toEqual([["linked", "named"], ["retired"]]);
  });

  it("asks only of the member and season named, or of the whole season", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    voidedBill("old", [{ row: "sam-last-year", onInvoice: "family" }], { seasonYear: 2025 });
    await settleVoidedChargesOfRow({ memberId: "sam-member", seasonYear: 2025 });
    expect(cleared()).toEqual([]);
    await settleVoidedChargesOfRow({ memberId: "sam-member", seasonYear: SEASON });
    expect(cleared()).toEqual(["c"]);
    await seasonLook(undefined, 2027);
    expect(cleared()).toEqual(["c"]);
  });

  it("never throws: one bill's fault does not stop the next, and a database that is away is logged", async () => {
    voidedBill("bad", [{ row: "a", onInvoice: "family" }]);
    voidedBill("good", [{ row: "b", onInvoice: "family" }]);
    clearCoveredVoidedCharge.mockRejectedValueOnce(new Error("deadlock"));
    await expect(seasonLook()).resolves.toEqual({ bad: { asked: 1, invoiceIds: [] } });
    expect([cleared(), books.get("bad")?.state, books.get("good")?.state]).toEqual([["bad", "good"], "owed", "cleared"]);
    expect(log.error).toHaveBeenCalledTimes(1);
    database.membershipSubscriptionCharge.findMany.mockRejectedValue(new Error("away"));
    database.xeroObjectLink.findMany.mockRejectedValue(new Error("away"));
    await expect(settleRow()).resolves.toBeUndefined();
    await expect(seasonLook()).resolves.toBeNull();
    await expect(settleVoidedChargesOnInvoice("family")).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(4);
  });

  it("a club whose journal is paused changes nothing", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    const doors = await import("./support/subscription-doors-double");
    const inactive = vi.spyOn(doors, "isBookingJournalInactive").mockReturnValue(true as false);
    try { await settleRow(); } finally { inactive.mockRestore(); }
    expect(resolveSubscriptionMoneyPostingContext).toHaveBeenCalled();
    expect(database.$transaction).not.toHaveBeenCalled();
  });
});

describe("the season's look, through a day (ALP-1396)", () => {
  /** What one refresh after another asks Xero, each given what the last returned. */
  async function day(refreshes: number) {
    let again: VoidedBillsToAskAgain | undefined;
    const asked: string[][] = [];
    for (let n = 0; n < refreshes; n += 1) {
      world.order = [];
      again = (await seasonLook(again))!;
      asked.push(readsOf());
    }
    return { asked, again };
  }

  it("asks four times at most for an invoice that never answers, and never again for the others", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "stuck" }], {}, "cleared");
    voidedBill("d", [{ row: "tom", onInvoice: "family" }], {}, "cleared");
    world.xero.set("stuck", "down");
    const { asked, again } = await day(7);
    expect(asked).toEqual([["read stuck", "read family"], ["read stuck"], ["read stuck"], ["read stuck"], [], [], []]);
    expect(again).toEqual({});
    expect(log.warn).toHaveBeenCalledWith({ chargeId: "c", invoiceIds: ["stuck"] }, expect.stringContaining("asked again tomorrow"));
  });

  it("leaves a bill's answered invoices alone until the missing answer comes, then reads what it needs and settles", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "stuck" }, { row: "ann", onInvoice: "family" }]);
    world.xero.set("stuck", "down");
    const first = (await seasonLook())!;
    expect([readsOf(), first]).toEqual([["read stuck", "read family"], { c: { asked: 1, invoiceIds: ["stuck"] } }]);
    world.order = [];
    const second = (await seasonLook(first))!;
    expect([readsOf(), second]).toEqual([["read stuck"], { c: { asked: 2, invoiceIds: ["stuck"] } }]);
    world.xero.set("stuck", invoice());
    expect(await seasonLook(second)).toEqual({});
    expect(cleared()).toEqual(["c"]);
  });

  it("is not left waiting for an answer that could change nothing", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }], {}, "cleared");
    otherLink("sam", "stuck");
    world.xero.set("stuck", "down");
    expect(await seasonLook()).toEqual({});
  });

  it("asks again after a clear Xero did not answer the second look for, and brings the debt back then", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    let reads = 0;
    world.xero.set("family", () => { reads += 1; if (reads === 2) throw new Error("no answer"); return invoice(reads > 2 ? { amountCredited: 300 } : {}); });
    const again = (await seasonLook())!;
    expect([cleared(), restored(), again]).toEqual([["c"], [], { c: { asked: 1, invoiceIds: ["family"] } }]);
    expect(await seasonLook(again)).toEqual({});
    expect(restored()).toEqual(["c"]);
  });

  it("sends nothing, and waits for nothing, while the app is resting its calls to Xero; those looks are not counted", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    paused.now = true;
    let again = (await seasonLook())!;
    for (let n = 0; n < 5; n += 1) again = (await seasonLook(again))!;
    expect([world.order, again]).toEqual([[], { c: { asked: 0, invoiceIds: ["family"] } }]);
    paused.now = false;
    expect(await seasonLook(again)).toEqual({});
    expect(cleared()).toEqual(["c"]);
  });

  it("each request is paced and sent once; an officer's own look waits for nothing", async () => {
    voidedBill("c", [{ row: "sam", onInvoice: "family" }]);
    await seasonLook();
    expect(world.order.filter((step) => step === "pause" || step === "read family")).toEqual(["pause", "read family", "pause", "read family"]);
    expect(callOptions.mock.calls.map(([options]) => options.maxRetries)).toEqual([0, 0]);
    voidedBill("d", [{ row: "tom", onInvoice: "family" }]);
    world.order = [];
    callOptions.mockClear();
    await settleRow("tom");
    expect(world.order).not.toContain("pause");
    expect(callOptions.mock.calls.map(([options]) => options.maxRetries)).toEqual([1, 1]);
  });

  it("what is left to ask is read back from the sync's cursor as it was saved, and anything else is dropped", () => {
    const left = { c: { asked: 2, invoiceIds: ["stuck"] } };
    expect(getXeroSyncCursorMetadata(JSON.parse(JSON.stringify({ voidedBillsToAskAgain: left }))).voidedBillsToAskAgain).toEqual(left);
    expect(getXeroSyncCursorMetadata({ voidedBillsToAskAgain: { a: null, b: { asked: "2", invoiceIds: [] }, c: { asked: 1 }, d: { asked: 1, invoiceIds: ["x", 3] } } }).voidedBillsToAskAgain).toEqual({ d: { asked: 1, invoiceIds: ["x"] } });
    expect(getXeroSyncCursorMetadata({}).voidedBillsToAskAgain).toEqual({});
  });
});

describe("what the app's own records may name as cover", () => {
  const candidates = async () => Object.fromEntries(await readCoverCandidates(database as never, ["sam", "ann"]));
  const appCharge = (xeroInvoiceId: string) => world.charges.push({ id: `for-${xeroInvoiceId}`, xeroInvoiceId, coverage: [] });

  it("the row's own invoice and its active others, once each", async () => {
    world.rows.push({ id: "sam", xeroInvoiceId: "a" }, { id: "ann", xeroInvoiceId: null });
    otherLink("sam", "a");
    otherLink("sam", "b");
    expect(await candidates()).toEqual({ sam: ["a", "b"], ann: [] });
  });
  it("the invoice it was last linked to, though the row was since cleared for an exempt member, until a void retires it", async () => {
    world.rows.push({ id: "sam", xeroInvoiceId: null }, { id: "ann", xeroInvoiceId: null });
    otherLink("sam", "a", true, "SUBSCRIPTION_INVOICE");
    otherLink("ann", "a", false, "SUBSCRIPTION_INVOICE");
    otherLink("ann", "b", true, "ONLINE_COPY");
    // Moved off it onto the app's own, which keeps it as an other invoice: still cover.
    otherLink("sam", "c", false, "SUBSCRIPTION_INVOICE");
    otherLink("sam", "c");
    expect(await candidates()).toEqual({ sam: ["a", "c"], ann: [] });
  });
  it("never one retired for that row, even while the row still names it, though it may still cover another", async () => {
    world.rows.push({ id: "sam", xeroInvoiceId: "a" }, { id: "ann", xeroInvoiceId: "a" });
    otherLink("sam", "a", false);
    expect(await candidates()).toEqual({ sam: [], ann: ["a"] });
  });
  it("never one recorded for another purpose, nor any the app raised for a charge, such as Ann's bill sent to Sam", async () => {
    world.rows.push({ id: "sam", xeroInvoiceId: "anns-bill" });
    otherLink("sam", "joining");
    otherLink("sam", "season");
    world.links.push({ xeroObjectId: "joining", xeroObjectType: "INVOICE", role: "ENTRANCE_FEE_INVOICE" }, { xeroObjectId: "season", xeroObjectType: "INVOICE", role: "SUBSCRIPTION_INVOICE" });
    appCharge("anns-bill");
    expect((await candidates()).sam).toEqual(["season"]);
  });
  it("a bill is replaced once a later one covers any of its members", () => {
    const covering = (...newest: string[]) => ({ id: "c", coverage: newest.map((chargeId) => ({ subscription: { chargeCoverage: [{ chargeId }] } })) });
    expect([covering("c"), covering("c", "c"), covering("c", "later")].map(isReplacedByLaterCharge)).toEqual([false, false, true]);
  });
});
