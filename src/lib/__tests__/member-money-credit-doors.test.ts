/**
 * The credit doors on a fake store (#4517, M5b and M5c). The money-coverage shards do not run the
 * PostgreSQL suites, so these tests are what covers the doors there: a post happens once,
 * a skip leaves the event key unused, and a cap refusal is not caught.
 * What PostgreSQL stores is `member-money-credit-writers.realdb.test.ts`.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lockMemberCreditLedger } from "@/lib/member-credit-ledger-lock";
import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";
import { creditNoteWriteDownDescription } from "@/lib/xero-credit-note-write-down";
import { OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION } from "@/lib/admin-credit-grant-account";
import { memberMoneyEventKeys, MemberMoneyPlanError } from "@/lib/member-money";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "@/lib/member-money/internal/post";
import {
  listUnjournaledCreditRows,
  postMemberCreditApplication,
  postMemberCreditGiveBack,
  postMemberCreditGrant,
  postMemberCreditGrantReversal,
  postMemberCreditRestore,
  lockUnjournaledCreditApplicationMembers,
  postUnjournaledBookingCreditApplications,
} from "@/lib/member-money/internal/credit-posting";
import {
  postMemberCreditDeduction,
  postMemberCreditMergeTransfer,
  postMemberCreditOutsideSpend,
  postMemberCreditOutsideSpendUndo,
  postMemberCreditWriteDownReversal,
} from "@/lib/member-money/internal/credit-write-downs";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { matchesWhere, type WhereInput } from "./support/prisma-where";

const state = vi.hoisted(() => ({
  live: new Map<string, number>(),
  credits: [] as CreditRow[],
  events: [] as JournalEvent[],
  lines: [] as MoneyLine[],
  obligations: new Map<string, { id: string; debtorKind: string; memberId: string | null }>(),
  bookings: new Map<string, { lodgeId: string }>(),
  sourceLinks: [] as Array<{ sourceKind: string; sourceId: string; sourceVersion: string }>,
  writeDowns: [] as WriteDownLine[],
}));

vi.mock("@/lib/member-money/internal/post", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/internal/post")),
  postMemberMoneyEvent: vi.fn(async () => {}),
  reverseMemberMoneyJournal: vi.fn(async () => {}),
}));
vi.mock("@/lib/member-credit-ledger-lock", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-credit-ledger-lock");
  const lockMemberCreditLedger = vi.fn(async (_memberId: string, _tx: unknown) => {});
  return {
    ...actual,
    lockMemberCreditLedger,
    // The real helper chooses and orders the members; each key it takes is recorded on the one spy.
    lockMemberCreditLedgers: (memberIds: readonly string[], tx: unknown) =>
      actual.lockMemberCreditLedgers(memberIds, {
        $executeRaw: (async (_sql: TemplateStringsArray, _namespace: Prisma.Sql, member: Prisma.Sql) => {
          await lockMemberCreditLedger(String(member.values[0]), tx);
          return 1;
        }) as never,
      }),
  };
});
vi.mock("@/lib/member-money/internal/application-read", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/internal/application-read")),
  readMemberMoneyApplicationState: vi.fn(async () => ({ sources: [], obligations: [], applications: [], reservations: [] })),
}));
vi.mock("@/lib/member-money/internal/booking-journal-read", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/internal/booking-journal-read")),
  readBookingLiveChargeCents: vi.fn(async (_db: unknown, bookingId: string) => state.live.get(bookingId) ?? 1_000_000),
}));

const posted = vi.mocked(postMemberMoneyEvent);
const reversed = vi.mocked(reverseMemberMoneyJournal);
const locked = vi.mocked(lockMemberCreditLedger);
const journal = memberMoneyTestContext();
const inactive = { inactive: "unusable-currency" as const, detail: "the stored currency cannot be charged" };
const officer = { requestId: "req-1", requesterId: "officer-1", approverId: "treasurer-1", reason: "goodwill" };
const system = { system: true as const, requestId: "adj-1", reason: "age-up credit" };

interface CreditRow {
  id: string;
  memberId: string;
  amountCents: number;
  type: string;
  description: string;
  openingCreditBatchId: string | null;
  openingCreditBatch: { reversedAt: Date | null } | null;
  restoredFromBookingId: string | null;
  approvalRequestId: string | null;
  appliedToBookingId: string | null;
  sourceBookingId: string | null;
  outsideSpendConvergedAt: Date | null;
  requestedById: string | null;
  approvedById: string | null;
  xeroCreditNoteId: string | null;
  xeroCashCreditId: string | null;
  ageUpAdjustment: { id: string } | null;
}

/** A posted R22 write-down line, as the undo door reads it. */
interface WriteDownLine {
  account: string;
  side: string;
  memberId: string;
  creditLotId: string;
  amountCents: number;
  evidence: { rule: string; deduction?: boolean; approval?: { requestId: string } };
  journal: { id: string; reversedBy: null | { id: string }; event: { kind: string; eventKey: string; recordedAt: Date }; lines: Array<{ id: string }> };
}

interface Application {
  id: string;
  applicationKey: string;
  amountCents: number;
  reversesApplicationId: string | null;
  reversedBy: { id: string } | null;
  sourceLine: { id: string; creditLotId: string | null; memberId: string | null };
  obligation: { obligationKey: string };
}

interface JournalEvent {
  eventKey: string;
  kind: string;
  origin: string;
  journal: null | {
    id: string;
    reversedBy: { id: string } | null;
    applications: Application[];
    lines: Array<{ id: string; account: string; side: string; bookingId: string; memberId: string; evidence?: { rule: string } }>;
  };
}

interface MoneyLine {
  account: string;
  memberId: string;
  creditLotId: string | null;
  side: string;
  amountCents: number;
}

function rowMatches(row: object, where: unknown): boolean {
  return matchesWhere(row, (where ?? {}) as WhereInput);
}

function projectEvent(event: JournalEvent, select: { journal?: { select?: { applications?: { where?: unknown; take?: number; select?: Record<string, boolean> }; lines?: { where?: unknown; take?: number; select?: Record<string, boolean> } } } } | undefined) {
  const journalSelect = select?.journal?.select;
  let applications = event.journal?.applications ?? [];
  const applicationQuery = journalSelect?.applications;
  if (applicationQuery?.where) applications = applications.filter((application) => rowMatches(application, applicationQuery.where));
  if (applicationQuery?.take) applications = applications.slice(0, applicationQuery.take);
  if (applicationQuery?.select && !applicationQuery.select.applicationKey) {
    applications = applications.map((application) => ({ id: application.id }) as Application);
  }
  let lines = event.journal?.lines ?? [];
  const lineQuery = journalSelect?.lines;
  if (lineQuery?.where) lines = lines.filter((line) => rowMatches(line, lineQuery.where));
  if (lineQuery?.take) lines = lines.slice(0, lineQuery.take);
  return {
    eventKey: event.eventKey,
    kind: event.kind,
    origin: event.origin,
    journal: event.journal ? { id: event.journal.id, reversedBy: event.journal.reversedBy, applications, lines } : null,
  };
}

