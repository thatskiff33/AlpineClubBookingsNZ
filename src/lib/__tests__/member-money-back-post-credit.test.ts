/**
 * What the member-money trial run decides of old account credit (#4521, Ledger M9 part 3), against the in-memory client:
 * the whole run and the live credit, receipt and refund doors run unmocked, and the assertions read what the run says
 * and the journal it wrote. The old ledger's own back-post and census are stubbed, as in `member-money-back-post.test.ts`.
 * `member-money-back-post-credit*.realdb.test.ts` prove the same decisions on PostgreSQL, from credit the app's own
 * writers made.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const legacy = vi.hoisted(() => ({ backPostBooking: vi.fn(), resolveContext: vi.fn(), locked: [] as Array<{ bookings: string[]; members: string[] }>, onLock: null as null | (() => void), appCentsOut: 0 }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/booking-ledger-back-post", () => {
  const lockBookingsForBackPost = async (_tx: unknown, readIds: () => Promise<string[]>, onGlobalLock?: () => void, readMemberIds?: () => Promise<string[]>) => {
    onGlobalLock?.();
    const bookings = [...await readIds()];
    legacy.locked.push({ bookings, members: [...(await readMemberIds?.()) ?? []] });
    legacy.onLock?.();
    return bookings;
  };
  return { backPostBooking: legacy.backPostBooking, lockBookingsForBackPost, lockBookingForBackPost: async (tx: unknown, id: string, onGlobalLock?: () => void) => (await lockBookingsForBackPost(tx, async () => [id], onGlobalLock)).length > 0 };
});
vi.mock("@/lib/member-credit", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/member-credit");
  return { ...real, getMemberCreditBalance: async (...args: Parameters<typeof real.getMemberCreditBalance>) => (await real.getMemberCreditBalance(...args)) + legacy.appCentsOut };
});
vi.mock("@/lib/booking-ledger-projection-census-store", () => ({
  evaluateWithJournal: ({ bookingId }: { bookingId: string }) => ({ bookingId, lineCount: 1, coverage: [], bookingClass: null, bookingInstances: [], integrity: [], identities: [], info: {} }),
  readBookingLedgerCensusRow: async (tx: Prisma.TransactionClient, id: string) => ({ bookingId: id, handBacks: (await readBookingHandBackJournal(tx, [id])).get(id) }),
}));
vi.mock("@/lib/club-format-settings", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/club-format-settings")), getClubFormat: async () => CLUB_FORMAT_TEST }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/member-money/doors")), resolveBookingMoneyPostingContext: legacy.resolveContext }));

import { creditDeductionCancelledDescription } from "@/lib/admin-credit-deduction-payload";
import { NO_BACK_POST_EXTRAS } from "@/lib/booking-ledger-back-post-report";
import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";
import { memberMoneyEventKeys as keys, postMemberMoneyEvent } from "@/lib/member-money";
import { readBookingHandBackJournal } from "@/lib/member-money/internal/hand-back-census";
import { runMemberMoneyTrial } from "@/lib/member-money-back-post";
import { isCreditOutcome, type TrialCreditOutcome } from "@/lib/member-money-back-post-credit-report";
import { noFindings, postCreditSubject } from "@/lib/member-money-back-post-credit";
import { formatTrialOutcome } from "@/lib/member-money-back-post-report";
import { formatCentsPlain } from "@/lib/utils";
import { CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION } from "@/lib/xero-credit-note-write-down";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";

const M = "member-1";
const OFFICER = "officer";
const ASKER = "asker";
const day = (text: string) => new Date(`2026-${text}T00:00:00.000Z`);

/** One member's old records: credit rows and the bookings they name, with nothing of either in the journal. */
function oldCredit() {
  const db = new MemberMoneyMemoryDb();
  db.globalLockHeld = true;
  /** What each booking was charged and when, its cancellation if any, and why the (stubbed) old back-post cannot prove it. */
  const charges = new Map<string, { at: Date; cents: number; cuts: Array<{ at: Date; cents: number }>; name: string }>();
  const unproved = new Map<string, string>();
  let sequence = 0;
  legacy.backPostBooking.mockImplementation(async (tx: Prisma.TransactionClient, id: string) => {
    if (unproved.has(id)) return { ...NO_BACK_POST_EXTRAS, bookingId: id, kind: "CANNOT_POST", reason: unproved.get(id), detail: "nothing says when it was cancelled", disagreements: [], coverage: [], integrity: [], staleAcknowledgements: [] };
    const charge = charges.get(id);
    if (!charge) return { ...NO_BACK_POST_EXTRAS, bookingId: id, kind: "NOTHING_TO_POST", classes: [] };
    const at = { bookingId: id, lodgeId: "lodge" };
    const debtor = { kind: "MEMBER" as const, memberId: charge.name };
    const nights = { account: "BOOKING_REVENUE" as const, booking: at, chargeIdentity: `booking:${id}:nights`, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} };
    await postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: charge.at.toISOString() }), { kind: "CHARGE", eventKey: keys.bookingCharge(id), origin: "APP", source: { kind: "BOOKING", id, version: "1" }, reason: "R01",
      obligations: [{ key: keys.bookingCharge(id), kind: "CHARGE", debtor, faceCents: charge.cents, evidence: {} }],
      legs: [{ type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: charge.cents, booking: at, debtor, obligationKey: keys.bookingCharge(id), evidence: {} }, { type: "revenue", side: "CREDIT", grossCents: charge.cents, ...nights }] });
    for (const [index, cut] of charge.cuts.entries()) {
      await postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: cut.at.toISOString() }), { kind: "CHARGE", eventKey: keys.cancellation(id, index), origin: "APP", source: { kind: "BOOKING", id, version: `cut-${index}` }, reason: "R04",
        legs: [{ type: "revenue", side: "DEBIT", grossCents: charge.cents, ...nights }, { ...nights, type: "revenue", side: "CREDIT", grossCents: charge.cents - cut.cents, account: "FEE_REVENUE", chargeIdentity: `booking:${id}:kept` }, { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: cut.cents, booking: at, debtor, evidence: {} }] });
    }
    return { ...NO_BACK_POST_EXTRAS, bookingId: id, kind: "POSTED", lines: 1, lineIds: [], journalBatches: 1, steps: [], classes: [] };
  });
  const row = (id: string, cents: number, at: Date, type: string, extra: Record<string, unknown> = {}) => {
    db.seed("memberCredit", { id, memberId: M, amountCents: cents, type, description: id, createdAt: at, ...extra });
    return t;
  };
  const officers = (extra: Record<string, unknown> = {}) => ({ requestedById: ASKER, approvedById: OFFICER, ...extra });
  const request = (id: string, cents: number, extra: Record<string, unknown> = {}) => db.seed("adminCreditAdjustmentRequest", { id: `request-${id}`, memberId: M, status: "APPROVED", amountCents: cents, description: id, requestedById: ASKER, reviewedById: OFFICER, ...extra });
  const t = {
    db, charges, unproved, row,
    /** A booking charged `cents` on `at`, a card payment of `card` on the same day, and its cuts. */
    sold: (id: string, cents: number, at: Date, { card = 0, cuts = [], name = M }: { card?: number; cuts?: Array<{ at: Date; cents: number }>; name?: string } = {}) => {
      db.seed("booking", { id, lodgeId: "lodge", memberId: M, createdAt: at, finalPriceCents: cents, status: cuts.length > 0 ? "CANCELLED" : "PAID" });
      db.seed("payment", { id: `${id}-pay`, bookingId: id, source: "STRIPE", status: card > 0 ? "SUCCEEDED" : "PENDING", amountCents: card, refundedAmountCents: 0, createdAt: at });
      if (card > 0) {
        db.seed("paymentTransaction", { id: `${id}-card`, paymentId: `${id}-pay`, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: card, refundedAmountCents: 0, stripePaymentIntentId: `pi_${id}`, createdAt: at, insertionSeq: ++sequence });
        db.seed("bookingLedgerLine", { id: `${id}-line`, bookingId: id, lodgeId: "lodge", side: "SETTLEMENT", kind: "CARD_CAPTURE", anchorKind: "PAYMENT_TRANSACTION", anchorId: `${id}-card`, amountCents: card, postedAt: at, postingKey: `${id}-line` });
      }
      charges.set(id, { at, cents, cuts, name });
      return t;
    },
    unsold: (id: string, status: string, at: Date) => {
      db.seed("booking", { id, lodgeId: "lodge", memberId: M, createdAt: at, finalPriceCents: 20_000, status });
      if (status === "CANCELLED") db.seed("bookingEvent", { id: `${id}-cancelled`, bookingId: id, type: "CANCELLED", occurredAt: at });
      return t;
    },
    grant: (id: string, cents: number, at: Date, account: Record<string, unknown> = { grantAccount: "GOODWILL" }) => {
      request(id, cents, account);
      return row(id, cents, at, "ADMIN_ADJUSTMENT", officers({ approvalRequestId: `request-${id}` }));
    },
    request,
    officers,
    spend: (id: string, booking: string, cents: number, at: Date, extra: Record<string, unknown> = {}) => row(id, -cents, at, "BOOKING_APPLIED", { appliedToBookingId: booking, ...extra }),
    back: (id: string, booking: string, cents: number, at: Date, extra: Record<string, unknown> = {}) => row(id, cents, at, "BOOKING_APPLIED", { appliedToBookingId: booking, ...extra }),
    restored: (id: string, booking: string, cents: number, at: Date, extra: Record<string, unknown> = {}) =>
      row(id, cents, at, "CANCELLATION_REFUND", { sourceBookingId: booking, restoredFromBookingId: booking, description: `${RESTORED_CREDIT_PREFIX} ${booking}`, ...extra }),
    issued: (id: string, booking: string, cents: number, at: Date) => row(id, cents, at, "BOOKING_MODIFICATION_REFUND", { sourceBookingId: booking }),
    run: async (args: { bookingIds?: string[]; memberIds?: string[]; limit?: number } = {}) => {
      const { client, opened } = db.rollingBack();
      const trial = await runMemberMoneyTrial({ client: client as unknown as Parameters<typeof runMemberMoneyTrial>[0]["client"], pauseMs: 0, ...args });
      expect(db.rows("memberMoneyEvent"), "nothing is saved").toEqual(saved);
      const credit = trial.outcomes.find((each): each is TrialCreditOutcome => isCreditOutcome(each));
      return { ...trial, opened: opened(), credit, bookings: Object.fromEntries(trial.outcomes.flatMap((each) => ("bookingId" in each ? [[each.bookingId, each] as const] : []))),
        left: credit?.kind === "CREDIT_LEFT_OUT" ? credit.rows.map((each) => [each.creditId, each.reason]) : [], words: trial.outcomes.flatMap((each) => formatTrialOutcome(each, (cents) => (cents < 0 ? `-$${formatCentsPlain(-cents)}` : `$${formatCentsPlain(cents)}`))) };
    },
    /** Each credit event's own lines, as the last try of a run left them. */
    watch: () => {
      const seen: Record<string, { day: string; lots: Record<string, number>; against: string[] }> = {};
      const { $executeRaw } = db.tx;
      db.tx.$executeRaw = (async (sql: TemplateStringsArray, ...values: unknown[]) => {
        if (sql.join("").includes("SET CONSTRAINTS ALL IMMEDIATE")) {
          for (const event of db.rows("memberMoneyEvent")) {
            const lines = db.rows("memberMoneyLine", { journal: { is: { event: { is: { id: event.id } } } } });
            const lots: Record<string, number> = {};
            for (const line of lines.filter((each) => each.account === "MEMBER_CREDIT")) lots[String(line.creditLotId)] = (lots[String(line.creditLotId)] ?? 0) + (line.side === "CREDIT" ? 1 : -1) * Number(line.amountCents);
            seen[String(event.eventKey).startsWith("reversal:") ? `reversal for ${String(event.sourceIdentity)}` : String(event.eventKey)] = { day: (event.effectiveAt as Date).toISOString().slice(5, 10), lots, against: lines.filter((each) => each.account !== "MEMBER_CREDIT").map((each) => String(each.account)) };
          }
        }
        return ($executeRaw as unknown as (sql: TemplateStringsArray, ...values: unknown[]) => Promise<number>)(sql, ...values);
      }) as typeof $executeRaw;
      return seen;
    },
  };
  const saved = db.rows("memberMoneyEvent");
  return t;
}

