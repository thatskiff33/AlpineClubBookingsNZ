import { beforeEach, describe, expect, it, vi } from "vitest";

// #5466 (money coverage): the shared-note rule's decision (D1, D2, the older-invoice limit, the follow-on set and the
// note being synced) and the read-only report, on an in-memory store that answers the reads they make. The figures
// mirror `xero-shared-note-counted-once.realdb.test.ts`, which proves the same rule against PostgreSQL; here the
// anchor's clamp is the payment's amount (`decideXeroRefundedColumns` stands in as that clamp alone).

type Row = Record<string, unknown>;

/** The store's tables, and a where-clause matcher for the shapes these modules use (scalars, in, not, AND/OR/NOT, a JSON path). */
const db = vi.hoisted(() => {
  const state = { links: [] as Array<Record<string, unknown>>, payments: [] as Array<Record<string, unknown>>, edits: [] as Array<Record<string, unknown>>, refunds: [] as Array<{ paymentId: string; amountCents: number }>, appliedCents: 0, cancelled: null as Record<string, unknown> | null, capped: false, notOwnedCents: 0, ownHandBackCents: 0, noCash: [] as string[], disputes: [] as Array<Record<string, unknown>>, owedByCharge: {} as Record<string, number>, tasks: [] as Array<Record<string, unknown>> };
  const matches = (row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean => {
    for (const [key, cond] of Object.entries(where ?? {})) {
      if (key === "AND") { if (!(cond as Array<Record<string, unknown>>).every((part) => matches(row, part))) return false; continue; }
      if (key === "OR") { if (!(cond as Array<Record<string, unknown>>).some((part) => matches(row, part))) return false; continue; }
      if (key === "NOT") { if (matches(row, cond as Record<string, unknown>)) return false; continue; }
      const value = row[key];
      if (cond !== null && typeof cond === "object" && !Array.isArray(cond)) {
        const test = cond as { in?: unknown[]; not?: unknown; equals?: unknown; path?: string[] };
        if (test.path) { if ((value as Record<string, unknown> | null)?.[test.path[0]!] !== test.equals) return false; continue; }
        if (test.in && !test.in.includes(value)) return false;
        if ("not" in test && value === test.not) return false;
        continue;
      }
      if (value !== cond) return false;
    }
    return true;
  };
  const table = (rows: () => Array<Record<string, unknown>>) => ({
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => rows().filter((row) => matches(row, where)),
    findUnique: async ({ where }: { where: Record<string, unknown> }) => rows().find((row) => matches(row, where)) ?? null,
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows().filter((row) => matches(row, where));
      for (const row of hit) Object.assign(row, data, { updatedAt: new Date(Date.parse(String(row.updatedAt)) + 1) });
      return { count: hit.length };
    },
  });
  const prisma = { xeroObjectLink: table(() => state.links), payment: table(() => state.payments), bookingModification: { ...table(() => state.edits), findFirst: async () => (state.capped ? { id: "edit" } : null) },
    memberCredit: { aggregate: async () => ({ _sum: { amountCents: -state.appliedCents } }) },
    manualRefundTask: { ...table(() => state.tasks), aggregate: async () => ({ _sum: { amountCents: state.ownHandBackCents } }) },
    stripeDispute: table(() => state.disputes),
    bookingEvent: { findFirst: async () => (state.cancelled ? { snapshot: state.cancelled } : null) },
    paymentRefund: {
      aggregate: async ({ where }: { where: { paymentId: string } }) => ({ _sum: { amountCents: state.refunds.filter((row) => row.paymentId === where.paymentId).reduce((sum, row) => sum + row.amountCents, 0) } }),
    },
  };
  // #5561: a bank transfer's lowered total is written under its Payment row; the store is the transaction's client too.
  const tx = { ...prisma, $executeRaw: async () => 1 };
  return Object.assign(state, { prisma: { ...prisma, $transaction: async (run: (client: typeof tx) => Promise<unknown>) => run(tx) } });
});

