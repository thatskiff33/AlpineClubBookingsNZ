import { describe, expect, it, vi } from "vitest";

// #5289 C (`INV-SSOT`): the settle's rule for an invoice's one bank-transfer
// payment, which the allocation write, its removal and the outbound allocation
// completion lock by. The real-database races are in
// `kept-settle-queued-cancel.realdb.test.ts`; this pins the rule's reads.

// The note sync reads the shared client; each case points it at its own store.
const shared = vi.hoisted(() => ({ prisma: {} as Record<string, unknown> }));
vi.mock("@/lib/prisma", () => shared);

import {
  bankTransferPaymentIdsOfInvoices,
  bankTransferPaymentsOfInvoiceWhere,
  bankTransferPaymentsOfNoteAllocations,
  decisionInvoiceIdsOf,
  inInvoiceSettleOrder,
  paymentsOfInvoices,
} from "@/lib/xero-inbound/bank-transfer-payment-of-invoice";
import { resolveModificationRefundAmountsByPaymentId } from "@/lib/xero-inbound/modification-note-refunds";

type Payment = { id: string; source: string; xeroInvoiceId: string | null };
type Link = { localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; role: string; active: boolean; metadata?: unknown };

/** A store holding these payments and links, answering the reads the rule makes. */
function store(payments: Payment[], links: Link[]) {
  const linkFindMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
    const ids = (where.xeroObjectId as { in?: string[] } | undefined)?.in;
    const localIds = (where.localId as { in?: string[] } | undefined)?.in;
    if (!where.metadata) {
      // Each filter the read names, and only those, so a read that drops one sees the links it would see in the database.
      const notRole = (where.NOT as { role?: string } | undefined)?.role;
      return links.filter(
        (link) =>
          (["localModel", "xeroObjectType", "role", "active"] as const).every((field) => where[field] === undefined || link[field] === where[field]) &&
          link.role !== notRole && (!ids || ids.includes(link.xeroObjectId)) && (!localIds || localIds.includes(link.localId)),
      );
    }
    const creditNoteId = (where.metadata as { equals: string }).equals;
    return links.filter((link) => link.xeroObjectType === "ALLOCATION" && link.active && (link.metadata as { creditNoteId?: string })?.creditNoteId === creditNoteId);
  });
  type PaymentWhere = { source?: string; OR?: Array<{ xeroInvoiceId?: { in: string[] }; id?: { in: string[] } }>; xeroInvoiceId?: { in: string[] }; id?: { in: string[] } };
  const paymentFindMany = vi.fn(async ({ where }: { where: PaymentWhere }) =>
    // Three shapes: the settle's filter (a source and an OR), payments by id, or any payment stamped with one of these invoices.
    payments.filter((payment) =>
      where.OR
        ? payment.source === where.source &&
          where.OR.some((clause) => clause.xeroInvoiceId?.in.includes(payment.xeroInvoiceId ?? "") || clause.id?.in.includes(payment.id))
        : where.id
          ? where.id.in.includes(payment.id)
          : where.xeroInvoiceId!.in.includes(payment.xeroInvoiceId ?? ""),
    ),
  );
  return { db: { xeroObjectLink: { findMany: linkFindMany }, payment: { findMany: paymentFindMany } } as never, linkFindMany };
}

const invoiceLink = (paymentId: string, invoiceId: string, active = true): Link => ({
  localModel: "Payment", localId: paymentId, xeroObjectType: "INVOICE", xeroObjectId: invoiceId, role: "PRIMARY_INVOICE", active,
});

describe("bankTransferPaymentsOfInvoiceWhere", () => {
  it("is the settle's filter: a bank transfer by its own invoice id, or one of the linked payments", () => {
    expect(bankTransferPaymentsOfInvoiceWhere("inv-1", ["pay-2"])).toEqual({
      source: "INTERNET_BANKING",
      OR: [{ xeroInvoiceId: "inv-1" }, { id: { in: ["pay-2"] } }],
    });
    expect(bankTransferPaymentsOfInvoiceWhere("inv-1", [])).toEqual({ source: "INTERNET_BANKING", OR: [{ xeroInvoiceId: "inv-1" }] });
  });
});