beforeEach(() => {
  vi.clearAllMocks();
  legacy.locked.length = 0;
  legacy.onLock = null;
  legacy.appCentsOut = 0;
  legacy.resolveContext.mockResolvedValue(memberMoneyTestContext());
});

describe("a member's credit and the bookings it paid", () => {
  it("$100.00 given in February, $60.00 spent in March on a $200.00 booking: $40.00 left, as the app says", async () => {
    const t = oldCredit().grant("grant", 10_000, day("02-10")).sold("b", 20_000, day("03-05"), { card: 14_000 }).spend("spend", "b", 6_000, day("03-04"));
    const journal = t.watch();
    const { outcomes, words, opened } = await t.run();
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "READY", bookingId: "b", money: { chargeCents: 20_000, receiptCents: 14_000, leftOwingCents: 0, credit: { spentCents: 6_000, givenBackCents: 0 } } }, { kind: "CREDIT_READY", memberId: M, ledgerCents: 4_000, appCents: 4_000 }]);
    expect(words.filter((line) => !line.includes("note:"))).toEqual([
      "READY  b  charge $200.00, received $140.00, refunded to card $0.00, handed back $0.00, left owing $0.00",
      "    account credit: $60.00 spent, $0.00 given back",
      "CREDIT READY  member-1  given $100.00, spent on bookings $60.00, came back from bookings $0.00, taken off $0.00; credit left $40.00, and the app says $40.00",
    ]);
    // The grant on its own day; the spend not before the charge it pays.
    expect(journal).toMatchObject({ [keys.credit("grant")]: { day: "02-10", lots: { grant: 10_000 }, against: ["GOODWILL"] }, [keys.credit("spend")]: { day: "03-05", lots: { grant: -6_000 } } });
    expect(legacy.locked[0]).toEqual({ bookings: ["b"], members: [M] });
    expect(opened).toBe(1);
  });

  it("MUTATION: a spend draws only on credit that existed that day, never on a grant made since", async () => {
    const t = oldCredit().sold("b", 20_000, day("03-05"), { card: 14_000 }).spend("spend", "b", 6_000, day("03-04")).grant("since", 10_000, day("04-01"));
    const { left, bookings } = await t.run();
    expect(left).toEqual([["spend", "over remaining"]]);
    expect(bookings.b).toMatchObject({ kind: "LEFT_OUT", reason: "CREDIT_LEFT_OUT", detail: "$60.00 of account credit spent on it cannot be proved (member member-1)" });
  });

  it("MUTATION: $120.00 spent on a $200.00 booking since cut to $100.00 is right: the charge was $200.00 that day", async () => {
    const t = oldCredit().grant("grant", 12_000, day("02-10")).sold("b", 20_000, day("03-05"), { cuts: [{ at: day("04-01"), cents: 10_000 }] }).spend("spend", "b", 12_000, day("03-05"));
    const { bookings, credit } = await t.run();
    expect(credit, JSON.stringify(credit)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 0 });
    expect(bookings.b).toMatchObject({ kind: "READY", money: { chargeCents: 10_000, leftOwingCents: -2_000 }, notes: [{ kind: "PAID_MORE", cents: 2_000 }] });
    // Spent after the cut, the same $120.00 was never owed.
    const late = oldCredit().grant("grant", 12_000, day("02-10")).sold("b", 20_000, day("03-05"), { cuts: [{ at: day("04-01"), cents: 10_000 }] }).spend("spend", "b", 12_000, day("05-01"));
    expect((await late.run()).left).toEqual([["spend", "over the live charge"]]);
  });

  it("MUTATION: all $200.00 paid by credit, $100.00 given back for a guest taken off, and no old record of the first price: what came back says what was spent", async () => {
    // The charge can only be posted at the price the nights add to now.
    const t = oldCredit().grant("grant", 20_000, day("02-10")).sold("b", 10_000, day("03-05")).spend("spend", "b", 20_000, day("03-05")).back("back", "b", 10_000, day("03-20"));
    expect((await t.run()).bookings.b).toMatchObject({ kind: "READY", money: { leftOwingCents: 0, credit: { spentCents: 20_000, givenBackCents: 10_000 } } });
    // Given back before the booking was paid: both take the charge's own day.
    const early = oldCredit().grant("grant", 20_000, day("02-10")).sold("b", 10_000, day("03-05")).spend("spend", "b", 15_000, day("03-01")).back("back", "b", 5_000, day("03-02"));
    expect((await early.run()).bookings.b).toMatchObject({ kind: "READY", money: { leftOwingCents: 0 } });
    // $20.00 less came back than the charge needs.
    const short = oldCredit().grant("grant", 20_000, day("02-10")).sold("b", 10_000, day("03-05")).spend("spend", "b", 20_000, day("03-05")).back("back", "b", 8_000, day("03-20"));
    expect((await short.run()).left).toEqual([["spend", "over the live charge"], ["back", "over give-back"]]);
  });

  it("MUTATION: credit pays first, then the card collects what it left: $60.00 of credit on a booking $200.00 was taken for by card", async () => {
    const t = oldCredit().grant("grant", 6_000, day("02-10")).sold("b", 20_000, day("03-05"), { card: 20_000 }).spend("spend", "b", 6_000, day("03-05"));
    expect((await t.run()).bookings.b).toMatchObject({ kind: "READY", money: { leftOwingCents: -6_000 } });
  });

  it("credit given back, restored and issued each post through their own door, and the balance is the app's", async () => {
    const t = oldCredit().grant("grant", 10_000, day("02-10"))
      .sold("b", 20_000, day("03-05"), { card: 12_000, cuts: [{ at: day("04-01"), cents: 10_000 }] })
      .spend("spend", "b", 8_000, day("03-05")).back("back", "b", 2_000, day("03-20")).restored("restored", "b", 3_000, day("04-01")).issued("issued", "b", 4_000, day("04-01"));
    const journal = t.watch();
    const { credit } = await t.run();
    expect(credit, JSON.stringify(credit)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 11_000, appCents: 11_000, money: { givenCents: 10_000, spentCents: 8_000, cameBackCents: 9_000 } });
    expect(journal).toMatchObject({ [keys.credit("back")]: { lots: { grant: 2_000 } }, [keys.creditRestore("restored")]: { lots: { restored: 3_000 } }, [keys.credit("issued")]: { lots: { issued: 4_000 } } });
  });

  it("before #1636 a booking could have two restores: the second is listed, and the booking with it", async () => {
    const t = oldCredit().grant("grant", 8_000, day("02-10")).sold("b", 20_000, day("03-05"), { card: 12_000, cuts: [{ at: day("04-01"), cents: 10_000 }] })
      .spend("spend", "b", 8_000, day("03-05")).restored("first", "b", 2_000, day("04-01")).restored("second", "b", 2_000, day("04-02"), { restoredFromBookingId: null });
    const { left, credit } = await t.run();
    expect(left).toEqual([["spend", "booking left out"], ["first", "booking left out"], ["second", "unrestorable link"]]);
    expect(credit).toMatchObject({ ledgerCents: 8_000, appCents: 4_000 });
  });

  it("credit already in the live journal is left as it is, and the member reads as posted", async () => {
    const t = oldCredit().grant("grant", 1_000, day("02-10"));
    const { client } = t.db.rollingBack();
    const { postMemberCreditGrant } = await import("@/lib/member-money/doors");
    await postMemberCreditGrant(t.db.tx, memberMoneyTestContext(), { rule: "R11", classification: "officer", memberId: M, memberCreditId: "grant", cents: 1_000, reason: "Goodwill", approval: { requestId: "r", requesterId: ASKER, approverId: OFFICER, reason: "Goodwill" } });
    const trial = await runMemberMoneyTrial({ client: client as unknown as Parameters<typeof runMemberMoneyTrial>[0]["client"], pauseMs: 0 });
    expect(trial.outcomes).toMatchObject([{ kind: "CREDIT_ALREADY_POSTED", ledgerCents: 1_000, appCents: 1_000 }]);
  });
});