const paymentLock = vi.fn(async () => 1);
const db = {
  $executeRaw: paymentLock,
  memberCredit: {
    findMany: async ({ where }: { where?: unknown } = {}) => state.credits.filter((row) => rowMatches(row, where ?? {})),
  },
  memberMoneyObligation: {
    findUnique: async ({ where }: { where: { obligationKey: string } }) => state.obligations.get(where.obligationKey) ?? null,
    findFirst: async ({ where }: { where: { obligationKey: { startsWith: string } } }) =>
      [...state.obligations.entries()].find(([key]) => key.startsWith(where.obligationKey.startsWith))?.[1] ?? null,
  },
  memberMoneySourceLink: {
    findMany: async ({ where }: { where: unknown }) => state.sourceLinks.filter((link) => rowMatches(link, where)),
  },
  booking: {
    findUnique: async ({ where }: { where: { id: string } }) => state.bookings.get(where.id) ?? null,
  },
  memberMoneyLine: {
    groupBy: async ({ where }: { where: unknown }) => {
      const groups = new Map<string, { memberId: string; creditLotId: string | null; side: string; amountCents: number }>();
      for (const line of state.lines.filter((row) => rowMatches(row, where))) {
        const key = `${line.memberId}|${line.creditLotId}|${line.side}`;
        const group = groups.get(key) ?? { memberId: line.memberId, creditLotId: line.creditLotId, side: line.side, amountCents: 0 };
        group.amountCents += line.amountCents;
        groups.set(key, group);
      }
      return [...groups.values()].map((group) => ({ memberId: group.memberId, creditLotId: group.creditLotId, side: group.side, _sum: { amountCents: group.amountCents } }));
    },
    findMany: async ({ where }: { where: unknown }) => state.writeDowns.filter((line) => rowMatches(line, where)),
  },
  memberMoneyEvent: {
    findMany: async ({ where, select }: { where: { eventKey: { in: string[] } }; select?: Parameters<typeof projectEvent>[1] }) => {
      const found = state.events.filter((event) => where.eventKey.in.includes(event.eventKey)).map((event) => projectEvent(event, select));
      if (select?.journal?.select?.applications?.select?.applicationKey) {
        found.push(projectEvent({ eventKey: "not-a-credit-event", kind: "OTHER", origin: "APP", journal: { id: "decoy", reversedBy: null, applications: [], lines: [] } }, select));
      }
      return found;
    },
    findUnique: async ({ where }: { where: { eventKey: string } }) => state.events.find((event) => event.eventKey === where.eventKey) ?? null,
  },
} as never;

function credit(row: Partial<CreditRow> & Pick<CreditRow, "id" | "memberId" | "amountCents" | "type">): CreditRow {
  return {
    description: "", openingCreditBatchId: null, openingCreditBatch: null, restoredFromBookingId: null, approvalRequestId: null,
    appliedToBookingId: null, sourceBookingId: null, outsideSpendConvergedAt: null, requestedById: null, approvedById: null,
    xeroCreditNoteId: null, xeroCashCreditId: null, ageUpAdjustment: null, ...row,
  };
}

function charge(bookingId: string, lodgeId = "lodge-1", memberId = "m1") {
  state.obligations.set(memberMoneyEventKeys.bookingCharge(bookingId), { id: `obligation-${bookingId}`, debtorKind: "MEMBER", memberId });
  state.bookings.set(bookingId, { lodgeId });
}

function lot(memberId: string, id: string, remaining: number) {
  state.credits.push(credit({ id, memberId, amountCents: Math.max(remaining, 1), type: "CANCELLATION_REFUND" }));
  if (remaining > 0) {
    state.lines.push({ account: "MEMBER_CREDIT", memberId, creditLotId: id, side: "CREDIT", amountCents: remaining });
  }
  state.lines.push({ account: "MEMBER_CREDIT", memberId, creditLotId: null, side: "CREDIT", amountCents: 1 });
}

function applicationEvent(rowId: string, bookingId: string, applications: Application[], lines: NonNullable<JournalEvent["journal"]>["lines"] = [{ id: `debit-${rowId}`, account: "MEMBER_CREDIT", side: "DEBIT", bookingId, memberId: "m1" }]): JournalEvent {
  return {
    eventKey: memberMoneyEventKeys.credit(rowId), kind: "CREDIT_APPLICATION", origin: "APP",
    journal: { id: `journal-${rowId}`, reversedBy: null, applications, lines },
  };
}

const openApp = (id: string, bookingId: string, cents: number, lotId = "lot-1"): Application => ({
  id, applicationKey: `credit:${id}|${id}|booking-charge:${bookingId}`, amountCents: cents, reversesApplicationId: null, reversedBy: null,
  sourceLine: { id: `line-${id}`, creditLotId: lotId, memberId: "m1" }, obligation: { obligationKey: memberMoneyEventKeys.bookingCharge(bookingId) },
});

beforeEach(() => {
  state.live.clear();
  state.credits.length = 0;
  state.events.length = 0;
  state.lines.length = 0;
  state.obligations.clear();
  state.bookings.clear();
  state.sourceLinks.length = 0;
  state.writeDowns.length = 0;
  posted.mockReset();
  reversed.mockReset();
  locked.mockReset();
  posted.mockResolvedValue(undefined as never);
  reversed.mockResolvedValue(undefined as never);
});

