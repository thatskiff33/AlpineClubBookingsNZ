/**
 * A joining fee's row, its one live invoice and the sweep behind them (ALP-1394, `INV-MONEY-063`), on the
 * in-memory journal with the real doors, plan builder and store. What these decide is proved here;
 * `joining-fee-ledger.realdb.test.ts` proves the same paths, their locks and races on PostgreSQL.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JoiningFeeMemoryDb } from "./support/joining-fee-memory-db";
import { memberMoneyTestContext } from "./support/member-money-fixtures";

const h = vi.hoisted(() => ({
  held: {} as { db: { client: Record<PropertyKey, unknown> } }, journal: vi.fn(), terms: vi.fn(), getInvoice: vi.fn(), enqueue: vi.fn(), claim: vi.fn(), reconcile: vi.fn(), budget: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_, key) => h.held.db.client[key] }) }));
vi.mock("@/lib/logger", () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/member-money/doors", async (original) => ({ ...((await original()) as typeof import("@/lib/member-money/doors")), resolveSubscriptionMoneyPostingContext: h.journal }));
vi.mock("@/lib/xero-mappings", () => ({ getJoiningFeeTerms: h.terms }));
vi.mock("@/lib/xero-api-client", () => ({ callXeroApi: (call: () => unknown) => call(), getAuthenticatedXeroClient: async () => ({ tenantId: "t", xero: { accountingApi: { getInvoice: h.getInvoice } } }) }));
vi.mock("@/lib/xero-operation-outbox", () => ({ enqueueXeroEntranceFeeInvoiceOperation: h.enqueue }));
vi.mock("@/lib/financial-year-server", () => ({ clubCurrentSeasonYear: async () => 2026 }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
vi.mock("@/lib/member-lifecycle-lock", () => ({ acquireMemberLifecycleLocks: vi.fn(async () => undefined) }));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: async () => ({}) }));
vi.mock("@/lib/xero-api-usage", () => ({ xeroDailyBudgetAllowsDeferrableCall: h.budget }));
vi.mock("@/lib/xero-inbound/invoice", () => ({ reconcileXeroInvoice: h.reconcile }));
vi.mock("@/lib/xero-inbound/deleted-payment-links", () => ({
  claimRecheckSlot: h.claim, DEFERRABLE_XERO_READ: {}, DELETED_PAYMENT_RECHECK_MIN_INTERVAL_MS: 1,
  deferrableXeroFailure: (error: { called?: boolean }) => (error.called === undefined ? null : { called: error.called }),
}));

import { postJoiningFeeCharge, recordPastJoiningFee, resolveJoiningFeeCharge, type JoiningFeeCharge } from "@/lib/joining-fee-charge";
import { ensureJoiningFeeCharge, INVOICE_ALREADY_LINKED_REASON, joiningFeeToInvoice, recordJoiningFeeInvoice, repairJoiningFeeOfInvoice, stampJoiningFeeInvoice } from "@/lib/joining-fee-invoice";
import { chargeJoiningFeeLater, joiningFeeLaterRefusal } from "@/lib/joining-fee-later-charge";
import { acquireMemberLifecycleLocks } from "@/lib/member-lifecycle-lock";
import { joiningFeeMergeCollisions, joiningFeeMergeWarnings, lockJoiningFeesOfMerge, repairJoiningFeesOfMerge } from "@/lib/member-merge-joining-fee";
import { readJoiningFeeCensus } from "@/lib/member-money/internal/joining-fee-census";
import { sweepJoiningFeeInvoices } from "@/lib/xero-inbound/joining-fee-sweep";

const context = memberMoneyTestContext();
const schedule = { seasonYear: 2026, asOf: new Date("2026-07-01T00:00:00Z") };
const NOW = new Date("2026-07-01T00:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
let db: JoiningFeeMemoryDb;
let tx: Prisma.TransactionClient;

beforeEach(() => {
  vi.clearAllMocks();
  db = new JoiningFeeMemoryDb();
  tx = db.client as unknown as Prisma.TransactionClient;
  h.held.db = db as never;
  h.journal.mockResolvedValue(context);
  h.terms.mockResolvedValue({ category: "ADULT", amountCents: 7_500 });
  h.enqueue.mockResolvedValue({ queueOperationId: "op", message: "queued" });
  h.claim.mockResolvedValue(true);
  h.budget.mockResolvedValue(true);
  h.reconcile.mockImplementation(async (invoiceId: string) => recordJoiningFeeInvoice(read(invoiceId, paid[invoiceId] ?? [])));
  paid = {};
});

let paid: Record<string, [string, number, string?][]>;
const read = (invoiceID: string, payments: [string, number, string?][], status = "AUTHORISED") => ({
  tenantId: "t", invoice: { invoiceID, status, currencyCode: "NZD", payments: payments.map(([paymentID, amount, state = "AUTHORISED"]) => ({ paymentID, amount, status: state, date: "2026-07-01" })) } as never,
});
const resolve = (memberId: string, amountCents?: number) => resolveJoiningFeeCharge(memberId, { store: tx, amountCents, ...schedule });
const post = (memberId: string, fee: JoiningFeeCharge) => postJoiningFeeCharge(tx, context, { memberId, fee, actorMemberId: "officer", source: "APPROVAL", ...schedule });
const charge = async (memberId: string) => { db.seed("member", { id: memberId }); return post(memberId, await resolve(memberId)); };
const stamp = (feeId: string, id: string, metadata = {}) => stampJoiningFeeInvoice(tx, feeId, { id, number: null, url: null, metadata });
const invoiced = async (memberId: string, invoiceId = `inv-${memberId}`) => { await charge(memberId); await stamp(memberId, invoiceId); return invoiceId; };
const row = (id: string) => db.rows("memberJoiningFeeCharge", { id })[0]!;
const activeLinks = (xeroObjectId: string) => db.rows("xeroObjectLink", { xeroObjectId, xeroObjectType: "INVOICE", active: true }).length;
const memberLink = (memberId: string, xeroObjectId: string, metadata: object | null = null) => db.seed("xeroObjectLink", { id: `m-${memberId}-${xeroObjectId}`, localModel: "Member", localId: memberId, xeroObjectType: "INVOICE", xeroObjectId, role: "ENTRANCE_FEE_INVOICE", metadata });
const operation = (localId: string, xeroObjectId: string, reason?: string) => db.seed("xeroSyncOperation", { id: `op-${localId}-${xeroObjectId}`, localModel: "Member", localId, xeroObjectType: "INVOICE", xeroObjectId, responsePayload: reason ? { reason } : {} });
/** As an earlier release left it: R19, and no row. */
const dropRow = (id: string) => { const rows = db.tables.memberJoiningFeeCharge!; rows.splice(rows.findIndex((one) => one.id === id), 1); };
const paymentLink = (paymentId: string) => db.rows("xeroObjectLink", { xeroObjectType: "PAYMENT", xeroObjectId: paymentId });
/** As the deleted-payment check leaves it once Xero confirms the payment gone. */
const retire = (paymentId: string) => { paymentLink(paymentId)[0]!.active = false; };
const balance = (memberId: string) => db.rows("memberMoneyLine", { account: "MEMBER_RECEIVABLE", memberId }).reduce((sum, line) => sum + (line.side === "DEBIT" ? 1 : -1) * (line.amountCents as number), 0);
const census = async () => { const { faults, information } = await readJoiningFeeCensus(tx); return [...faults, ...information].map((one) => [one.kind, one.chargeId, one.cents]); };