describe("credit with nothing to post", () => {
  it("MUTATION: $20.00 spent on a booking cancelled unpaid and returned never left the grant it came from, and blocks no later spend", async () => {
    const t = oldCredit().grant("grant", 10_000, day("02-10")).unsold("x", "CANCELLED", day("03-01")).spend("out", "x", 2_000, day("02-20")).restored("in", "x", 2_000, day("03-01"))
      .sold("b", 9_000, day("03-05")).spend("spend", "b", 9_000, day("03-05"));
    const { outcomes } = await t.run();
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "READY", bookingId: "b" }, { kind: "NOT_A_SALE", bookingId: "x" }, { kind: "CREDIT_READY", ledgerCents: 1_000, appCents: 1_000, notes: [{ kind: "NEVER_SOLD", cents: 2_000 }] }]);
    // Half returned is a sale nothing says the price of, and its credit is listed.
    const half = oldCredit().grant("grant", 10_000, day("02-10")).unsold("x", "CANCELLED", day("03-01")).spend("out", "x", 2_000, day("02-20")).restored("in", "x", 1_000, day("03-01"));
    const { bookings, left } = await half.run();
    expect(bookings.x).toMatchObject({ kind: "LEFT_OUT", reason: "SALE_WITHOUT_CHARGE" });
    expect(left).toEqual([["out", "booking left out"], ["in", "booking left out"]]);
  });

  it("$20.00 on a booking not paid yet is a note, and holds what it took", async () => {
    const t = oldCredit().grant("first", 2_000, day("02-10")).unsold("x", "PAYMENT_PENDING", day("03-01")).spend("out", "x", 2_500, day("03-01")).back("some", "x", 500, day("03-02"))
      .grant("second", 1_000, day("03-03")).sold("b", 1_000, day("03-05")).spend("spend", "b", 500, day("03-05"));
    // A spend bigger than the credit there was is the app's own doing; it holds what there is.
    const journal = t.watch();
    const { credit } = await t.run();
    expect(credit, JSON.stringify(credit)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 2_500, appCents: 500, notes: [{ kind: "ON_A_BOOKING_NOT_PAID", cents: 2_000 }] });
    expect(journal[keys.credit("spend")]!.lots).toEqual({ first: -500 });
  });
});

