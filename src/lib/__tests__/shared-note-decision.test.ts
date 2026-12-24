import { beforeEach, describe, expect, it, vi } from "vitest";

// #5466 (money coverage): the shared-note rule's decision (D1, D2, the older-invoice limit, the follow-on set and the
// note being synced) and the read-only report, on an in-memory store that answers the reads they make. The figures
// mirror `xero-shared-note-counted-once.realdb.test.ts`, which proves the same rule against PostgreSQL; here the
// anchor's clamp is the payment's amount (`decideXeroRefundedColumns` stands in as that clamp alone).

type Row = Record<string, unknown>;

/** The store's tables, and a where-clause matcher for the shapes these modules use (scalars, in, not, AND/OR/NOT, a JSON path). */
const db = vi.hoisted(() => {
  const state = { links: [] as Array<Record<string, unknown>>, payments: [] as Array<Record<string, unknown>>, edits: [] as Array<Record<string, unknown>> };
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
  const prisma = { xeroObjectLink: table(() => state.links), payment: table(() => state.payments), bookingModification: table(() => state.edits) };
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
vi.mock("@/lib/xero-inbound/refund-request-paid-back", () => ({ readRefundRequestPaidBackCentsByPaymentId: async () => new Map() }));
vi.mock("@/lib/xero-inbound/account-credit-modification-notes", () => ({ noCashModificationNoteIds: async () => new Set(), invoiceCorrectionNoteIds: async () => new Set() }));
vi.mock("@/lib/xero-inbound/xero-refunded-columns", () => ({
  decideXeroRefundedColumns: async (_store: unknown, input: { payment: { amountCents: number; status: string }; decidedCents: number }) => {
    const cents = Math.min(Math.max(input.decidedCents, 0), input.payment.amountCents);
    return { refundedAmountCents: cents, status: cents === 0 ? "SUCCEEDED" : cents >= input.payment.amountCents ? "REFUNDED" : "PARTIALLY_REFUNDED", floorAlert: null, cardFloorAlert: null };
  },
  sendLastDecisionFloorAlerts: async () => undefined,
}));

import { decideLinkedRefundedTotalCents, decideLinkedRefundedTotalsOfSync } from "@/lib/xero-inbound/linked-refunded-total";
import { repairRefundedPaymentBusinessState } from "@/lib/xero-inbound/credit-note-repairs";
import { readPaymentsReachedByNotes, spilledNoteCents, spillShareCents } from "@/lib/xero-inbound/shared-note-owner";
import { findSharedNoteOwnerChanges, runSharedNoteOwnerReportCli } from "@/lib/xero-shared-note-owner-report";

const PAID = 40_000;
const NOTE = "cn-n";
const pay = (key: string, source = "INTERNET_BANKING") => ({
  id: `pay-${key}`, bookingId: `booking-${key}`, amountCents: PAID, refundedAmountCents: 0, status: "SUCCEEDED", source, xeroInvoiceId: `inv-${key}`,
  booking: { organiserSettled: false }, updatedAt: new Date(0),
});
let nextLink = 0;
const link = (row: Row) => db.links.push({ id: `link-${(nextLink += 1)}`, active: true, updatedAt: new Date(nextLink * 1000), ...row });
/** The note as an edit of `key`'s booking raised it. */
const editNote = (key: string, noteId = NOTE, status = "AUTHORISED") => {
  db.edits.push({ id: `edit-${key}-${noteId}`, bookingId: `booking-${key}` });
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
  db.links = []; db.payments = []; db.edits = []; nextLink = 0;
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
  it("gives what the anchor left out to its notes in note order, each up to its own cents, then to invoices in invoice order", () => {
    expect(spilledNoteCents([{ creditNoteId: "cn-2", cents: 5_000 }, { creditNoteId: "cn-1", cents: 3_000 }], 45_000, 40_000)).toEqual(new Map([["cn-1", 3_000], ["cn-2", 2_000]]));
    expect(spilledNoteCents([{ creditNoteId: "cn-1", cents: 5_000 }], 40_000, 40_000)).toEqual(new Map());
    const elsewhere = [{ invoiceId: "inv-c", cents: 2_000 }, { invoiceId: "inv-b", cents: 3_000 }];
    expect([spillShareCents(4_000, elsewhere, "inv-b"), spillShareCents(4_000, elsewhere, "inv-c"), spillShareCents(4_000, elsewhere, "inv-z")]).toEqual([3_000, 1_000, 0]);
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
        storedRefundedCents: 0, oldRuleRefundedCents: 5_000, newRuleRefundedCents: 0,
        storedStatus: "SUCCEEDED", oldRuleStatus: "PARTIALLY_REFUNDED", newRuleStatus: "SUCCEEDED",
        creditNoteIds: [NOTE],
      },
    ]);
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
      "pay-a  booking booking-a  INTERNET_BANKING  refunded: old rule $50.00, new rule $0.00, stored $0.00  status: old PARTIALLY_REFUNDED, new SUCCEEDED, stored SUCCEEDED  notes cn-n",
    );
    expect(out.at(-1)).toMatch(/^Nothing was changed\./);
    out.length = 0;
    await expect(runSharedNoteOwnerReportCli(["--json"], io)).resolves.toBe(0);
    expect(JSON.parse(out[0]!).changes).toHaveLength(1);
  });
});