describe("inInvoiceSettleOrder (ALP-1153)", () => {
  const ids = (payments: Array<{ id: string; xeroInvoiceId: string | null }>) => inInvoiceSettleOrder(payments, "inv-2").map((payment) => payment.id);
  /** Its id sorts last, so an order by id alone puts it last. */
  const holder = { id: "pay-9", xeroInvoiceId: "inv-2" };
  const unstamped = { id: "pay-2", xeroInvoiceId: null };
  /** Linked to inv-2 and holding another invoice, whose id sorts before inv-2, as a linked payment can. */
  const holdsAnother = { id: "pay-1", xeroInvoiceId: "inv-1" };

  it("MUTATION: takes the payment holding this invoice first, then the rest by id, whatever order they were read in", () => {
    for (const read of [
      [holder, unstamped, holdsAnother],
      [unstamped, holdsAnother, holder],
      [holdsAnother, holder, unstamped],
    ]) {
      expect(ids(read)).toEqual(["pay-9", "pay-1", "pay-2"]);
    }
  });

  it("MUTATION: is by id when no payment holds the invoice, another invoice's holder included", () => {
    const later = { ...holdsAnother, id: "pay-3" };
    expect(ids([later, unstamped])).toEqual(["pay-2", "pay-3"]);
    expect(ids([unstamped, later])).toEqual(["pay-2", "pay-3"]);
  });

  it("leaves the payments it was given as they were", () => {
    const read = [unstamped, holder];
    inInvoiceSettleOrder(read, "inv-2");
    expect(read).toEqual([unstamped, holder]);
  });
});

describe("bankTransferPaymentIdsOfInvoices (#5289 C)", () => {
  it("MUTATION (link-only): names a bank transfer found only by its active invoice link, as the settle finds it", async () => {
    const { db } = store([{ id: "pay-1", source: "INTERNET_BANKING", xeroInvoiceId: null }], [invoiceLink("pay-1", "inv-1")]);
    await expect(bankTransferPaymentIdsOfInvoices(["inv-1"], db)).resolves.toEqual(new Map([["inv-1", "pay-1"]]));
  });

  it("names one found by its own invoice id, and none by an inactive link", async () => {
    const { db } = store(
      [{ id: "pay-1", source: "INTERNET_BANKING", xeroInvoiceId: "inv-1" }, { id: "pay-2", source: "INTERNET_BANKING", xeroInvoiceId: null }],
      [invoiceLink("pay-2", "inv-2", false)],
    );
    await expect(bankTransferPaymentIdsOfInvoices(["inv-1", "inv-2"], db)).resolves.toEqual(new Map([["inv-1", "pay-1"]]));
  });

  it("MUTATION (exactly one): names none when two bank transfers match, by id and by link", async () => {
    const { db } = store(
      [{ id: "pay-1", source: "INTERNET_BANKING", xeroInvoiceId: "inv-1" }, { id: "pay-2", source: "INTERNET_BANKING", xeroInvoiceId: null }],
      [invoiceLink("pay-2", "inv-1")],
    );
    await expect(bankTransferPaymentIdsOfInvoices(["inv-1"], db)).resolves.toEqual(new Map());
  });

  it("counts only bank transfers, as the settle does: a card payment on the invoice neither matches nor blocks", async () => {
    const { db } = store(
      [{ id: "pay-1", source: "INTERNET_BANKING", xeroInvoiceId: "inv-1" }, { id: "pay-card", source: "STRIPE", xeroInvoiceId: "inv-1" }],
      [],
    );
    await expect(bankTransferPaymentIdsOfInvoices(["inv-1"], db)).resolves.toEqual(new Map([["inv-1", "pay-1"]]));
  });

  it("asks nothing for no invoice", async () => {
    const { db, linkFindMany } = store([], []);
    await expect(bankTransferPaymentIdsOfInvoices([], db)).resolves.toEqual(new Map());
    expect(linkFindMany).not.toHaveBeenCalled();
  });
});

