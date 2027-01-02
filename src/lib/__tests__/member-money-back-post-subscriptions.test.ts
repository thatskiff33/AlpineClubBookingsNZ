/**
 * What the member-money trial run decides about old subscription bills and joining fees (#4521, Ledger M9
 * part 4a), on the in-memory journal with the real doors, plan builder, store and census. Each old history
 * is copied in, and its money compared with a literal or with the same history lived through the doors.
 * `member-money-back-post-subscriptions.realdb.test.ts` proves the same on PostgreSQL with the fake Xero.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Invoice } from "xero-node";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { SubscriptionHistoryMemoryDb } from "./support/subscription-history-memory-db";

const h = vi.hoisted(() => ({ db: {} as { database: Record<PropertyKey, unknown> }, journal: vi.fn(), closeTasks: vi.fn(), raiseTask: vi.fn(), fail: null as unknown }));
vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_, key) => h.db.database[key] }) }));
vi.mock("@/lib/logger", () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/member-money/doors", async (original) => {
  const real = (await original()) as typeof import("@/lib/member-money/doors");
  return { ...real, resolveSubscriptionMoneyPostingContext: h.journal, lockSubscriptionCharges: async (...args: Parameters<typeof real.lockSubscriptionCharges>) => {
    if (h.fail) throw h.fail;
    return real.lockSubscriptionCharges(...args);
  } };
});
vi.mock("@/lib/club-format-settings", async (original) => ({ ...(await original<object>()), getClubFormat: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
vi.mock("@/lib/financial-year-server", () => ({ refreshFinancialYearConfig: async () => { throw new Error("the trial asked for the year-end, which can reach Xero"); }, clubCurrentSeasonYear: async () => 2026 }));
vi.mock("@/lib/membership-lockout-settings", () => ({ loadMembershipLockoutSettings: async () => ({ useFeeScheduleItemCodes: false, textFallbackEnabled: true }) }));
vi.mock("@/lib/xero-mappings", () => ({ getResolvedAccountMapping: async () => ({ code: "203", itemCode: null }), getSubscriptionItemCodes: async () => [], getJoiningFeeTerms: async () => ({ category: "ADULT", amountCents: 7_500 }) }));
/** An officer's task about a part-covered bill is not the journal's: the cover rule's own tests prove it. */
vi.mock("@/lib/subscription-part-covered-task", () => ({ closePartCoveredTasks: h.closeTasks, raisePartCoveredTask: h.raiseTask, chargesWithOpenPartCoveredTask: async () => new Set() }));
vi.mock("@/lib/xero-booking-invoice-reference", async (original) => ({ ...(await original<object>()), membershipFeeInvoices: async () => new Set() }));

import { closeSubscriptionCharge, journalOnDay, postSubscriptionCharge, postSubscriptionManualReceipt, waiveSubscriptionCharge } from "@/lib/member-money/doors";
import { listOldInvoiceIds, runMembershipTrial } from "@/lib/member-money-back-post-subscriptions";
import type { MembershipOutcome } from "@/lib/member-money-back-post-subscriptions-report";
import { oldInvoiceOf, type OldInvoiceFile } from "@/lib/old-membership-invoice-read";
import { recordSubscriptionInvoicePayments } from "@/lib/subscription-xero-receipts";

const context = memberMoneyTestContext();
const READ_AT = "2027-01-02T03:04:05.000Z";
const day = (date: string) => new Date(`${date}T01:00:00.000Z`);
type Row = Record<string, unknown>;
type Payment = [paymentId: string, cents: number, on: string | null];

let db: SubscriptionHistoryMemoryDb;
let file: OldInvoiceFile;
let client: PrismaClient;
beforeEach(() => {
  vi.clearAllMocks();
  db = new SubscriptionHistoryMemoryDb();
  h.db = db as never;
  h.fail = null;
  h.journal.mockResolvedValue(context);
  client = db.database as unknown as PrismaClient;
  file = { version: 1, tenantId: "tenant-1", yearEndMonth: 3, invoices: {} };
});