describe("what a joining fee comes to (ALP-1394)", () => {
  it("is charged once at its own amount, whatever is asked for or scheduled later", async () => {
    expect(await charge("sam")).toMatchObject({ kind: "owed", feeAmountCents: 7_500 });
    h.terms.mockResolvedValue({ category: "ADULT", amountCents: 9_000 });
    expect(await resolve("sam")).toMatchObject({ kind: "owed", feeAmountCents: 7_500 });
    expect(await resolve("sam", 9_000)).toMatchObject({ kind: "refused", message: expect.stringContaining("different amount") });
    // A second charge that resolved before the first committed answers with the first.
    expect(await post("sam", { kind: "owed", feeAmountCents: 7_500, category: "ADULT" })).toMatchObject({ kind: "owed", feeAmountCents: 7_500 });
    expect(balance("sam")).toBe(7_500);
    await stamp("sam", "inv");
    expect((await resolve("sam")).kind).toBe("already-invoiced");
  });

  it("keeps an exempt record, and says why: as an organisation, or as recorded", async () => {
    h.terms.mockResolvedValue({ category: "ADULT", amountCents: null, exempt: true });
    expect(await charge("school")).toMatchObject({ kind: "exempt", message: expect.stringContaining("Organisations and schools") });
    expect(await resolve("school")).toMatchObject({ kind: "exempt", message: expect.stringContaining("Organisations and schools") });
    h.terms.mockResolvedValue({ category: "ADULT", amountCents: 7_500 });
    expect(await resolve("school", 5_000)).toMatchObject({ kind: "exempt", message: expect.stringContaining("recorded as exempt") });
    expect([balance("school"), await joiningFeeToInvoice("school", null)]).toEqual([0, expect.objectContaining({ chargedCents: null, twoFees: false, invoice: null })]);
  });

  it("charges nothing where no fee is set, or an older invoice is linked", async () => {
    h.terms.mockResolvedValue({ category: "ADULT", amountCents: null });
    expect((await charge("sam")).kind).toBe("not-configured");
    memberLink("old", "inv-old");
    expect((await resolve("old")).kind).toBe("already-invoiced");
    expect([db.tables.memberJoiningFeeCharge!.length, await joiningFeeToInvoice("sam", null)]).toEqual([0, null]);
  });

  it("the copy-in's door records an old fee once, and refuses an invoice another fee names or one recorded as void", async () => {
    const copy = (memberId: string, id: string) => recordPastJoiningFee(tx, context, { memberId, chargedCents: 6_000, chargedAt: daysAgo(300), invoice: { id, number: null, url: null, metadata: {} } });
    expect([await copy("sam", "past"), await copy("sam", "past"), balance("sam")]).toEqual([true, false, 6_000]);
    await expect(copy("jo", "past")).rejects.toThrow("another fee's");
    memberLink("kim", "gone", { status: "VOIDED" });
    await expect(copy("kim", "gone")).rejects.toThrow("it is void");
  });
});