describe("never guessed", () => {
  it("a booking left out takes its credit with it, and every later spend that needs that credit", async () => {
    const t = oldCredit().sold("a", 20_000, day("03-01")).issued("row-7", "a", 8_000, day("04-01")).sold("c", 5_000, day("05-01")).spend("row-9", "c", 5_000, day("05-01"));
    t.unproved.set("a", "DATE_UNKNOWN");
    const { words, outcomes } = await t.run();
    expect(words.slice(-12), JSON.stringify(outcomes)).toEqual([
      "LEFT OUT  a  DATE_UNKNOWN: nothing says when it was cancelled",
      expect.stringContaining("booking: price $200.00"),
      expect.stringContaining("what to do"),
      "LEFT OUT  c  CREDIT_LEFT_OUT: $50.00 of account credit spent on it cannot be proved (member member-1)",
      expect.stringContaining("booking: price $50.00"),
      "    what to do: See the member's credit, listed below the bookings it was spent on. It clears when that credit does",
      "CREDIT LEFT OUT  member-1  the trial holds $0.00 of credit, and the app says $30.00: $30.00 apart",
      "    +$80.00  row-7  booking a  booking left out: a is DATE_UNKNOWN (nothing says when it was cancelled)",
      "    -$50.00  row-9  booking c  older unposted lot: it needs row-7, which is left out",
      "    what to do: Settle a first, then run this again",
      "    what to do: It clears when the older credit it needs does",
    ].slice(-12));
  });

  it("MUTATION: what a left-out spend took is held, so a later one takes the next credit", async () => {
    const t = oldCredit().grant("first", 6_000, day("02-10")).sold("a", 6_000, day("03-01")).spend("lost", "a", 6_000, day("03-01")).grant("second", 4_000, day("03-10")).sold("b", 4_000, day("03-12")).spend("fine", "b", 4_000, day("03-12"));
    t.unproved.set("a", "UNPRICED_NIGHT");
    const journal = t.watch();
    const { left, bookings } = await t.run();
    expect(left).toEqual([["lost", "booking left out"]]);
    expect(bookings.b).toMatchObject({ kind: "READY" });
    expect(journal[keys.credit("fine")]!.lots).toEqual({ second: -4_000 });
  });

  it("MUTATION: a write-down left out and then undone holds nothing, so a later spend has the whole credit", async () => {
    const [writtenDown, undone] = [day("04-01"), day("04-10")];
    const t = oldCredit().grant("noted", 4_000, day("02-02")).sold("b", 4_000, day("03-01")).spend("spend", "b", 3_000, day("03-01"));
    t.db.rows("memberCredit", { id: "noted" })[0]!.xeroCreditNoteId = "note";
    t.row("written-down", -3_000, writtenDown, "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: writtenDown }).back("let-go", "b", 3_000, writtenDown, { outsideSpendConvergedAt: writtenDown })
      .row("undone", 3_000, undone, "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: undone, description: CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION })
      .sold("c", 4_000, day("05-01")).spend("all-of-it", "c", 4_000, day("05-01"));
    t.unproved.set("b", "UNPRICED_NIGHT");
    const journal = t.watch();
    const { bookings, left } = await t.run();
    expect(bookings.c, JSON.stringify(left)).toMatchObject({ kind: "READY" });
    expect(journal[keys.credit("all-of-it")]!.lots).toEqual({ noted: -4_000 });
    expect(left.map(([id]) => id).sort()).toEqual(["let-go", "spend", "undone", "written-down"]);
  });

  it("MUTATION: a give-back that fails after a spend on its booking posted leaves that booking out alone; the next try judges the rest", async () => {
    const t = oldCredit().grant("first", 5_000, day("02-01")).sold("a", 8_000, day("03-01")).spend("too-much", "a", 6_000, day("03-01")).grant("second", 10_000, day("03-05"))
      .spend("posts", "a", 2_000, day("03-10")).back("too-much-back", "a", 7_000, day("03-15")).sold("b", 14_000, day("03-20")).spend("fine", "b", 14_000, day("03-20"));
    const journal = t.watch();
    const { bookings, left } = await t.run();
    expect(bookings, JSON.stringify(left)).toMatchObject({ a: { kind: "LEFT_OUT", reason: "CREDIT_LEFT_OUT" }, b: { kind: "READY" } });
    expect(journal[keys.credit("fine")]!.lots).toEqual({ first: -5_000, second: -9_000 });
    expect(left.map(([id]) => id).sort()).toEqual(["posts", "too-much", "too-much-back"]);
  });

  it("MUTATION: a whole grant is not taken back while a left-out spend holds part of it", async () => {
    const withdrawnAt = day("04-02");
    const t = oldCredit();
    t.request("own", 10_000, { ownMoneyReceiptAccount: "STRIPE_BANK" });
    t.row("own", 10_000, day("02-01"), "ADMIN_ADJUSTMENT", t.officers({ outsideSpendConvergedAt: withdrawnAt })).sold("a", 6_000, day("03-01")).spend("spend", "a", 6_000, day("03-01"))
      .restored("restored", "a", 6_000, day("03-20")).row("withdrawn", -10_000, withdrawnAt, "ADMIN_ADJUSTMENT", { approvedById: OFFICER, outsideSpendConvergedAt: withdrawnAt, description: "Own-money credit withdrawn: the money did not arrive." });
    t.unproved.set("a", "UNPRICED_NIGHT");
    expect((await t.run()).left).toContainEqual(["withdrawn", "over remaining"]);
  });

  it("MUTATION: one credit row that fails rolls its booking back, and the rest is tried again without it", async () => {
    const t = oldCredit().grant("grant", 5_000, day("02-10")).sold("a", 9_000, day("03-01"), { card: 9_000 }).spend("too-much", "a", 6_000, day("03-01")).sold("b", 1_000, day("03-02")).spend("fine", "b", 1_000, day("02-20"));
    const { bookings, opened, left, credit } = await t.run();
    expect(opened).toBe(2);
    expect(bookings).toMatchObject({ a: { kind: "LEFT_OUT", reason: "CREDIT_LEFT_OUT", figures: { receivedCents: 9_000 } }, b: { kind: "READY" } });
    expect(left).toEqual([["too-much", "over remaining"]]);
    expect(credit).toMatchObject({ ledgerCents: 4_000, appCents: -2_000 });
  });

  it("MUTATION: what a live give-back put back on 20 June was not there on 10 June: that spend takes the other credit", async () => {
    const t = oldCredit().grant("first", 10_000, day("02-01")).sold("a", 10_000, day("06-01"), { cuts: [{ at: day("06-20"), cents: 4_000 }] }).spend("all", "a", 10_000, day("06-01")).back("returned", "a", 4_000, day("06-20"))
      .grant("other", 4_000, day("02-02"));
    const { client } = t.db.rollingBack();
    // All of that is in the live journal; the spend of 10 June, on a booking from before it, is not.
    const held = await postCreditSubject(client as unknown as Prisma.TransactionClient, { memberId: M }, noFindings(), { journal: memberMoneyTestContext(), currency: "NZD", acknowledgements: [], wholeHistory: true, money: String });
    expect(held, JSON.stringify(held)).toMatchObject({ kind: "JUDGED", outcomes: [{ kind: "READY" }, { kind: "CREDIT_READY", ledgerCents: 8_000 }] });
    t.sold("late", 4_000, day("06-10")).spend("between", "late", 4_000, day("06-10"));
    const journal = t.watch();
    const { outcomes } = await runMemberMoneyTrial({ client: client as unknown as Parameters<typeof runMemberMoneyTrial>[0]["client"], bookingIds: ["late"], pauseMs: 0 });
    expect(outcomes.find((each) => each.kind === "CREDIT_READY"), JSON.stringify(outcomes)).toMatchObject({ ledgerCents: 4_000, appCents: 4_000 });
    expect(journal[keys.credit("between")]!.lots).toEqual({ other: -4_000 });
  });

  it.each([
    ["$60.00 of it spent and $10.00 of that returned since: $40.00 was there", { spent: 6_000, back: 1_000, again: 0, cents: 4_000 }, true],
    ["the same, and $41.00 is a dollar more than there was", { spent: 6_000, back: 1_000, again: 0, cents: 4_100 }, false],
    ["$50.00 spent five days later and $20.00 of it returned: never more than $50.00 to spare", { spent: 5_000, back: 2_000, again: 0, cents: 6_000, on: "06-15" }, false],
    ["$30.00 spent, returned and spent again: $70.00 was there", { spent: 3_000, back: 3_000, again: 3_000, cents: 7_000 }, true],
  ])("MUTATION: $100.00 on 10 June, in the live journal, %s", async (_name, { spent, back, again, cents, on = "06-01" }: { spent: number; back: number; again: number; cents: number; on?: string }, ready) => {
    const t = oldCredit().grant("first", 10_000, day("02-01")).sold("a", spent + 1_000, day(on), { cuts: [{ at: day("06-20"), cents: back }] }).spend("out", "a", spent, day(on)).back("returned", "a", back, day("06-20"));
    if (again > 0) t.sold("c", again, day("06-25")).spend("again", "c", again, day("06-25"));
    const { client } = t.db.rollingBack();
    const live = await postCreditSubject(client as unknown as Prisma.TransactionClient, { memberId: M }, noFindings(), { journal: memberMoneyTestContext(), currency: "NZD", acknowledgements: [], wholeHistory: true, money: String });
    expect(live, JSON.stringify(live)).toMatchObject({ kind: "JUDGED", outcomes: expect.arrayContaining([expect.objectContaining({ kind: "CREDIT_READY" })]) });
    t.sold("late", cents, day("06-10")).spend("between", "late", cents, day("06-10"));
    const { outcomes } = await runMemberMoneyTrial({ client: client as unknown as Parameters<typeof runMemberMoneyTrial>[0]["client"], bookingIds: ["late"], pauseMs: 0 });
    expect(outcomes.find((each) => "bookingId" in each && each.bookingId === "late"), JSON.stringify(outcomes)).toMatchObject({ kind: ready ? "READY" : "LEFT_OUT" });
  });

  it("MUTATION: a left-out deduction holds nothing of credit whose note was there by then", async () => {
    const t = oldCredit().grant("noted", 5_000, day("01-10")).row("plain", 5_000, day("02-01"), "ADMIN_ADJUSTMENT");
    t.db.rows("memberCredit", { id: "noted" })[0]!.xeroCreditNoteId = "note";
    t.db.seed("xeroObjectLink", { id: "link", localModel: "MemberCredit", localId: "noted", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "note", role: "NOTE", createdAt: day("01-11") });
    t.request("taken", -5_000);
    t.row("taken", -5_000, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ approvalRequestId: "request-taken" })).sold("b", 5_000, day("04-01")).spend("fine", "b", 5_000, day("04-01"));
    const { left, bookings } = await t.run();
    expect(left).toEqual([["plain", "incomplete approval"], ["taken", "older unposted lot"]]);
    expect(bookings.b).toMatchObject({ kind: "READY" });
  });

  it("MUTATION: credit let go of a left-out booking for one note frees that note's credit alone", async () => {
    const at = day("04-01");
    const t = oldCredit().grant("first", 6_000, day("02-01")).grant("noted", 4_000, day("02-02")).sold("lost", 10_000, day("03-01")).spend("both", "lost", 10_000, day("03-01")).grant("next", 4_000, day("03-02"));
    t.db.rows("memberCredit", { id: "noted" })[0]!.xeroCreditNoteId = "note";
    t.row("a-written-down", -4_000, at, "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: at }).back("b-let-go", "lost", 4_000, at, { outsideSpendConvergedAt: at })
      .sold("b", 4_000, day("05-01")).spend("fine", "b", 4_000, day("05-01"));
    t.unproved.set("lost", "UNPRICED_NIGHT");
    const journal = t.watch();
    const { bookings } = await t.run();
    expect(bookings.b).toMatchObject({ kind: "READY" });
    expect(journal[keys.credit("fine")]!.lots).not.toHaveProperty("first");
  });

  it("a booking whose charge names a member since merged away is listed as that", async () => {
    const t = oldCredit().grant("grant", 5_000, day("02-10")).sold("b", 5_000, day("03-01"), { name: "merged-away" }).spend("spend", "b", 5_000, day("03-01"));
    const { left, bookings } = await t.run();
    expect(left).toEqual([["spend", "merged member"]]);
    expect(bookings.b).toMatchObject({ kind: "LEFT_OUT", reason: "CREDIT_LEFT_OUT" });
  });

  it("MUTATION: credit the journal would hold at other cents than the app is never ready, nor is a booking it paid", async () => {
    const t = oldCredit().grant("grant", 5_000, day("02-10")).sold("b", 1_000, day("03-01")).spend("spend", "b", 1_000, day("03-01"));
    const { client } = t.db.rollingBack();
    const { postMemberCreditGrant } = await import("@/lib/member-money/doors");
    await postMemberCreditGrant(t.db.tx, memberMoneyTestContext(), { rule: "R11", classification: "officer", memberId: M, memberCreditId: "grant", cents: 4_900, reason: "Goodwill", approval: { requestId: "r", requesterId: ASKER, approverId: OFFICER, reason: "Goodwill" } });
    const { outcomes } = await runMemberMoneyTrial({ client: client as unknown as Parameters<typeof runMemberMoneyTrial>[0]["client"], pauseMs: 0 });
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "LEFT_OUT", bookingId: "b", reason: "CREDIT_LEFT_OUT" },
      { kind: "CREDIT_LEFT_OUT", ledgerCents: 4_900, appCents: 4_000, rows: [{ creditId: "spend", reason: "booking left out", bookingId: "b" }], problems: expect.arrayContaining(["credit row grant is $50.00, and the journal holds $49.00 for it"]) }]);
  });
});

