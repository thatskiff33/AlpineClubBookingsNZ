/**
 * Which of a bank transfer's credit notes are refunds beside the ones its rows
 * hold, which may be the paperwork for one of those, and what an officer's
 * answer changes (ALP-1230, `INV-PAY-196`), on a fake store. The same decisions
 * run on PostgreSQL in `bank-refund-beside-its-note.realdb.test.ts`, which the
 * money coverage job skips.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const notes = vi.hoisted(() => ({ readUnnamedRefundNotes: vi.fn() }));
vi.mock("@/lib/xero-inbound/note-only-refunds", () => notes);
const failed = vi.hoisted(() => ({ readFailedLaterCardRefunds: vi.fn() }));
vi.mock("@/lib/xero-inbound/failed-card-refund-recount", () => failed);

import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE } from "@/lib/bank-refund-void-follow-up-key";
import { editRefundHandBackOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { readNoteOnlyBesideRows, readRefundNotesBesideFailures } from "@/lib/xero-inbound/note-only-beside-rows";

const day = (n: number) => new Date(`2026-05-${String(n).padStart(2, "0")}T00:00:00.000Z`);
const note = (id: string, cents: number | null, since: Date | null) => ({ linkedNoteId: id as string | null, number: `CN-${id}`, cents, since, raisedByApp: true });

let rowsCents: number;
let status: "PAID" | "CANCELLED";
let tasks: Array<{ id?: string; status?: string; kind: string; occurrenceKey: string; amountCents: number; createdAt: Date; reviewContext?: unknown }>;
let openCents: number;
let credits: Array<{ amountCents: number; createdAt: Date }>;
let asked: Array<{ refundRequestId: string | null; manualRefundTaskId: string | null; notes: Array<{ creditNoteId: string; cents: number; countedCents?: number }>; secondRefundCountedAt?: string }>;
let requests: Array<{ id: string; status: string }>;
let checkTasks: Array<{ id: string; status: string }>;

const editRefund = (cents: number, at: Date) => ({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: editRefundHandBackOccurrenceKey("edit-1"), amountCents: cents, createdAt: at });
const unnamed = (list: ReturnType<typeof note>[], aboutEveryNote: string | null = null) => notes.readUnnamedRefundNotes.mockResolvedValue({ unnamed: list, aboutEveryNote, cardNotes, fallenNotes });

let cardNotes: Array<{ cardRefundId: string | null; cents: number }>;
let fallenNotes: Array<{ cents: number | null; since: Date }>;
const tx = {
  paymentTransaction: { aggregate: async () => ({ _sum: { refundedAmountCents: rowsCents } }) },
  payment: { findUniqueOrThrow: async () => ({ bookingId: "booking-1", booking: { status } }) },
  bookingEvent: { findMany: async () => asked.map((one) => ({ snapshot: { kind: "bank_refund_held", ...one } })) },
  refundRequest: { findMany: async () => requests },
  manualRefundTask: { aggregate: async () => ({ _sum: { amountCents: openCents } }), findMany: async ({ where }: { where: { id?: unknown; OR?: unknown[] } }) =>
    // A dismissed task is read only where the query asks for the void follow-ups in every status.
    where.id ? checkTasks : tasks.filter((task) => task.status !== "DISMISSED" || where.OR?.includes(BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE)) },
  memberCredit: { findMany: async () => credits },
} as never;
const read = async () => {
  const { provedCents, unclearCents, heldCents } = await readNoteOnlyBesideRows(tx, "payment-1");
  return { provedCents, unclearCents, heldCents };
};
const askedAbout = (id: string, cents: number, answer: string) => {
  asked = [{ refundRequestId: "held_booking-1_1", manualRefundTaskId: null, notes: [{ creditNoteId: id, cents }] }];
  requests = [{ id: "held_booking-1_1", status: answer }];
};

beforeEach(() => {
  rowsCents = 20_000;
  openCents = 0;
  status = "PAID";
  tasks = [editRefund(20_000, day(10))];
  credits = [];
  asked = [];
  requests = [];
  checkTasks = [];
  cardNotes = [];
  fallenNotes = [];
  failed.readFailedLaterCardRefunds.mockReset().mockResolvedValue([]);
  unnamed([]);
});

describe("beside a $200 refund on the rows", () => {
  it("MUTATION: proves a note recorded before that refund was raised", async () => {
    unnamed([note("a", 15_000, day(9))]);
    await expect(read()).resolves.toEqual({ provedCents: 15_000, unclearCents: 0, heldCents: 0 });
  });

  it("MUTATION: #4391: a refund request the club kept after its note was voided is no refund a note may repeat; one still asked about is", async () => {
    const request = { id: "request-task", status: "COMPLETED", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: refundRequestHandBackOccurrenceKey("request-1"), amountCents: 15_000, createdAt: day(1) };
    const followUp = (status: string) => ({
      id: "follow-up", status, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "bank-refund-void:payment-1:voided", amountCents: 15_000, createdAt: day(3),
      reviewContext: { refundRequestVoidFollowUp: { voidedCreditNoteId: "voided", voidedAt: day(2).toISOString(), originalTaskId: request.id, reversedLineId: "line-1", refundRequestId: "request-1" } },
    });
    unnamed([note("a", 15_000, day(9))]);
    tasks = [request, followUp("DISMISSED"), editRefund(20_000, day(10))];
    await expect(read()).resolves.toEqual({ provedCents: 15_000, unclearCents: 0, heldCents: 0 });
    tasks = [request, followUp("OPEN"), editRefund(20_000, day(10))];
    openCents = 15_000;
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 15_000, heldCents: 15_000 });
  });

  it("MUTATION: cannot place one recorded since, whether the refund was sent or given as credit", async () => {
    unnamed([note("a", 20_000, day(10))]);
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 20_000, heldCents: 20_000 });
    tasks = [];
    credits = [{ amountCents: 20_000, createdAt: day(10) }];
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 20_000, heldCents: 20_000 });
  });

  it("does the same after an approved request's refund", async () => {
    tasks = [{ ...editRefund(20_000, day(10)), occurrenceKey: refundRequestHandBackOccurrenceKey("request-1") }];
    unnamed([note("a", 20_000, day(11))]);
    await expect(read()).resolves.toMatchObject({ heldCents: 20_000 });
  });

  it("MUTATION: proves what a note is over the refunds it could repeat", async () => {
    unnamed([note("a", 30_000, day(11))]);
    await expect(read()).resolves.toEqual({ provedCents: 10_000, unclearCents: 20_000, heldCents: 20_000 });
  });

  it("MUTATION: lets only one of two $200 notes be the same $200", async () => {
    unnamed([note("a", 20_000, day(11)), note("b", 20_000, day(12))]);
    await expect(read()).resolves.toEqual({ provedCents: 20_000, unclearCents: 20_000, heldCents: 20_000 });
  });

  it("sets a note only against the refunds raised before it", async () => {
    rowsCents = 50_000;
    tasks = [editRefund(20_000, day(10)), editRefund(30_000, day(20))];
    unnamed([note("a", 40_000, day(15))]);
    await expect(read()).resolves.toEqual({ provedCents: 20_000, unclearCents: 20_000, heldCents: 20_000 });
  });

  it.each([
    ["a note with no date is not proved", () => unnamed([note("a", 5_000, null)]), 5_000],
    ["a note with no amount is taken as the refunds it may repeat", () => unnamed([note("a", null, day(11))]), 20_000],
    ["MUTATION: a doubt about every note covers one recorded before", () => unnamed([note("a", 5_000, day(1))], "hold-released"), 5_000],
    ["MUTATION: so do rows no refund on record explains", () => { rowsCents = 25_000; unnamed([note("a", 5_000, day(1))]); }, 5_000],
  ])("%s", async (_name, arrange, heldCents) => {
    arrange();
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: heldCents, heldCents });
  });

  it("counts nothing for a note resolved by hand with no link, as no writer of the total does", async () => {
    unnamed([{ ...note("a", 20_000, day(1)), linkedNoteId: null }]);
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 0, heldCents: 0 });
  });
});

describe("beside a card refund Stripe failed later", () => {
  // $50 by card on day 1, failed since; a $130 bank refund typed in on day 2; the edit's own refund on day 10.
  const failedRefund = (cents = 5_000, madeAt = day(1)) => failed.readFailedLaterCardRefunds.mockResolvedValue([{ paymentId: "payment-1", stripeRefundId: "re_1", amountCents: cents, madeAt }]);
  const typed = note("typed", 13_000, day(2));

  it("MUTATION: a note of exactly its cents is its paperwork, whichever side of the edit's refund it is on: neither counted nor asked about", async () => {
    failedRefund();
    for (const its of [note("its", 5_000, day(3)), note("its", 5_000, day(11))]) {
      unnamed([typed, its]);
      await expect(read()).resolves.toEqual({ provedCents: 13_000, unclearCents: 0, heldCents: 0 });
    }
  });

  it("MUTATION: one typed into Xero is never taken for it: it may be the same cents sent by bank since, so it is asked about", async () => {
    failedRefund();
    unnamed([{ ...note("bank", 5_000, day(3)), raisedByApp: false }]);
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
  });

  it("MUTATION: so it is with no other refund on record, where a note beside no failure is left to the links", async () => {
    rowsCents = 0;
    tasks = [];
    unnamed([{ ...note("bank", 5_000, day(3)), raisedByApp: false }]);
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 0, heldCents: 0 });
    failedRefund();
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
  });

  it("MUTATION: never one from before it was made, which leaves the other its own", async () => {
    failedRefund(5_000, day(5));
    unnamed([note("older", 5_000, day(4)), note("its", 5_000, day(6))]);
    await expect(read()).resolves.toEqual({ provedCents: 5_000, unclearCents: 0, heldCents: 0 });
  });

  it("MUTATION: nor one an officer has called a second refund", async () => {
    failedRefund();
    unnamed([note("a", 5_000, day(11))]);
    askedAbout("a", 5_000, "REJECTED");
    await expect(read()).resolves.toMatchObject({ provedCents: 5_000 });
  });

  it("MUTATION: of two notes of its cents nothing says which is, a typed one included, so one is taken for it and the other is asked about, never counted", async () => {
    failedRefund();
    const [before, after] = [note("before", 5_000, day(2)), note("after", 5_000, day(11))];
    for (const list of [[before, after], [after, before], [{ ...before, raisedByApp: false }, after], [before, { ...after, raisedByApp: false }]]) {
      unnamed(list);
      await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
    }
    // With no other refund on record too.
    rowsCents = 0;
    tasks = [];
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
    // Neither is the app's, so neither is taken for it.
    unnamed([before, after].map((one) => ({ ...one, raisedByApp: false })));
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 10_000, heldCents: 10_000 });
  });

  it("MUTATION: a second refund of those cents that failed later, with no note of its own, settles nothing about a note older than it", async () => {
    unnamed([note("a", 5_000, day(2)), note("b", 5_000, day(3))]);
    failedRefund();
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
    failed.readFailedLaterCardRefunds.mockResolvedValue([1, 9].map((on) => ({ paymentId: "payment-1", stripeRefundId: `re_${on}`, amountCents: 5_000, madeAt: day(on) })));
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
  });

  it("MUTATION: one in doubt uses up none of the edit's refund, whose own note is still held whole", async () => {
    failedRefund(5_000, day(1));
    const typedIn = (id: string, cents: number, on: number) => ({ ...note(id, cents, day(on)), raisedByApp: false });
    unnamed([note("its", 5_000, day(2)), typedIn("spare", 5_000, 11), typedIn("edit", 20_000, 12)]);
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 25_000, heldCents: 25_000 });
  });

  it("MUTATION: with no note taken for it, one of its exact cents answers for it before one of another amount, in either order", async () => {
    rowsCents = 0;
    tasks = [];
    failedRefund(5_000, day(1));
    const typedIn = (id: string, cents: number, on: number) => ({ ...note(id, cents, day(on)), raisedByApp: false });
    for (const [other, exact] of [[3, 4], [4, 3]]) {
      unnamed([typedIn("other", 3_000, other!), typedIn("exact", 5_000, exact!)]);
      await expect(read()).resolves.toEqual({ provedCents: 3_000, unclearCents: 5_000, heldCents: 5_000 });
    }
  });

  it("MUTATION: so it is with three notes and two failures; one an officer has called a second refund is out of it", async () => {
    failed.readFailedLaterCardRefunds.mockResolvedValue(["re_1", "re_2"].map((stripeRefundId) => ({ paymentId: "payment-1", stripeRefundId, amountCents: 5_000, madeAt: day(1) })));
    unnamed([note("a", 5_000, day(2)), note("b", 5_000, day(12)), note("c", 5_000, day(13))]);
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
    askedAbout("b", 5_000, "REJECTED");
    await expect(read()).resolves.toEqual({ provedCents: 5_000, unclearCents: 0, heldCents: 0 });
  });

  it("MUTATION: two failed refunds of the same cents take a note each", async () => {
    failed.readFailedLaterCardRefunds.mockResolvedValue(["re_1", "re_2"].map((stripeRefundId) => ({ paymentId: "payment-1", stripeRefundId, amountCents: 5_000, madeAt: day(1) })));
    unnamed([note("a", 5_000, day(2)), note("b", 5_000, day(3))]);
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 0, heldCents: 0 });
  });

  it("MUTATION: where a voided note of its cents may have been its own, the one that stands is asked about, never taken for it", async () => {
    failedRefund();
    for (const cents of [5_000, 15_000, null]) {
      fallenNotes = [{ cents, since: day(2) }];
      unnamed([note("bank", 5_000, day(3))]);
      await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 5_000, heldCents: 5_000 });
    }
    // One of other cents, or from before the refund was made, was not.
    failedRefund(5_000, day(2));
    for (const fallen of [{ cents: 4_000, since: day(3) }, { cents: 5_000, since: day(1) }]) {
      fallenNotes = [fallen];
      unnamed([note("its", 5_000, day(3))]);
      await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 0, heldCents: 0 });
    }
  });

  it("MUTATION: with no note of its own, as much of a later note as it came to is held, once; an older note is counted whole", async () => {
    failedRefund(5_000, day(1));
    unnamed([typed, note("b", 9_000, day(3))]);
    await expect(read()).resolves.toEqual({ provedCents: 17_000, unclearCents: 5_000, heldCents: 5_000 });
    failedRefund(5_000, day(5));
    unnamed([typed]);
    await expect(read()).resolves.toEqual({ provedCents: 13_000, unclearCents: 0, heldCents: 0 });
  });

  it("MUTATION: a card note that names it answers it, voided or not, and so does one of its cents that names no refund", async () => {
    failedRefund();
    for (const one of [{ cardRefundId: "re_1", cents: 0 }, { cardRefundId: null, cents: 5_000 }]) {
      cardNotes = [one];
      unnamed([typed, note("bank", 5_000, day(3))]);
      await expect(read()).resolves.toEqual({ provedCents: 18_000, unclearCents: 0, heldCents: 0 });
    }
    cardNotes = [{ cardRefundId: null, cents: 4_000 }, { cardRefundId: "re_other", cents: 5_000 }];
    unnamed([typed]);
    await expect(read()).resolves.toEqual({ provedCents: 8_000, unclearCents: 5_000, heldCents: 5_000 });
  });
});

describe("the notes that may be refunds of their own, for the officer's list", () => {
  const listed = async () => (await readRefundNotesBesideFailures(tx, { bookingId: "booking-1", paymentId: "payment-1" })).map(({ linkedNoteId, answer, countedCents }) => [linkedNoteId, answer, countedCents]);

  it("MUTATION: leaves out a failed card refund's own note and one called the same refund, and keeps the rest", async () => {
    failed.readFailedLaterCardRefunds.mockResolvedValue([{ paymentId: "payment-1", stripeRefundId: "re_1", amountCents: 5_000, madeAt: day(1) }]);
    askedAbout("same", 20_000, "APPROVED");
    unnamed([note("its", 5_000, day(3)), note("same", 20_000, day(11)), note("other", 7_000, day(2)), { ...note("by-hand", 6_000, day(2)), linkedNoteId: null }]);
    await expect(listed()).resolves.toEqual([["other", null, 0], [null, null, 0]]);
  });

  it("MUTATION: says what every answer about one note has counted of it, whichever question it was asked by", async () => {
    asked = [
      { refundRequestId: null, manualRefundTaskId: "task-1", notes: [{ creditNoteId: "a", cents: 20_000, countedCents: 12_000 }], secondRefundCountedAt: "2026-05-20T00:00:00.000Z" },
      { refundRequestId: null, manualRefundTaskId: "task-2", notes: [{ creditNoteId: "a", cents: 20_000 }] },
      { refundRequestId: null, manualRefundTaskId: "task-3", notes: [{ creditNoteId: "a", cents: 20_000, countedCents: 8_000 }], secondRefundCountedAt: "2026-05-21T00:00:00.000Z" },
    ];
    checkTasks = [{ id: "task-2", status: "OPEN" }];
    unnamed([note("a", 20_000, day(11))]);
    await expect(listed()).resolves.toEqual([["a", "second", 20_000]]);
  });

  it("reads nothing more where no note is on record", async () => {
    unnamed([]);
    await expect(listed()).resolves.toEqual([]);
    expect(failed.readFailedLaterCardRefunds).not.toHaveBeenCalled();
  });
});

it("MUTATION: a note recorded since an edit's refund still on the refund list may be that refund, sent before it was marked paid", async () => {
  rowsCents = 0;
  openCents = 20_000;
  unnamed([note("a", 20_000, day(11))]);
  await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 20_000, heldCents: 20_000 });
  unnamed([note("a", 20_000, day(9))]);
  await expect(read()).resolves.toEqual({ provedCents: 20_000, unclearCents: 0, heldCents: 0 });
});

it("MUTATION: with no refund made or promised, no note can repeat anything", async () => {
  rowsCents = 0;
  unnamed([note("a", 20_000, day(11))]);
  await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 0, heldCents: 0 });
});

describe("once an officer was asked", () => {
  beforeEach(() => unnamed([note("a", 20_000, day(11))]));

  it.each([
    ["PENDING", { provedCents: 0, unclearCents: 20_000, heldCents: 20_000 }],
    ["APPROVED", { provedCents: 0, unclearCents: 20_000, heldCents: 0 }],
    ["REJECTED", { provedCents: 20_000, unclearCents: 0, heldCents: 0 }],
  ])("MUTATION: on a live booking, %s", async (answer, expected) => {
    askedAbout("a", 20_000, answer);
    await expect(read()).resolves.toEqual(expected);
  });

  it("MUTATION: \"the same refund\" covers only the cents that were asked about", async () => {
    askedAbout("a", 4_000, "APPROVED");
    await expect(read()).resolves.toEqual({ provedCents: 16_000, unclearCents: 4_000, heldCents: 0 });
  });

  it("MUTATION: nor does an answered note with no amount count money nobody refunded, once more has been refunded", async () => {
    rowsCents = 30_000;
    unnamed([note("a", null, day(11))]);
    askedAbout("a", 20_000, "APPROVED");
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 20_000, heldCents: 0 });
    askedAbout("a", 20_000, "REJECTED");
    await expect(read()).resolves.toEqual({ provedCents: 20_000, unclearCents: 0, heldCents: 0 });
  });

  it("MUTATION: answers one note, not the next", async () => {
    rowsCents = 40_000;
    tasks = [editRefund(40_000, day(10))];
    unnamed([note("a", 20_000, day(11)), note("b", 20_000, day(12))]);
    askedAbout("a", 20_000, "APPROVED");
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 40_000, heldCents: 20_000 });
  });

  it.each([
    ["OPEN", 20_000, 20_000],
    ["COMPLETED", 20_000, 0],
    // For any reason but a second refund, nobody has answered.
    ["DISMISSED", 20_000, 20_000],
  ])("MUTATION: reads a check carried by a refund task: %s", async (taskStatus, unclearCents, heldCents) => {
    asked = [{ refundRequestId: null, manualRefundTaskId: "task-1", notes: [{ creditNoteId: "a", cents: 20_000 }] }];
    checkTasks = [{ id: "task-1", status: taskStatus }];
    await expect(read()).resolves.toMatchObject({ unclearCents, heldCents });
  });

  it("MUTATION: a task's dismissal that counted the second refund answers it, whatever another task about the note says", async () => {
    asked = [
      { refundRequestId: null, manualRefundTaskId: "task-1", notes: [{ creditNoteId: "a", cents: 20_000 }], secondRefundCountedAt: "2026-06-30T00:00:00.000Z" },
      { refundRequestId: null, manualRefundTaskId: "task-2", notes: [{ creditNoteId: "a", cents: 20_000 }] },
    ];
    checkTasks = [{ id: "task-1", status: "DISMISSED" }, { id: "task-2", status: "OPEN" }];
    await expect(read()).resolves.toEqual({ provedCents: 20_000, unclearCents: 0, heldCents: 0 });
  });

  it.each([
    ["PENDING", 20_000],
    ["APPROVED", 20_000],
    ["REJECTED", 0],
  ])("MUTATION: on a cancelled booking adds nothing, and leaves the asked note out: %s", async (answer, unclearCents) => {
    status = "CANCELLED";
    askedAbout("a", 20_000, answer);
    await expect(read()).resolves.toMatchObject({ provedCents: 0, unclearCents });
  });

  it("MUTATION: doubts no new note once the booking is cancelled", async () => {
    status = "CANCELLED";
    await expect(read()).resolves.toEqual({ provedCents: 0, unclearCents: 0, heldCents: 0 });
  });
});