/** A member and their season row. */
function member(id: string, over: Row = {}, row: Row = {}) {
  db.seed("member", { id, xeroContactId: `contact-${id}`, ...over });
  return db.seed("memberSubscription", { id: `row-${id}`, memberId: id, seasonYear: 2026, status: "UNPAID", ...row })[0]!;
}
/** What the file holds of one invoice. */
function invoice(id: string, cents: number, payments: Payment[] = [], over: Row = {}) {
  const paid = payments.reduce((sum, [, one]) => sum + one, 0);
  const held = { invoiceID: id, type: "ACCREC", status: "AUTHORISED", currencyCode: "NZD", total: cents / 100, amountPaid: paid / 100, amountCredited: 0, amountDue: (cents - paid) / 100,
    payments: payments.map(([paymentID, one, date]) => ({ paymentID, amount: one / 100, date, status: "AUTHORISED" })), ...over };
  file.invoices[id] = { state: "read", readAt: READ_AT, invoice: held };
  return held;
}
/** An invoice as a live read of Xero would give it. */
const heldInvoice = (id: string) => oldInvoiceOf(file, id) as { invoice: Invoice };
/** A bill the app made on `on`, covering `covers`; on invoice `inv-<id>` unless `over` says otherwise. */
function bill(id: string, cents: number, on: string, covers: string[], over: Row = {}, claim: Row = {}) {
  db.seed("membershipSubscriptionCharge", { id, recipientMemberId: covers[0] ?? "sam", seasonYear: 2026, status: "EMAILED", appOnly: false, billingBasis: "PER_MEMBER", chargedAmountCents: cents,
    xeroInvoiceId: `inv-${id}`, invoiceReference: `ref-${id}`, createdAt: day(on), ...over });
  db.seed("membershipSubscriptionChargeComponent", { id: `${id}-k`, chargeId: id, sortOrder: 0, label: "Subscription", chargedAmountCents: cents });
  db.seed("membershipSubscriptionChargeCoverage", ...covers.map((memberId) => ({ chargeId: id, subscriptionId: `row-${memberId}`, ...claim })));
}
const voided = { status: "VOIDED" };
const released = (on: string) => ({ releasedAt: day(on) });
const voidedInvoice = (id: string) => invoice(id, 0, [], { status: "VOIDED", total: 0 });
/** The link a cancellation leaves of a credit on the season invoice. */
const credit = (rowId: string, metadata: Row, on: string) => db.seed("xeroObjectLink", { id: `alloc-${rowId}-${on}`, localModel: "MemberSubscription", localId: rowId, xeroObjectType: "ALLOCATION", xeroObjectId: `a-${on}`,
  role: "MEMBERSHIP_CANCELLATION_CREDIT_ALLOCATION", metadata, createdAt: day(on) });
const rowLink = (rowId: string, invoiceId: string, role = "SUBSCRIPTION_INVOICE", active = true, tag = "", metadata: Row = {}) => db.seed("xeroObjectLink", { id: `season-${invoiceId}${tag}`, metadata, localModel: "MemberSubscription", localId: rowId, xeroObjectType: "SUBSCRIPTION", xeroObjectId: invoiceId, role, active, createdAt: day("2026-04-02") });
const feeLink = (memberId: string, invoiceId: string, metadata: Row, on: string, over: Row = {}) => db.seed("xeroObjectLink", { id: `fee-${memberId}-${invoiceId}`, localModel: "Member", localId: memberId, xeroObjectType: "INVOICE", xeroObjectId: invoiceId, role: "ENTRANCE_FEE_INVOICE", metadata, createdAt: day(on), ...over });

const run = async (over: Partial<Parameters<typeof runMembershipTrial>[0]> = {}) => (await runMembershipTrial({ client, invoices: file, pauseMs: 0, ...over })).outcomes;
const only = async (over?: Partial<Parameters<typeof runMembershipTrial>[0]>): Promise<MembershipOutcome> => {
  const outcomes = await run(over);
  expect(outcomes).toHaveLength(1);
  return outcomes[0]!;
};
const money = (billed: number, received: number, takenOff: number, owing: number, held = 0) => ({ billedCents: billed, receivedCents: received, takenOffCents: takenOff, owingCents: owing, heldCents: held });
/** A step through a live door, saved, under the key its live caller holds. */
async function lived(step: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  db.globalLockHeld = true;
  await step(db.client as unknown as Prisma.TransactionClient);
  db.globalLockHeld = false;
}
const r18 = (id: string, voidedChargeIds: string[] = []) => lived((tx) => {
  const row = db.rows("membershipSubscriptionCharge", { id })[0]!;
  return postSubscriptionCharge(tx, journalOnDay(context, row.createdAt as Date), { createdAt: row.createdAt as Date, voidedChargeIds, facts: { chargeId: id, recipientMemberId: row.recipientMemberId as string, billingBasis: "PER_MEMBER",
    chargedAmountCents: row.chargedAmountCents as number, coveredSubscriptionIds: db.rows("membershipSubscriptionChargeCoverage", { chargeId: id }).map((one) => one.subscriptionId as string), components: [{ id: `${id}-k`, label: "Subscription", chargedAmountCents: row.chargedAmountCents as number }] } });
});

/** The plan's example: $115.00 voided, billed again at $92.00, $50.00 paid, the rest let off when Sam left. */
function samsSeason() {
  member("sam");
  bill("a", 11_500, "2026-04-10", ["sam"], voided, released("2026-05-01"));
  voidedInvoice("inv-a");
  bill("b", 9_200, "2026-06-10", ["sam"]);
  invoice("inv-b", 9_200, [["p-1", 5_000, "2026-06-20"]], { amountCredited: 42, amountDue: 0 });
  credit("row-sam", { participantId: "leaver", invoiceId: "inv-b", amountCents: 4_200 }, "2026-06-25");
}