describe("a fee's one live invoice (ALP-1394)", () => {
  it("takes its payments, and a deleted one back", async () => {
    const invoiceId = await invoiced("sam");
    await recordJoiningFeeInvoice(read(invoiceId, [["a", 30], ["b", 45]]));
    expect(balance("sam")).toBe(0);
    await recordJoiningFeeInvoice(read(invoiceId, [["a", 30, "DELETED"], ["b", 45]]));
    expect([balance("sam"), row("sam").invoiceReadAt]).toEqual([3_000, NOW]);
  });

  it("links every payment it records to the fee and the invoice, so one deleted later can be missed", async () => {
    const invoiceId = await invoiced("sam");
    db.seed("xeroObjectLink", { id: "known", localModel: "MemberJoiningFeeCharge", localId: "sam", xeroObjectType: "PAYMENT", xeroObjectId: "a", role: "JOINING_FEE_PAYMENT", active: true, metadata: { amountCents: 3_000 } });
    const both = read(invoiceId, [["a", 30], ["b", 45], ["gone", 5, "DELETED"]]);
    await recordJoiningFeeInvoice({ ...both, invoice: { ...both.invoice as object, invoiceNumber: "INV-1" } as never });
    // What a fuller read recorded about one is kept.
    expect(paymentLink("a")).toEqual([expect.objectContaining({ id: "known", xeroObjectNumber: "INV-1", metadata: { amountCents: 3_000, invoiceId } })]);
    expect(paymentLink("b")).toEqual([expect.objectContaining({ localModel: "MemberJoiningFeeCharge", localId: "sam", role: "JOINING_FEE_PAYMENT", active: true, metadata: { invoiceId } })]);
    expect(paymentLink("gone")).toEqual([]);
    retire("b");
    await recordJoiningFeeInvoice(read(invoiceId, [["a", 30]]));
    expect(balance("sam")).toBe(4_500);
  });

  it("is taken off by a void, which leaves the debt, and no later event or stamp puts it back", async () => {
    const invoiceId = await invoiced("sam");
    await recordJoiningFeeInvoice(read(invoiceId, [["a", 75]]));
    await recordJoiningFeeInvoice(read(invoiceId, [], "VOIDED"));
    expect([balance("sam"), row("sam").xeroInvoiceId, activeLinks(invoiceId)]).toEqual([7_500, null, 0]);
    await recordJoiningFeeInvoice(read(invoiceId, [["a", 75]]));
    expect([balance("sam"), await stamp("sam", invoiceId), (await joiningFeeToInvoice("sam", null))!.voidedInvoiceIds]).toEqual([7_500, "void", [invoiceId]]);
  });

  it("turned on again by an earlier release's worker, a voided one is turned off and the fee is owed an invoice", async () => {
    const invoiceId = await invoiced("sam");
    await recordJoiningFeeInvoice(read(invoiceId, [], "VOIDED"));
    Object.assign(db.rows("xeroObjectLink", { localModel: "Member", xeroObjectId: invoiceId })[0]!, { active: true, metadata: { feeAmountCents: 7_500 } });
    expect([(await resolve("sam")).kind, activeLinks(invoiceId), row("sam").xeroInvoiceId]).toEqual(["owed", 0, null]);
  });

  it("is not another fee's, nor a second one", async () => {
    await invoiced("sam");
    await charge("jo");
    expect([await stamp("jo", "inv-sam"), await stamp("sam", "second"), row("jo").xeroInvoiceId, row("sam").xeroInvoiceId]).toEqual(["other", "other", null, "inv-sam"]);
  });

  it("keeps one operation's voided invoice from being made twice", async () => {
    await charge("sam");
    await stamp("sam", "inv", { operationId: "op-1" });
    await recordJoiningFeeInvoice(read("inv", [], "VOIDED"));
    expect([(await joiningFeeToInvoice("sam", "op-1"))!.invoice?.xeroObjectId, (await joiningFeeToInvoice("sam", "op-2"))!.invoice]).toEqual(["inv", null]);
  });

  it("records nothing for an invoice no fee names, one without an id, one taken off meanwhile, or a paused journal", async () => {
    await invoiced("sam");
    await recordJoiningFeeInvoice(read("unknown", [["a", 75]]));
    await recordJoiningFeeInvoice({ tenantId: "t", invoice: {} as never });
    h.journal.mockResolvedValueOnce({ inactive: "unusable-currency", detail: "test" });
    await recordJoiningFeeInvoice(read("inv-sam", [["a", 75]]));
    h.journal.mockImplementationOnce(async () => { row("sam").xeroInvoiceId = null; return context; });
    await recordJoiningFeeInvoice(read("inv-sam", [["a", 75]]));
    expect([balance("sam"), row("sam").invoiceReadAt]).toEqual([7_500, null]);
  });
});