describe("decisionInvoiceIdsOf (#5289 C)", () => {
  it("MUTATION (one invoice per payment): its own invoice id, never an older invoice it is still linked to", async () => {
    const { db } = store([], [invoiceLink("pay-1", "inv-old")]);
    await expect(decisionInvoiceIdsOf([{ id: "pay-1", source: "INTERNET_BANKING" as never, xeroInvoiceId: "inv-1" }], db)).resolves.toEqual(new Map([["pay-1", "inv-1"]]));
  });

  it("MUTATION (link-only): with none stamped, the invoice its only active link names; none when two do", async () => {
    const { db } = store(
      [{ id: "pay-1", source: "INTERNET_BANKING", xeroInvoiceId: null }, { id: "pay-2", source: "INTERNET_BANKING", xeroInvoiceId: null }],
      [invoiceLink("pay-1", "inv-1"), invoiceLink("pay-2", "inv-2"), invoiceLink("pay-2", "inv-3")],
    );
    await expect(
      decisionInvoiceIdsOf(
        [
          { id: "pay-1", source: "INTERNET_BANKING" as never, xeroInvoiceId: null },
          { id: "pay-2", source: "INTERNET_BANKING" as never, xeroInvoiceId: null },
        ],
        db,
      ),
    ).resolves.toEqual(new Map([["pay-1", "inv-1"]]));
  });

  it("MUTATION (the invoice's one payment): an unstamped payment linked to an invoice another payment owns, or shares, takes no invoice", async () => {
    // pay-1 owns inv-1 by its own id and pay-2 is linked to it; pay-4 and pay-5 are both linked to inv-2;
    // card payment card-1 is stamped with inv-3, which pay-6 is linked to.
    const { db } = store(
      [
        { id: "pay-1", source: "INTERNET_BANKING", xeroInvoiceId: "inv-1" },
        { id: "pay-2", source: "INTERNET_BANKING", xeroInvoiceId: null },
        { id: "pay-4", source: "INTERNET_BANKING", xeroInvoiceId: null },
        { id: "pay-5", source: "INTERNET_BANKING", xeroInvoiceId: null },
        { id: "pay-6", source: "INTERNET_BANKING", xeroInvoiceId: null },
        { id: "card-1", source: "STRIPE", xeroInvoiceId: "inv-3" },
      ],
      [invoiceLink("pay-2", "inv-1"), invoiceLink("pay-4", "inv-2"), invoiceLink("pay-5", "inv-2"), invoiceLink("pay-6", "inv-3")],
    );
    await expect(
      decisionInvoiceIdsOf(
        (["pay-1", "pay-2", "pay-4", "pay-5", "pay-6"] as const).map((id) => ({ id, source: "INTERNET_BANKING" as never, xeroInvoiceId: id === "pay-1" ? "inv-1" : null })),
        db,
      ),
    ).resolves.toEqual(new Map([["pay-1", "inv-1"]]));
  });

  it("MUTATION (#4444): a card payment counts its own invoice; with none stamped, no linked one (the settle's rule is bank-transfer only)", async () => {
    const { db } = store([], [invoiceLink("pay-2", "inv-2")]);
    await expect(
      decisionInvoiceIdsOf(
        [
          { id: "pay-1", source: "STRIPE" as never, xeroInvoiceId: "inv-1" },
          { id: "pay-2", source: "STRIPE" as never, xeroInvoiceId: null },
        ],
        db,
      ),
    ).resolves.toEqual(new Map([["pay-1", "inv-1"]]));
  });
});

describe("bankTransferPaymentsOfNoteAllocations (#5289 A)", () => {
  it("MUTATION (active only): the note's still-active allocation links, in one order, each with the payment its invoice names", async () => {
    const allocation = (id: string, invoiceId: string, active = true): Link => ({
      localModel: "BookingModification", localId: "mod-1", xeroObjectType: "ALLOCATION", xeroObjectId: id, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", active,
      metadata: { creditNoteId: "cn-1", invoiceId, amountCents: 1_000 },
    });
    const { db, linkFindMany } = store(
      [{ id: "pay-1", source: "INTERNET_BANKING", xeroInvoiceId: "inv-1" }],
      [allocation("a-1", "inv-1"), allocation("a-2", "inv-none"), allocation("a-3", "inv-1", false)],
    );
    const found = await bankTransferPaymentsOfNoteAllocations("cn-1", db);
    expect(found.map((entry) => [entry.link.xeroObjectId, entry.invoiceId, entry.paymentId])).toEqual([
      ["a-1", "inv-1", "pay-1"],
      ["a-2", "inv-none", null],
    ]);
    expect(linkFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          xeroObjectType: "ALLOCATION",
          active: true,
          role: { in: ["MODIFICATION_CREDIT_NOTE_ALLOCATION", "CREDIT_NOTE_ALLOCATION"] },
          metadata: { path: ["creditNoteId"], equals: "cn-1" },
        },
        orderBy: [{ xeroObjectId: "asc" }, { localModel: "asc" }, { localId: "asc" }, { role: "asc" }],
      }),
    );
  });
});