vi.mock("@/lib/prisma", () => ({ prisma: db.prisma }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// #5561: what a lowered total leaves above its booking is pinned in `uncounted-note-excess.test.ts`.
vi.mock("@/lib/xero-inbound/uncounted-note-excess", async (importOriginal) => ({ ...((await importOriginal()) as object), recordUncountedNoteExcess: async () => undefined }));
vi.mock("@/lib/club-format-settings", async () => {
  const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
  return { getClubFormat: vi.fn(async () => CLUB_FORMAT_TEST) };
});
// The reads proved elsewhere: no card refund failed later, no refund request paid back, every edit note moved cash.
vi.mock("@/lib/xero-inbound/failed-card-refund-recount", () => {
  const read = async (...args: unknown[]) => {
    const readLinks = args[args.length - 1] as (store: unknown) => Promise<unknown>;
    const { prisma } = await import("@/lib/prisma");
    return { notesCounted: await readLinks(prisma), centsByPayment: new Map() };
  };
  return { readFailedCardRefundRecountCentsByPayment: read, readFailedCardRefundRecountCentsIn: read };
});
// What a cancellation leaves out as owed already is its own suites'; here it is one figure, and what of it each charge owes.
vi.mock("@/lib/card-plan-held-back", async (importOriginal) => ({ ...((await importOriginal()) as object), readCardPlanHeldBackAsAdvice: async () => {
  const byTransaction = new Map(Object.entries(db.owedByCharge));
  return { superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction, owedHeldCents: [...byTransaction.values()].reduce((sum, cents) => sum + cents, 0) };
} }));
vi.mock("@/lib/paid-cancellation-money", async (importOriginal) => ({ ...((await importOriginal()) as object), cancelNotOwnedCents: async () => db.notOwnedCents }));
vi.mock("@/lib/xero-inbound/refund-request-paid-back", () => ({ readRefundRequestPaidBackCentsByPaymentId: async () => new Map() }));
vi.mock("@/lib/xero-inbound/account-credit-modification-notes", () => ({ noCashModificationNoteIds: async () => new Set(db.noCash), invoiceCorrectionNoteIds: async () => new Set() }));
vi.mock("@/lib/xero-inbound/xero-refunded-columns", () => ({
  decideXeroRefundedColumns: async (_store: unknown, input: { payment: { amountCents: number; status: string }; decidedCents: number }) => {
    const cents = Math.min(Math.max(input.decidedCents, 0), input.payment.amountCents);
    return { refundedAmountCents: cents, status: cents === 0 ? "SUCCEEDED" : cents >= input.payment.amountCents ? "REFUNDED" : "PARTIALLY_REFUNDED", floorAlert: null, cardFloorAlert: null };
  },
  sendLastDecisionFloorAlerts: async () => undefined,
}));

import { decideLinkedRefundedTotalCents, decideLinkedRefundedTotalsOfSync, readAnchorSharedNotes } from "@/lib/xero-inbound/linked-refunded-total";
import { editRefundHandBackOccurrenceKey, refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { repairRefundedPaymentBusinessState } from "@/lib/xero-inbound/credit-note-repairs";
import { cardAnchorOverflowCents, readNoteAnchorPaymentIds, readPaymentsReachedByNotes, spilledNoteCents, spillShareCents } from "@/lib/xero-inbound/shared-note-owner";
import { findSharedNoteOwnerChanges, runSharedNoteOwnerReportCli } from "@/lib/xero-shared-note-owner-report";

const PAID = 40_000;
const NOTE = "cn-n";
const pay = (key: string, source = "INTERNET_BANKING") => ({
  id: `pay-${key}`, bookingId: `booking-${key}`, amountCents: PAID, refundedAmountCents: 0, status: "SUCCEEDED", source, xeroInvoiceId: `inv-${key}`,
  // The booking cost what it paid until an edit's note cuts it (`editNote`).
  booking: { organiserSettled: false, status: "CONFIRMED", finalPriceCents: PAID }, changeFeeCents: 0, creditAppliedCents: 0, updatedAt: new Date(0),
});
let nextLink = 0;
const link = (row: Row) => db.links.push({ id: `link-${(nextLink += 1)}`, active: true, updatedAt: new Date(nextLink * 1000), ...row });
/** The note as an edit of `key`'s booking raised it. */
const editNote = (key: string, noteId = NOTE, status = "AUTHORISED", cutCents = 5_000) => {
  db.edits.push({ id: `edit-${key}-${noteId}`, bookingId: `booking-${key}` });
  const booking = db.payments.find((row) => row.id === `pay-${key}`)?.booking as { finalPriceCents: number } | undefined;
  if (booking) booking.finalPriceCents -= cutCents;
  link({ localModel: "BookingModification", localId: `edit-${key}-${noteId}`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, role: "MODIFICATION_CREDIT_NOTE", metadata: { status } });
};
const allocate = (key: string, invoiceId: string, cents: number, active = true) =>
  link({ localModel: "BookingModification", localId: `edit-${key}-${NOTE}`, xeroObjectType: "ALLOCATION", xeroObjectId: `alloc-${invoiceId}`, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active, metadata: { creditNoteId: NOTE, invoiceId, amountCents: cents } });
const refundRow = (paymentId: string, noteId: string, cents: number) =>
  link({ localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, role: "REFUND_CREDIT_NOTE", metadata: { status: "AUTHORISED", total: cents / 100 } });
const olderInvoiceOf = (paymentId: string, invoiceId: string) =>
  link({ localModel: "Payment", localId: paymentId, xeroObjectType: "INVOICE", xeroObjectId: invoiceId, role: "PRIMARY_INVOICE", metadata: {} });

const centsOf = async () => {
  const decided = await decideLinkedRefundedTotalCents((await import("@/lib/prisma")).prisma as never, db.payments as never);
  return Object.fromEntries(db.payments.map((payment) => [String(payment.id).slice(4), decided.get(String(payment.id))?.cents]));
};

beforeEach(() => {
  db.links = []; db.payments = []; db.edits = []; db.refunds = []; db.appliedCents = 0; db.cancelled = null; db.capped = false; db.notOwnedCents = 0; db.ownHandBackCents = 0; db.noCash = []; db.disputes = []; db.owedByCharge = {}; db.tasks = []; nextLink = 0;
});

describe("the shared-note decision (#5466)", () => {
  it("MUTATION D1: A's edit note allocated by hand to B's invoice counts on A, never on B", async () => {
    db.payments.push(pay("a"), pay("b"));
    editNote("a");
    allocate("a", "inv-b", 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 0 });
  });

  it("MUTATION D2: what bank A's clamp cannot keep counts on B, and the anchor names the note for the follow-on recount", async () => {
    db.payments.push(pay("a"), pay("b"));
    refundRow("pay-a", "cn-refund-a", PAID);
    editNote("a");
    allocate("a", "inv-b", 5_000);
    // A's links read $450, its clamp keeps $400, so B counts the $50 left over.
    expect(await centsOf()).toEqual({ a: 45_000, b: 5_000 });
    const decided = await decideLinkedRefundedTotalCents((await import("@/lib/prisma")).prisma as never, db.payments as never);
    expect(decided.get("pay-a")?.spillNoteIds).toEqual([NOTE]);
    expect(decided.get("pay-b")?.correctionCents).toBe(5_000);
  });

  it("D2 with a partial leftover: $30 on B's older invoice and $20 on C's, A clamped by $20: C takes the $20, the older invoice none", async () => {
    db.payments.push(pay("a"), pay("b"), pay("c"));
    olderInvoiceOf("pay-b", "inv-b-old");
    refundRow("pay-a", "cn-refund-a", 37_000);
    editNote("a");
    allocate("a", "inv-b-old", 3_000);
    allocate("a", "inv-c", 2_000);
    expect(await centsOf()).toEqual({ a: 42_000, b: 0, c: 2_000 });
  });

  it("D2 over two invoices: A clamped by $40, the note's $30 on B and $20 on C: B takes its $30 first (invoice order), C the other $10", async () => {
    db.payments.push(pay("a"), pay("b"), pay("c"));
    refundRow("pay-a", "cn-refund-a", 39_000);
    editNote("a");
    allocate("a", "inv-c", 2_000);
    allocate("a", "inv-b", 3_000);
    expect(await centsOf()).toEqual({ a: 44_000, b: 3_000, c: 1_000 });
  });

  it("MUTATION (review N1): a note on an older invoice a card payment is still linked to counts on A", async () => {
    db.payments.push(pay("a"), pay("b", "STRIPE"));
    olderInvoiceOf("pay-b", "inv-b-old");
    editNote("a");
    allocate("a", "inv-b-old", 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 0 });
  });

  it("A's edit note on A's own invoice counts on A and names nothing to follow", async () => {
    db.payments.push(pay("a"), pay("b"));
    editNote("a");
    allocate("a", "inv-a", 5_000);
    const decided = await decideLinkedRefundedTotalCents((await import("@/lib/prisma")).prisma as never, db.payments as never);
    expect(decided.get("pay-a")).toEqual({ cents: 5_000, correctionCents: 0 });
  });

  it("an older invoice of A's own booking counts nowhere (#5289 C)", async () => {
    db.payments.push(pay("a"), pay("b"));
    olderInvoiceOf("pay-a", "inv-a-old");
    editNote("a");
    allocate("a", "inv-a-old", 5_000);
    expect(await centsOf()).toEqual({ a: 0, b: 0 });
  });

  it("MUTATION (follow-on): a note A counts at $0, cancelled with its allocation left on, still names B for the recount after A's", async () => {
    db.payments.push(pay("a"), pay("b"));
    editNote("a", NOTE, "VOIDED");
    allocate("a", "inv-b", 5_000);
    const decided = await decideLinkedRefundedTotalCents((await import("@/lib/prisma")).prisma as never, db.payments as never);
    expect(decided.get("pay-a")).toEqual({ cents: 0, correctionCents: 0, spillNoteIds: [NOTE] });
    expect(decided.get("pay-b")).toEqual({ cents: 0, correctionCents: 0 });
  });

  it("a row on another payment never takes an edit note; the rule before #5466 counted it on both", async () => {
    db.payments.push(pay("a"), pay("b"));
    editNote("b");
    allocate("b", "inv-b", 5_000);
    refundRow("pay-a", NOTE, 5_000);
    expect(await centsOf()).toEqual({ a: 0, b: 5_000 });
    const { prisma } = await import("@/lib/prisma");
    const before = await decideLinkedRefundedTotalCents(prisma as never, db.payments as never, { rule: "before-5466" });
    expect([before.get("pay-a")?.cents, before.get("pay-b")?.cents]).toEqual([5_000, 5_000]);
  });

  it("the note being synced is left out unless the reading finds it anchored, and its owner comes from that same reading", async () => {
    db.payments.push(pay("a"), pay("b"));
    const { prisma } = await import("@/lib/prisma");
    refundRow("pay-a", "cn-plain", 3_000);
    const plain = await decideLinkedRefundedTotalsOfSync(prisma as never, db.payments as never, { syncedCreditNoteId: "cn-plain" });
    expect(plain.totals.get("pay-a")?.cents).toBe(0);
    expect(plain.syncedNoteOwner).toEqual({ anchorPaymentId: undefined, directPaymentIds: new Set(["pay-a"]) });
    editNote("a");
    allocate("a", "inv-b", 5_000);
    const anchored = await decideLinkedRefundedTotalsOfSync(prisma as never, db.payments as never, { syncedCreditNoteId: NOTE });
    expect(anchored.totals.get("pay-a")?.cents).toBe(3_000 + 5_000);
    expect(anchored.syncedNoteOwner?.anchorPaymentId).toBe("pay-a");
  });
});

describe("the note's sync recount over the rule (#5466)", () => {
  const stored = () => Object.fromEntries(db.payments.map((payment) => [String(payment.id).slice(4), payment.refundedAmountCents]));
  const sync = (modificationRefundAmountsByPaymentId: Map<string, number>, onRecount?: (paymentIds: readonly string[]) => void, creditNoteId = NOTE) =>
    repairRefundedPaymentBusinessState({ creditNoteId, creditNote: { status: "AUTHORISED" } as never, directPaymentIds: [], modificationRefundAmountsByPaymentId, onRecount });
  /** How many recounts decided this payment: each reads its rows by id once. */
  const decisionsOf = (spy: { mock: { calls: unknown[][] } }, paymentId: string) =>
    spy.mock.calls.filter(([args]) => ((args as { where?: { id?: { in?: string[] } } }).where?.id?.in ?? []).includes(paymentId)).length;

  it("MUTATION (#4449, seventh review): the sync decides B and its anchor A, then A's follow-on recount of B, and reports each so B's held alert is dropped", async () => {
    db.payments.push(pay("a"), pay("b"));
    refundRow("pay-a", "cn-refund-a", PAID);
    editNote("a");
    allocate("a", "inv-b", 5_000);
    const onRecount = vi.fn();
    await expect(sync(new Map([["pay-b", 5_000]]), onRecount)).resolves.toEqual({ matchedPayments: 2, updatedPayments: 2 });
    expect(stored()).toEqual({ a: PAID, b: 5_000 });
    // The follow-on recount of B reports B too: without it, a removal's held alert for B is sent beside the recount's.
    expect(onRecount.mock.calls).toEqual([[["pay-b", "pay-a"]], [["pay-b"]]]);
  });

  it("MUTATION (seventh review): a sync that names A, with an off link on A's own invoice, decides A once and recounts B once", async () => {
    // Bank A refunded $370; N1's $30 on A's invoice was switched off and re-allocated as $25 (a new link); N2 $50 on B's.
    db.payments.push(pay("a"), pay("b"));
    refundRow("pay-a", "cn-refund-a", 37_000);
    editNote("a", "cn-n1");
    for (const [cents, active] of [[3_000, false], [2_500, true]] as const) {
      link({ localModel: "BookingModification", localId: "edit-a-cn-n1", xeroObjectType: "ALLOCATION", xeroObjectId: `alloc-n1-${cents}`, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active, metadata: { creditNoteId: "cn-n1", invoiceId: "inv-a", amountCents: cents } });
    }
    editNote("a");
    allocate("a", "inv-b", 5_000);
    const reads = vi.spyOn(db.prisma.payment, "findMany");
    await sync(new Map([["pay-a", 2_500]]), undefined, "cn-n1");
    // A's links read $445, clamped to $400: $45 over for B. B is recounted once, by A's own follow-on step.
    expect(stored()).toEqual({ a: PAID, b: 4_500 });
    expect([decisionsOf(reads, "pay-a"), decisionsOf(reads, "pay-b")]).toEqual([1, 1]);
  });

  it("MUTATION (stored, never this attempt): a sync naming no payment still decides A from an allocation left off on B's invoice", async () => {
    db.payments.push(pay("a"), pay("b"));
    db.payments[0]!.refundedAmountCents = 5_000;
    editNote("a");
    allocate("a", "inv-b", 5_000, false);
    await expect(sync(new Map())).resolves.toMatchObject({ matchedPayments: 1, updatedPayments: 1 });
    expect(stored()).toEqual({ a: 0, b: 0 });
  });

  it("MUTATION (sixth review): unallocating N1 from A's own invoice re-decides B's spill of N2, not A: $50 down to $20", async () => {
    // Bank A $400 with a $370 refund note; N1 $30 on A's own invoice, N2 $50 on B's. A's links read $450, clamped to $400.
    db.payments.push(pay("a"), pay("b"));
    refundRow("pay-a", "cn-refund-a", 37_000);
    editNote("a", "cn-n1");
    link({ localModel: "BookingModification", localId: "edit-a-cn-n1", xeroObjectType: "ALLOCATION", xeroObjectId: "alloc-n1", role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active: false, metadata: { creditNoteId: "cn-n1", invoiceId: "inv-a", amountCents: 3_000 } });
    editNote("a");
    allocate("a", "inv-b", 5_000);
    db.payments[0]!.refundedAmountCents = PAID;
    db.payments[1]!.refundedAmountCents = 5_000;
    // N1's allocation is off (the treasurer unallocated it, and the removal decided A under its row); N1's sync names no
    // payment. A's links now read $420, so $20 is left over for B.
    const onRecount = vi.fn();
    await repairRefundedPaymentBusinessState({ creditNoteId: "cn-n1", creditNote: { status: "AUTHORISED" } as never, directPaymentIds: [], modificationRefundAmountsByPaymentId: new Map(), onRecount });
    expect(stored()).toEqual({ a: PAID, b: 2_000 });
    // A itself is not decided again (the removal decided it, and its floor alert went out once, #4449): only B follows,
    // reported before it is decided.
    expect(db.payments[0]!.updatedAt).toEqual(new Date(0));
    expect(onRecount.mock.calls).toEqual([[["pay-b"]]]);
  });

  it("a live note only on A's own invoice, synced naming no payment, decides none (#3979)", async () => {
    db.payments.push(pay("a"), pay("b"));
    db.payments[0]!.refundedAmountCents = 5_000;
    editNote("a");
    allocate("a", "inv-a", 5_000);
    await expect(sync(new Map())).resolves.toEqual({ matchedPayments: 0, updatedPayments: 0 });
    expect(stored()).toEqual({ a: 5_000, b: 0 });
  });
});

describe("the payments a note reaches (#5466)", () => {
  it("its anchor, each payment with a row for it, and the payment each allocated invoice names, an older one included", async () => {
    db.payments.push(pay("a"), pay("b"), pay("c"));
    olderInvoiceOf("pay-c", "inv-c-old");
    editNote("a");
    allocate("a", "inv-b", 3_000);
    allocate("a", "inv-c-old", 2_000);
    refundRow("pay-b", NOTE, 5_000);
    expect(await readPaymentsReachedByNotes([NOTE])).toEqual({ anchorPaymentIds: ["pay-a"], directPaymentIds: ["pay-b"], recipientPaymentIds: ["pay-b", "pay-c"] });
    expect(await readPaymentsReachedByNotes([])).toEqual({ anchorPaymentIds: [], directPaymentIds: [], recipientPaymentIds: [] });
  });
});

describe("the spill arithmetic (#5466 D2)", () => {
  it("gives the overflow to the notes in note order, each up to its own cents, then to invoices in invoice order", () => {
    const notes = [{ creditNoteId: "cn-2", cents: 5_000 }, { creditNoteId: "cn-1", cents: 3_000 }];
    expect(spilledNoteCents(notes, 5_000)).toEqual(new Map([["cn-1", 3_000], ["cn-2", 2_000]]));
    expect(spilledNoteCents(notes, 9_000)).toEqual(new Map([["cn-1", 3_000], ["cn-2", 5_000]]));
    for (const none of [0, -1]) expect(spilledNoteCents(notes, none)).toEqual(new Map());
    const elsewhere = [{ invoiceId: "inv-c", cents: 2_000 }, { invoiceId: "inv-b", cents: 3_000 }];
    expect([spillShareCents(4_000, elsewhere, "inv-b"), spillShareCents(4_000, elsewhere, "inv-c"), spillShareCents(4_000, elsewhere, "inv-z")]).toEqual([3_000, 1_000, 0]);
  });

  it("MUTATION: a card anchor overflows only the shared cents above what it still holds for them, to the cent", () => {
    const overflow = (heldCents: number, sharedCents = 5_000) => cardAnchorOverflowCents({ sharedCents, heldCents });
    expect([9_000, 5_000, 4_999, 3_000, 1, 0].map((held) => overflow(held))).toEqual([0, 0, 1, 2_000, 4_999, 5_000]);
    // Nothing held never overflows more than the notes, and no note overflows nothing.
    expect([overflow(-1), overflow(0, 0)]).toEqual([5_000, 0]);
  });
});

describe("a card booking's note on another booking's invoice (owner decision, 30 Dec 2026)", () => {
  const returned = (paymentId: string, amountCents: number) => db.refunds.push({ paymentId, amountCents });

  it("MUTATION: nothing returned on card A leaves the note A's; $20 returned leaves B $20 of it; $50 all of it", async () => {
    db.payments.push(pay("a", "STRIPE"), pay("b"));
    editNote("a");
    allocate("a", "inv-b", 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 0 });
    returned("pay-a", 2_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 2_000 });
    returned("pay-a", 3_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 5_000 });
  });

  it("only the part allocated to another booking is shared, whether A counts the note by its own row or its allocations", async () => {
    db.payments.push(pay("a", "STRIPE"), pay("b"), pay("c"));
    editNote("a");
    allocate("a", "inv-a", 1_000);
    allocate("a", "inv-c", 1_500);
    allocate("a", "inv-b", 2_500);
    returned("pay-a", 3_000);
    // $30 back of the $50 A paid above its price leaves $20 held for $40 shared: B, first in invoice order, takes it.
    expect(await centsOf()).toEqual({ a: 5_000, b: 2_000, c: 0 });
    // MUTATION: count A's own row and its allocations together and the shared cents double.
    refundRow("pay-a", NOTE, 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 2_000, c: 0 });
    returned("pay-a", 1_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 2_500, c: 500 });
  });

  it("two notes to two bookings: the overflow goes to them in note order", async () => {
    db.payments.push(pay("a", "STRIPE"), pay("b"), pay("c"));
    editNote("a");
    allocate("a", "inv-b", 5_000);
    editNote("a", "cn-a-first", "AUTHORISED", 3_000);
    link({ localModel: "BookingModification", localId: "edit-a-cn-a-first", xeroObjectType: "ALLOCATION", xeroObjectId: "alloc-first", role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", metadata: { creditNoteId: "cn-a-first", invoiceId: "inv-c", amountCents: 3_000 } });
    returned("pay-a", 4_000);
    expect(await centsOf()).toEqual({ a: 8_000, b: 1_000, c: 3_000 });
  });

  it.each([
    { cut: "through #3809, its credit capped at the new price", capped: true, b: 0 },
    { cut: "before #3809, whose cancellation pays all its credit out", capped: false, b: 5_000 },
  ])("a booking A paid 300 dollars by card and 100 from credit, cut $cut: B counts $b", async ({ capped, b }) => {
    db.payments.push({ ...pay("a", "STRIPE"), amountCents: 30_000, creditAppliedCents: 10_000 }, pay("b"));
    db.appliedCents = 10_000;
    db.capped = capped;
    editNote("a");
    allocate("a", "inv-b", 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b });
  });

  it("MUTATION: money owed back already, by hand or by a card refund not yet made, is no longer held, as the cancellation counts it", async () => {
    db.payments.push(pay("a", "STRIPE"), pay("b"));
    db.notOwnedCents = 3_000;
    editNote("a");
    allocate("a", "inv-b", 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 3_000 });
  });

  it("MUTATION: more returned and owed than A paid holds nothing, never something", async () => {
    // MUTATION: take `ledgerKeptCents - policyKeptCents` instead in `liveHeldCents` and the $50 owed past it reads as held: B 0.
    db.payments.push(pay("a", "STRIPE"), pay("b"));
    db.notOwnedCents = 5_000;
    editNote("a");
    allocate("a", "inv-b", 5_000);
    returned("pay-a", PAID);
    expect(await centsOf()).toEqual({ a: 5_000, b: 5_000 });
  });

  it("the same with credit: all A's card money returned and more owed, and its credit to be restored, holds nothing", async () => {
    db.payments.push({ ...pay("a", "STRIPE"), amountCents: 30_000, creditAppliedCents: 10_000 }, pay("b"));
    db.appliedCents = 10_000;
    db.capped = true;
    db.notOwnedCents = 5_000;
    editNote("a");
    allocate("a", "inv-b", 5_000);
    returned("pay-a", 30_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 5_000 });
  });

  it("credit A's payment does not count is owed back by hand, so it is not held for the note", async () => {
    db.payments.push(pay("a", "STRIPE"), pay("b"));
    db.appliedCents = 10_000;
    editNote("a");
    allocate("a", "inv-b", 5_000);
    returned("pay-a", 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 5_000 });
  });

  it("the change fee is the club's, not held for the note", async () => {
    db.payments.push({ ...pay("a", "STRIPE"), changeFeeCents: 1_000 }, pay("b"));
    editNote("a");
    allocate("a", "inv-b", 5_000);
    expect(await centsOf()).toEqual({ a: 5_000, b: 1_000 });
  });

  it.each([
    { label: "MUTATION: the 25 dollars the policy kept is the club's, so the note's own 25, once back, is all B's", newData: { policyRetainedAmountCents: 2_500 }, b: 2_500 },
    { label: "an edit that recorded nothing takes nothing off", newData: {}, b: 0 },
    { label: "nor one whose record is not cents", newData: { policyRetainedAmountCents: "2500" }, b: 0 },
    { label: "more kept than is held takes no more than that", newData: { policyRetainedAmountCents: 99_000 }, b: 2_500 },
  ])("A cut by 50 dollars at 50%, 25 back on its card: $label: B counts $b", async ({ newData, b }) => {
    db.payments.push(pay("a", "STRIPE"), pay("b"));
    editNote("a");
    db.edits[0]!.newData = newData;
    allocate("a", "inv-b", 2_500);
    returned("pay-a", 2_500);
    expect((await centsOf()).b).toBe(b);
  });

  it("MUTATION: the credit share an edit's policy kept comes off once: still applied above the new price, no cancellation leaves it out", async () => {
    // $300 by card and $100 credit, cut by $350 at 50%: $150 of the card's $300 and $25 of the credit's $50 go back.
    db.payments.push({ ...pay("a", "STRIPE"), amountCents: 30_000, creditAppliedCents: 7_500 }, pay("b"));
    db.appliedCents = 7_500;
    db.capped = true;
    editNote("a", NOTE, "AUTHORISED", 35_000);
    db.edits[0]!.newData = { policyRetainedAmountCents: 15_000 + 2_500 };
    allocate("a", "inv-b", 15_000);
    // Nothing back on the card yet: $300 + $75 - $50 is $325 above the price, $175 of it the club's, so $150 is held.
    expect((await centsOf()).b).toBe(0);
    returned("pay-a", 15_000);
    expect((await centsOf()).b).toBe(15_000);
  });

  describe("a lost card dispute on A comes off A's own price first, whether A is cancelled or not", () => {
    const EDIT_KEY = editRefundHandBackOccurrenceKey("another-edit");
    const task = (row: Row) => db.tasks.push({
      id: "task", paymentId: "pay-a", status: "OPEN", createdAt: new Date(0), kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: EDIT_KEY, partPaymentReviewPaymentId: null, reason: "x", dismissalOutcome: null, raisedAmountCents: 5_000, ...row,
    });
    const lose = (amountCents: number, status = "LOST", paymentTransactionId = "charge-1") =>
      db.disputes.push({ bookingId: "booking-a", stripeDisputeId: `dp-${db.disputes.length}`, status, amountCents, paymentId: "pay-a", paymentTransactionId });
    /** What A's charges still owe back on the card, beside anything owed by hand. */
    const oweOnCard = (owedByCharge: Record<string, number>) => {
      db.owedByCharge = owedByCharge;
      db.notOwnedCents += Object.values(owedByCharge).reduce((sum, cents) => sum + cents, 0);
    };
    /** A paid $400 (some of it credit), was cut by $50, and its note of `noteCents` pays B. */
    const shared = ({ cents = PAID, credit = 0, capped = true, noteCents = 5_000 } = {}) => {
      const a = { ...pay("a", "STRIPE"), amountCents: cents, creditAppliedCents: credit };
      db.payments.push(a, pay("b"));
      db.appliedCents = credit;
      db.capped = capped;
      editNote("a");
      allocate("a", "inv-b", noteCents);
      return a;
    };
    const countedOnB = async () => (await centsOf()).b;
    /** A's own cancellation by hand: its $350 (or `cents`) still owed, the $50 kept beyond the policy. */
    const cancelA = (a: ReturnType<typeof shared>, cents = 35_000) => {
      a.booking.status = "CANCELLED";
      db.cancelled = { paidAmountCents: a.amountCents, ledger: { keptCents: 5_000, policyKeptCents: 0, appliedCreditCents: 0, creditRestoredCents: 0 } };
      db.ownHandBackCents = cents;
      task({ id: "own", occurrenceKey: null, amountCents: cents, raisedAmountCents: cents });
    };

    // MUTATION: take the unapplied part in `returnedCents` too (the loss off the note first) and the live rows to $350 fail.
    // MUTATION: leave the unapplied part out of `readCardAnchorHeldCents` and the $370 and $400 rows read $0.
    it.each([
      { lostCents: 2_000, b: 0 }, { lostCents: 5_000, b: 0 }, { lostCents: 10_000, b: 0 }, { lostCents: 35_000, b: 0 },
      { lostCents: 37_000, b: 2_000 }, { lostCents: PAID, b: 5_000 },
    ])("$lostCents cents lost: B counts $b, before A is cancelled, after it, and when A's refund by hand is given up to it", async ({ lostCents, b }) => {
      const a = shared();
      lose(lostCents);
      expect(await countedOnB()).toBe(b);
      cancelA(a);
      expect(await countedOnB()).toBe(b);
      const own = db.tasks[0]!;
      if (lostCents < 35_000) own.amountCents = 35_000 - lostCents;
      else own.status = "DISMISSED";
      db.ownHandBackCents = Math.max(0, 35_000 - lostCents);
      expect(await countedOnB()).toBe(b);
    });

    it("MUTATION: A cancelled under the recount, which read it live: its new hand-back was not counted as owed, so takes none of the loss with it", async () => {
      // MUTATION: drop `(cancelled || isEditRefundHandBackTask(task))` in `lostToDisputesCents` and B reads $0.
      const a = shared();
      lose(PAID);
      cancelA(a);
      a.booking.status = "CONFIRMED";
      expect(await countedOnB()).toBe(5_000);
    });

    it("MUTATION: A cancelled under the recount, which read it live, its dispute still open: its new hand-back is not taken off a live A", async () => {
      // MUTATION: drop the cancelled-only check on A's own hand-backs in `readGoneOrOwed` and B reads $50.
      const a = shared();
      lose(PAID, "OPEN");
      cancelA(a);
      a.booking.status = "CONFIRMED";
      expect(await countedOnB()).toBe(0);
    });

    it("MUTATION: an approved refund request's hand-back is not one a lost dispute comes off, so it goes out as well", async () => {
      // A's own $350 given up to a $370 loss, and a $20 request to pay by hand: $370 + $20 leaves $10 of the note's $50.
      // MUTATION: drop `isDisputeLossHandBack(task)` in `lostToDisputesCents` and B reads $20.
      const a = shared();
      lose(37_000);
      cancelA(a);
      Object.assign(db.tasks[0]!, { status: "DISMISSED" });
      db.ownHandBackCents = 0;
      task({ id: "request", occurrenceKey: refundRequestHandBackOccurrenceKey("request"), amountCents: 2_000, raisedAmountCents: 2_000 });
      db.notOwnedCents = 2_000;
      expect(await countedOnB()).toBe(4_000);
    });

    describe("with a card refund A is owed that has not gone through", () => {
      // MUTATION: leave `withinOwedCardCents` out of `unappliedLossCents` and every row but the $400 one counts the loss again.
      it.each([
        { lostCents: 2_000, b: 0 }, { lostCents: 10_000, b: 0 }, { lostCents: 35_000, b: 0 }, { lostCents: 37_000, b: 2_000 }, { lostCents: PAID, b: 5_000 },
      ])("MUTATION: A cancelled and its 350 dollar card refund refused, $lostCents cents lost: B counts $b", async ({ lostCents, b }) => {
        const a = shared();
        cancelA(a);
        db.tasks = [];
        db.ownHandBackCents = 0;
        oweOnCard({ "charge-1": 35_000 });
        lose(lostCents);
        expect(await countedOnB()).toBe(b);
      });

      it("MUTATION: A live, a second $50 cut's card refund owed, $350 lost: B counts nothing", async () => {
        const a = shared();
        a.booking.finalPriceCents -= 5_000;
        oweOnCard({ "charge-1": 5_000 });
        lose(35_000);
        expect(await countedOnB()).toBe(0);
      });

      it("MUTATION: owed on another charge, it still goes out in full, so it gives none of the loss up", async () => {
        // MUTATION: set the whole loss against all that A's charges owe and B reads $0: $350 + $50 + $400 is $800.
        const a = shared();
        a.booking.finalPriceCents -= 5_000;
        oweOnCard({ "charge-2": 5_000 });
        lose(35_000);
        expect(await countedOnB()).toBe(5_000);
      });

      it("MUTATION: an open dispute beside a lost one takes nothing, so the refund owed on its charge gives nothing up", async () => {
        // MUTATION: drop `disputeIsLost` in `lossWithinOwedCardRefundsCents` and B reads $0.
        const a = shared();
        a.booking.finalPriceCents -= 5_000;
        oweOnCard({ "charge-2": 5_000 });
        lose(35_000);
        lose(5_000, "OPEN", "charge-2");
        expect(await countedOnB()).toBe(5_000);
      });

      it.each([
        { lostCents: 5_000, b: 0 }, { lostCents: 10_000, b: 0 }, { lostCents: 35_000, b: 0 }, { lostCents: 37_000, b: 2_000 }, { lostCents: PAID, b: 5_000 },
      ])("50 dollars owed by hand and 50 on the card, $lostCents cents lost: no cent comes off both, so B counts $b", async ({ lostCents, b }) => {
        const a = shared();
        a.booking.finalPriceCents -= 10_000;
        task({ amountCents: 5_000 });
        db.notOwnedCents = 5_000;
        oweOnCard({ "charge-1": 5_000 });
        lose(lostCents);
        expect(await countedOnB()).toBe(b);
      });
    });

    it.each([
      { label: "20 dollars lost", lostCents: 2_000, b: 0 },
      { label: "370 dollars lost", lostCents: 37_000, b: 2_000 },
    ].flatMap((row) => [{ ...row, keptCents: 0, split: "all to go back" }, { ...row, keptCents: 2_500, split: "half kept by the policy" }]))(
      "MUTATION: $label, then a second 50 dollar cut by hand, $split: B counts $b before it, while it is owed, and once it gave up the loss",
      async ({ lostCents, keptCents, b }) => {
        // MUTATION: take the policy's share off after the loss (`Math.min(...) - kept`) and $370 with half kept reads $45 once cut.
        const a = shared();
        lose(lostCents);
        expect(await countedOnB()).toBe(b);
        const owed = 5_000 - keptCents;
        a.booking.finalPriceCents -= 5_000;
        db.edits.push({ id: "edit-a-second", bookingId: "booking-a", newData: { policyRetainedAmountCents: keptCents } });
        task({ amountCents: owed, raisedAmountCents: owed });
        db.notOwnedCents = owed;
        expect(await countedOnB()).toBe(b);
        const taken = Math.min(owed, lostCents);
        if (taken === owed) db.tasks[0]!.status = "DISMISSED";
        else db.tasks[0]!.amountCents = owed - taken;
        db.notOwnedCents = owed - taken;
        expect(await countedOnB()).toBe(b);
      },
    );

    it.each([
      { lostCents: 2_000, b: 0 }, { lostCents: 37_000, b: 0 }, { lostCents: PAID, b: 2_500 },
    ])("the note's own cut half kept by the policy, $lostCents cents lost: the club's 25 dollars go before the note's, so B counts $b, A live or cancelled", async ({ lostCents, b }) => {
      const a = shared({ noteCents: 2_500 });
      db.edits[0]!.newData = { policyRetainedAmountCents: 2_500 };
      lose(lostCents);
      expect(await countedOnB()).toBe(b);
      cancelA(a);
      expect(await countedOnB()).toBe(b);
    });

    it.each([
      { cut: "through #3809: its credit holds the $50", capped: true, b: 0 },
      { cut: "before #3809: its cancellation pays all its credit out", capped: false, b: 5_000 },
    ])("300 dollars by card, all lost, and 100 credit, cut $cut: B counts $b", async ({ capped, b }) => {
      shared({ cents: 30_000, credit: 10_000, capped });
      lose(30_000);
      expect(await countedOnB()).toBe(b);
    });

    it("MUTATION: the same with a second $50 paid back by hand before the loss: the bank took that $50 again, so nothing is held", async () => {
      // $300 to the bank, $50 by hand and the $50 of credit A gets back: $400 of A's, so B has only its own $350.
      // MUTATION: keep `cardLeftCents` from going below 0 and B reads $0, then gives back $400: $800.
      const a = shared({ cents: 30_000, credit: 10_000 });
      a.booking.finalPriceCents -= 5_000;
      returned("pay-a", 5_000);
      lose(30_000);
      expect(await countedOnB()).toBe(5_000);
    });

    it.each([
      { label: "a hand-back the member declined took no lost cents: still A's price first", lostCents: 5_000, row: { status: "DISMISSED", amountCents: 5_000, dismissalOutcome: "CLUB_KEEPS" }, b: 0 },
      { label: "and a deep loss is counted whole beside it", lostCents: 37_000, row: { status: "DISMISSED", amountCents: 5_000, dismissalOutcome: "CLUB_KEEPS" }, b: 2_000 },
      // MUTATION: drop the `Math.min` with the whole loss from the applied part and this reads $50.
      { label: "MUTATION: won since, a hand-back dismissed for it gives nothing up", status: "WON", lostCents: PAID, row: { status: "DISMISSED", amountCents: 5_000 }, b: 0 },
      { label: "still open, nothing has gone back", status: "OPEN", lostCents: PAID, row: null, b: 0 },
    ])("$label: B counts $b", async ({ status, lostCents, row, b }) => {
      shared();
      lose(lostCents, status);
      if (row) task(row);
      expect(await countedOnB()).toBe(b);
    });
  });

  describe("A cancelled at 50%", () => {
    /** $50 already back before the cancel, or not; `later` is money refunded after it. */
    const cancelled = async (snapshot: Record<string, unknown> | null, returnedCents: number) => {
      const a = pay("a", "STRIPE");
      a.booking.status = "CANCELLED";
      db.payments.push(a, pay("b"));
      db.cancelled = snapshot;
      editNote("a");
      allocate("a", "inv-b", 5_000);
      returned("pay-a", returnedCents);
      return (await centsOf()).b;
    };
    const ledger = (keptCents: number) => ({ keptCents, policyKeptCents: 17_500, appliedCreditCents: 0, creditRestoredCents: 0 });

    it("MUTATION: its own refund still to be paid by hand is not held either", async () => {
      // A full refund's $350 all to be paid by hand and still open, and a $50 request approved since: all $400 is spoken for.
      db.ownHandBackCents = 35_000;
      db.notOwnedCents = 5_000;
      expect(await cancelled({ paidAmountCents: PAID, ledger: { ...ledger(5_000), policyKeptCents: 0 } }, 0)).toBe(5_000);
    });

    it("MUTATION: credit A's payment does not count is owed back by hand, so the frozen figure holding it is not all the note's", async () => {
      // A $400 card payment beside $100 credit it never counted; the note's $50 back, then $175 at 50%. The event froze the
      // $175 the policy kept and the $100 credit, and the card still holds $175.
      // MUTATION: drop `- beyondMirrorCents` from the frozen-figure line of `cancelledHeldCents` and B reads $0.
      db.appliedCents = 10_000;
      const frozen = { keptCents: 27_500, policyKeptCents: 17_500, appliedCreditCents: 10_000, creditRestoredCents: 0 };
      expect(await cancelled({ paidAmountCents: 35_000, ledger: frozen }, 22_500)).toBe(5_000);
    });

    it.each([
      { label: "the $50 kept beyond the policy is held", snapshot: { paidAmountCents: PAID, ledger: ledger(22_500) }, returnedCents: 17_500, b: 0 },
      { label: "MUTATION: nothing kept beyond the policy, the $50 being back already", snapshot: { paidAmountCents: 35_000, ledger: ledger(17_500) }, returnedCents: 22_500, b: 5_000 },
      { label: "MUTATION: all of it refunded since: no more held than A has left", snapshot: { paidAmountCents: PAID, ledger: ledger(22_500) }, returnedCents: PAID, b: 5_000 },
      { label: "an older event, the $50 not back: read from what was paid", snapshot: { paidAmountCents: PAID }, returnedCents: 17_500, b: 0 },
      { label: "an older event, the $50 back already", snapshot: { paidAmountCents: 35_000 }, returnedCents: 22_500, b: 5_000 },
      { label: "THE LIMIT: no record of it, so the policy's $175 reads as held", snapshot: null, returnedCents: 22_500, b: 0 },
      { label: "an event with no figures is no record", snapshot: { policySummary: "x" }, returnedCents: 22_500, b: 0 },
    ])("$label: B counts $b", async ({ snapshot, returnedCents, b }) => {
      expect(await cancelled(snapshot, returnedCents)).toBe(b);
    });
  });

  it("a note on an older invoice of B's is no shared cents: it spills nowhere even with all of A returned", async () => {
    db.payments.push(pay("a", "STRIPE"), pay("b"));
    olderInvoiceOf("pay-b", "inv-b-old");
    editNote("a");
    allocate("a", "inv-b-old", 5_000);
    returned("pay-a", PAID);
    expect(await centsOf()).toEqual({ a: 5_000, b: 0 });
  });

  it("the anchor's shared notes, as the report reads them; none for a payment that anchors none or is not there", async () => {
    db.payments.push(pay("a", "STRIPE"), pay("b"));
    editNote("a");
    allocate("a", "inv-b", 5_000);
    returned("pay-a", 2_000);
    const { prisma } = await import("@/lib/prisma");
    expect(await readAnchorSharedNotes(prisma as never, "pay-a")).toMatchObject({
      cardReturnedCents: 2_000, overflowCents: 2_000, notes: [{ creditNoteId: NOTE, cents: 5_000, elsewhere: [{ invoiceId: "inv-b", paymentId: "pay-b", cents: 5_000 }] }],
    });
    for (const none of ["pay-b", "pay-missing"]) expect(await readAnchorSharedNotes(prisma as never, none)).toEqual({ notes: [], usedElsewhere: [], cardReturnedCents: null, overflowCents: 0 });
  });
});