describe("credit doors", () => {
  it("posts an R09 grant from the receivable once, and posts nothing when the journal is inactive, the amount is zero, or the booking was never charged", async () => {
    expect(await postMemberCreditGrant(db, inactive, { rule: "R09", memberId: "m1", memberCreditId: "c1", cents: 4_000, bookingId: "b1", reason: "refund" })).toBeNull();
    expect(await postMemberCreditGrant(db, journal, { rule: "R09", memberId: "m1", memberCreditId: "c1", cents: 0, bookingId: "b1", reason: "refund" })).toBeNull();
    expect(await postMemberCreditGrant(db, journal, { rule: "R09", memberId: "m1", memberCreditId: "c1", cents: 4_000, bookingId: "b1", reason: "refund" })).toBe("no charge obligation");
    expect(posted).not.toHaveBeenCalled();

    charge("b1");
    state.obligations.set(memberMoneyEventKeys.bookingCharge("missing"), { id: "obligation-missing", debtorKind: "MEMBER", memberId: "m1" });
    await expect(postMemberCreditGrant(db, journal, { rule: "R09", memberId: "m1", memberCreditId: "c1", cents: 4_000, bookingId: "missing", reason: "refund" })).rejects.toThrow(MemberMoneyPlanError);
    await postMemberCreditGrant(db, journal, { rule: "R09", memberId: "m1", memberCreditId: "c1", cents: 4_000, bookingId: "b1", reason: "refund" });
    expect(posted).toHaveBeenCalledTimes(1);
    expect(posted.mock.calls[0]![2]).toMatchObject({ kind: "CREDIT_GRANT", eventKey: "credit:c1" });
  });

  it("posts an opening grant as the officer and an age-up as the system, and lets a cap refusal out", async () => {
    await postMemberCreditGrant(db, journal, { rule: "R11", classification: "opening", memberId: "m1", memberCreditId: "open-1", cents: 2_500, reason: "opening", approval: officer });
    await postMemberCreditGrant(db, journal, { rule: "R11", classification: "age-up", memberId: "m1", memberCreditId: "age-1", cents: 800, reason: "age-up", approval: system });
    expect(posted.mock.calls.map((call) => call[2])).toMatchObject([
      { eventKey: "credit:open-1", origin: "OFFICER" },
      { eventKey: "credit:age-1", origin: "APP" },
    ]);
    posted.mockRejectedValueOnce(new MemberMoneyPlanError(["C5_credit_lot_cap"]));
    await expect(postMemberCreditGrant(db, journal, { rule: "R11", classification: "opening", memberId: "m1", memberCreditId: "open-2", cents: 1, reason: "opening", approval: officer })).rejects.toThrow("C5_credit_lot_cap");
  });

  it("posts an application the lots can fund, and skips each reason that would roll the credit write back", async () => {
    expect(await postMemberCreditApplication(db, inactive, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b1", reason: "apply" })).toBeNull();
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 0, bookingId: "b1", reason: "apply" })).toBeNull();
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b1", reason: "apply" })).toBe("no charge obligation");

    charge("b-lot");
    state.credits.push(credit({ id: "unposted", memberId: "m1", amountCents: 500, type: "CANCELLATION_REFUND" }));
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b-lot", reason: "apply" })).toBe("older unposted lot");

    state.credits.length = 0;
    charge("b-short");
    lot("m1", "short", 10);
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b-short", reason: "apply" })).toBe("over remaining");

    state.credits.length = 0;
    state.lines.length = 0;
    charge("b-back");
    lot("m1", "funded", 500);
    state.credits.push(credit({ id: "back", memberId: "m1", amountCents: 50, type: "BOOKING_APPLIED", appliedToBookingId: "b-back" }));
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b-back", reason: "apply" })).toBe("unjournaled give-back");

    state.credits = state.credits.filter((row) => row.id !== "back");
    paymentLock.mockImplementationOnce(async () => { state.live.set("b-back", 80); return 1; });
    state.credits.push(credit({ id: "backed", memberId: "m1", amountCents: 50, type: "BOOKING_APPLIED", appliedToBookingId: "b-back" }));
    state.events.push({ eventKey: memberMoneyEventKeys.credit("backed"), kind: "CREDIT_GIVE_BACK", origin: "APP", journal: { id: "j-backed", reversedBy: null, applications: [], lines: [] } });
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b-back", reason: "apply" })).toBe("over the live charge");

    state.live.set("b-back", 1_000);
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b-back", reason: "apply" })).toBeNull();
    expect(posted).toHaveBeenCalledTimes(1);
    expect(posted.mock.calls[0]![2]).toMatchObject({ kind: "CREDIT_APPLICATION", eventKey: "credit:a1" });
    expect(posted.mock.calls[0]![3]).toEqual({ liveChargeCents: 1_000 });
  });

  it("keeps a collection skip for a booking with no Payment row, instead of refusing it at the early lock", async () => {
    charge("b-no-payment");
    lot("m1", "funded", 500);
    state.live.set("b-no-payment", 50);
    paymentLock.mockResolvedValueOnce(0);
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b-no-payment", reason: "apply" })).toBe("over the live charge");
    expect(posted).not.toHaveBeenCalled();
    expect(paymentLock).toHaveBeenCalled();
  });

  it("spends a later posted lot when a journaled give-back sits ahead of it", async () => {
    charge("b-handed");
    state.credits.push(credit({ id: "handed", memberId: "m1", amountCents: 500, type: "BOOKING_APPLIED", appliedToBookingId: "b-handed" }));
    state.events.push({ eventKey: memberMoneyEventKeys.credit("handed"), kind: "CREDIT_GIVE_BACK", origin: "APP", journal: { id: "j-handed", reversedBy: null, applications: [], lines: [] } });
    lot("m1", "later-grant", 500);
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a-later", cents: 100, bookingId: "b-handed", reason: "apply" })).toBeNull();
    const plan = posted.mock.calls[0]![2];
    expect(plan).toMatchObject({ kind: "CREDIT_APPLICATION", eventKey: "credit:a-later" });
    const legs = "legs" in plan ? plan.legs : [];
    expect(legs.filter((leg) => leg.account === "MEMBER_CREDIT").map((leg) => leg.creditLotId)).toEqual(["later-grant"]);
  });

  it("gives credit back onto the application it releases, oldest first, and skips a give-back the journal cannot cover", async () => {
    expect(await postMemberCreditGiveBack(db, journal, { memberId: "m1", memberCreditId: "g1", cents: 40, bookingId: "b-none", reason: "back" })).toBe("over give-back");
    charge("b-gb");
    const bookingId = "b-gb";
    state.credits.push(credit({ id: "row-a", memberId: "m1", amountCents: -1_000, type: "BOOKING_APPLIED", appliedToBookingId: bookingId }));
    state.events.push(applicationEvent("row-a", bookingId, [
      openApp("app-a", bookingId, 1_000),
      { ...openApp("app-reverse", bookingId, 10), reversesApplicationId: "app-a" },
      { ...openApp("app-reversed", bookingId, 10), reversedBy: { id: "later" } },
      { ...openApp("app-other", bookingId, 10), obligation: { obligationKey: "booking-charge:other" } },
      { ...openApp("app-nolot", bookingId, 10), sourceLine: { id: "line-nolot", creditLotId: null, memberId: "m1" } },
      { ...openApp("app-keep", bookingId, 20), applicationKey: "credit:app-keep|missing:keep|tail" },
    ]));
    state.events.push({ eventKey: memberMoneyEventKeys.credit("row-empty"), kind: "CREDIT_APPLICATION", origin: "APP", journal: null });
    expect(await postMemberCreditGiveBack(db, journal, { memberId: "m1", memberCreditId: "g1", cents: 400, bookingId, reason: "back" })).toBeNull();
    expect(posted.mock.calls[0]![2]).toMatchObject({
      kind: "CREDIT_APPLICATION",
      eventKey: "credit:g1",
      applications: [
        expect.objectContaining({ reversesApplicationId: "app-a", amountCents: 1_000 }),
        expect.objectContaining({ amountCents: 600 }),
      ],
    });
  });

  it("restores only when every applying row is a posted application, and names the receivable", async () => {
    expect(await postMemberCreditRestore(db, journal, { memberId: "m1", restoreRowId: "r1", cents: 100, bookingId: "b-none", reason: "restore" })).toBe("unrestorable link");
    charge("b-restore");
    state.credits.push(credit({ id: "applied", memberId: "m1", amountCents: -100, type: "BOOKING_APPLIED", appliedToBookingId: "b-restore" }));
    state.events.push(applicationEvent("applied", "b-restore", []));
    expect(await postMemberCreditRestore(db, journal, { memberId: "m1", restoreRowId: "r1", cents: 100, bookingId: "b-restore", reason: "restore" })).toBeNull();
    expect(posted.mock.calls[0]![2]).toMatchObject({
      kind: "CREDIT_RESTORE",
      eventKey: "credit-restore:r1",
      legs: [
        expect.objectContaining({ account: "MEMBER_RECEIVABLE", side: "DEBIT", evidence: expect.objectContaining({ restores: ["applied"] }) }),
        expect.objectContaining({ account: "MEMBER_CREDIT", creditLotId: "r1" }),
      ],
    });
    expect(await postMemberCreditRestore(db, inactive, { memberId: "m1", restoreRowId: "r1", cents: 100, bookingId: "b-restore", reason: "restore" })).toBeNull();
    expect(await postMemberCreditRestore(db, journal, { memberId: "m1", restoreRowId: "r1", cents: 0, bookingId: "b-restore", reason: "restore" })).toBeNull();
  });

  it("reverses a posted grant once, and leaves an unposted or already reversed grant alone", async () => {
    expect(await postMemberCreditGrantReversal(db, inactive, { memberId: "m1", memberCreditId: "c1", reason: "undo" })).toBeNull();
    expect(await postMemberCreditGrantReversal(db, journal, { memberId: "m1", memberCreditId: "c1", reason: "undo" })).toBe("unposted grant");
    state.events.push({ eventKey: memberMoneyEventKeys.credit("c1"), kind: "CREDIT_GRANT", origin: "APP", journal: null });
    expect(await postMemberCreditGrantReversal(db, journal, { memberId: "m1", memberCreditId: "c1", reason: "undo" })).toBe("unposted grant");
    state.events[0] = { ...state.events[0]!, journal: { id: "j-c1", reversedBy: { id: "already" }, applications: [], lines: [] } };
    expect(await postMemberCreditGrantReversal(db, journal, { memberId: "m1", memberCreditId: "c1", reason: "undo" })).toBeNull();
    expect(reversed).not.toHaveBeenCalled();
    state.events[0] = { ...state.events[0]!, origin: "OFFICER", journal: { id: "j-c1", reversedBy: null, applications: [], lines: [] } };
    expect(await postMemberCreditGrantReversal(db, journal, { memberId: "m1", memberCreditId: "c1", reason: "undo", origin: "APP" })).toBeNull();
    expect(reversed).toHaveBeenCalledWith(db, journal, expect.objectContaining({ reversesJournalId: "j-c1", origin: "APP" }));
  });

  it("after a charge, posts each still-unjournaled application of the charge's debtor once, every member locked in order", async () => {
    expect(await postUnjournaledBookingCreditApplications(db, inactive, "b1")).toBeUndefined();
    expect(await postUnjournaledBookingCreditApplications(db, journal, "b1")).toBeUndefined();
    charge("b1", "lodge-1", "m-a");
    lot("m-b", "lot-b", 5_000);
    lot("m-a", "lot-a", 5_000);
    state.credits.push(
      credit({ id: "done", memberId: "m-a", amountCents: -100, type: "BOOKING_APPLIED", appliedToBookingId: "b1" }),
      credit({ id: "pend-b", memberId: "m-b", amountCents: -400, type: "BOOKING_APPLIED", appliedToBookingId: "b1" }),
      credit({ id: "pend-a", memberId: "m-a", amountCents: -250, type: "BOOKING_APPLIED", appliedToBookingId: "b1" }),
    );
    state.events.push({ eventKey: memberMoneyEventKeys.credit("done"), kind: "CREDIT_APPLICATION", origin: "APP", journal: null });
    await postUnjournaledBookingCreditApplications(db, journal, "b1");
    expect(locked.mock.calls.map((call) => call[0])).toEqual(["m-a", "m-b"]);
    // m-b is not the charge's debtor (a merge or owner move): the store would refuse it, so it is skipped.
    expect(posted.mock.calls.map((call) => (call[2] as { eventKey: string }).eventKey)).toEqual(["credit:pend-a"]);
  });

  it("locks every child's pending credit members once, sorted across the bookings", async () => {
    state.credits.push(
      credit({ id: "child-1", memberId: "m-b", amountCents: -100, type: "BOOKING_APPLIED", appliedToBookingId: "c1" }),
      credit({ id: "child-2", memberId: "m-a", amountCents: -100, type: "BOOKING_APPLIED", appliedToBookingId: "c2" }),
      credit({ id: "child-2b", memberId: "m-b", amountCents: -100, type: "BOOKING_APPLIED", appliedToBookingId: "c2" }),
    );
    await lockUnjournaledCreditApplicationMembers(db, inactive, ["c1", "c2"]);
    expect(locked).not.toHaveBeenCalled();
    await lockUnjournaledCreditApplicationMembers(db, journal, ["c1", "c2"]);
    expect(locked.mock.calls.map((call) => call[0])).toEqual(["m-a", "m-b"]);
  });

  it("skips a merged member: an application or give-back against the other member's charge or lines, and a superseded charge", async () => {
    charge("b-merged", "lodge-1", "m-loser");
    lot("m1", "lot-m", 5_000);
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a1", cents: 100, bookingId: "b-merged", reason: "apply" })).toBe("merged member");
    charge("b-succeeded");
    state.obligations.set(`${memberMoneyEventKeys.bookingCharge("b-succeeded")}|for|MEMBER|m1`, { id: "successor", debtorKind: "MEMBER", memberId: "m1" });
    expect(await postMemberCreditApplication(db, journal, { memberId: "m1", memberCreditId: "a2", cents: 100, bookingId: "b-succeeded", reason: "apply" })).toBe("merged member");
    charge("b-lines");
    state.credits.push(credit({ id: "moved", memberId: "m1", amountCents: -500, type: "BOOKING_APPLIED", appliedToBookingId: "b-lines" }));
    state.events.push(applicationEvent("moved", "b-lines", [{ ...openApp("app-loser", "b-lines", 500), sourceLine: { id: "line-loser", creditLotId: "lot-1", memberId: "m-loser" } }]));
    expect(await postMemberCreditGiveBack(db, journal, { memberId: "m1", memberCreditId: "g1", cents: 100, bookingId: "b-lines", reason: "back" })).toBe("merged member");
    expect(posted).not.toHaveBeenCalled();
  });
});