describe("one family's season of old bills", () => {
  it("voided, billed again, part paid and the rest let off: owed once, then nothing, and nothing saved", async () => {
    samsSeason();
    const before = JSON.stringify(db.tables);
    expect(await only()).toEqual({ kind: "SEASON_READY", seasonYear: 2026, chargeIds: ["a", "b"], money: money(20_700, 5_000, 15_700, 0), notes: [] });
    expect(JSON.stringify(db.tables)).toBe(before);
    expect(await only()).toEqual(await only());
  });

  it("the same history lived through the doors is already posted, at the same money", async () => {
    samsSeason();
    const copied = await only();
    await r18("a");
    await r18("b", ["a"]);
    await recordSubscriptionInvoicePayments({ tenantId: "tenant-1", invoice: heldInvoice("inv-b").invoice });
    await lived((tx) => waiveSubscriptionCharge(tx, journalOnDay(context, day("2026-06-25")), { chargeId: "b", waiver: { kind: "cancellation", participantId: "leaver" }, cents: 4_200 }));
    expect(await only()).toEqual({ ...copied, kind: "SEASON_ALREADY_POSTED" });
  });

  it("each entry is on its own record's day", async () => {
    samsSeason();
    const days: unknown[] = [];
    const transaction = db.database.$transaction;
    vi.spyOn(db.database, "$transaction").mockImplementation((work) => transaction(async (tx) => {
      try { return await work(tx); } finally {
        days.push(...db.tables.memberMoneyEvent!.map((event) => [event.kind, new Date(event.effectiveDate as Date).toISOString().slice(0, 10)]));
      }
    }));
    await only();
    expect(days).toEqual([["CHARGE", "2026-04-10"], ["REVERSAL", "2026-06-10"], ["CHARGE", "2026-06-10"], ["RECEIPT", "2026-06-20"], ["ZERO", "2026-06-20"], ["ADJUSTMENT", "2026-06-25"]]);
  });

  it("the newer bill is already in the journal: the old voided one is taken out now, or $207.00 would be owed in place of $92.00", async () => {
    member("sam");
    bill("a", 11_500, "2026-04-10", ["sam"], voided, released("2026-05-01"));
    voidedInvoice("inv-a");
    bill("b", 9_200, "2026-06-10", ["sam"]);
    await r18("b", ["a"]);
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(20_700, 0, 11_500, 9_200) });
  });

  it("a past season's voided duplicate another invoice covers is cleared; where that invoice was not read, its debt stands", async () => {
    member("sam", {}, { seasonYear: 2025, xeroInvoiceId: "inv-family" });
    bill("a", 11_500, "2025-04-10", ["sam"], { ...voided, seasonYear: 2025 }, released("2025-05-01"));
    voidedInvoice("inv-a");
    // The family's invoice is in no bill here, so it is counted for part 4b either way.
    const waits = { kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: "row-sam", why: "BILLED_ONLY_IN_XERO" };
    expect(await run()).toMatchObject([{ kind: "SEASON_READY", money: money(11_500, 0, 0, 11_500), notes: [{ kind: "VOIDED_DEBT_STANDS", cents: 11_500 }] }, waits]);
    invoice("inv-family", 30_000, [], { date: "2025-06-20", contact: { contactID: "contact-sam" }, lineItems: [{ accountCode: "203", description: "Family subscription" }] });
    expect(await run()).toMatchObject([{ kind: "SEASON_READY", seasonYear: 2025, money: money(11_500, 0, 11_500, 0) }, waits]);
    // Judged by the club's own year-end, from the file: a year ending in June puts 20 June 2025 in the season before.
    file.yearEndMonth = 6;
    expect((await run())[0]).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 0, 0, 11_500) });
  });

  it("a bill closed as already paid because its member paid another invoice: that invoice is counted for part 4b, and read", async () => {
    member("sam", {}, { status: "PAID", xeroInvoiceId: "inv-by-hand" });
    bill("a", 11_500, "2026-04-10", ["sam"], { status: "NOT_REQUIRED", xeroInvoiceId: null }, released("2026-05-20"));
    expect(await run()).toMatchObject([{ kind: "SEASON_READY", money: money(11_500, 0, 11_500, 0) }, { kind: "SEASON_ROW_WAITS", subscriptionId: "row-sam", why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: ["inv-by-hand"] }]);
    expect(await listOldInvoiceIds(client)).toEqual(["inv-by-hand"]);
  });

  it("a row moved off a Xero-only invoice when the app raised its own bill, and one cleared when its member became exempt: both invoices still wait, and are read", async () => {
    member("sam", {}, { xeroInvoiceId: "inv-a" });
    bill("a", 11_500, "2026-05-01", ["sam"]);
    invoice("inv-a", 11_500);
    rowLink("row-sam", "inv-a");
    rowLink("row-sam", "inv-sams-old", "OTHER_SUBSCRIPTION_INVOICE");
    member("kim", {}, { status: "NOT_REQUIRED" });
    rowLink("row-kim", "inv-kims-old");
    // Retired by an officer, or voided, which turns off both links; recorded as a joining fee; or on a bill of the app's own: none of them is a season paid in Xero only.
    rowLink("row-kim", "inv-retired", "OTHER_SUBSCRIPTION_INVOICE", false);
    rowLink("row-kim", "inv-retired", "SUBSCRIPTION_INVOICE", false, "-season");
    rowLink("row-kim", "inv-fee");
    feeLink("kim", "inv-fee", { feeAmountCents: 7_500, status: "VOIDED" }, "2026-03-05", { active: false });
    expect(await run()).toMatchObject([
      { kind: "SEASON_READY", chargeIds: ["a"], money: money(11_500, 0, 0, 11_500) },
      { kind: "SEASON_ROW_WAITS", subscriptionId: "row-kim", why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: ["inv-kims-old"] },
      { kind: "SEASON_ROW_WAITS", subscriptionId: "row-sam", why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: ["inv-sams-old"] },
    ]);
    expect(await listOldInvoiceIds(client)).toEqual(["inv-a", "inv-kims-old", "inv-sams-old"]);
  });

  it("a row whose only trace of a Xero-only invoice is a link turned off, as v0.16.0 left it: the invoice waits, and is read", async () => {
    member("sam", {}, { xeroInvoiceId: "inv-a" });
    bill("a", 11_500, "2026-05-01", ["sam"]);
    invoice("inv-a", 11_500);
    rowLink("row-sam", "inv-a");
    rowLink("row-sam", "inv-sams-old", "SUBSCRIPTION_INVOICE", false);
    expect(await run()).toMatchObject([
      { kind: "SEASON_READY", chargeIds: ["a"], money: money(11_500, 0, 0, 11_500) },
      { kind: "SEASON_ROW_WAITS", subscriptionId: "row-sam", why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: ["inv-sams-old"] },
    ]);
    expect(await listOldInvoiceIds(client)).toEqual(["inv-a", "inv-sams-old"]);
  });

  it("a season row deleted with its member's Xero contact leaves only the link: a whole run says it once, a run of that season too, and not where the row was made again", async () => {
    rowLink("row-gone", "inv-gone", "SUBSCRIPTION_INVOICE", false, "", { seasonYear: 2025 });
    rowLink("row-gone-too", "inv-gone", "SUBSCRIPTION_INVOICE", false, "-too", { seasonYear: 2025 });
    rowLink("row-before", "inv-again", "SUBSCRIPTION_INVOICE", false, "", { seasonYear: 2026 });
    member("sam", {}, { xeroInvoiceId: "inv-again" });
    const gone = { kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: "row-gone", why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: ["inv-gone"] };
    expect(await run()).toEqual([expect.objectContaining({ subscriptionId: "row-sam", xeroInvoiceIds: ["inv-again"] }), gone]);
    expect(await run({ seasonYear: 2025 })).toEqual([gone]);
    expect(await run({ seasonYear: 2024 })).toEqual([]);
    expect(await run({ memberIds: ["sam"] })).toHaveLength(1);
    expect(await listOldInvoiceIds(client)).toEqual(["inv-again", "inv-gone"]);
  });

  it("a bill Xero shows voided that this database still has as sent: owed as before, and said", async () => {
    member("sam", {}, { xeroInvoiceId: "inv-a" });
    bill("a", 11_500, "2026-04-10", ["sam"]);
    voidedInvoice("inv-a");
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 0, 0, 11_500), notes: [{ kind: "VOID_NOT_RECORDED", cents: 11_500 }] });
  });

  it("a family marked on two days, with $30.00 let off between: the cash is what was left on the last day, not the whole bill", async () => {
    member("sam", {}, { status: "PAID", manuallyMarkedPaidAt: day("2026-05-12") });
    member("kim", {}, { status: "PAID", manuallyMarkedPaidAt: day("2026-06-09") });
    bill("a", 30_000, "2026-04-10", ["sam", "kim"]);
    invoice("inv-a", 30_000, [], { amountCredited: 30 });
    db.seed("memberSubscriptionAgeUpAdjustment", { id: "up", seasonChargeId: "a", kind: "CREDIT", status: "CREDITED_ON_INVOICE", creditInvoiceId: "inv-a", creditInvoiceAmountCents: 3_000 });
    db.seed("xeroObjectLink", { id: "note", localModel: "MemberSubscriptionAgeUpAdjustment", localId: "up", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn", role: "AGE_UP_CREDIT_NOTE", createdAt: day("2026-06-03") });
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(30_000, 27_000, 3_000, 0) });
  });

  it("$50.00 paid in Xero after the bill was marked paid by hand is held beside the mark's $115.00; paid before it, the mark was for the rest", async () => {
    member("sam", {}, { status: "PAID", manuallyMarkedPaidAt: day("2026-05-12") });
    bill("a", 11_500, "2026-04-10", ["sam"]);
    invoice("inv-a", 11_500, [["p-1", 5_000, "2026-05-20"]]);
    const after = await only();
    expect(after).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 16_500, 0, 0, 5_000) });
    invoice("inv-a", 11_500, [["p-1", 5_000, "2026-05-10"]]);
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 11_500, 0, 0) });
    // As it happened, the payment last.
    invoice("inv-a", 11_500, [["p-1", 5_000, "2026-05-20"]]);
    await r18("a");
    await lived((tx) => postSubscriptionManualReceipt(tx, context, { chargeId: "a", paidAt: day("2026-05-12") }));
    await recordSubscriptionInvoicePayments({ tenantId: "tenant-1", invoice: heldInvoice("inv-a").invoice });
    expect(await only()).toEqual({ ...after, kind: "SEASON_ALREADY_POSTED" });
  });

  it("Sam marked by hand and Kim exempt on a day no record gives: $50.00 paid after the mark cannot be placed, so it is listed; paid before it, the season is ready", async () => {
    member("sam", {}, { status: "PAID", manuallyMarkedPaidAt: day("2026-05-12") });
    member("kim", {}, { status: "NOT_REQUIRED" });
    bill("a", 30_000, "2026-04-10", ["sam", "kim"]);
    invoice("inv-a", 30_000, [["p-1", 5_000, "2026-06-05"]]);
    expect(await only()).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "SETTLED_DAY_UNKNOWN", billedCents: 30_000 });
    invoice("inv-a", 30_000, [["p-1", 5_000, "2026-05-05"]]);
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(30_000, 30_000, 0, 0) });
  });

  it("a voided family bill that has let go of Sam, who was marked, and not yet of Kim, who is exempt: Sam's cash still pays it", async () => {
    member("sam", {}, { status: "PAID", manuallyMarkedPaidAt: day("2026-05-12") });
    member("kim", {}, { status: "NOT_REQUIRED" });
    bill("a", 30_000, "2026-04-10", ["sam", "kim"], voided);
    voidedInvoice("inv-a");
    db.rows("membershipSubscriptionChargeCoverage", { subscriptionId: "row-sam" })[0]!.releasedAt = day("2026-05-01");
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(30_000, 30_000, 0, 0) });
  });

  it("a bill meant for Xero that names no invoice is said: Xero may hold one, and its payments", async () => {
    member("sam");
    bill("a", 11_500, "2026-04-10", ["sam"], { status: "CONFLICT", xeroInvoiceId: null });
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 0, 0, 11_500), notes: [{ kind: "NO_INVOICE_ON_RECORD", cents: 11_500 }] });
  });

  it("a family's voided bill an invoice covers only in part: the debt stands, and no officer's task is raised by a trial", async () => {
    member("sam", {}, { seasonYear: 2025, xeroInvoiceId: "inv-family" });
    member("kim", {}, { seasonYear: 2025 });
    bill("a", 11_500, "2025-04-10", ["sam", "kim"], { ...voided, seasonYear: 2025 }, released("2025-05-01"));
    voidedInvoice("inv-a");
    invoice("inv-family", 30_000, [], { date: "2025-06-20", contact: { contactID: "contact-sam" }, lineItems: [{ accountCode: "203", description: "Family subscription" }] });
    expect((await run())[0]).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 0, 0, 11_500), notes: [{ kind: "VOIDED_DEBT_STANDS" }] });
    expect(h.raiseTask).not.toHaveBeenCalled();
  });

  it("marked paid by hand, and closed as already paid: the mark's cash pays one and is held beside the other", async () => {
    member("sam", {}, { status: "PAID", manuallyMarkedPaidAt: day("2026-05-12") });
    bill("a", 11_500, "2026-04-10", ["sam"], { xeroInvoiceId: null, appOnly: true });
    expect(await only({ invoices: null })).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 11_500, 0, 0) });
    Object.assign(db.rows("membershipSubscriptionCharge", { id: "a" })[0]!, { status: "NOT_REQUIRED", appOnly: false });
    Object.assign(db.rows("membershipSubscriptionChargeCoverage", { chargeId: "a" })[0]!, { releasedAt: day("2026-05-20"), subscriptionStatusAtClose: "PAID" });
    const closed = await only({ invoices: null });
    expect(closed).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 11_500, 11_500, 0, 11_500), notes: [{ kind: "CASH_HELD", cents: 11_500 }] });
    // As it happened: the mark, then the close.
    await r18("a");
    await lived((tx) => postSubscriptionManualReceipt(tx, context, { chargeId: "a", paidAt: day("2026-05-12") }));
    await lived((tx) => closeSubscriptionCharge(tx, journalOnDay(context, day("2026-05-20")), { chargeId: "a" }));
    expect(await only({ invoices: null })).toEqual({ ...closed, kind: "SEASON_ALREADY_POSTED" });
  });

  it("an age-group credit is let off on its note's day; with no note recorded, the season is listed", async () => {
    member("sam");
    bill("a", 11_500, "2026-04-10", ["sam"]);
    invoice("inv-a", 11_500, [], { amountCredited: 30 });
    db.seed("memberSubscriptionAgeUpAdjustment", { id: "up", seasonChargeId: "a", kind: "CREDIT", status: "CREDITED_ON_INVOICE", creditInvoiceId: "inv-a", creditInvoiceAmountCents: 3_000 });
    expect(await only()).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "LET_OFF_DAY_UNKNOWN", detail: expect.stringContaining("age-group credit up") });
    db.seed("xeroObjectLink", { id: "note", localModel: "MemberSubscriptionAgeUpAdjustment", localId: "up", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn", role: "AGE_UP_CREDIT_NOTE", createdAt: day("2026-06-03") });
    expect(await only()).toMatchObject({ kind: "SEASON_READY", money: money(11_500, 0, 3_000, 8_500) });
  });
});