describe("the read-only shared-note report (#5466)", () => {
  beforeEach(() => {
    // B's edit note with a stray row on A: the rule before #5466 counted it on both. A's stored figure is already the new one.
    db.payments.push(pay("a"), pay("b"));
    editNote("b");
    allocate("b", "inv-b", 5_000);
    refundRow("pay-a", NOTE, 5_000);
  });

  it("MUTATION: lists each candidate whose old and new figures differ, with both and the stored one, and writes nothing", async () => {
    const report = await findSharedNoteOwnerChanges();
    expect(report.candidates).toBe(2);
    expect(report.changes).toEqual([
      {
        paymentId: "pay-a", bookingId: "booking-a", source: "INTERNET_BANKING",
        storedRefundedCents: 0, oldRuleRefundedCents: 5_000, previousCardRuleRefundedCents: 0, newRuleRefundedCents: 0,
        storedStatus: "SUCCEEDED", oldRuleStatus: "PARTIALLY_REFUNDED", previousCardRuleStatus: "SUCCEEDED", newRuleStatus: "SUCCEEDED",
        creditNoteIds: [NOTE], sharedNotes: [],
      },
    ]);
    expect(report.possibleDoubleReturns).toEqual([]);
  });

  it("the command prints the list, or the JSON, and refuses an unknown argument", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
    await expect(runSharedNoteOwnerReportCli(["--nope"], io)).resolves.toBe(1);
    expect(err[0]).toMatch(/Unknown argument --nope/);
    await expect(runSharedNoteOwnerReportCli([], io)).resolves.toBe(0);
    expect(out[0]).toBe("2 payment(s) reach a credit note another payment shares; the rule changes the refunded total or status of 1.");
    expect(out[1]).toBe(
      "pay-a  booking booking-a  INTERNET_BANKING  refunded: old rule $50.00, card rule of 2 Dec $0.00, new rule $0.00, stored $0.00  status: old PARTIALLY_REFUNDED, card rule of 2 Dec SUCCEEDED, new SUCCEEDED, stored SUCCEEDED  notes cn-n",
    );
    expect(out.at(-1)).toMatch(/^Nothing was changed\./);
    out.length = 0;
    await expect(runSharedNoteOwnerReportCli(["--json"], io)).resolves.toBe(0);
    expect(JSON.parse(out[0]!).changes).toHaveLength(1);
  });

  it("the command names A and B of a card booking's note, and the note to check by hand once A's card has returned money", async () => {
    db.links = []; db.edits = [];
    db.payments[0]!.source = "STRIPE";
    db.refunds.push({ paymentId: "pay-a", amountCents: 5_000 });
    editNote("a");
    allocate("a", "inv-b", 5_000);
    const out: string[] = [];
    await expect(runSharedNoteOwnerReportCli([], { out: (text) => out.push(text), err: () => undefined })).resolves.toBe(0);
    const use = "note cn-n: $50.00 of A pay-a (booking booking-a, STRIPE) pays B pay-b $50.00; given back on A: $50.00 by card refund, account credit or hand-back";
    expect(out).toContain(`    ${use}`);
    expect(out).toContain("1 shared note(s) to check by hand: the note still pays another booking, and its own card booking has also given money back. An ordinary cancellation is listed too, so this proves nothing.");
    expect(out).toContain(`  CHECK  ${use}`);
  });

  it("MUTATION: a card booking's note on an OLDER invoice of B's is listed to check too, though none of it can count there", async () => {
    db.links = []; db.edits = [];
    db.payments[0]!.source = "STRIPE";
    db.refunds.push({ paymentId: "pay-a", amountCents: 5_000 });
    olderInvoiceOf("pay-b", "inv-b-old");
    editNote("a");
    allocate("a", "inv-b-old", 5_000);
    // MUTATION: list only the notes that can spill (`shared.notes`) and nothing is here.
    const report = await findSharedNoteOwnerChanges();
    expect(report.possibleDoubleReturns).toMatchObject([{ creditNoteId: NOTE, sharedCents: 5_000, anchorGivenBackCents: 5_000, recipients: [{ paymentId: "pay-b", cents: 5_000 }] }]);
  });

  describe("open notes: an edit note of a card booking that has given money back, not all used in Xero", () => {
    beforeEach(() => {
      db.links = []; db.edits = [];
      db.payments[0]!.source = "STRIPE";
    });
    const noteOf = (metadata: Record<string, unknown>) => {
      editNote("a");
      db.links.at(-1)!.metadata = metadata;
    };
    const open = async () => (await findSharedNoteOwnerChanges()).openNotes;

    it("MUTATION: one the app left open before 0.14.0, on no invoice, is listed, though no other list names it", async () => {
      noteOf({ status: "AUTHORISED", total: 50 });
      expect(await open()).toEqual([]);
      db.refunds.push({ paymentId: "pay-a", amountCents: 5_000 });
      const report = await findSharedNoteOwnerChanges();
      expect(report).toMatchObject({ candidates: 0, changes: [], possibleDoubleReturns: [] });
      expect(report.openNotes).toEqual([{ creditNoteId: NOTE, anchorPaymentId: "pay-a", anchorBookingId: "booking-a", anchorGivenBackCents: 5_000, openCents: 5_000 }]);
      const out: string[] = [];
      await runSharedNoteOwnerReportCli([], { out: (text) => out.push(text), err: () => undefined });
      expect(out).toContain("  CHECK OPEN  note cn-n: $50.00 left, raised for pay-a (booking booking-a); given back there: $50.00");
    });

    it("only what no invoice has taken is open; one all used, voided, or of a bank-transfer booking is not listed", async () => {
      db.refunds.push({ paymentId: "pay-a", amountCents: 5_000 });
      noteOf({ status: "AUTHORISED", total: 50 });
      allocate("a", "inv-a", 2_000);
      expect(await open()).toMatchObject([{ openCents: 3_000 }]);
      allocate("a", "inv-b", 3_000);
      expect(await open()).toEqual([]);
      db.links = []; db.edits = [];
      noteOf({ status: "VOIDED", total: 50 });
      expect(await open()).toEqual([]);
      db.links = []; db.edits = [];
      noteOf({ status: "AUTHORISED", total: 50 });
      db.payments[0]!.source = "INTERNET_BANKING";
      expect(await open()).toEqual([]);
    });

    it("MUTATION: a note that moved no cash is not listed: spending it pays nobody twice", async () => {
      db.refunds.push({ paymentId: "pay-a", amountCents: 5_000 });
      noteOf({ status: "AUTHORISED", total: 50 });
      db.noCash = [NOTE];
      expect(await open()).toEqual([]);
    });

    it("a note whose amount was never recorded is listed as such, never left out", async () => {
      db.refunds.push({ paymentId: "pay-a", amountCents: 5_000 });
      noteOf({ status: "AUTHORISED" });
      expect(await open()).toMatchObject([{ openCents: null }]);
    });
  });
});

