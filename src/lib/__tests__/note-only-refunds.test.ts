/**
 * What only a Xero refund note says a payment gave back (ALP-1245, `INV-PAY-192`):
 * which notes count, and which are left for an officer, on a fake store. The
 * settles that read it run on PostgreSQL in
 * `later-cash-note-only-refund.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { bankRefundVoidFollowUpOccurrenceKey } from "@/lib/bank-refund-void-follow-up-key";
import { editRefundHandBackOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { namesNoHandBack, readNoteOnlyRefunds } from "@/lib/xero-inbound/note-only-refunds";

type Link = { xeroObjectId: string; metadata: Record<string, unknown>; active: boolean; createdAt: Date };
type Row = { id: string; createdAt: Date; xeroObjectId: string | null; requestPayload: Record<string, unknown>; responsePayload: unknown; correlationKey: string | null; idempotencyKey: string | null; manuallyResolvedAt: Date | null; xeroObjectNumber: string | null; localModel: string; localId: string; queueType: string; status: string };

let links: Link[];
let editLinks: Link[];
let rows: Row[];
let payment: { bookingId: string; internetBankingHoldReleasedAt: Date | null };
let tasks: Array<{ id: string; kind: string; status: string; occurrenceKey: string | null; amountCents: number; createdAt: Date }>;
let cardRefunds: number;

const NOTED_AT = new Date("2026-05-01T00:00:00.000Z");
const link = (id: string, metadata: Record<string, unknown> = {}, active = true): Link => ({ xeroObjectId: id, metadata: { amountCents: 12_000, status: "AUTHORISED", ...metadata }, active, createdAt: NOTED_AT });
const row = (id: string, noteId: string | null, requestPayload: Record<string, unknown> = {}, rest: Partial<Row> = {}): Row => ({
  id, createdAt: new Date("2026-04-01T00:00:00.000Z"), xeroObjectId: noteId, requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundMethod: "internet-banking", refundAmountCents: 12_000, ...requestPayload }, responsePayload: null, correlationKey: null, idempotencyKey: null,
  manuallyResolvedAt: null, xeroObjectNumber: null, localModel: "Payment", localId: "payment-1", queueType: "REFUND_CREDIT_NOTE", status: "SUCCEEDED", ...rest,
});
const handBack = (id: string, status = "COMPLETED", createdAt = new Date("2026-04-01T00:00:00.000Z")) => ({ id, kind: "CANCELLED_BOOKING_HAND_BACK", status, occurrenceKey: null as string | null, amountCents: 8_000, createdAt });

const tx = {
  payment: { findUniqueOrThrow: async () => payment },
  xeroObjectLink: {
    findMany: async ({ where }: { where: { role: string } }) => (where.role === REFUND_CREDIT_NOTE_LINK_WHERE.role ? links : where.role === MODIFICATION_CREDIT_NOTE_ROLE ? editLinks : []),
  },
  xeroSyncOperation: {
    findMany: async ({ where }: { where: { manuallyResolvedAt?: unknown; xeroObjectId?: { in: string[] } } }) => rows.filter((one) => (where.manuallyResolvedAt ? one.manuallyResolvedAt !== null : true) && (where.xeroObjectId?.in ? where.xeroObjectId.in.includes(one.xeroObjectId ?? "") : true)),
    findFirst: async ({ where }: { where: { xeroObjectId: string } }) => rows.find((one) => one.xeroObjectId === where.xeroObjectId) ?? null,
  },
  manualRefundTask: { findMany: async ({ where }: { where: { paymentId?: string; status?: string } }) => (where.paymentId ? tasks.filter((task) => !where.status || task.status === where.status) : []) },
  bookingModification: { findMany: async () => [{ id: "edit-1" }] },
  paymentTransaction: { count: async () => cardRefunds },
} as never;
const read = () => readNoteOnlyRefunds(tx, "payment-1");

beforeEach(() => {
  links = [link("note-1")];
  editLinks = [];
  rows = [row("row-1", "note-1")];
  payment = { bookingId: "booking-1", internetBankingHoldReleasedAt: null };
  tasks = [];
  cardRefunds = 0;
});

describe("the refunds counted", () => {
  it("prefers the actual raising row to an older row closed against the same note", async () => {
    rows.unshift(row("covered", "note-1", { handBackTaskId: "unrelated" }, { responsePayload: { coveredByExistingNote: true } }));
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
  });

  it("counts every live note that names no hand-back", async () => {
    links.push(link("note-2", { amountCents: 3_000 }));
    rows.push(row("row-2", "note-2", { refundAmountCents: 3_000 }));
    await expect(read()).resolves.toEqual({ cents: 15_000, doubt: null });
  });

  it("answers nothing for a payment with no note", async () => {
    links = [];
    rows = [];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: null });
  });

  it.each(["handBackTaskId", "reviewTaskId", "paidAnotherWayTaskId"])("MUTATION: leaves out a note whose raising row names its hand-back (%s): the task counts it", async (key) => {
    rows = [row("row-1", "note-1", { [key]: "task-1" })];
    tasks = [handBack("task-1")];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: null });
    await expect(namesNoHandBack(tx, "payment-1", links[0] as never)).resolves.toBe(false);
  });

  it("leaves out one an officer recorded by hand against its hand-back", async () => {
    links = [link("note-1", { handBackTaskId: "task-1" })];
    tasks = [handBack("task-1")];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: null });
  });

  it.each([
    ["raised for a card refund", { cardRefundId: "refund-1" }],
    ["paid back by card", { refundMethod: "card" }],
  ])("MUTATION: never counts a card refund's note: %s", async (_name, payload) => {
    rows = [row("row-1", "note-1", payload)];
    cardRefunds = 1;
    await expect(read()).resolves.toEqual({ cents: 0, doubt: null });
  });

  it("MUTATION: counts a note an officer resolved by hand, once, unless it names its hand-back or its refund request", async () => {
    links = [];
    const byHand = (payload: Record<string, unknown>) => row("row-1", "note-1", payload, { manuallyResolvedAt: new Date("2026-06-01T00:00:00.000Z") });
    rows = [byHand({})];
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
    // Linked as well, the link counts it.
    links = [link("note-1")];
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
    links = [];
    for (const payload of [{ handBackTaskId: "task-1" }, { reviewTaskId: "task-1" }, { refundRequestId: "request-1" }, { refundMethod: "card" }]) {
      rows = [byHand(payload)];
      await expect(read()).resolves.toEqual({ cents: 0, doubt: null });
    }
  });
});

describe("the refunds nobody can prove", () => {
  it("MUTATION hold-released: an old clearing note on a released hold may have moved no money", async () => {
    payment.internetBankingHoldReleasedAt = new Date("2026-06-01T00:00:00.000Z");
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "hold-released" });
    // With no note there is nothing to doubt.
    links = [];
    rows = [];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: null });
  });

  it("MUTATION may-be-recorded: a completed hand-back no note names may be what this one is for", async () => {
    tasks = [handBack("task-1")];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
    // A note still queued for it says it has its own.
    rows.push(row("row-2", null, { handBackTaskId: "task-1" }, { status: "PENDING" }));
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
    // One that failed or was cancelled made none, so the hand-back may be this note's after all.
    for (const status of ["FAILED", "CANCELLED"]) {
      rows[1] = row("row-2", null, { handBackTaskId: "task-1" }, { status });
      await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
    }
    // One that failed and was resolved by hand has the officer's note.
    rows[1] = row("row-2", null, { handBackTaskId: "task-1" }, { status: "FAILED", manuallyResolvedAt: new Date("2026-06-01T00:00:00.000Z") });
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
    // A row closed as covered by the note already there raised none.
    rows[1] = row("row-2", "note-1", { handBackTaskId: "task-1" }, { responsePayload: { coveredByExistingNote: true } });
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
  });

  it("MUTATION may-be-recorded: a hand-back still open when the note was made may be what it is for, and one raised since may not", async () => {
    links = [link("note-1", { amountCents: 8_000 })];
    tasks = [handBack("task-1", "OPEN")];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
    // Only the notes made since: one that was there before the item was raised is not for it.
    links.push({ ...link("note-2", { amountCents: 3_000 }), createdAt: new Date("2026-03-01T00:00:00.000Z") });
    await expect(read()).resolves.toEqual({ cents: 3_000, doubt: "may-be-recorded" });
    // An item with a note of its own is accounted for.
    rows.push(row("row-2", null, { handBackTaskId: "task-1" }, { status: "PENDING" }));
    await expect(read()).resolves.toEqual({ cents: 11_000, doubt: null });
    rows.pop();
    // The late transfer's own item, sized less the note already there.
    tasks = [handBack("task-1", "OPEN", new Date("2026-06-01T00:00:00.000Z"))];
    await expect(read()).resolves.toEqual({ cents: 11_000, doubt: null });
    // Made at the same moment as the item, it may be for it.
    tasks = [handBack("task-1", "OPEN", NOTED_AT)];
    await expect(read()).resolves.toEqual({ cents: 3_000, doubt: "may-be-recorded" });
  });

  it.each([
    ["a refund request's", refundRequestHandBackOccurrenceKey("request-1"), { cents: 0, doubt: "may-be-recorded" }],
    ["a voided note's refund to re-confirm", bankRefundVoidFollowUpOccurrenceKey("payment-1", "note-0"), { cents: 0, doubt: "may-be-recorded" }],
    ["a booking change's, whose money the settle does not count", editRefundHandBackOccurrenceKey("edit-1"), { cents: 12_000, doubt: null }],
  ])("MUTATION may-be-recorded: beside an open item that is not the cancellation's own: %s", async (_name, occurrenceKey, expected) => {
    tasks = [{ ...handBack("task-1", "OPEN"), occurrenceKey }];
    await expect(read()).resolves.toEqual(expected);
  });

  it("MUTATION may-be-recorded: with several items open, a note is judged by the first of them, in whatever order they are read", async () => {
    const [first, second] = [handBack("task-1", "OPEN"), handBack("task-2", "OPEN", new Date("2026-06-01T00:00:00.000Z"))];
    for (const open of [[first, second], [second, first]]) {
      tasks = open;
      await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
    }
  });

  it("MUTATION may-be-recorded: a note recorded by hand is dated by that record", async () => {
    links = [];
    rows = [row("row-1", "note-1", {}, { manuallyResolvedAt: new Date("2026-06-01T00:00:00.000Z") })];
    tasks = [handBack("task-1", "OPEN")];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
    tasks = [handBack("task-1", "OPEN", new Date("2026-06-02T00:00:00.000Z"))];
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
  });

  it("MUTATION may-be-recorded: a note that names nothing, beside a card refund, whatever its row says of how it was paid", async () => {
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
    cardRefunds = 1;
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
    rows = [];
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
  });

  it.each([
    ["retired", { status: "DELETED", retiredNotFoundInXero: { tenantId: "tenant-1", actorId: "officer-1" } }],
    ["voided", { status: "VOIDED" }],
    ["voided", { status: "VOIDED", retiredNotFoundInXero: { tenantId: "tenant-1", actorId: "officer-1" } }],
  ])("MUTATION %s: a note that no longer stands is doubted, and one still standing beside it still counts", async (doubt, metadata) => {
    links = [link("note-1", metadata, false)];
    await expect(read()).resolves.toEqual({ cents: 0, doubt });
    links.push(link("note-2", { amountCents: 3_000 }));
    rows.push(row("row-2", "note-2", { refundAmountCents: 3_000 }));
    await expect(read()).resolves.toEqual({ cents: 3_000, doubt });
  });

  it("MUTATION: a note no longer standing that names its hand-back, or was a card's, is not in doubt", async () => {
    links = [link("note-1", { status: "VOIDED" }, false)];
    for (const payload of [{ handBackTaskId: "task-1" }, { refundMethod: "card" }]) {
      rows = [row("row-1", "note-1", payload)];
      await expect(read()).resolves.toEqual({ cents: 0, doubt: null });
    }
  });

  it("MUTATION set-aside: a note whose link was switched off is doubted unless an officer's own record counts it, and never drops out unsaid", async () => {
    links = [link("note-1", {}, false), link("note-2", { amountCents: 3_000 })];
    rows.push(row("row-2", "note-2", { refundAmountCents: 3_000 }));
    await expect(read()).resolves.toEqual({ cents: 3_000, doubt: "set-aside" });
    rows[0] = row("row-1", "note-1", {}, { manuallyResolvedAt: new Date("2026-06-01T00:00:00.000Z") });
    await expect(read()).resolves.toEqual({ cents: 15_000, doubt: null });
    // One that names its hand-back is on that task, whatever its link.
    rows[0] = row("row-1", "note-1", { handBackTaskId: "task-1" });
    await expect(read()).resolves.toEqual({ cents: 3_000, doubt: null });
  });

  it("MUTATION: a link switched off between the two reads does not count its note twice", async () => {
    rows = [row("row-1", "note-1", {}, { manuallyResolvedAt: new Date("2026-06-01T00:00:00.000Z") })];
    const before = links;
    let reads = 0;
    const torn = { ...(tx as object), xeroObjectLink: { findMany: async ({ where }: { where: { role: string | { in: string[] } } }) => (!(typeof where.role === "string" ? [where.role] : where.role.in).includes(REFUND_CREDIT_NOTE_LINK_WHERE.role) ? [] : (reads += 1) === 1 ? before : [link("note-1", {}, false)]) } } as never;
    await expect(readNoteOnlyRefunds(torn, "payment-1")).resolves.toEqual({ cents: 12_000, doubt: null });
    expect(reads).toBeGreaterThan(1);
  });

  it("MUTATION no-amount: one whose amount cannot be read is never guessed, and the others still count", async () => {
    links = [link("note-1", { amountCents: undefined }), link("note-2", { amountCents: 3_000 })];
    rows = [row("row-1", "note-1", { refundAmountCents: undefined }), row("row-2", "note-2")];
    await expect(read()).resolves.toEqual({ cents: 3_000, doubt: "no-amount" });
  });

  it("MUTATION edit-refund: a booking change's own refund note, but not its correction, its account credit, a voided one, or one still owed", async () => {
    links = [];
    editLinks = [link("edit-note")];
    const editRow = (payload: Record<string, unknown>) => row("row-edit", "edit-note", { queueType: undefined, ...payload }, { localModel: "BookingModification", localId: "edit-1", queueType: "MODIFICATION_CREDIT_NOTE" });
    rows = [editRow({ refundMethod: "internet-banking" })];
    await expect(read()).resolves.toMatchObject({ doubt: "edit-refund" });
    for (const payload of [{ noteWording: "invoice-correction" }, { refundMethod: "account-credit" }]) {
      rows = [editRow(payload)];
      await expect(read()).resolves.toMatchObject({ doubt: null });
    }
    rows = [editRow({ refundMethod: "internet-banking" })];
    editLinks = [link("edit-note", { status: "VOIDED" })];
    await expect(read()).resolves.toMatchObject({ doubt: null });
  });
});