describe("a season that cannot be proved is left out whole, and never guessed", () => {
  const invoiced = (over: Row = {}, payments: Payment[] = []) => { member("sam"); bill("a", 11_500, "2026-04-10", ["sam"]); invoice("inv-a", 11_500, payments, over); };
  it.each<[string, string, () => void]>([
    ["AMOUNT_NOT_HELD", "was not read", () => { invoiced(); file.invoices["inv-a"] = { state: "not-read", readAt: READ_AT, reason: "Xero answered 500" }; }],
    ["CREDITED_IN_XERO", "credited with no record here", () => invoiced({ amountCredited: 15 })],
    ["INVOICE_AMOUNT_DIFFERS", "for another amount", () => invoiced({ total: 90 })],
    ["PAYMENT_DAY_UNKNOWN", "a payment with no day", () => invoiced({}, [["p-1", 5_000, null]])],
    ["LET_OFF_DAY_UNKNOWN", "a credit with no leaver named", () => { invoiced({ amountCredited: 15 }); credit("row-sam", { invoiceId: "inv-a", amountCents: 1_500 }, "2026-06-25"); }],
    ["LET_OFF_DAY_UNKNOWN", "an app-only bill let off when its last member left", () => { member("sam"); bill("a", 11_500, "2026-04-10", ["sam"], { ...voided, appOnly: true, xeroInvoiceId: null }, released("2026-05-01")); }],
    ["AMOUNT_NOT_HELD", "a payment recorded here that the file lacks", () => { invoiced(); db.seed("xeroObjectLink", { id: "paid", localModel: "MembershipSubscriptionCharge", localId: "a", xeroObjectType: "PAYMENT", xeroObjectId: "p-later", role: "SUBSCRIPTION_PAYMENT" }); }],
    ["AMOUNT_NOT_HELD", "voided here since the file was made", () => { invoiced({}, [["p-1", 5_000, "2026-05-10"]]); db.rows("membershipSubscriptionCharge", { id: "a" })[0]!.status = "VOIDED"; }],
    ["JOURNAL_WOULD_NOT_PASS", "the app reads it as paid, and Xero shows no payment", () => { invoiced(); db.rows("memberSubscription", { id: "row-sam" })[0]!.status = "PAID"; }],
  ])("%s: %s", async (reason, _why, build) => {
    build();
    expect(await only()).toMatchObject({ kind: "SEASON_LEFT_OUT", reason, chargeIds: ["a"], billedCents: 11_500 });
    expect(db.tables.memberMoneyEvent).toEqual([]);
  });

  it("one bill of a family's season has no proof: none of it is posted, and the other bill is not counted ready", async () => {
    samsSeason();
    delete file.invoices["inv-b"];
    expect(await only()).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "AMOUNT_NOT_HELD", chargeIds: ["a", "b"], billedCents: 20_700 });
  });

  it("a bill made again for a voided one that holds a mark's cash cannot be posted: a fault here, however old the bill, and it takes both with it", async () => {
    member("sam", {}, { status: "PAID", manuallyMarkedPaidAt: day("2026-05-01") });
    bill("a", 11_500, "2026-04-10", ["sam"], { xeroInvoiceId: null });
    await r18("a");
    await lived((tx) => postSubscriptionManualReceipt(tx, context, { chargeId: "a", paidAt: day("2026-05-01") }));
    db.rows("membershipSubscriptionCharge", { id: "a" })[0]!.status = "VOIDED";
    db.rows("membershipSubscriptionChargeCoverage", { chargeId: "a" })[0]!.releasedAt = day("2026-05-20");
    bill("b", 9_200, "2026-06-10", ["sam"], { xeroInvoiceId: null });
    expect(await only()).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", chargeIds: ["a", "b"], detail: expect.stringContaining("PAID_CHARGE_BILLED_AGAIN $115.00") });
  });

  it("a file from another Xero organisation stops the run before anything is tried", async () => {
    samsSeason();
    await expect(run({ invoices: { ...file, tenantId: "tenant-2" } })).rejects.toThrow(/another Xero organisation/);
    expect(db.opened).toBe(0);
  });

  it("a journal that posts nothing stops the run", async () => {
    h.journal.mockResolvedValue({ inactive: "unusable-currency", detail: "the club's currency cannot be used" });
    await expect(run()).rejects.toThrow(/nothing to try: the club's currency/);
  });
});