// #5685: the payment an edit note's writes lock and decide beside the recipients': the same owner the decision reads, from
// the links stored now and from the links about to be.
describe("the payment of the booking a note was raised for, before its links are written (#5685)", () => {
  const anchorsOf = async (incoming: Array<{ localModel: string; localId: string; active?: boolean }> = []) =>
    readNoteAnchorPaymentIds(NOTE, incoming, (await import("@/lib/prisma")).prisma as never);
  /** The edit row alone: its link is the one about to be written. */
  const edit = (key: string) => {
    db.edits.push({ id: `edit-new-${key}`, bookingId: `booking-${key}` });
    return { localModel: "BookingModification", localId: `edit-new-${key}` };
  };
  beforeEach(() => db.payments.push(pay("a"), pay("b")));

  it("is the edit's booking's payment, by an edit link or a booking link, card or bank; none for a note no edit raised", async () => {
    expect(await anchorsOf()).toEqual([]);
    editNote("a");
    expect(await anchorsOf()).toEqual(["pay-a"]);
    db.links = [];
    link({ localModel: "Booking", localId: "booking-b", xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE, role: "MODIFICATION_CREDIT_NOTE", metadata: {} });
    expect(await anchorsOf()).toEqual(["pay-b"]);
  });

  it("MUTATION (a first link): an edit link not stored yet already names its booking's payment", async () => {
    expect(await anchorsOf([edit("a")])).toEqual(["pay-a"]);
  });

  it("MUTATION (the ambiguity rule, before and after): a second booking's link leaves the note no owner, and the one it had is still named", async () => {
    editNote("a");
    expect(await anchorsOf([edit("b")])).toEqual(["pay-a"]);
    db.links.push({ ...db.links[0], id: "link-b", localId: db.edits.find((row) => row.bookingId === "booking-b")!.id });
    expect(await anchorsOf()).toEqual([]);
    // The write that turns one of the two off gives the note its owner back.
    expect(await anchorsOf([{ ...edit("b"), active: false }])).toEqual(["pay-a"]);
  });

  it("MUTATION (both sides of a move): one link off and another on names the payment it leaves and the one it joins", async () => {
    editNote("a");
    expect(await anchorsOf([{ localModel: "BookingModification", localId: `edit-a-${NOTE}`, active: false }, edit("b")])).toEqual(["pay-a", "pay-b"]);
  });

  it("names none for an edit that is gone, or a booking with no payment", async () => {
    expect(await anchorsOf([{ localModel: "BookingModification", localId: "gone" }])).toEqual([]);
    db.edits.push({ id: "edit-unpaid", bookingId: "booking-unpaid" });
    expect(await anchorsOf([{ localModel: "BookingModification", localId: "edit-unpaid" }])).toEqual([]);
  });
});