describe("paymentsOfInvoices (#5466, `INV-SSOT`: which payment an invoice names)", () => {
  // Card A stamped with inv-a; bank B stamped with inv-b and still linked to its older inv-b-old; bank C unstamped,
  // linked only to inv-c; bank D and E both linked to inv-de (the settle matches neither); card F stamped with inv-f
  // and still linked to its older inv-f-old.
  const payments: Payment[] = [
    { id: "pay-a", source: "STRIPE", xeroInvoiceId: "inv-a" },
    { id: "pay-b", source: "INTERNET_BANKING", xeroInvoiceId: "inv-b" },
    { id: "pay-c", source: "INTERNET_BANKING", xeroInvoiceId: null },
    { id: "pay-d", source: "INTERNET_BANKING", xeroInvoiceId: null },
    { id: "pay-e", source: "INTERNET_BANKING", xeroInvoiceId: null },
    { id: "pay-f", source: "STRIPE", xeroInvoiceId: "inv-f" },
  ];
  const links = [
    invoiceLink("pay-b", "inv-b-old"), invoiceLink("pay-c", "inv-c"), invoiceLink("pay-d", "inv-de"), invoiceLink("pay-e", "inv-de"), invoiceLink("pay-f", "inv-f-old"),
  ];
  const invoices = ["inv-c", "inv-b-old", "inv-a", "inv-b", "inv-de", "inv-none", "inv-a", "inv-f-old"];

  it("MUTATION: names a stamped payment by its invoice, else the settle's one bank transfer, else the one payment linked to it, an older invoice included, in invoice order", async () => {
    const { db } = store(payments, links);
    // inv-f-old: card F's older invoice, named by its link (review N1, a card B). inv-de: two links, so nobody.
    expect([...(await paymentsOfInvoices(invoices, db, { decisionInvoiceOnly: false }))]).toEqual([
      ["inv-a", "pay-a"], ["inv-b", "pay-b"], ["inv-b-old", "pay-b"], ["inv-c", "pay-c"], ["inv-f-old", "pay-f"],
    ]);
  });

  it("MUTATION (decisionInvoiceOnly): keeps a transfer only by the invoice its refunded total reads, never an older one", async () => {
    const { db } = store(payments, links);
    expect([...(await paymentsOfInvoices(invoices, db, { decisionInvoiceOnly: true }))]).toEqual([
      ["inv-a", "pay-a"], ["inv-b", "pay-b"], ["inv-c", "pay-c"],
    ]);
  });

  it("reads nothing for no invoice", async () => {
    const { db, linkFindMany } = store(payments, links);
    expect((await paymentsOfInvoices([], db, { decisionInvoiceOnly: true })).size).toBe(0);
    expect(linkFindMany).not.toHaveBeenCalled();
  });
});