describe("what an earlier release left (ALP-1394)", () => {
  it("a fee with no row gets one from its R19, and the invoice its own operation made", async () => {
    await charge("sam");
    dropRow("sam");
    expect(await census()).toEqual([["JOINING_FEE_WITHOUT_ROW", "sam", 7_500]]);
    memberLink("sam", "inv");
    operation("sam", "inv");
    expect([await repairJoiningFeeOfInvoice("inv"), await repairJoiningFeeOfInvoice("inv"), await repairJoiningFeeOfInvoice("nobody's")]).toEqual([true, true, false]);
    expect(row("sam")).toMatchObject({ chargedCents: 7_500, source: "LEDGER", xeroInvoiceId: "inv" });
  });

  it("an exempt one is not listed as missing its row", async () => {
    h.terms.mockResolvedValue({ category: "ADULT", amountCents: null, exempt: true });
    await charge("school");
    dropRow("school");
    expect(await census()).toEqual([]);
  });

  it("an invoice its operation only found linked is not recorded, and the census lists the fee", async () => {
    await charge("sam");
    memberLink("sam", "inv");
    operation("sam", "inv", INVOICE_ALREADY_LINKED_REASON);
    expect([await repairJoiningFeeOfInvoice("inv"), row("sam").xeroInvoiceId, await census()]).toEqual([false, null, [["JOINING_FEE_INVOICE_UNNAMED", "sam", 7_500]]]);
  });
});

describe("two members merged (ALP-1394)", () => {
  const pair = { masterId: "kept", loserId: "dup" };
  const moved = () => { row("dup").memberId = "kept"; };

  it("warns of two fees and counts them for the preview's token, with or without a row", async () => {
    await charge("kept");
    expect([await joiningFeeMergeWarnings(tx, pair), await joiningFeeMergeCollisions(tx, pair)]).toEqual([[], []]);
    await charge("dup");
    dropRow("dup");
    expect([(await joiningFeeMergeWarnings(tx, pair)).length, await joiningFeeMergeCollisions(tx, pair)]).toEqual([1, [expect.objectContaining({ count: 2 })]]);
    await lockJoiningFeesOfMerge(tx, pair);
    await repairJoiningFeesOfMerge(tx, pair);
    expect(row("dup").chargedCents).toBe(7_500);
  });

  it("says what becomes of the duplicate's invoice link", async () => {
    memberLink("dup", "inv-dup");
    expect((await joiningFeeMergeWarnings(tx, pair))[0]).toContain("re-pointed to the master");
    memberLink("kept", "inv-kept");
    expect((await joiningFeeMergeWarnings(tx, pair))[0]).toContain("deactivated");
  });

  it("neither fee is invoiced again, and both are listed", async () => {
    await charge("kept");
    await charge("dup");
    moved();
    expect(await resolve("kept")).toMatchObject({ kind: "refused", message: expect.stringContaining("two joining fees") });
    expect((await joiningFeeToInvoice("kept", null))!.twoFees).toBe(true);
    expect(await census()).toEqual([["TWO_JOINING_FEES", "dup", 7_500], ["TWO_JOINING_FEES", "kept", 7_500]]);
  });

  it("an invoice made meanwhile for one fee leaves the member's link to the other's", async () => {
    await invoiced("kept");
    await charge("dup");
    moved();
    expect([await stamp("dup", "inv-dup"), activeLinks("inv-kept"), activeLinks("inv-dup")]).toEqual(["stamped", 2, 1]);
    expect((await joiningFeeToInvoice("kept", null))).toMatchObject({ twoFees: false, invoice: { xeroObjectId: "inv-dup" } });
  });
});