describe("the unjournaled credit census", () => {
  it("does not count another lot's application toward a converge release", async () => {
    const outsideSpendConvergedAt = new Date("2026-07-01T00:00:00Z");
    state.credits.push(
      credit({ id: "fund", memberId: "m1", amountCents: 500, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: "note" }),
      credit({ id: "applied", memberId: "m1", amountCents: -400, type: "BOOKING_APPLIED", appliedToBookingId: "booking" }),
      credit({ id: "release", memberId: "m1", amountCents: 400, type: "BOOKING_APPLIED", appliedToBookingId: "booking", outsideSpendConvergedAt }),
      credit({ id: "spent", memberId: "m1", amountCents: -400, type: "ADMIN_ADJUSTMENT", description: creditNoteWriteDownDescription("booking"), xeroCreditNoteId: "note", outsideSpendConvergedAt }),
    );
    state.events.push(applicationEvent("applied", "booking", [openApp("app", "booking", 400, "other-lot")]));
    expect(await listUnjournaledCreditRows(db)).toEqual(expect.arrayContaining([
      expect.objectContaining({ creditId: "release", reason: "over give-back" }),
      expect.objectContaining({ creditId: "spent", reason: "unjournaled give-back" }),
    ]));
  });
  it("judges an own-money withdrawal and an opening reversal by the door's grant-reversal rule, not the member's total", async () => {
    const retiredAt = new Date("2026-07-01T00:00:00Z");
    lot("m1", "own", 200);
    Object.assign(state.credits.at(-1)!, { type: "ADMIN_ADJUSTMENT", amountCents: 500, requestedById: "officer-1", approvedById: "treasurer-1", outsideSpendConvergedAt: retiredAt });
    lot("m1", "plenty", 10_000);
    state.credits.push(
      credit({ id: "withdrawal", memberId: "m1", amountCents: -500, type: "ADMIN_ADJUSTMENT", approvedById: "treasurer-1", description: OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION, outsideSpendConvergedAt: retiredAt }),
      credit({ id: "open-pos", memberId: "m1", amountCents: 50, type: "ADMIN_ADJUSTMENT", openingCreditBatchId: "batch" }),
      credit({ id: "open-neg", memberId: "m1", amountCents: -50, type: "ADMIN_ADJUSTMENT", openingCreditBatchId: "batch" }),
    );
    const grant = (id: string, cents: number, memberId: string): JournalEvent => ({ eventKey: memberMoneyEventKeys.credit(id), kind: "CREDIT_GRANT", origin: "OFFICER",
      journal: { id: `j-${id}`, reversedBy: null, applications: [], lines: [{ id: `l-${id}`, account: "MEMBER_CREDIT", side: "CREDIT", bookingId: "", memberId, amountCents: cents } as never] } });
    // The withdrawn lot's grant posted 500, but the journal has spent 300 of it: the door skips `over remaining`.
    // A merge left the opening grant's line on another member: the door skips `merged member`.
    state.events.push(grant("own", 500, "m1"), grant("open-pos", 50, "m2"));
    const reasons = new Map((await listUnjournaledCreditRows(db)).map((finding) => [finding.creditId, finding.reason]));
    expect(reasons.get("withdrawal")).toBe("over remaining");
    expect(reasons.get("open-neg")).toBe("merged member");
  });

  it("judges a noted deduction by the reserve's per-lot caps, so a short lot is never covered by its sibling", async () => {
    const noted = (id: string, remaining: number, note: string) => {
      lot("m1", id, remaining);
      Object.assign(state.credits.at(-1)!, { amountCents: 1_000, xeroCreditNoteId: note });
    };
    noted("la", 600, "note-shared");
    noted("lb", 1_000, "note-shared");
    noted("lone", 1_000, "note-lone");
    const deduction = { memberId: "m1", type: "ADMIN_ADJUSTMENT", requestedById: "officer-1", approvedById: "treasurer-1", description: "Approved deduction" };
    state.credits.push(
      credit({ ...deduction, id: "shared", amountCents: -1_400, xeroCreditNoteId: "note-shared" }),
      credit({ ...deduction, id: "lone-ok", amountCents: -1_000, xeroCreditNoteId: "note-lone" }),
    );
    // The journal holds 1,600 on the note, but the reserve may have taken up to 1,000 from la, which holds 600.
    const reasons = new Map((await listUnjournaledCreditRows(db)).map((finding) => [finding.creditId, finding.reason]));
    expect(reasons.get("shared")).toBe("over remaining");
    expect(reasons.get("lone-ok")).toBe("unposted grant");
    // The door, capped at the reserve's split (la 1,000 + lb 400), skips the same row for the same reason.
    expect(await postMemberCreditDeduction(db, journal, { memberId: "m1", memberCreditId: "shared", cents: 1_400, approval: officer, reason: "r",
      lots: { kind: "reserved", slices: [{ creditLotId: "la", cents: 1_000 }, { creditLotId: "lb", cents: 400 }] } })).toBe("over remaining");
  });

  it("names why each row with no credit event was left, and omits a posted row and a reversed opening's negative", async () => {
    expect(await listUnjournaledCreditRows(db)).toEqual([]);

    charge("b-charged");
    state.credits.push(
      credit({ id: "grant-none", memberId: "m1", amountCents: 100, type: "CANCELLATION_REFUND", sourceBookingId: "b-none" }),
      credit({ id: "grant-held", memberId: "m1", amountCents: 100, type: "BOOKING_MODIFICATION_REFUND", sourceBookingId: "b-charged" }),
      credit({ id: "grant-plain", memberId: "m1", amountCents: 100, type: "CANCELLATION_REFUND" }),
      credit({ id: "apply-none", memberId: "m1", amountCents: -100, type: "BOOKING_APPLIED", appliedToBookingId: "b-none" }),
      credit({ id: "later", memberId: "m1", amountCents: 100, type: "ADMIN_ADJUSTMENT" }),
      credit({ id: "deducted", memberId: "m1", amountCents: -100_000, type: "ADMIN_ADJUSTMENT", requestedById: "officer-1", approvedById: "treasurer-1", description: "Approved deduction" }),
      credit({ id: "cancelled", memberId: "m1", amountCents: 70, type: "ADMIN_ADJUSTMENT", approvedById: "treasurer-1" }),
      credit({ id: "undone", memberId: "m1", amountCents: 60, type: "ADMIN_ADJUSTMENT", outsideSpendConvergedAt: new Date("2026-07-01T00:00:00.000Z") }),
      credit({ id: "reversed-by-link", memberId: "m1", amountCents: 30, type: "ADMIN_ADJUSTMENT", approvedById: "treasurer-1" }),
      credit({ id: "zero-applied", memberId: "m1", amountCents: 0, type: "BOOKING_APPLIED" }),
      credit({ id: "age", memberId: "m1", amountCents: 80, type: "ADMIN_ADJUSTMENT", ageUpAdjustment: { id: "adj" } }),
      credit({ id: "open-pos", memberId: "m1", amountCents: 50, type: "ADMIN_ADJUSTMENT", openingCreditBatchId: "batch-live", openingCreditBatch: { reversedAt: null } }),
      credit({ id: "open-neg", memberId: "m1", amountCents: -50, type: "ADMIN_ADJUSTMENT", openingCreditBatchId: "batch-live", openingCreditBatch: { reversedAt: null } }),
      credit({ id: "rev-pos", memberId: "m1", amountCents: 50, type: "ADMIN_ADJUSTMENT", openingCreditBatchId: "batch-rev", openingCreditBatch: { reversedAt: new Date("2026-07-01T00:00:00.000Z") } }),
      credit({ id: "rev-neg", memberId: "m1", amountCents: -50, type: "ADMIN_ADJUSTMENT", openingCreditBatchId: "batch-rev", openingCreditBatch: { reversedAt: new Date("2026-07-01T00:00:00.000Z") } }),
      credit({ id: "posted-row", memberId: "m1", amountCents: 10, type: "CANCELLATION_REFUND" }),
      credit({ id: "restore-posted", memberId: "m1", amountCents: 10, type: "CANCELLATION_REFUND", restoredFromBookingId: "b-posted" }),
      credit({ id: "gb-over", memberId: "m1", amountCents: 40, type: "BOOKING_APPLIED", appliedToBookingId: "b-gb-empty" }),
      credit({ id: "gb-row", memberId: "m1", amountCents: -1_000, type: "BOOKING_APPLIED", appliedToBookingId: "b-gb-ok" }),
      credit({ id: "gb-ok", memberId: "m1", amountCents: 40, type: "BOOKING_APPLIED", appliedToBookingId: "b-gb-ok" }),
      credit({ id: "restore-none", memberId: "m1", amountCents: 40, type: "CANCELLATION_REFUND", restoredFromBookingId: "b-re-empty" }),
      credit({ id: "restore-applied", memberId: "m1", amountCents: -40, type: "BOOKING_APPLIED", appliedToBookingId: "b-re-ok" }),
      credit({ id: "restore-ok", memberId: "m1", amountCents: 40, type: "CANCELLATION_REFUND", restoredFromBookingId: "b-re-ok" }),
      // #3879: a restore written before the marker existed is still a restore, found through its source booking.
      credit({ id: "restore-pre-marker", memberId: "m1", amountCents: 40, type: "CANCELLATION_REFUND", sourceBookingId: "b-re-ok",
        description: `${RESTORED_CREDIT_PREFIX} b-re-ok` }),
      credit({ id: "restore-pre-marker-none", memberId: "m1", amountCents: 40, type: "CANCELLATION_REFUND", sourceBookingId: "b-re-empty",
        description: `${RESTORED_CREDIT_PREFIX} b-re-empty` }),
    );
    state.events.push(applicationEvent("gb-row", "b-gb-ok", [openApp("gb-app", "b-gb-ok", 1_000)]));
    state.events.push(applicationEvent("restore-applied", "b-re-ok", []));
    state.sourceLinks.push({ sourceKind: "CREDIT", sourceId: "reversed-by-link", sourceVersion: "reverses:deducted-earlier" });
    state.events.push(
      { eventKey: memberMoneyEventKeys.credit("rev-pos"), kind: "CREDIT_GRANT", origin: "OFFICER", journal: { id: "j-rev", reversedBy: { id: "reversal" }, applications: [], lines: [] } },
      { eventKey: memberMoneyEventKeys.credit("posted-row"), kind: "CREDIT_GRANT", origin: "APP", journal: { id: "j-posted", reversedBy: null, applications: [], lines: [] } },
      { eventKey: memberMoneyEventKeys.creditRestore("restore-posted"), kind: "CREDIT_RESTORE", origin: "APP", journal: { id: "j-restore", reversedBy: null, applications: [], lines: [] } },
    );

    const findings = await listUnjournaledCreditRows(db);
    expect(findings.map((finding) => [finding.creditId, finding.class, finding.reason])).toEqual([
      ["grant-none", "grant", "no charge obligation"],
      ["grant-held", "grant", "unposted grant"],
      ["grant-plain", "grant", "unposted grant"],
      ["apply-none", "application", "no charge obligation"],
      ["later", "officer-grant", "unposted grant"],
      ["deducted", "write-down", "older unposted lot"],
      ["cancelled", "write-down-reversal", "unposted write-down"],
      ["undone", "write-down-reversal", "unposted write-down"],
      ["zero-applied", "application", "unposted grant"],
      ["age", "age-up", "unposted grant"],
      ["open-pos", "opening", "unposted grant"],
      ["open-neg", "opening", "unposted grant"],
      ["gb-over", "give-back", "over give-back"],
      ["gb-ok", "give-back", "unposted grant"],
      ["restore-none", "restore", "unrestorable link"],
      ["restore-ok", "restore", "unposted grant"],
      ["restore-pre-marker", "restore", "unposted grant"],
      ["restore-pre-marker-none", "restore", "unrestorable link"],
    ]);
  });
});

