/**
 * The refunds an officer compares with the bank (ALP-1230, `INV-PAY-195`), on a
 * fake store: how each went, and what is never listed as one. The real doors
 * run in `bank-refund-beside-its-note.realdb.test.ts`, and an invoice
 * correction in `recounted-refunded-total.realdb.test.ts`.
 */
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ notes: vi.fn(), recounted: vi.fn(), paidInCash: vi.fn() }));
vi.mock("@/lib/member-money", () => ({ readHandBacksPaidInCash: mocks.paidInCash }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-inbound/note-only-beside-rows", () => ({ readRefundNotesBesideFailures: mocks.notes }));
vi.mock("@/lib/xero-inbound/recounted-refunded-total", () => ({ readRecountedRefundedTotal: mocks.recounted }));

import { BANK_REFUND_VOID_FOLLOW_UP_CONTEXT_KEY } from "@/lib/bank-refund-void-follow-up-copy";
import { readRefundsOnRecord } from "@/lib/xero-inbound/refunds-on-record";

const day = (n: number) => new Date(`2026-05-${String(n).padStart(2, "0")}T00:00:00.000Z`);
const task = (id: string, status: "OPEN" | "COMPLETED" | "DISMISSED", cents: number, on: number, reviewContext: unknown = null) =>
  ({ id, status, amountCents: cents, createdAt: day(on), completedAt: status === "COMPLETED" ? day(on + 1) : null, reviewContext });
const note = (id: string, cents: number, on: number, answer: string | null = null) => ({ linkedNoteId: id, number: `CN-${id}`, cents, since: day(on), answer, countedCents: answer === "second" ? cents : 0 });

let stored: number;
let tasks: ReturnType<typeof task>[];
let credits: Array<{ amountCents: number; createdAt: Date }>;
let cards: Array<{ amountCents: number; createdAt: Date; stripeCreatedAt: Date | null }>;
const db = {
  payment: { findUniqueOrThrow: async () => ({ id: "payment-1", refundedAmountCents: stored }) },
  manualRefundTask: { findMany: async () => tasks },
  memberCredit: { findMany: async () => credits },
  paymentRefund: { findMany: async () => cards },
} as never;
const listed = async (aboutNoteIds: string[] = []) =>
  (await readRefundsOnRecord(db, { bookingId: "booking-1", paymentId: "payment-1", aboutNoteIds })).map(({ how, cents, at }) => [how, cents, at?.slice(8, 10) ?? null]);

beforeEach(() => {
  stored = 0;
  tasks = [];
  credits = [];
  cards = [];
  mocks.paidInCash.mockResolvedValue(new Set());
  mocks.notes.mockResolvedValue([]);
  mocks.recounted.mockResolvedValue({ correctionCents: 0 });
});

it("MUTATION: says how each went, oldest first: cash where an officer said so, else either, credit, card, or not yet paid", async () => {
  stored = 11_000;
  tasks = [task("a", "COMPLETED", 1_000, 1), task("b", "COMPLETED", 2_000, 3), task("c", "COMPLETED", 3_000, 5), task("d", "OPEN", 9_000, 9)];
  mocks.paidInCash.mockResolvedValue(new Set(["b"]));
  credits = [{ amountCents: 4_000, createdAt: day(7) }];
  cards = [{ amountCents: 1_000, createdAt: day(20), stripeCreatedAt: day(8) }];
  await expect(listed()).resolves.toEqual([["by-hand", 1_000, "02"], ["cash", 2_000, "04"], ["by-hand", 3_000, "06"], ["credit", 4_000, "07"], ["card", 1_000, "08"], ["to-pay", 9_000, "09"]]);
});

it("MUTATION: a refund back on the list because its note was voided is listed once, as still to pay", async () => {
  tasks = [
    task("paid", "COMPLETED", 10_000, 1),
    task("again", "OPEN", 10_000, 5, { [BANK_REFUND_VOID_FOLLOW_UP_CONTEXT_KEY]: { voidedCreditNoteId: "cn", voidedAt: "2026-05-05T00:00:00.000Z", originalTaskId: "paid", reversedLineId: "line" } }),
  ];
  await expect(listed()).resolves.toEqual([["to-pay", 10_000, "05"]]);
  // Dismissed: that money never went, so neither is a refund.
  tasks = [tasks[0]!, { ...tasks[1]!, status: "DISMISSED" }];
  await expect(listed()).resolves.toEqual([]);
});

it("MUTATION: lists a note older than every other refund, or one called a second refund, but never one asked about or a later one nobody has asked about", async () => {
  stored = 45_000;
  tasks = [task("a", "COMPLETED", 20_000, 5)];
  mocks.notes.mockResolvedValue([note("older", 5_000, 4), note("second", 20_000, 7, "second"), note("asked", 20_000, 3), note("later", 20_000, 9)]);
  await expect(listed(["asked"])).resolves.toEqual([["note", 5_000, "04"], ["by-hand", 20_000, "06"], ["note", 20_000, "07"]]);
});

it("MUTATION: the note asked about, already counted as a second refund by another answer, is in the list in no form, so the bank's second refund is still one not in it", async () => {
  stored = 45_000;
  tasks = [task("a", "COMPLETED", 20_000, 5)];
  mocks.notes.mockResolvedValue([note("asked", 20_000, 7, "second")]);
  await expect(listed(["asked"])).resolves.toEqual([["by-hand", 20_000, "06"], ["unknown", 5_000, null]]);
});

it("MUTATION: what the payment counts beyond them is listed with no way or day, less its invoice corrections", async () => {
  stored = 40_000;
  tasks = [task("a", "COMPLETED", 20_000, 5)];
  mocks.recounted.mockResolvedValue({ correctionCents: 15_000 });
  await expect(listed()).resolves.toEqual([["by-hand", 20_000, "06"], ["unknown", 5_000, null]]);
  mocks.recounted.mockResolvedValue({ correctionCents: 20_000 });
  await expect(listed()).resolves.toEqual([["by-hand", 20_000, "06"]]);
});