describe("the note sync and the shared rule name the same payment for an invoice (#5688, `INV-SSOT`)", () => {
  const bank = (id: string, xeroInvoiceId: string | null = null): Payment => ({ id, source: "INTERNET_BANKING", xeroInvoiceId });
  const card = (id: string, xeroInvoiceId: string | null = null): Payment => ({ id, source: "STRIPE", xeroInvoiceId });
  const reversalLink = (paymentId: string, invoiceId: string): Link => ({ ...invoiceLink(paymentId, invoiceId), role: "CARD_REFUND_REVERSAL_INVOICE" });
  const otherRoleLink = (paymentId: string, invoiceId: string): Link => ({ ...invoiceLink(paymentId, invoiceId), role: "SUPPLEMENTARY_INVOICE" });

  type Case = { name: string; payments: Payment[]; links: Link[]; invoices: string[]; named: Array<[invoiceId: string, paymentId: string]> };
  const cases: Case[] = [
    { name: "a stamped bank transfer, by its own invoice", payments: [bank("pay-1", "inv-1")], links: [], invoices: ["inv-1"], named: [["inv-1", "pay-1"]] },
    { name: "a stamped card payment, by its own invoice", payments: [card("pay-1", "inv-1")], links: [], invoices: ["inv-1"], named: [["inv-1", "pay-1"]] },
    { name: "the stamped payment before one only linked to the invoice", payments: [card("pay-1", "inv-1"), bank("pay-2")], links: [invoiceLink("pay-2", "inv-1")], invoices: ["inv-1"], named: [["inv-1", "pay-1"]] },
    { name: "the one unstamped bank transfer its link names", payments: [bank("pay-1")], links: [invoiceLink("pay-1", "inv-1")], invoices: ["inv-1"], named: [["inv-1", "pay-1"]] },
    { name: "nobody, when two bank transfers are linked to the invoice", payments: [bank("pay-1"), bank("pay-2")], links: [invoiceLink("pay-1", "inv-1"), invoiceLink("pay-2", "inv-1")], invoices: ["inv-1"], named: [] },
    { name: "nobody, when the bank transfer is linked to two invoices", payments: [bank("pay-1")], links: [invoiceLink("pay-1", "inv-1"), invoiceLink("pay-1", "inv-2")], invoices: ["inv-1", "inv-2"], named: [] },
    { name: "a bank transfer by its own invoice, never an older one", payments: [bank("pay-1", "inv-1")], links: [invoiceLink("pay-1", "inv-old")], invoices: ["inv-old", "inv-1"], named: [["inv-1", "pay-1"]] },
    { name: "a card payment by its own invoice, never an older one", payments: [card("pay-1", "inv-1")], links: [invoiceLink("pay-1", "inv-old")], invoices: ["inv-old", "inv-1"], named: [["inv-1", "pay-1"]] },
    // #5688: the note sync's own rule answered the next two differently, and the card half of "a link in another role".
    { name: "nobody, for an unstamped card payment only linked to the invoice", payments: [card("pay-1")], links: [invoiceLink("pay-1", "inv-1")], invoices: ["inv-1"], named: [] },
    { name: "the linked bank transfer, when an unstamped card payment is linked to the invoice too", payments: [bank("pay-1"), card("pay-2")], links: [invoiceLink("pay-1", "inv-1"), invoiceLink("pay-2", "inv-1")], invoices: ["inv-1"], named: [["inv-1", "pay-1"]] },
    { name: "nobody, by a link switched off", payments: [bank("pay-1")], links: [invoiceLink("pay-1", "inv-1", false)], invoices: ["inv-1"], named: [] },
    { name: "nobody, by a link in another role", payments: [bank("pay-1"), card("pay-2")], links: [otherRoleLink("pay-1", "inv-1"), otherRoleLink("pay-2", "inv-2")], invoices: ["inv-1", "inv-2"], named: [] },
    { name: "nobody, by a link that is not a payment's, or not to an invoice", payments: [bank("pay-1"), bank("pay-2")], links: [{ ...invoiceLink("pay-1", "inv-1"), localModel: "Booking" }, { ...invoiceLink("pay-2", "inv-2"), xeroObjectType: "CREDIT_NOTE" }], invoices: ["inv-1", "inv-2"], named: [] },
    { name: "nobody, when a second bank transfer, stamped with another invoice, is still linked to this one", payments: [bank("pay-1"), bank("pay-2", "inv-2")], links: [invoiceLink("pay-1", "inv-1"), invoiceLink("pay-2", "inv-1")], invoices: ["inv-1"], named: [] },
    { name: "nobody, by a failed card refund's reversal invoice", payments: [bank("pay-1"), card("pay-2")], links: [reversalLink("pay-1", "inv-1"), reversalLink("pay-2", "inv-2")], invoices: ["inv-1", "inv-2"], named: [] },
    { name: "one payment for an invoice asked for twice, beside another's", payments: [card("pay-1", "inv-1"), bank("pay-2")], links: [invoiceLink("pay-2", "inv-2"), invoiceLink("pay-2", "inv-2")], invoices: ["inv-2", "inv-1", "inv-2"], named: [["inv-1", "pay-1"], ["inv-2", "pay-2"]] },
    { name: "nobody, for an invoice nothing knows", payments: [bank("pay-1", "inv-1")], links: [], invoices: ["inv-none"], named: [] },
  ];

  it.each(cases)("MUTATION: names $name", async ({ payments, links, invoices, named }) => {
    const { db } = store(payments, links);
    const noRows = { findMany: async () => [] };
    // No outbound operation and no hand-back: an ordinary cash edit note, so every cent its allocations name counts.
    shared.prisma = { ...(db as object), xeroSyncOperation: noRows, manualRefundTask: noRows };

    expect([...(await paymentsOfInvoices(invoices, db, { decisionInvoiceOnly: true }))]).toEqual(named);

    // A different amount on each allocation (1, 2, 4... dollars), so a total says which invoices it came from.
    const allocationTargets = invoices.map((invoiceId, index) => ({ invoiceId, amountCents: 100 * 2 ** index }));
    const expected = new Map<string, number>();
    for (const { invoiceId, amountCents } of allocationTargets) {
      const paymentId = new Map(named).get(invoiceId);
      if (paymentId) expected.set(paymentId, (expected.get(paymentId) ?? 0) + amountCents);
    }
    await expect(resolveModificationRefundAmountsByPaymentId({ creditNoteId: "cn-1", isModificationNote: true, allocationTargets })).resolves.toEqual(expected);
  });
});