describe("an officer's later invoice (ALP-1394)", () => {
  const later = (amountCents?: number) => chargeJoiningFeeLater("sam", { createdByMemberId: "officer", amountCents });

  it("charges the fee and queues its invoice together, holding the member's lifecycle key first", async () => {
    await later();
    expect([balance("sam"), row("sam").source]).toEqual([7_500, "LATER_INVOICE"]);
    expect(acquireMemberLifecycleLocks).toHaveBeenCalledExactlyOnceWith(db.client, ["sam"]);
    expect(h.enqueue).toHaveBeenCalledWith("sam", expect.objectContaining({ fee: expect.objectContaining({ kind: "owed", feeAmountCents: 7_500 }), store: db.client }));
    expect(h.getInvoice).not.toHaveBeenCalled();
  });

  it("takes off an invoice voided without the app knowing, and asks again at the same amount", async () => {
    await invoiced("sam", "inv");
    h.getInvoice.mockResolvedValueOnce({ body: { invoices: [] } });
    expect(await joiningFeeLaterRefusal("sam", 9_000)).toBeNull();
    h.getInvoice.mockResolvedValue({ body: { invoices: [read("inv", [], "VOIDED").invoice] } });
    expect(await joiningFeeLaterRefusal("sam", 9_000)).toContain("different amount");
    await later();
    expect(h.enqueue).toHaveBeenLastCalledWith("sam", expect.objectContaining({ fee: expect.objectContaining({ kind: "owed" }) }));
    expect(balance("sam")).toBe(7_500);
  });
});

