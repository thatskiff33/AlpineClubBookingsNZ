/**
 * Unit witnesses for M6b's hand-backs (#4518): a group organiser's bank hand-back owed and paid once per joiner, a
 * joiner's own hand-back repaid to the organiser, and cash raced onto a joiner's later invoice, in exact cents. The
 * completion's real journal step runs against an in-memory journal; the realdb suites prove the doors and locks.
 */
import { describe, expect, it, vi } from "vitest";
import type { EditReviewSettlementRoute } from "@/lib/edit-financial-review-settlement";
import { classifyHandBacks, heldHandBackOwedCents, memberMoneyEventKeys as keys, readBookingHandBackJournal } from "@/lib/member-money";
import { groupHandBackShareId, postHandBackObligation } from "@/lib/member-money/doors";
import { memberMoneyApplicationTotals, memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import { postHandBackCompletion, takesHandBackJournalLocksFirst } from "@/lib/manual-refund-task-hand-back-journal";
import { ORGANISER_SHARE_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { GROUP_TEST_CONTEXT as context, GROUP_TEST_LODGE, GROUP_TEST_SETTLEMENT as SETTLEMENT, groupJournal, type GroupTestChild } from "./support/member-money-group-fixture";

// The step takes its transaction as an argument; its module only imports the client.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const TASK = "task-1";
const GROUP_KEY = `group-organiser-hand-back:${SETTLEMENT}`;
const groupTask = (amountCents: number, shares: [string, number][]) => ({
  id: TASK, bookingId: "organiser", paymentId: null, kind: "CANCELLED_BOOKING_HAND_BACK" as const, occurrenceKey: GROUP_KEY, partPaymentReviewPaymentId: null, reason: "Group cancelled",
  amountCents, reviewContext: { groupOrganiserHandBack: { settlementId: SETTLEMENT, shares: shares.map(([bookingId, cents]) => ({ bookingId, name: bookingId, cents })) } },
});
const joinerTask = (bookingId: string, amountCents: number, occurrenceKey: string | null = null) => ({ ...groupTask(amountCents, []), bookingId, paymentId: `${bookingId}-payment`, occurrenceKey, reviewContext: null });

async function bankGroup(children: Record<string, GroupTestChild>) {
  const g = await groupJournal(children);
  await g.settle();
  return {
    ...g,
    owe: (bookingId: string, amountCents: number, taskId = groupHandBackShareId(TASK, bookingId)) =>
      postHandBackObligation(g.db.tx, context, { bookingId, taskId, amountCents, origin: "APP", debtorRead: "booking-row" }),
    complete: (task: Parameters<typeof postHandBackCompletion>[2]["task"], route: Partial<EditReviewSettlementRoute> | null = null, extra: { settled?: boolean; fundingTransactionIds?: string[] } = {}) =>
      postHandBackCompletion(g.db.tx, context, { task, route: route as EditReviewSettlementRoute | null, settled: true, inCash: false, fundingTransactionIds: [], actingMemberId: "officer", ...extra }),
    family: (bookingId: string, taskId = groupHandBackShareId(TASK, bookingId)) =>
      memberMoneyApplicationTotals(g.db.applicationState(bookingId)).families.get(keys.refundObligation("hand-back", taskId)) ?? null,
    census: async (bookingId: string) => {
      const facts = (await readBookingHandBackJournal(g.db.tx, [bookingId])).get(bookingId)!;
      return { findings: classifyHandBacks(bookingId, facts).map((finding) => `${finding.kind} ${finding.identity}`), openCents: facts.openRefundPayableCents, owedCents: heldHandBackOwedCents(facts) };
    },
    problems: (bookingId: string) => memberMoneyConservationProblems(g.db.applicationState(bookingId)),
  };
}

describe("M6b: a group organiser's hand-back in the journal", () => {
  it.each([true, false])("funds the original share and later invoice from the allocated receipts (group: %s)", async (group) => {
    const g = await bankGroup({ a: { cents: 6_000, charge: 8_000 } });
    const extra = g.extra("a", 2_000);
    await g.sync("a", [extra.id], { payments: [{ amount: 20, date: "2026-06-22" }] });
    g.db.seed("paymentTransaction", { id: "primary", paymentId: "a-payment", reason: ORGANISER_SHARE_RECEIPT_REASON, xeroInvoiceId: "invoice-group" });
    const cents = group ? 7_000 : 3_000;
    const debt = group ? groupHandBackShareId(TASK, "a") : TASK;
    await g.owe("a", cents, debt);
    if (group) {
      const task = groupTask(cents, [["a", cents]]);
      Object.assign(task.reviewContext.groupOrganiserHandBack.shares[0]!, { funding: [{ transactionId: "primary", cents: 5_000 }, { transactionId: extra.id, cents: 2_000 }] });
      g.db.seed("manualRefundTask", task);
      g.db.seed("bookingLedgerLine", { id: "refund", bookingId: "a", side: "SETTLEMENT", kind: "BANK_REFUND", anchorKind: "GROUP_SETTLEMENT", anchorId: SETTLEMENT, amountCents: -cents });
      await g.complete(task);
      // MUTATION: each receipt gives only its own allocated cents, though the group's still holds 1000 more.
      const drawn = (id: string) => g.db.rows("memberMoneyApplication", { journalId: g.journalOf(keys.refundFunding(`${keys.handBackPaid(debt)}:${id}`))!.id }).map((row) => row.amountCents);
      expect([drawn("primary"), drawn(extra.id)]).toEqual([[5_000], [2_000]]);
      expect(await g.findings()).toEqual([]);
    } else {
      await g.complete(joinerTask("a", cents, "edit-refund-hand-back:mod-1"), { kind: "local-allocation", refundCents: cents }, { fundingTransactionIds: [extra.id, "primary"] });
    }
    expect(g.family("a", debt)).toMatchObject({ funded: cents, paid: cents });
    expect(g.collected("a")).toBe(8_000 - cents);
  });

  it("owes each joiner's share on its own booking, and one repayment pays each once from its line of the receipt", async () => {
    const g = await bankGroup({ b: { cents: 4_000 }, a: { cents: 6_000 } });
    expect(await g.owe("a", 4_500)).toBe(`refund-obligation|hand-back|${TASK}:a`);
    await g.owe("b", 3_000);
    // A retried claim posts nothing more.
    const owed = g.db.writes.length;
    await g.owe("a", 4_500);
    expect(g.db.writes.length).toBe(owed);
    const task = groupTask(7_500, [["b", 3_000], ["a", 4_500]]);
    await g.complete(task);
    for (const [child, cents] of [["a", 4_500], ["b", 3_000]] as const) {
      const eventKey = keys.handBackPaid(`${TASK}:${child}`);
      expect(eventKey).toBe(`hand-back-paid:${TASK}:${child}`);
      expect(g.legs(eventKey)).toEqual([["BANK", "CREDIT", cents, null, child], ["REFUND_PAYABLE", "DEBIT", cents, `member-${child}`, child]]);
      expect(g.family(child)).toMatchObject({ funded: cents, paid: cents, reserved: 0 });
      expect(g.problems(child)).toEqual([]);
    }
    // MUTATION: one entry out of the bank per joiner, and together the one repayment.
    expect(g.db.rows("memberMoneyLine", { account: "BANK", side: "CREDIT" }).map((line) => line.amountCents)).toEqual([4_500, 3_000]);
    const paid = g.db.writes.length;
    await g.complete(task);
    expect(g.db.writes.length).toBe(paid);
  });

  it("takes every joiner's booking row, in id order, before the first share posts", async () => {
    const g = await bankGroup({ b: { cents: 4_000 }, a: { cents: 6_000 } });
    await g.owe("a", 4_500);
    await g.owe("b", 3_000);
    const locks: string[] = [];
    const tx = Object.create(g.db.tx, { $executeRaw: { value: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      locks.push(`${/FROM "(\w+)"/.exec(sql.join("?"))?.[1]}:${values[0]}`);
      return 1;
    } } });
    await postHandBackCompletion(tx, context, { task: groupTask(7_500, [["b", 3_000], ["a", 4_500]]), route: null, settled: true, inCash: false, fundingTransactionIds: [], actingMemberId: "officer" });
    expect(locks.slice(0, 2)).toEqual(["Booking:a", "Booking:b"]);
    expect([...new Set(locks.filter((lock) => lock.startsWith("Payment")))]).toEqual(["Payment:a", "Payment:b"]);
  });

  it("MUTATION: shares that do not add up to the task's amount post nothing: nobody can say whose money went back", async () => {
    const g = await bankGroup({ a: { cents: 6_000 } });
    await g.owe("a", 4_500);
    const writes = g.db.writes.length;
    await g.complete(groupTask(5_000, [["a", 4_500]]));
    await g.complete({ ...groupTask(4_500, []), reviewContext: null });
    // CONTROL: closed without being settled, it pays nothing either.
    await g.complete(groupTask(4_500, [["a", 4_500]]), null, { settled: false });
    expect(g.db.writes.length).toBe(writes);
    expect(g.family("a")?.paid ?? 0).toBe(0);
  });

  it("a joiner whose share was booked before M6b has no debt to answer, so its cash posts on what the member owes", async () => {
    const g = await bankGroup({ a: { cents: 6_000 } });
    await g.complete(groupTask(4_500, [["a", 4_500]]));
    expect(g.legs(keys.handBackPaid(`${TASK}:a`))).toEqual([["BANK", "CREDIT", 4_500, null, "a"], ["MEMBER_RECEIVABLE", "DEBIT", 4_500, "member-a", "a"]]);
  });
});

describe("M6b: a joiner's own hand-back repaid to the organiser", () => {
  it("is funded from the joiner's line of the group's receipt, as its payment has no transaction of its own", async () => {
    const g = await bankGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    await g.owe("a", 2_000, TASK);
    await g.complete(joinerTask("a", 2_000, "edit-refund-hand-back:mod-1"), { kind: "group-settlement-mirror", refundCents: 2_000 });
    expect(g.family("a", TASK)).toMatchObject({ funded: 2_000, paid: 2_000 });
    expect(g.collected("b")).toBe(4_000);
    expect(g.problems("a")).toEqual([]);
  });

  it("cash raced onto a joiner's later invoice is owed until repaid, then paid from that invoice's receipt", async () => {
    const g = await bankGroup({ a: { cents: 6_000, charge: 8_000 } });
    const extra = g.extra("a", 2_000);
    await g.sync("a", [extra.id], { payments: [{ amount: 20, date: "2026-06-22" }] });
    const task = joinerTask("a", 1_500, "edit-refund-hand-back:organiser-extra-cut-extra");
    await g.owe("a", 1_500, TASK);
    // The raise took the booking row before the Payment row, so its completion must too.
    expect(takesHandBackJournalLocksFirst({ ...task, lateCaptureApprovalIntentId: null })).toBe(true);
    // A dismissal settles nothing, so it posts nothing and the debt stays owed.
    const writes = g.db.writes.length;
    await g.complete(task, { kind: "local-allocation", refundCents: 1_500 }, { settled: false });
    expect(g.db.writes.length).toBe(writes);
    expect(g.family("a", TASK)?.paid ?? 0).toBe(0);
    await g.complete(task, { kind: "local-allocation", refundCents: 1_500 }, { fundingTransactionIds: [extra.id] });
    expect(g.legs(keys.handBackPaid(TASK))).toEqual([["BANK", "CREDIT", 1_500, null, "a"], ["REFUND_PAYABLE", "DEBIT", 1_500, "member-a", "a"]]);
    expect(g.family("a", TASK)).toMatchObject({ funded: 1_500, paid: 1_500 });
    expect(g.problems("a")).toEqual([]);
  });
});

describe("M6b: the hand-back census reads a joiner's share as its own booking's", () => {
  const HOUR = new Date("2026-07-01T01:00:00.000Z");
  const seedTask = (g: Awaited<ReturnType<typeof bankGroup>>, task: ReturnType<typeof groupTask> | ReturnType<typeof joinerTask>, extra: Record<string, unknown> = {}) =>
    g.db.seed("manualRefundTask", { ...task, status: "OPEN", createdAt: HOUR, ...extra })[0]!;

  it("owed, then paid, it agrees with the journal; a share never booked, paid with no payment, or left open is listed", async () => {
    const g = await bankGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    const task = groupTask(7_500, [["a", 4_500], ["b", 3_000]]);
    const row = seedTask(g, task);
    await g.owe("a", 4_500);
    expect(await g.census("a")).toEqual({ findings: [], openCents: 4_500, owedCents: 4_500 });
    // The other joiner's claim skipped the journal.
    expect((await g.census("b")).findings).toEqual([`HAND_BACK_WITHOUT_EVENT ${TASK}:b`]);
    await g.owe("b", 3_000);
    Object.assign(row, { status: "COMPLETED", completedAt: HOUR });
    expect((await g.census("a")).findings).toEqual([`HAND_BACK_OBLIGATION_DRIFT ${TASK}:a`, `HAND_BACK_PAID_WITHOUT_EVENT ${TASK}:a`]);
    await g.complete(task);
    for (const child of ["a", "b"]) expect(await g.census(child)).toEqual({ findings: [], openCents: 0, owedCents: 0 });
  });

  it("a joiner no longer linked to the organiser's booking keeps its share, found by the debt the journal holds", async () => {
    const g = await bankGroup({ a: { cents: 6_000 } });
    seedTask(g, groupTask(4_500, [["a", 4_500]]));
    await g.owe("a", 4_500);
    for (const booking of g.db.tables.booking!) booking.parentBookingId = null;
    expect(await g.census("a")).toEqual({ findings: [], openCents: 4_500, owedCents: 4_500 });
  });

  /** Move a posted debt's event to the day the journal is said to have recorded it. */
  const recordedOn = (g: Awaited<ReturnType<typeof bankGroup>>, taskId: string, day: string) => {
    g.db.rows("memberMoneyEvent", { eventKey: keys.refundObligation("hand-back", taskId) })[0]!.recordedAt = new Date(`${day}T00:00:00.000Z`);
  };
  const raisedOn = (day: string) => ({ createdAt: new Date(`${day}T00:00:00.000Z`) });

  it("MUTATION: an organiser's task whose shares do not add up is listed on the organiser's own booking, read from the stored task", async () => {
    const g = await bankGroup({ a: { cents: 6_000 } });
    g.db.seed("booking", { id: "organiser", lodgeId: GROUP_TEST_LODGE, memberId: "member-organiser" });
    const row = seedTask(g, groupTask(5_000, [["a", 4_500]]));
    expect((await g.census("organiser")).findings).toEqual([`GROUP_HAND_BACK_SHARES_DRIFT ${TASK}`]);
    // CONTROL: the same task with shares that add up is not.
    row.amountCents = 4_500;
    expect((await g.census("organiser")).findings).toEqual([]);
  });

  it("MUTATION: a share raised after ordinary hand-backs began, but before the first share was ever posted, is history; one raised after is listed", async () => {
    const g = await bankGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    // An ordinary hand-back's debt (M4d), long before any group share's.
    await g.owe("a", 100, "ordinary-task");
    recordedOn(g, "ordinary-task", "2026-06-01");
    seedTask(g, groupTask(7_500, [["a", 4_500], ["b", 3_000]]), raisedOn("2026-06-15"));
    expect((await g.census("b")).findings).toEqual([]);
    await g.owe("a", 4_500);
    recordedOn(g, groupHandBackShareId(TASK, "a"), "2026-06-20");
    expect((await g.census("b")).findings).toEqual([]);
    seedTask(g, { ...groupTask(3_000, [["b", 3_000]]), id: "task-2", occurrenceKey: `${GROUP_KEY}:2` }, raisedOn("2026-06-25"));
    expect((await g.census("b")).findings).toEqual([`HAND_BACK_WITHOUT_EVENT ${groupHandBackShareId("task-2", "b")}`]);
  });

  it("MUTATION: raced cash's debt starts the same history, so a share raised after it with no debt is listed", async () => {
    const g = await bankGroup({ a: { cents: 6_000 }, b: { cents: 4_000 } });
    seedTask(g, joinerTask("a", 1_500, "edit-refund-hand-back:organiser-extra-cut-extra"), raisedOn("2026-06-20"));
    await g.owe("a", 1_500, TASK);
    recordedOn(g, TASK, "2026-06-20");
    seedTask(g, { ...groupTask(3_000, [["b", 3_000]]), id: "task-2" }, raisedOn("2026-06-25"));
    expect((await g.census("b")).findings).toEqual([`HAND_BACK_WITHOUT_EVENT ${groupHandBackShareId("task-2", "b")}`]);
  });

  it("raced cash dismissed in place of being repaid is still owed", async () => {
    const g = await bankGroup({ a: { cents: 6_000 } });
    const row = seedTask(g, joinerTask("a", 1_500, "edit-refund-hand-back:organiser-extra-cut-extra"));
    await g.owe("a", 1_500, TASK);
    expect(await g.census("a")).toEqual({ findings: [], openCents: 1_500, owedCents: 1_500 });
    Object.assign(row, { status: "DISMISSED", completedAt: HOUR });
    expect(await g.census("a")).toEqual({ findings: [`HAND_BACK_OBLIGATION_DRIFT ${TASK}`], openCents: 1_500, owedCents: 0 });
  });
});
