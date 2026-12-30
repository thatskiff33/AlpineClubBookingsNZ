/**
 * What only a Xero refund note says a payment gave back (ALP-1245, `INV-PAY-191`):
 * which notes count, and which are left for an officer, on a fake store. The
 * settles that read it run on PostgreSQL in
 * `later-cash-note-only-refund.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";
import { MODIFICATION_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { namesNoHandBack, readNoteOnlyRefunds } from "@/lib/xero-inbound/note-only-refunds";

type Link = { xeroObjectId: string; metadata: Record<string, unknown>; active: boolean };
type Row = { id: string; xeroObjectId: string | null; requestPayload: Record<string, unknown>; responsePayload: unknown; correlationKey: string | null; idempotencyKey: string | null; manuallyResolvedAt: Date | null; xeroObjectNumber: string | null; localModel: string; localId: string; queueType: string };

let links: Link[];
let editLinks: Link[];
let rows: Row[];
let payment: { bookingId: string; internetBankingHoldReleasedAt: Date | null };
let tasks: Array<{ id: string; kind: string; status: string; occurrenceKey: string | null; amountCents: number }>;
let cardRefunds: number;

const link = (id: string, metadata: Record<string, unknown> = {}, active = true): Link => ({ xeroObjectId: id, metadata: { amountCents: 12_000, status: "AUTHORISED", ...metadata }, active });
const row = (id: string, noteId: string | null, requestPayload: Record<string, unknown> = {}, rest: Partial<Row> = {}): Row => ({
  id, xeroObjectId: noteId, requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundMethod: "internet-banking", refundAmountCents: 12_000, ...requestPayload }, responsePayload: null, correlationKey: null, idempotencyKey: null,
  manuallyResolvedAt: null, xeroObjectNumber: null, localModel: "Payment", localId: "payment-1", queueType: "REFUND_CREDIT_NOTE", ...rest,
});
const handBack = (id: string) => ({ id, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", occurrenceKey: null, amountCents: 8_000 });

const tx = {
  payment: { findUniqueOrThrow: async () => payment },
  xeroObjectLink: {
    findMany: async ({ where }: { where: { role: string } }) => (where.role === REFUND_CREDIT_NOTE_LINK_WHERE.role ? links : where.role === MODIFICATION_CREDIT_NOTE_ROLE ? editLinks : []),
  },
  xeroSyncOperation: {
    findMany: async ({ where }: { where: { manuallyResolvedAt?: unknown; xeroObjectId?: { in: string[] } } }) => rows.filter((one) => (where.manuallyResolvedAt ? one.manuallyResolvedAt !== null : true) && (where.xeroObjectId?.in ? where.xeroObjectId.in.includes(one.xeroObjectId ?? "") : true)),
    findFirst: async ({ where }: { where: { xeroObjectId: string } }) => rows.find((one) => one.xeroObjectId === where.xeroObjectId) ?? null,
  },
  manualRefundTask: { findMany: async ({ where }: { where: { paymentId?: string } }) => (where.paymentId ? tasks : []) },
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
    await expect(namesNoHandBack(tx, "payment-1", links[0]!)).resolves.toBe(false);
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
    rows.push(row("row-2", null, { handBackTaskId: "task-1" }));
    await expect(read()).resolves.toEqual({ cents: 12_000, doubt: null });
    // A row closed as covered by the note already there raised none.
    rows[1] = row("row-2", "note-1", { handBackTaskId: "task-1" }, { responsePayload: { coveredByExistingNote: true } });
    await expect(read()).resolves.toEqual({ cents: 0, doubt: "may-be-recorded" });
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