describe("another writer in the way", () => {
  it("a bill made for the family after the run listed it: it is read again and tried once more, with both", async () => {
    member("sam");
    bill("a", 11_500, "2026-04-10", ["sam"], { ...voided, xeroInvoiceId: null }, released("2026-05-01"));
    db.beforeEach = () => { if (db.opened === 1) bill("b", 9_200, "2026-06-10", ["sam"], { xeroInvoiceId: null }); };
    expect(await only()).toMatchObject({ kind: "SEASON_READY", chargeIds: ["a", "b"], money: money(20_700, 0, 11_500, 9_200) });
    expect(db.opened).toBe(2);
  });

  it("bills that change each time are listed after the second try, not tried for ever", async () => {
    member("sam");
    bill("a", 11_500, "2026-04-10", ["sam"], { ...voided, xeroInvoiceId: null }, released("2026-05-01"));
    db.beforeEach = () => { if (db.opened <= 2) bill(`later-${db.opened}`, 9_200, "2026-06-10", ["sam"], { ...voided, xeroInvoiceId: null }, released("2026-06-11")); };
    const [first, ...rest] = await run();
    expect(first).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "CHANGED_DURING_THE_RUN", seasonYear: 2026, chargeIds: ["a", "later-1"], billedCents: 20_700 });
    // The bill made during the second try is one the run had not met, so it is tried in its turn.
    expect(rest).toMatchObject([{ kind: "SEASON_READY", chargeIds: ["a", "later-1", "later-2"] }]);
    expect(db.opened).toBe(3);
  });

  it.each([
    ["LOCK_TIMEOUT", Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" })],
    ["UNEXPECTED_ERROR", new Error("the database went away")],
  ])("%s: the season is listed with it, and the run goes on to the fee", async (reason, error) => {
    member("sam");
    bill("a", 11_500, "2026-04-10", ["sam"]);
    invoice("inv-a", 11_500);
    feeLink("sam", "inv-fee", { feeAmountCents: 7_500 }, "2026-03-05");
    invoice("inv-fee", 7_500, [["p-fee", 7_500, "2026-03-20"]]);
    h.fail = error;
    expect(await run()).toMatchObject([{ kind: "SEASON_LEFT_OUT", reason, seasonYear: 2026, billedCents: 11_500 }, { kind: "FEE_READY", memberId: "sam" }]);
  });

  it("a season that fails with one bill already in the journal: only the other's amount is left out", async () => {
    samsSeason();
    await r18("a");
    h.fail = new Error("the database went away");
    expect(await only()).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "UNEXPECTED_ERROR", billedCents: 9_200 });
  });
});