describe("who gave it and who took it away", () => {
  it("opening credit, an age-up, a converted document and the member's own money each name what funded them", async () => {
    const t = oldCredit().row("opening", 1_000, day("02-01"), "ADMIN_ADJUSTMENT", { openingCreditBatchId: "batch", approvedById: OFFICER })
      .row("aged", 200, day("02-02"), "ADMIN_ADJUSTMENT").grant("converted", 300, day("02-03"), { xeroCashCreditId: "document" }).grant("own", 400, day("02-04"), { ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" });
    t.db.seed("openingCreditBatch", { id: "batch" });
    t.db.seed("memberSubscriptionAgeUpAdjustment", { id: "adjustment", memberCreditId: "aged" });
    const journal = t.watch();
    const { credit } = await t.run();
    expect(credit, JSON.stringify(credit)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 1_900, notes: [] });
    expect(Object.fromEntries(["opening", "aged", "converted", "own"].map((id) => [id, journal[keys.credit(id)]!.against[0]]))).toEqual({ opening: "GOODWILL", aged: "GOODWILL", converted: "EXTERNAL_CONTROL", own: "BANK" });
  });

  it("no account chosen is goodwill, with its dollars; own money with no account, or no request at all, is listed", async () => {
    const t = oldCredit().grant("old", 10_000, day("02-01"), { grantAccount: null }).grant("own", 500, day("02-02"), { grantAccount: "MEMBER_OWN_MONEY" }).row("unasked", 700, day("02-03"), "ADMIN_ADJUSTMENT");
    const { credit, left, words } = await t.run();
    expect(left).toEqual([["own", "incomplete approval"], ["unasked", "incomplete approval"]]);
    expect(credit).toMatchObject({ notes: [{ kind: "GOODWILL_ASSUMED", cents: 10_000 }] });
    expect(words).toContain("    note: $100.00 was given before officers chose an account; it is shown as goodwill");
    expect(words).toContain("    +$5.00  own  incomplete approval: it was the member's own money, and the app did not keep which account it arrived in");
  });

  it("MUTATION: every row posted and the census content, but the app's balance a cent more: listed, never READY", async () => {
    legacy.appCentsOut = 1;
    const { credit } = await oldCredit().grant("given", 10_000, day("02-01")).run();
    expect(credit).toMatchObject({ kind: "CREDIT_LEFT_OUT", ledgerCents: 10_000, appCents: 10_001, rows: [], problems: ["the journal's credit is not the app's balance"] });
  });

  it("an opening credit reversed, and own money withdrawn, each take back their own grant; a spend before then could use it", async () => {
    const t = oldCredit().row("opening", 1_000, day("02-01"), "ADMIN_ADJUSTMENT", { openingCreditBatchId: "batch", approvedById: OFFICER }).row("reversed", -1_000, day("03-01"), "ADMIN_ADJUSTMENT", { openingCreditBatchId: "batch", approvedById: OFFICER });
    t.db.seed("openingCreditBatch", { id: "batch", reversedAt: day("03-01") });
    const withdrawnAt = day("04-02");
    t.request("own", 400, { ownMoneyReceiptAccount: "STRIPE_BANK" });
    t.row("own", 400, day("04-01"), "ADMIN_ADJUSTMENT", t.officers({ outsideSpendConvergedAt: withdrawnAt }))
      .row("withdrawn", -400, withdrawnAt, "ADMIN_ADJUSTMENT", { approvedById: OFFICER, outsideSpendConvergedAt: withdrawnAt, description: "Own-money credit withdrawn: the money did not arrive." });
    const journal = t.watch();
    const { credit } = await t.run();
    expect(credit, JSON.stringify(credit)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 0, appCents: 0 });
    expect(journal["reversal for withdrawn"]).toMatchObject({ lots: { own: -400 }, against: ["STRIPE_CLEARING"] });
    // Part of it was spent first, so the journal no longer holds the whole grant to take back.
    const spent = oldCredit().row("opening", 1_000, day("02-01"), "ADMIN_ADJUSTMENT", { openingCreditBatchId: "batch", approvedById: OFFICER }).sold("b", 300, day("02-10")).spend("spend", "b", 300, day("02-10"))
      .grant("more", 500, day("02-20")).row("reversed", -1_000, day("03-01"), "ADMIN_ADJUSTMENT", { openingCreditBatchId: "batch", approvedById: OFFICER });
    spent.db.seed("openingCreditBatch", { id: "batch", reversedAt: day("03-01") });
    const { left, bookings } = await spent.run();
    expect(bookings.b).toMatchObject({ kind: "READY" });
    expect(left).toEqual([["reversed", "over remaining"]]);
  });

  it("a deduction takes the credit with no Xero note, and its cancelling gives exactly that back, where one cancelled deduction matches", async () => {
    const t = oldCredit().grant("grant", 5_000, day("02-01"));
    t.request("taken", -1_000);
    t.row("taken", -1_000, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ approvalRequestId: "request-taken" }));
    t.db.seed("adminCreditDeductionCorrection", { id: "correction", requestId: "request-taken", memberId: M, status: "CANCELLED", cancelledById: OFFICER, cancelledAt: day("03-02") });
    t.row("given-back", 1_000, day("03-02"), "ADMIN_ADJUSTMENT", { approvedById: OFFICER, description: creditDeductionCancelledDescription("taken") });
    const journal = t.watch();
    expect((await t.run()).credit).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 5_000 });
    expect(journal["reversal for given-back"]!.lots).toEqual({ grant: 1_000 });
    // Two cancelled deductions of the same words and cents: which one this undid is not known.
    t.request("taken-twin", -1_000, { description: "taken" });
    t.db.seed("adminCreditDeductionCorrection", { id: "twin", requestId: "request-taken-twin", memberId: M, status: "CANCELLED", cancelledById: OFFICER, cancelledAt: day("03-02") });
    expect((await t.run()).left).toEqual([["given-back", "unposted write-down"]]);
  });

  it("MUTATION: a deduction cancelled after one of its two Xero notes was corrected gives back the other's cents only, and nothing else of it can be given back (#5551)", async () => {
    const partCancelled = (givenBack: { cents: number; note?: string }) => {
      const t = oldCredit().grant("free", 500, day("02-01")).grant("one", 1_000, day("02-02")).grant("two", 2_000, day("02-03"));
      for (const row of t.db.rows("memberCredit")) if (row.id !== "free") Object.assign(row, { xeroCreditNoteId: `note-${row.id}` });
      t.request("taken", -3_300);
      t.row("taken", -300, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ approvalRequestId: "request-taken" }));
      t.db.seed("adminCreditDeductionCorrection", { id: "correction", requestId: "request-taken", memberId: M, status: "COMPLETED", cancelledById: OFFICER, cancelledAt: day("03-02") });
      for (const [note, cents, completedAt] of [["one", 1_000, day("03-01")], ["two", 2_000, null]] as const) {
        t.row(`taken-${note}`, -cents, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ description: "taken", xeroCreditNoteId: `note-${note}`, outsideSpendConvergedAt: day("03-01") }));
        t.db.seed("adminCreditDeductionCorrectionLine", { id: `line-${note}`, correctionId: "correction", memberCreditId: `taken-${note}`, xeroCreditNoteId: `note-${note}`, amountCents: cents, completedAt });
      }
      const note = givenBack.note === undefined ? {} : { xeroCreditNoteId: `note-${givenBack.note}`, outsideSpendConvergedAt: day("03-02") };
      return t.row("given-back", givenBack.cents, day("03-02"), "ADMIN_ADJUSTMENT", { ...note, approvedById: OFFICER, description: creditDeductionCancelledDescription("taken") });
    };
    const t = partCancelled({ cents: 2_000, note: "two" });
    const journal = t.watch();
    expect((await t.run()).credit).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 2_200 });
    expect(journal["reversal for given-back"]!.lots).toEqual({ two: 2_000 });
    // No cancel writes either of these: the corrected line and the credit with no note stay deducted.
    for (const never of [{ cents: 1_000, note: "one" }, { cents: 300 }]) expect((await partCancelled(never).run()).left).toEqual([["given-back", "unposted write-down"]]);
  });

  it("MUTATION: a deduction that could have come from either of two credits on one note is listed, and a later row that needs either", async () => {
    const shared = { xeroCreditNoteId: "note" };
    const noted = (cents: number) => {
      const t = oldCredit().grant("one", 1_000, day("02-01")).grant("two", 1_000, day("02-02"));
      for (const row of t.db.rows("memberCredit")) Object.assign(row, shared);
      t.request("taken", -cents);
      t.db.seed("adminCreditDeductionCorrection", { id: "correction", requestId: "request-taken", memberId: M, status: "RESERVED" });
      t.db.seed("adminCreditDeductionCorrectionLine", { id: "line", correctionId: "correction", memberCreditId: "taken", xeroCreditNoteId: "note", amountCents: cents });
      return t.row("taken", -cents, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ ...shared, outsideSpendConvergedAt: day("03-01") }));
    };
    const either = noted(1_400).grant("three", 1_000, day("03-02")).sold("b", 500, day("03-03")).spend("spend", "b", 500, day("03-03"));
    const { left, words } = await either.run();
    expect(left).toEqual([["taken", "over remaining"], ["spend", "older unposted lot"]]);
    expect(words).toContain("    -$5.00  spend  booking b  older unposted lot: it needs one, and how much an older deduction took from that is not known");
    expect((await noted(2_000).run()).credit).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 0 });
  });

  it("MUTATION: credit that has a Xero note now may have had none when a deduction was made: taken from it, or from any other, only where a record says", async () => {
    const noted = (link: Date | null, firstNoted = true) => {
      const t = firstNoted ? oldCredit().grant("noted", 8_000, day("02-01")).grant("plain", 5_000, day("02-02")) : oldCredit().grant("plain", 5_000, day("02-01")).grant("noted", 8_000, day("02-02"));
      t.db.rows("memberCredit", { id: "noted" })[0]!.xeroCreditNoteId = "note";
      if (link) t.db.seed("xeroObjectLink", { id: "link", localModel: "MemberCredit", localId: "noted", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "note", role: "NOTE", createdAt: link });
      t.request("taken", -5_000);
      return t.row("taken", -5_000, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ approvalRequestId: "request-taken" }));
    };
    const took = async (t: ReturnType<typeof noted>) => {
      const journal = t.watch();
      const { left } = await t.run();
      return left.length > 0 ? left : journal[keys.credit("taken")]!.lots;
    };
    expect(await took(noted(null)), "nothing says when the note came").toEqual([["taken", "over remaining"]]);
    expect(await took(noted(day("03-02"))), "the note came after").toEqual([["taken", "over remaining"]]);
    expect(await took(noted(day("02-03"))), "the note was there").toEqual({ plain: -5_000 });
    expect(await took(noted(null, false)), "the older credit covers it either way").toEqual({ plain: -5_000 });
  });

  it("MUTATION: a deduction part from a converted Xero document is the one request's, found by what its own rows leave of it", async () => {
    const split = () => {
      const t = oldCredit().grant("plain", 5_000, day("02-01")).grant("document", 3_000, day("02-02"), { xeroCashCreditId: "doc" });
      t.db.rows("memberCredit", { id: "document" })[0]!.xeroCashCreditId = "doc";
      t.request("taken", -8_000);
      return t.row("taken", -5_000, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ approvalRequestId: "request-taken" }))
        .row("rest", -3_000, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ xeroCashCreditId: "doc", description: "taken" }));
    };
    const t = split();
    const journal = t.watch();
    expect((await t.run()).credit).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 0, appCents: 0 });
    expect(journal[keys.credit("rest")]!.lots).toEqual({ document: -3_000 });
    // A request its rows do not add up to says nothing of who approved the rest.
    const other = split();
    other.db.rows("adminCreditAdjustmentRequest", { id: "request-taken" })[0]!.amountCents = -9_000;
    expect((await other.run()).left).toEqual([["rest", "incomplete approval"]]);
  });

  it("the credit named as the one to put right is the one a row draws on, not the oldest left out", async () => {
    const t = oldCredit().row("unasked", 1_000, day("02-01"), "ADMIN_ADJUSTMENT").row("noted", 1_000, day("02-02"), "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note" })
      .row("used", -1_000, day("03-01"), "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: day("03-01") });
    expect((await t.run()).words).toContain("    -$10.00  used  older unposted lot: it needs noted, which is left out");
  });

  it("MUTATION: an outside spend on credit a deduction of unknown split may have drawn on says that, not that the credit is left out", async () => {
    const t = oldCredit().grant("one", 1_000, day("02-01")).grant("two", 1_000, day("02-02"));
    t.db.rows("memberCredit", { id: "one" })[0]!.xeroCreditNoteId = "note";
    t.request("taken", -1_400);
    t.row("taken", -1_400, day("03-01"), "ADMIN_ADJUSTMENT", t.officers({ approvalRequestId: "request-taken" }))
      .row("used", -500, day("03-02"), "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: day("03-02") });
    const { words } = await t.run();
    expect(words.filter((each) => each.includes("  used  "))).toEqual(["    -$5.00  used  older unposted lot: it needs one, and how much an older deduction took from that is not known"]);
  });

  it("credit spent in Xero outside the app comes off the credit its note funded, and its undoing is the exact reverse", async () => {
    const at = day("03-01");
    const t = oldCredit().grant("other", 500, day("02-01")).grant("noted", 4_000, day("02-02"));
    t.db.rows("memberCredit", { id: "noted" })[0]!.xeroCreditNoteId = "note";
    t.row("used", -1_000, at, "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: at }).row("used-again", -500, day("03-02"), "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: day("03-02") })
      .row("undone", 500, day("03-03"), "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: day("03-03"), description: CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION });
    const journal = t.watch();
    expect((await t.run()).credit).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 3_500 });
    expect(journal[keys.credit("used")]).toMatchObject({ lots: { noted: -1_000 }, against: ["EXTERNAL_CONTROL"] });
    expect(journal["reversal for undone"]!.lots).toEqual({ noted: 500 });
  });

  it("a booking's part let go for an outside spend posts before the credit is written down, whichever row came first", async () => {
    const at = day("04-01");
    const t = oldCredit().grant("noted", 4_000, day("02-02")).sold("b", 4_000, day("03-01")).spend("spend", "b", 3_000, day("03-01"));
    t.db.rows("memberCredit", { id: "noted" })[0]!.xeroCreditNoteId = "note";
    t.row("a-written-down", -3_000, at, "ADMIN_ADJUSTMENT", { xeroCreditNoteId: "note", outsideSpendConvergedAt: at }).back("b-let-go", "b", 3_000, at, { outsideSpendConvergedAt: at });
    const { credit, bookings } = await t.run();
    expect(credit, JSON.stringify(credit)).toMatchObject({ kind: "CREDIT_READY", ledgerCents: 1_000, appCents: 1_000 });
    expect(bookings.b).toMatchObject({ money: { leftOwingCents: 4_000 } });
  });
});