describe("M5c credit doors (#4517)", () => {
  it("posts an officer's grant from goodwill, own money or a converted document, as OFFICER", async () => {
    await postMemberCreditGrant(db, journal, { rule: "R11", classification: "officer", approval: officer, memberId: "m1", memberCreditId: "g1", cents: 500, reason: "goodwill" });
    await postMemberCreditGrant(db, journal, { rule: "R11", classification: "own-money", receiptAccount: "STRIPE_BANK", approval: officer, memberId: "m1", memberCreditId: "g2", cents: 500, reason: "own" });
    await postMemberCreditGrant(db, journal, { rule: "R11", classification: "conversion", approval: officer, memberId: "m1", memberCreditId: "g3", cents: 500, reason: "converted" });
    const debits = posted.mock.calls.map(([, , plan]) => plan.kind !== "ZERO" && plan.legs.find((leg) => leg.side === "DEBIT")?.account);
    expect(debits).toEqual(["GOODWILL", "STRIPE_CLEARING", "EXTERNAL_CONTROL"]);
    expect(posted.mock.calls.map(([, , plan]) => plan.origin)).toEqual(["OFFICER", "OFFICER", "OFFICER"]);
  });

  it("writes an outside spend down from its lot, and skips when that lot holds less in the journal", async () => {
    lot("m1", "lot-note", 300);
    expect(await postMemberCreditOutsideSpend(db, journal, { memberId: "m1", memberCreditId: "w1", creditLotId: "lot-note", cents: 301, reason: "spent" })).toBe("over remaining");
    expect(posted).not.toHaveBeenCalled();
    expect(await postMemberCreditOutsideSpend(db, journal, { memberId: "m1", memberCreditId: "w1", creditLotId: "lot-note", cents: 300, reason: "spent" })).toBeNull();
    expect(posted.mock.calls[0]![2]).toMatchObject({ kind: "ADJUSTMENT", origin: "XERO", eventKey: "credit:w1",
      legs: [{ account: "MEMBER_CREDIT", side: "DEBIT", creditLotId: "lot-note", amountCents: 300 }, { account: "EXTERNAL_CONTROL", side: "CREDIT", amountCents: 300 }] });
  });

  it("slices a deduction from the lots its row names: a noted lot, a converted document's lots, or the other lots in use order", async () => {
    lot("m1", "noted", 400);
    state.credits[state.credits.length - 1]!.xeroCreditNoteId = "note-1";
    lot("m1", "cash", 300);
    state.credits[state.credits.length - 1]!.xeroCashCreditId = "cash-1";
    lot("m1", "plain-a", 100);
    lot("m1", "plain-b", 500);
    const input = { memberId: "m1", approval: officer, reason: "deducted" };
    expect(await postMemberCreditDeduction(db, journal, { ...input, memberCreditId: "d1", cents: 250, lots: { kind: "noteless" } })).toBeNull();
    expect(await postMemberCreditDeduction(db, journal, { ...input, memberCreditId: "d2", cents: 300, lots: { kind: "cash", xeroCashCreditId: "cash-1" } })).toBeNull();
    expect(await postMemberCreditDeduction(db, journal, { ...input, memberCreditId: "d3", cents: 400, lots: { kind: "reserved", slices: [{ creditLotId: "noted", cents: 400 }] } })).toBeNull();
    const slices = posted.mock.calls.map(([, , plan]) => plan.kind !== "ZERO" && plan.legs.filter((leg) => leg.account === "MEMBER_CREDIT").map((leg) => [leg.creditLotId, leg.type === "amount" ? leg.amountCents : 0]));
    expect(slices).toEqual([[["plain-a", 100], ["plain-b", 150]], [["cash", 300]], [["noted", 400]]]);
    expect(posted.mock.calls.every(([, , plan]) => plan.kind !== "ZERO" && plan.legs.some((leg) => leg.account === "GOODWILL" && leg.side === "CREDIT"))).toBe(true);
    posted.mockClear();
    expect(await postMemberCreditDeduction(db, journal, { ...input, memberCreditId: "d4", cents: 450, lots: { kind: "reserved", slices: [{ creditLotId: "noted", cents: 401 }, { creditLotId: "plain-b", cents: 49 }] } })).toBe("over remaining");
    expect(posted).not.toHaveBeenCalled();
  });

  it("credits the account each lot's posted R11 grant debited, so a converted document's lot is never written down against goodwill", async () => {
    lot("m1", "converted", 300);
    state.credits[state.credits.length - 1]!.xeroCashCreditId = "cash-9";
    state.events.push({ eventKey: memberMoneyEventKeys.credit("converted"), kind: "CREDIT_GRANT", origin: "OFFICER", journal: { id: "j-conv", reversedBy: null, applications: [],
      lines: [{ id: "conv-debit", account: "EXTERNAL_CONTROL", side: "DEBIT", bookingId: "", memberId: "m1", evidence: { rule: "R11" } }] } });
    expect(await postMemberCreditDeduction(db, journal, { memberId: "m1", memberCreditId: "d9", cents: 300, lots: { kind: "cash", xeroCashCreditId: "cash-9" }, approval: officer, reason: "r" })).toBeNull();
    const plan = posted.mock.calls[0]![2];
    expect(plan.kind !== "ZERO" && plan.legs.filter((leg) => leg.side === "CREDIT").map((leg) => leg.account)).toEqual(["EXTERNAL_CONTROL"]);
  });

  it("walks past a restore row the journal carries by its reversal, instead of blocking on it as an unposted lot", async () => {
    state.credits.push(credit({ id: "restored-row", memberId: "m1", amountCents: 200, type: "ADMIN_ADJUSTMENT", approvedById: "treasurer-1" }));
    lot("m1", "newer", 500);
    expect(await postMemberCreditDeduction(db, journal, { memberId: "m1", memberCreditId: "d1", cents: 100, lots: { kind: "noteless" }, approval: officer, reason: "r" })).toBe("older unposted lot");
    state.sourceLinks.push({ sourceKind: "CREDIT", sourceId: "restored-row", sourceVersion: "reverses:d0" });
    expect(await postMemberCreditDeduction(db, journal, { memberId: "m1", memberCreditId: "d1", cents: 100, lots: { kind: "noteless" }, approval: officer, reason: "r" })).toBeNull();
  });

  it("reverses every named write-down whole, or none when one was never posted", async () => {
    state.events.push(
      { eventKey: memberMoneyEventKeys.credit("down-1"), kind: "ADJUSTMENT", origin: "OFFICER", journal: { id: "j-down-1", reversedBy: null, applications: [], lines: [] } },
      { eventKey: memberMoneyEventKeys.credit("down-2"), kind: "ADJUSTMENT", origin: "OFFICER", journal: { id: "j-down-2", reversedBy: { id: "earlier" }, applications: [], lines: [] } },
    );
    const input = { restoreRowId: "restore", reason: "cancelled", origin: "OFFICER" as const };
    expect(await postMemberCreditWriteDownReversal(db, journal, { ...input, writeDowns: { memberId: "m1", rowIds: ["down-1", "never"] } })).toBe("unposted write-down");
    expect(reversed).not.toHaveBeenCalled();
    expect(await postMemberCreditWriteDownReversal(db, journal, { ...input, writeDowns: { memberId: "m1", rowIds: ["down-1", "down-2"] } })).toBeNull();
    expect(reversed.mock.calls.map(([, , plan]) => [plan.reversesJournalId, plan.source])).toEqual([
      ["j-down-1", { kind: "CREDIT", id: "restore", version: "reverses:down-1" }],
    ]);
    // After a merge the deduction's lines name the merged-away member: skipped, never refused for a key nobody holds.
    reversed.mockClear();
    state.events[0] = { ...state.events[0]!, journal: { id: "j-down-1", reversedBy: null, applications: [],
      lines: [{ id: "d1", account: "MEMBER_CREDIT", side: "DEBIT", bookingId: "", memberId: "m-loser" }] } };
    expect(await postMemberCreditWriteDownReversal(db, journal, { ...input, writeDowns: { memberId: "m1", rowIds: ["down-1"] } })).toBe("merged member");
    expect(reversed).not.toHaveBeenCalled();
  });

  it("finds a cancelled request's other write-downs, and says when a merge left them on the merged-away member", async () => {
    const row = (id: string, memberId: string, requestId: string): WriteDownLine => ({
      account: "MEMBER_CREDIT", side: "DEBIT", memberId, creditLotId: `lot-${id}`, amountCents: 300,
      evidence: { rule: "R11", deduction: true, approval: { requestId } },
      journal: { id: `j-${id}`, reversedBy: null, event: { kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.credit(id), recordedAt: new Date("2026-07-01T00:00:00.000Z") }, lines: [{ id: `${id}-line` }] },
    });
    const undo = (requestId: string) => postMemberCreditWriteDownReversal(db, journal, { restoreRowId: "restore", reason: "cancelled", origin: "OFFICER",
      writeDowns: { memberId: "m1", approvalRequestId: requestId, exceptRowIds: [`${requestId}-noted`], cents: 300 } });
    state.writeDowns.push(row("own", "m1", "own"), row("moved", "m-loser", "moved"), row("noted-only-noted", "m-loser", "noted-only"));
    expect(await undo("own")).toBeNull();
    expect(reversed.mock.calls.map(([, , plan]) => plan.reversesJournalId)).toEqual(["j-own"]);
    reversed.mockClear();
    expect(await undo("moved")).toBe("merged member");
    // Never posted at all, and a noted row, which the caller undoes by name, does not count as one of the others.
    expect(await undo("never")).toBe("unposted write-down");
    expect(await undo("noted-only")).toBe("unposted write-down");
    expect(reversed).not.toHaveBeenCalled();
  });

  it("undoes an outside spend only from whole R22 batches, newest first, that add up exactly", async () => {
    const batch = (id: string, cents: number, at: string): WriteDownLine => ({
      account: "MEMBER_CREDIT", side: "DEBIT", memberId: "m1", creditLotId: "lot-note", amountCents: cents, evidence: { rule: "R22" },
      journal: { id, reversedBy: null, event: { kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.credit(`row-${id}`), recordedAt: new Date(at) }, lines: [{ id: `${id}-line` }] },
    });
    state.writeDowns.push(batch("old", 100, "2026-07-01T00:00:00.000Z"), batch("new", 50, "2026-07-02T00:00:00.000Z"));
    const input = { memberId: "m1", restoreRowId: "restore", creditLotId: "lot-note", reason: "undone" };
    expect(await postMemberCreditOutsideSpendUndo(db, journal, { ...input, cents: 120 })).toBe("partial un-spend");
    expect(await postMemberCreditOutsideSpendUndo(db, journal, { ...input, cents: 100 })).toBe("partial un-spend");
    expect(reversed).not.toHaveBeenCalled();
    expect(await postMemberCreditOutsideSpendUndo(db, journal, { ...input, cents: 50 })).toBeNull();
    expect(await postMemberCreditOutsideSpendUndo(db, journal, { ...input, cents: 150 })).toBeNull();
    expect(reversed.mock.calls.map(([, , plan]) => plan.reversesJournalId)).toEqual(["new", "new", "old"]);
    expect(reversed.mock.calls[2]![2].source).toEqual({ kind: "CREDIT", id: "restore", version: "reverses:row-old" });
  });

  it("does not undo another spend of the same amount on replay of a journaled restore row", async () => {
    state.sourceLinks.push({ sourceKind: "CREDIT", sourceId: "restore", sourceVersion: "reverses:latest" });
    state.writeDowns.push({ account: "MEMBER_CREDIT", side: "DEBIT", memberId: "m1", creditLotId: "lot", amountCents: 50,
      evidence: { rule: "R22" }, journal: { id: "older", reversedBy: null, lines: [{ id: "leg" }],
        event: { kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.credit("older"), recordedAt: new Date("2026-07-01") } } });
    expect(await postMemberCreditOutsideSpendUndo(db, journal, { memberId: "m1", restoreRowId: "restore", creditLotId: "lot", cents: 50, reason: "undone" })).toBeNull();
    expect(reversed).not.toHaveBeenCalled();
  });

  it("moves each lot the merged-away member still holds and whose row the survivor now owns, and nothing else", async () => {
    state.credits.push(
      credit({ id: "moved", memberId: "winner", amountCents: 900, type: "CANCELLATION_REFUND" }),
      credit({ id: "spent", memberId: "winner", amountCents: 300, type: "CANCELLATION_REFUND" }),
      credit({ id: "not-moved", memberId: "someone", amountCents: 300, type: "CANCELLATION_REFUND" }),
    );
    state.lines.push(
      { account: "MEMBER_CREDIT", memberId: "loser", creditLotId: "moved", side: "CREDIT", amountCents: 900 },
      { account: "MEMBER_CREDIT", memberId: "loser", creditLotId: "moved", side: "DEBIT", amountCents: 250 },
      { account: "MEMBER_CREDIT", memberId: "loser", creditLotId: "spent", side: "CREDIT", amountCents: 300 },
      { account: "MEMBER_CREDIT", memberId: "loser", creditLotId: "spent", side: "DEBIT", amountCents: 300 },
      { account: "MEMBER_CREDIT", memberId: "loser", creditLotId: "not-moved", side: "CREDIT", amountCents: 300 },
    );
    await postMemberCreditMergeTransfer(db, journal, { fromMemberId: "loser", toMemberId: "winner", actorMemberId: "officer" });
    expect(posted.mock.calls[0]![2]).toMatchObject({ kind: "TRANSFER", eventKey: "merge-credit:loser:winner", legs: [
      { account: "MEMBER_CREDIT", side: "DEBIT", amountCents: 650, creditLotId: "moved", debtor: { memberId: "loser" } },
      { account: "MEMBER_CREDIT", side: "CREDIT", amountCents: 650, creditLotId: "moved", debtor: { memberId: "winner" } },
    ] });
    await expect(postMemberCreditMergeTransfer(db, inactive, { fromMemberId: "loser", toMemberId: "winner", actorMemberId: "officer" })).rejects.toThrow(/inactive/);
  });

  it("withdraws an own-money lot only while the journal still holds all of it, for the member whose key is held", async () => {
    state.events.push({ eventKey: memberMoneyEventKeys.credit("own"), kind: "CREDIT_GRANT", origin: "OFFICER",
      journal: { id: "j-own", reversedBy: null, applications: [], lines: [{ id: "own-credit", account: "MEMBER_CREDIT", side: "CREDIT", bookingId: "", memberId: "m1", amountCents: 500 } as never] } });
    state.lines.push({ account: "MEMBER_CREDIT", memberId: "m1", creditLotId: "own", side: "CREDIT", amountCents: 500 },
      { account: "MEMBER_CREDIT", memberId: "m1", creditLotId: "own", side: "DEBIT", amountCents: 1 });
    const input = { memberId: "m1", memberCreditId: "own", reason: "withdrawn", withdrawalRowId: "withdrawal" };
    expect(await postMemberCreditGrantReversal(db, journal, { ...input, memberId: "m-survivor" })).toBe("merged member");
    expect(await postMemberCreditGrantReversal(db, journal, input)).toBe("over remaining");
    expect(reversed).not.toHaveBeenCalled();
    state.lines.pop();
    expect(await postMemberCreditGrantReversal(db, journal, input)).toBeNull();
    expect(reversed.mock.calls[0]![2].source).toEqual({ kind: "CREDIT", id: "withdrawal", version: "reverses:own" });
  });
});