describe("the sweep (ALP-1394)", () => {
  const sweep = () => sweepJoiningFeeInvoices();
  const asked = () => h.reconcile.mock.calls.map(([invoiceId]) => invoiceId);

  it("does nothing while the journal is paused or its slot is taken", async () => {
    await invoiced("sam");
    h.journal.mockResolvedValueOnce({ inactive: "unusable-currency", detail: "test" });
    expect((await sweep()).skipped).toBe(true);
    h.claim.mockResolvedValueOnce(false);
    expect((await sweep()).skipped).toBe(true);
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("makes the row an earlier release did not, and names the invoice its operation made", async () => {
    await charge("sam");
    dropRow("sam");
    memberLink("sam", "inv");
    operation("sam", "inv");
    paid.inv = [["a", 75]];
    expect(await sweep()).toEqual({ repaired: 1, read: 1, failed: 0 });
    expect(balance("sam")).toBe(0);
  });

  it("posts a fee charged while the journal was paused, then reads its invoice again though it was read since", async () => {
    db.seed("memberJoiningFeeCharge", { id: "sam", memberId: "sam", chargedCents: 7_500, chargedAt: daysAgo(3), source: "APPROVAL", xeroInvoiceId: "inv", invoiceReadAt: daysAgo(1) });
    expect(await census()).toEqual([["JOINING_FEE_WITHOUT_EVENT", "sam", 7_500]]);
    paid.inv = [["a", 75]];
    expect(await sweep()).toEqual({ repaired: 1, read: 1, failed: 0 });
    expect([balance("sam"), await census()]).toEqual([0, []]);
  });

  it("leaves an unposted fee whose member was merged away to the census, and counts a repair that fails", async () => {
    db.seed("memberJoiningFeeCharge", { id: "gone", memberId: "kept", chargedCents: 7_500, chargedAt: NOW, source: "APPROVAL" });
    expect((await sweep()).failed).toBe(0);
    expect(balance("gone")).toBe(0);
    db.seed("memberJoiningFeeCharge", { id: "bad", memberId: "bad", chargedCents: -1, chargedAt: NOW, source: "APPROVAL" });
    expect((await sweep()).failed).toBe(1);
  });

  it.each([["answers 503 or 408 for", { called: true }, { read: 0, failed: 0 }], ["cannot find", {}, { read: 1, failed: 1 }]])("an invoice Xero %s goes behind the others", async (_name, failure, outcome) => {
    await invoiced("a");
    await invoiced("b");
    h.reconcile.mockImplementationOnce(async () => { throw Object.assign(new Error("no answer"), failure); });
    expect(await sweep()).toMatchObject(outcome);
    expect(row("a").invoiceReadAt).toEqual(daysAgo(6));
    await sweep();
    // Asked about again only once it is a week old.
    expect(asked()).toEqual(["inv-a", "inv-b"]);
  });

  it("a paid fee whose read failed is asked about again in a day, not four weeks, and one holding a deleted payment stays behind the owed", async () => {
    for (const id of ["paid", "retired"]) { await invoiced(id); await recordJoiningFeeInvoice(read(`inv-${id}`, [[`p-${id}`, 75]])); }
    row("paid").invoiceReadAt = daysAgo(28);
    retire("p-retired");
    h.reconcile.mockRejectedValue(new Error("no answer"));
    expect((await sweep()).failed).toBe(2);
    expect([row("paid").invoiceReadAt, row("retired").invoiceReadAt]).toEqual([daysAgo(27), daysAgo(6)]);
    h.reconcile.mockClear();
    await sweep();
    expect(asked()).toEqual(["inv-retired"]);
    // A day on.
    row("paid").invoiceReadAt = daysAgo(28);
    h.reconcile.mockClear();
    await sweep();
    expect(asked()).toEqual(["inv-retired", "inv-paid"]);
  });

  it("stops without moving an invoice Xero was never asked about, or when the day's calls are spent", async () => {
    await invoiced("a");
    h.reconcile.mockImplementationOnce(async () => { throw Object.assign(new Error("daily limit"), { called: false }); });
    await sweep();
    h.budget.mockResolvedValueOnce(false);
    await sweep();
    expect([asked(), row("a").invoiceReadAt]).toEqual([["inv-a"], null]);
  });

  it("reads what is owed or holds a deleted payment first, then a paid fee four weeks on, five at most", async () => {
    for (const id of ["paid", "paid-lately", "retired", "owed-a", "owed-b", "owed-c", "owed-lately"]) await invoiced(id);
    for (const id of ["paid", "paid-lately", "retired"]) await recordJoiningFeeInvoice(read(`inv-${id}`, [[`p-${id}`, 75]]));
    for (const [id, days] of [["paid", 28], ["paid-lately", 27], ["retired", 1], ["owed-a", 7], ["owed-b", 8], ["owed-lately", 6]] as const) row(id).invoiceReadAt = daysAgo(days);
    retire("p-retired");
    await sweep();
    expect(asked()).toEqual(["inv-owed-c", "inv-owed-b", "inv-owed-a", "inv-retired", "inv-paid"]);
    row("paid").invoiceReadAt = daysAgo(40);
    for (const id of ["f", "g", "h", "i", "j"]) await invoiced(id);
    h.reconcile.mockClear();
    await sweep();
    expect(asked()).not.toContain("inv-paid");
  });
});

describe("the census of joining fees (ALP-1394)", () => {
  it("names a fee whose ledger entry, invoice or payment disagrees with its row, and cash held over it", async () => {
    await charge("sam");
    await stamp("sam", "inv", { feeAmountCents: 9_000 });
    await recordJoiningFeeInvoice(read("inv", [["a", 80]]));
    expect(await census()).toEqual([["JOINING_FEE_INVOICE_DRIFT", "sam", 1_500], ["CASH_HELD", "sam", 500]]);
    retire("a");
    row("sam").chargedCents = 7_000;
    expect((await census()).map(([kind]) => kind)).toEqual(["JOINING_FEE_AMOUNT_DRIFT", "JOINING_FEE_INVOICE_DRIFT", "DELETED_PAYMENT_STANDS", "CASH_HELD"]);
  });

  it("finds no fault with an exempt member's row, nor a link the fee's own row names", async () => {
    await invoiced("sam");
    h.terms.mockResolvedValue({ category: "ADULT", amountCents: null, exempt: true });
    await charge("school");
    await ensureJoiningFeeCharge(tx, "school");
    expect(await census()).toEqual([]);
  });
});