describe("the run", () => {
  it("one member's whole credit is one try, said once, whichever of its bookings is asked for; --limit counts it as one", async () => {
    const t = oldCredit().grant("grant", 3_000, day("02-10")).sold("b", 1_000, day("03-01")).spend("one", "b", 1_000, day("03-01")).sold("c", 1_000, day("03-02")).spend("two", "c", 1_000, day("03-02")).sold("plain", 500, day("03-03"), { card: 500 });
    const whole = await t.run();
    expect(whole.outcomes.map((each) => ("bookingId" in each ? each.bookingId : each.kind))).toEqual(["b", "c", "CREDIT_READY", "plain"]);
    expect(whole.locks.map((lock) => lock.of)).toEqual(["b", "plain"]);
    expect((await t.run({ bookingIds: ["c", "b"] })).outcomes.map((each) => each.kind)).toEqual(["READY", "READY", "CREDIT_READY"]);
    expect((await t.run({ limit: 1 })).outcomes).toHaveLength(3);
    expect((await t.run({ memberIds: [M] })).outcomes).toHaveLength(3);
    await expect(t.run({ memberIds: ["nobody"] })).rejects.toThrow("No account credit for member nobody in this database.");
  });

  it("MUTATION: credit spent on another booking before the locks were held starts the transaction again, with that booking", async () => {
    const t = oldCredit().grant("grant", 3_000, day("02-10")).sold("b", 1_000, day("03-01")).spend("one", "b", 1_000, day("03-01")).sold("z", 1_000, day("03-02"));
    // Written between the first read and the locks: outside the transaction, so its rollback does not take it back.
    const late = { id: "late", memberId: M, type: "BOOKING_APPLIED", amountCents: -1_000, appliedToBookingId: "z", description: "late", createdAt: day("03-02") };
    legacy.onLock = () => { if (t.db.rows("memberCredit", { id: "late" }).length === 0) t.db.seed("memberCredit", late); };
    const { outcomes, opened } = await t.run({ bookingIds: ["b"] });
    expect(legacy.locked.slice(0, 2).map((lock) => lock.bookings)).toEqual([["b"], ["b"]]);
    // It comes back each time here, as the rollback takes it away, so the run says so rather than post half of it.
    expect(opened).toBe(2);
    expect(outcomes).toMatchObject([{ kind: "LEFT_OUT", bookingId: "b", reason: "LOCK_TIMEOUT" }, { kind: "LEFT_OUT", bookingId: "z", reason: "LOCK_TIMEOUT" }, { kind: "CREDIT_NOT_TRIED", memberId: M, reason: "LOCK_TIMEOUT" }]);
  });

  it("a booking credit reaches after the run chose to try it alone is tried with the member's", async () => {
    const t = oldCredit().sold("b", 1_000, day("03-01")).grant("grant", 3_000, day("02-10"));
    const { client } = t.db.rollingBack();
    legacy.onLock = () => { if (t.db.rows("memberCredit", { id: "late" }).length === 0) t.db.seed("memberCredit", { id: "late", memberId: M, type: "BOOKING_APPLIED", amountCents: -1_000, appliedToBookingId: "b", description: "late", createdAt: day("03-02") }); };
    const keep = client.$transaction;
    client.$transaction = async (work) => {
      const late = () => t.db.rows("memberCredit", { id: "late" });
      try { return await keep(work); } finally { if (late().length === 0) legacy.onLock?.(); }
    };
    const { outcomes } = await runMemberMoneyTrial({ client: client as unknown as Parameters<typeof runMemberMoneyTrial>[0]["client"], bookingIds: ["b"], pauseMs: 0 });
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ kind: "READY", bookingId: "b", money: { credit: { spentCents: 1_000 } } }, { kind: "CREDIT_READY", appCents: 2_000 }]);
  });

  it.each([
    [Object.assign(new Error("Transaction already closed"), { code: "P2028" }), "TOOK_TOO_LONG"],
    [new Error("something else"), "UNEXPECTED_ERROR"],
  ])("a transaction that fails (%s) still lists every booking and the member, as %s", async (failure, reason) => {
    const t = oldCredit().grant("grant", 3_000, day("02-10")).sold("b", 1_000, day("03-01")).spend("one", "b", 1_000, day("03-01"));
    legacy.onLock = () => { throw failure; };
    const { outcomes, words } = await t.run();
    expect(outcomes).toMatchObject([{ kind: "LEFT_OUT", bookingId: "b", reason, figures: null }, { kind: "CREDIT_NOT_TRIED", memberId: M, reason }]);
    expect(words.some((line) => line.startsWith(`CREDIT LEFT OUT  ${M}  ${reason}`))).toBe(true);
  });
});