describe("joining fees from before the ledger", () => {
  it("paid, unpaid and voided: R19 at the link's amount, then what Xero says of the invoice; nothing saved", async () => {
    for (const id of ["ann", "ben", "cat"]) { db.seed("member", { id }); feeLink(id, `inv-${id}`, { feeAmountCents: 7_500 }, "2026-03-05"); }
    invoice("inv-ann", 7_500, [["p-1", 7_500, "2026-03-20"]]);
    invoice("inv-ben", 7_500);
    voidedInvoice("inv-cat");
    const before = JSON.stringify(db.tables);
    expect(await run()).toMatchObject([
      { kind: "FEE_READY", memberId: "ann", money: money(7_500, 7_500, 0, 0), notes: [] },
      { kind: "FEE_READY", memberId: "ben", money: money(7_500, 0, 0, 7_500), notes: [] },
      { kind: "FEE_READY", memberId: "cat", money: money(7_500, 0, 0, 7_500), notes: [{ kind: "VOID_NOT_RECORDED", cents: 7_500 }] },
    ]);
    expect(JSON.stringify(db.tables)).toBe(before);
  });

  it("one invoice linked to two members is listed for both and counted for neither, whichever is asked about", async () => {
    for (const id of ["ann", "ben"]) { db.seed("member", { id }); feeLink(id, "inv-both", { feeAmountCents: 7_500 }, "2026-03-05"); }
    invoice("inv-both", 7_500, [["p-1", 7_500, "2026-03-20"]]);
    const both = ["ann", "ben"].map((memberId) => ({ kind: "FEE_LEFT_OUT", memberId, invoiceId: "inv-both", reason: "INVOICE_LINKED_TWICE", feeCents: 7_500 }));
    expect(await run()).toMatchObject(both);
    expect(await only({ memberIds: ["ben"] })).toMatchObject(both[1]!);
  });

  it("a fee link turned off, as a merge leaves the second member's: listed. Not where it was voided, where a fee names its invoice, or where another link to it is on", async () => {
    db.seed("member", { id: "sam" });
    feeLink("sam", "inv-sam", { feeAmountCents: 7_500 }, "2026-03-05");
    invoice("inv-sam", 7_500, [["p-1", 7_500, "2026-03-20"]]);
    const off = { active: false };
    feeLink("gone", "inv-gone", { feeAmountCents: 7_500 }, "2026-02-05", off);
    feeLink("gone", "inv-void", { feeAmountCents: 7_500, status: "VOIDED" }, "2026-02-05", off);
    feeLink("gone", "inv-sam", { feeAmountCents: 7_500 }, "2026-02-05", off);
    feeLink("gone", "inv-named", { feeAmountCents: 7_500 }, "2026-02-05", off);
    db.seed("memberJoiningFeeCharge", { id: "kim", memberId: "kim", chargedCents: 7_500, chargedAt: day("2026-02-05"), xeroInvoiceId: "inv-named", source: "APPROVAL" });
    expect(await run()).toMatchObject([
      { kind: "FEE_READY", memberId: "sam", money: money(7_500, 7_500, 0, 0) },
      { kind: "FEE_LEFT_OUT", memberId: "gone", invoiceId: "inv-gone", reason: "LINK_TURNED_OFF", feeCents: 7_500 },
    ]);
    expect(await run({ memberIds: ["sam"] })).toHaveLength(1);
    expect(await run({ memberIds: ["gone"] })).toMatchObject([{ invoiceId: "inv-gone" }]);
    expect(await run({ seasonYear: 2026 })).toEqual([]);
  });

  it("a live link the member's own fee does not name, as a merge leaves it: listed. Not where the invoice was made for that fee and the two are not joined yet", async () => {
    for (const id of ["ann", "ben", "cat"]) { db.seed("member", { id }); feeLink(id, `inv-${id}`, { feeAmountCents: 7_500 }, "2026-02-05"); }
    for (const id of ["ann", "ben"]) db.seed("memberJoiningFeeCharge", { id, memberId: id, chargedCents: 7_500, chargedAt: day("2026-05-05"), xeroInvoiceId: null, source: "APPROVAL" });
    db.seed("memberJoiningFeeCharge", { id: "cat", memberId: "cat", chargedCents: 7_500, chargedAt: day("2026-05-05"), xeroInvoiceId: "inv-cat", source: "APPROVAL" });
    db.seed("xeroSyncOperation", { id: "sent", localModel: "Member", localId: "ben", xeroObjectType: "INVOICE", xeroObjectId: "inv-ben", responsePayload: {}, createdAt: day("2026-05-05") });
    db.seed("xeroSyncOperation", { id: "found", localModel: "Member", localId: "ann", xeroObjectType: "INVOICE", xeroObjectId: "inv-ann", responsePayload: { reason: "Joining fee invoice already linked for this member." }, createdAt: day("2026-05-05") });
    expect(await run()).toMatchObject([{ kind: "FEE_LEFT_OUT", memberId: "ann", invoiceId: "inv-ann", reason: "NO_FEE_NAMES_IT", feeCents: 7_500 }]);
    expect(await run()).toHaveLength(1);
  });

  it("a fee that would not pass the census is left out: a payment another record here says was deleted, that the file still has", async () => {
    db.seed("member", { id: "sam" });
    feeLink("sam", "inv-sam", { feeAmountCents: 7_500 }, "2026-03-05");
    invoice("inv-sam", 7_500, [["p-1", 7_500, "2026-03-20"]]);
    db.seed("xeroObjectLink", { id: "gone", localModel: "MemberJoiningFeeCharge", localId: "sam", xeroObjectType: "PAYMENT", xeroObjectId: "p-1", role: "AN_EARLIER_RECORD", active: false });
    expect(await only()).toMatchObject({ kind: "FEE_LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", detail: expect.stringContaining("DELETED_PAYMENT_STANDS $75.00"), feeCents: 7_500 });
  });

  it("no stored amount, another amount in Xero, settled there by a credit, and no file: each listed, never priced again", async () => {
    for (const id of ["ann", "ben", "cat"]) db.seed("member", { id });
    feeLink("cat", "inv-cat", { feeAmountCents: 7_500 }, "2026-03-05");
    invoice("inv-cat", 7_500, [], { amountCredited: 75, amountDue: 0 });
    feeLink("ann", "inv-ann", {}, "2026-03-05");
    feeLink("ben", "inv-ben", { feeAmountCents: 7_500 }, "2026-03-05");
    invoice("inv-ben", 9_000);
    expect((await run()).map((outcome) => outcome.kind === "FEE_LEFT_OUT" && [outcome.memberId, outcome.reason])).toEqual([["ann", "NO_STORED_AMOUNT"], ["ben", "INVOICE_AMOUNT_DIFFERS"], ["cat", "CREDITED_IN_XERO"]]);
    expect(await only({ invoices: null, memberIds: ["ben"] })).toMatchObject({ kind: "FEE_LEFT_OUT", reason: "AMOUNT_NOT_HELD", feeCents: 7_500 });
  });
});

describe("what the run covers", () => {
  it("counts a season row with no bill for part 4b and posts nothing of it; --season and --member narrow the run", async () => {
    samsSeason();
    member("kim", {}, { seasonYear: 2025, xeroInvoiceId: "inv-only-in-xero" });
    member("mia", {}, { seasonYear: 2025, status: "PAID", manuallyMarkedPaidAt: day("2025-05-01") });
    feeLink("sam", "inv-fee", { feeAmountCents: 7_500 }, "2026-03-05");
    invoice("inv-fee", 7_500);
    const waits = [
      { kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: "row-kim", why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: ["inv-only-in-xero"] },
      { kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: "row-mia", why: "MARKED_PAID_BY_HAND", xeroInvoiceIds: [] },
    ];
    expect(await run()).toMatchObject([{ kind: "SEASON_READY" }, ...waits, { kind: "FEE_READY" }]);
    expect(await run({ seasonYear: 2025 })).toEqual(waits);
    expect(await run({ memberIds: ["kim"] })).toEqual(waits.slice(0, 1));
    // And the live site's read asks Xero for every one of them, the bill with no file included.
    expect(await listOldInvoiceIds(client)).toEqual(["inv-a", "inv-b", "inv-fee", "inv-only-in-xero"]);
  });
});
