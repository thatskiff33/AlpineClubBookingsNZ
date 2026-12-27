/**
 * Unit proof of #5233's retirement service (`retireRefundNoteXeroCannotFind`): an officer retires a refund-note link
 * whose note the connected Xero organisation does not hold, and it is recorded as a DELETED reading so the recount is a
 * void's (`INV-PAY-172`).
 *
 * The real-database suite (`xero-refund-note-not-found.realdb.test.ts`) proves the writes against PostgreSQL; this file
 * proves the service's decisions with the database, Xero, the link writer and the recount faked at their module
 * boundary: when it refuses (and that it then writes nothing), what each link is written as, which payments the recount
 * is handed, and what the audit facts say. The reading's link rule (`creditNoteReadingLinks`) and the retirement
 * marker's reader run for real.
 */
import { adminMenuPath } from "@/lib/admin-menu-path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreditNote } from "xero-node";

type PaymentRow = { id: string; bookingId: string; refundedAmountCents: number; xeroRefundCreditNoteId: string | null };
type LinkRow = {
  localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; xeroObjectNumber: string | null;
  role: string; active: boolean; metadata: Record<string, unknown>;
};
type LinkWrite = { localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; role: string; active?: boolean; mergeMetadata?: boolean; metadata?: Record<string, unknown> };
type Where = { id?: string | { in: string[] }; bookingId?: string; xeroRefundCreditNoteId?: string; OR?: Where[] };

const h = vi.hoisted(() => ({
  db: { payments: new Map<string, PaymentRow>(), links: [] as LinkRow[], coverage: new Map<string, number>(), unreadable: new Set<string>() },
  /** Every `writeCreditNoteLinks` call's links, as passed. */
  writes: [] as LinkWrite[][],
  /** Every guarded closing update (`markRecounted`, #5678), one for each link: the retirement it may flag, and the link where it did. */
  closings: [] as { retiredAt: string | null; flagged: string | null }[],
  /** Run once after the first link write: a concurrent writer acting between the two link passes. */
  afterFirstWrite: null as null | (() => void),
  connection: vi.fn(), organisation: vi.fn(), requireConnection: vi.fn(), readNote: vi.fn(), readerDeps: [] as unknown[],
  allocations: vi.fn(), cancelledMirrors: vi.fn(), recovered: vi.fn(), priorSnapshots: vi.fn(), recount: vi.fn(),
}));

const linkKey = (link: { localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; role: string }) =>
  `${link.localModel}:${link.localId}:${link.xeroObjectType}:${link.xeroObjectId}:${link.role}`;

/** The handful of payment filters the service and the reading's link rule use. */
function matches(row: PaymentRow, where: Where): boolean {
  if (where.OR) return where.OR.some((clause) => matches(row, clause));
  if (typeof where.id === "string" && row.id !== where.id) return false;
  if (typeof where.id === "object" && !where.id.in.includes(row.id)) return false;
  if (where.bookingId !== undefined && row.bookingId !== where.bookingId) return false;
  if (where.xeroRefundCreditNoteId !== undefined && row.xeroRefundCreditNoteId !== where.xeroRefundCreditNoteId) return false;
  return true;
}

vi.mock("@/lib/prisma", () => ({ prisma: {
  // `markRecounted`'s guarded statement (#5678): the row is flagged only while its marker still owes its recount, and is
  // the retirement being finished. Values in the statement's own order; a fake row's id is its key.
  $executeRaw: async (_sql: TemplateStringsArray, markerKey: string, linkId: string, _k1: string, _k2: string, retiredAt: string | null) => {
    const row = h.db.links.find((link) => linkKey(link) === linkId);
    const marker = row?.metadata[markerKey] as { recounted?: boolean; retiredAt?: string | null } | undefined;
    const flags = marker !== undefined && marker.recounted === false && (marker.retiredAt ?? null) === retiredAt;
    if (row && flags) row.metadata = { ...row.metadata, [markerKey]: { ...marker, recounted: true } };
    h.closings.push({ retiredAt, flagged: row && flags ? `${row.localId}:${row.role}` : null });
    return flags ? 1 : 0;
  },
  payment: {
    findFirst: async ({ where }: { where: Where }) => [...h.db.payments.values()].find((row) => matches(row, where)) ?? null,
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const row = h.db.payments.get(where.id);
      if (!row) throw new Error(`no payment ${where.id}`);
      return { ...row };
    },
    findMany: async ({ where }: { where: Where }) => [...h.db.payments.values()].filter((row) => matches(row, where)).map((row) => ({ ...row })),
  },
  xeroObjectLink: {
    findFirst: async ({ where }: { where: LinkWrite }) => {
      const row = h.db.links.find((link) => linkKey(link) === linkKey(where));
      return row ? structuredClone(row) : null;
    },
    // `storedNoteLinks`: every row of the note bar the account-credit role.
    findMany: async ({ where }: { where: { xeroObjectId: string; role: { not: string } } }) =>
      h.db.links.filter((link) => link.xeroObjectId === where.xeroObjectId && link.role !== where.role.not).map((link) => ({ id: linkKey(link), ...structuredClone(link) })),
  },
} }));
vi.mock("@/lib/xero-connection", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-connection")), readXeroConnection: h.connection,
}));
vi.mock("@/lib/xero-organisation", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-organisation")), getXeroConnectedOrganisation: h.organisation,
}));
vi.mock("@/lib/xero-sync-now", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync-now")), requireConnection: h.requireConnection,
}));
vi.mock("@/lib/xero-revived-refund-note-reader", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-revived-refund-note-reader")),
  createXeroCreditNoteReader: (deps: unknown) => {
    h.readerDeps.push(deps);
    return h.readNote;
  },
}));
vi.mock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", () => ({ bankTransferPaymentsOfNoteAllocations: h.allocations }));
vi.mock("@/lib/xero-inbound/object-links", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/object-links")),
  findActiveXeroObjectLinks: async (_type: string, xeroObjectId: string) => h.db.links
    .filter((link) => link.active && link.xeroObjectId === xeroObjectId)
    .map(({ localModel, localId, xeroObjectType, role }) => ({ localModel, localId, xeroObjectType, role })),
  recoverBookingScopedLinksFromOutboundOperations: h.recovered,
  findPaymentIdsWithCancelledRefundNoteMirror: h.cancelledMirrors,
}));
vi.mock("@/lib/xero-inbound/modification-note-status-write", () => ({
  // The funnel, faked as an upsert: metadata merged where asked, a cancelled reading turning the row off.
  // The retirement's guard (#5678) runs for real, before each link, on the fake database.
  writeCreditNoteLinks: async (_creditNoteId: string, links: LinkWrite[], _alerts: unknown, _unproven: unknown, guard?: { check(tx: unknown, link: LinkWrite): Promise<void> }) => {
    const { prisma } = await import("@/lib/prisma");
    h.writes.push(structuredClone(links));
    for (const link of links) {
      await guard?.check(prisma, link);
      const stored = h.db.links.find((row) => linkKey(row) === linkKey(link));
      const metadata = link.mergeMetadata && stored ? { ...stored.metadata, ...link.metadata } : { ...link.metadata };
      const active = link.active ?? (metadata.status === "DELETED" || metadata.status === "VOIDED" ? false : stored?.active ?? true);
      if (stored) Object.assign(stored, { metadata, active });
      else h.db.links.push({ ...link, xeroObjectNumber: (link as { xeroObjectNumber?: string | null }).xeroObjectNumber ?? null, metadata, active });
    }
    const hook = h.afterFirstWrite;
    h.afterFirstWrite = null;
    hook?.();
  },
}));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", () => ({ readStoredCreditNoteSnapshots: h.priorSnapshots }));
vi.mock("@/lib/xero-inbound/credit-note-reading-recount", () => ({ recountAfterCreditNoteReading: h.recount }));
vi.mock("@/lib/xero-resolved-in-xero-fences", () => ({
  readResolvedRefundCreditNoteCoverage: async (paymentId: string) => ({
    coveredCents: 0, correlationKeys: [], operationIds: [], unreadableOperationIds: h.db.unreadable.has(paymentId) ? ["operation-unreadable"] : [], countedRows: [],
  }),
  sumRefundCreditNoteCoverageCents: async (paymentId: string) => h.db.coverage.get(paymentId) ?? 0,
}));

import { missingRefundNoteOrganisation, RefundNoteRetirementError, retireRefundNoteXeroCannotFind } from "@/lib/xero-refund-note-not-found";
import { XeroSyncNowError } from "@/lib/xero-sync-now";
import { XERO_CONNECTION_CHANGED_MESSAGE, XeroCreditNoteReaderTenantChangedError } from "@/lib/xero-revived-refund-note-reader";
import { RevivedReportStop } from "@/lib/xero-revived-refund-note-report";
import { creditNoteReadingLinks } from "@/lib/xero-inbound/credit-note-reading-links";
import { keepRetiredModificationNote, readRetiredNotFoundInXero } from "@/lib/xero-missing-refund-note";

const NOTE = "note-missing";
const NUMBER = "CN-0042";
const BOOKING = "booking-1";
const PAYMENT = "payment-1";
const OFFICER = "officer-1";
const ORGANISATION = "Test Alpine Club";
const TENANT = "tenant-a";
/** The frozen test clock: when a first retirement says it was made (#5678). */
const RETIRED_AT = "2026-07-01T00:00:00.000Z";
/** The note as last read live, before Xero lost it: $200.00 counted on the payment. */
const LIVE_METADATA = { status: "AUTHORISED", total: 200, appliedAmount: 200, remainingCredit: 0, providerUpdatedAt: "2026-06-20T00:00:00.000Z" };
/** The live reader's answer for a note Xero holds. */
const HELD_IN_XERO = { status: "AUTHORISED", number: NUMBER, updatedAt: new Date("2026-06-30T00:00:00.000Z") };
const input = { bookingId: BOOKING, paymentId: PAYMENT, creditNoteId: NOTE, role: "REFUND_CREDIT_NOTE" as const, confirmedTenantId: TENANT, actorId: OFFICER };

function payment(row: Partial<PaymentRow> & { id: string }, coverageCents = 0) {
  h.db.payments.set(row.id, { bookingId: BOOKING, refundedAmountCents: 0, xeroRefundCreditNoteId: null, ...row });
  h.db.coverage.set(row.id, coverageCents);
}
function link(row: Partial<LinkRow> & { localId: string }) {
  h.db.links.push({
    localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE, xeroObjectNumber: NUMBER, role: "REFUND_CREDIT_NOTE", active: true,
    metadata: { ...LIVE_METADATA }, ...row,
  });
}
const stored = (localId: string, role = "REFUND_CREDIT_NOTE") => h.db.links.find((row) => row.localId === localId && row.role === role && row.xeroObjectId === NOTE);
const marker = (row: LinkRow | LinkWrite | undefined) => readRetiredNotFoundInXero(row?.metadata);

/** The recount as `repairRefundedPaymentBusinessState` would leave it: each payment's figures set as given. */
function recountSets(after: Record<string, { refundedAmountCents: number; coverageCents?: number }>, extra: { recounted?: string[]; unsettled?: string[] } = {}) {
  h.recount.mockImplementation(async (args: { linkedPaymentIds: readonly string[] }) => {
    for (const [id, figures] of Object.entries(after)) {
      const row = h.db.payments.get(id);
      if (row) row.refundedAmountCents = figures.refundedAmountCents;
      if (figures.coverageCents !== undefined) h.db.coverage.set(id, figures.coverageCents);
    }
    return {
      refundedPaymentRepair: { matchedPayments: 1, updatedPayments: 1, ...(extra.unsettled ? { unsettledPaymentIds: extra.unsettled } : {}) },
      voidedMirrorPaymentIds: [],
      recountedPaymentIds: [...args.linkedPaymentIds, ...(extra.recounted ?? [])],
    };
  });
}

/** Runs the retirement expecting a refusal; returns the wrapped error's original and the audit facts it carries. */
async function refusal(overrides: Partial<typeof input> = {}) {
  const error = await retireRefundNoteXeroCannotFind({ ...input, ...overrides }).then(
    () => { throw new Error("expected the retirement to be refused"); },
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(RefundNoteRetirementError);
  const { original, audit } = error as RefundNoteRetirementError;
  return { original, audit, sync: original instanceof XeroSyncNowError ? { message: original.message, status: original.status } : null };
}

function expectNothingWritten() {
  expect(h.writes).toEqual([]);
  expect(h.closings).toEqual([]);
  expect(h.recount).not.toHaveBeenCalled();
  expect(stored(PAYMENT)?.metadata).toEqual(LIVE_METADATA);
  expect(stored(PAYMENT)?.active).toBe(true);
}

beforeEach(() => {
  h.db.payments.clear(); h.db.links.length = 0; h.db.coverage.clear(); h.db.unreadable.clear();
  h.writes.length = 0; h.closings.length = 0; h.readerDeps.length = 0; h.afterFirstWrite = null;
  vi.clearAllMocks();
  h.requireConnection.mockResolvedValue(undefined);
  h.connection.mockResolvedValue({ tenantId: TENANT });
  h.organisation.mockResolvedValue({ name: ORGANISATION, financialYearEndMonth: null, shortCode: null, baseCurrency: "NZD", readFailure: null });
  h.readNote.mockResolvedValue(null);
  h.allocations.mockResolvedValue([]);
  h.cancelledMirrors.mockResolvedValue([]);
  h.recovered.mockResolvedValue([]);
  // The note's snapshots as stored before the reading writes anything.
  h.priorSnapshots.mockImplementation(async () => h.db.links.filter((row) => row.xeroObjectId === NOTE).map((row) => structuredClone(row.metadata)));
  // The payment: $300.00 refunded, $100.00 by a sibling note Xero holds and $200.00 by the note Xero cannot find.
  payment({ id: PAYMENT, refundedAmountCents: 30_000, xeroRefundCreditNoteId: NOTE }, 30_000);
  link({ localId: PAYMENT });
  recountSets({ [PAYMENT]: { refundedAmountCents: 10_000, coverageCents: 10_000 } });
});

describe("retireRefundNoteXeroCannotFind: a definite not found (#5233)", () => {
  it("writes the link as a DELETED reading carrying the officer's retirement, recounts, and reports each changed payment", async () => {
    // Another booking's bank-transfer payment the note is allocated to ($50.00 refunded through it), one whose mirror of
    // the note a void already turned off (its figures do not move), and one only the recount reaches.
    payment({ id: "payment-allocated", bookingId: "booking-2", refundedAmountCents: 5_000 }, 5_000);
    payment({ id: "payment-mirror", bookingId: "booking-3", refundedAmountCents: 7_000 }, 7_000);
    payment({ id: "payment-recount-only", bookingId: "booking-4", refundedAmountCents: 1_000 }, 1_000);
    h.allocations.mockResolvedValue([{ invoiceId: "invoice-2", paymentId: "payment-allocated" }, { invoiceId: "invoice-9", paymentId: null }]);
    h.cancelledMirrors.mockResolvedValue(["payment-mirror"]);
    recountSets(
      { [PAYMENT]: { refundedAmountCents: 10_000, coverageCents: 10_000 }, "payment-allocated": { refundedAmountCents: 0, coverageCents: 0 } },
      { recounted: ["payment-allocated", "payment-recount-only"] },
    );

    const result = await retireRefundNoteXeroCannotFind(input);

    expect(result).toEqual({
      number: NUMBER, countedCents: 20_000, organisationName: ORGANISATION, tenantId: TENANT, firstRetiredTenantId: null,
      before: { refundedAmountCents: 30_000, coverageCents: 30_000 },
      after: { refundedAmountCents: 10_000, coverageCents: 10_000 },
      // Ordered by payment id; the mirror's unchanged figures are left out; a payment no reading named beforehand has no before.
      otherPayments: [
        { paymentId: "payment-allocated", before: { refundedAmountCents: 5_000, coverageCents: 5_000 }, after: { refundedAmountCents: 0, coverageCents: 0 } },
        { paymentId: "payment-recount-only", before: null, after: { refundedAmountCents: 1_000, coverageCents: 1_000 } },
      ],
      message: "Refund-note link retired. The refunded total and note coverage have been recounted.",
    });
    // One live read of the note, pinned to the confirmed tenant and metered under the retirement's own name.
    expect(h.readNote).toHaveBeenCalledWith(NOTE);
    expect(h.readerDeps).toEqual([{ expectedTenantId: TENANT, workflow: "xeroRefundNoteRetireNotFound" }]);

    // First pass: the payment's own link, inactive, DELETED with its stored figures kept, and the officer's record on it.
    const [first] = h.writes;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ localModel: "Payment", localId: PAYMENT, xeroObjectId: NOTE, role: "REFUND_CREDIT_NOTE", active: false, mergeMetadata: true });
    expect(first[0].metadata).toEqual({
      status: "DELETED", total: 200, appliedAmount: 200, remainingCredit: 0, providerUpdatedAt: null,
      retiredNotFoundInXero: { tenantId: TENANT, organisationName: ORGANISATION, actorId: OFFICER, recounted: false, retiredAt: RETIRED_AT },
    });
    // The recount is a void's: DELETED, no allocations listed, the payments the note's refund links and pointer name.
    expect(h.recount).toHaveBeenCalledTimes(1);
    const recount = h.recount.mock.calls[0][0];
    expect(recount).toMatchObject({
      creditNoteId: NOTE, creditNote: { status: CreditNote.StatusEnum.DELETED, creditNoteNumber: NUMBER },
      readingMetadata: { status: "DELETED", total: 200 }, isModificationNote: false, allocationTargets: [], allocationLinks: [], linkedPaymentIds: [PAYMENT],
    });
    // The snapshots read before any write, so the removal judges against the note as it stood.
    expect(recount.priorSnapshots).toEqual([LIVE_METADATA]);
    // Closing update: a guarded statement for the link, naming this retirement, flagging it recounted so no sync offers to
    // finish it. It is not a link write, so a retirement undone meanwhile is not written back (#5678).
    expect(h.writes).toHaveLength(1);
    expect(h.closings).toEqual([{ retiredAt: RETIRED_AT, flagged: `${PAYMENT}:REFUND_CREDIT_NOTE` }]);
    expect(stored(PAYMENT)).toMatchObject({ active: false, metadata: { status: "DELETED", total: 200 } });
    expect(marker(stored(PAYMENT))).toEqual({ tenantId: TENANT, organisationName: ORGANISATION, actorId: OFFICER, recounted: true, retiredAt: RETIRED_AT });
  });

  it("records a REFUND_REQUEST_CREDIT_NOTE link under its own role, with no pointer recount for a payment that does not point at it", async () => {
    h.db.payments.get(PAYMENT)!.xeroRefundCreditNoteId = null;
    h.db.links[0].role = "REFUND_REQUEST_CREDIT_NOTE";
    const result = await retireRefundNoteXeroCannotFind({ ...input, role: "REFUND_REQUEST_CREDIT_NOTE" });
    expect(result.after).toEqual({ refundedAmountCents: 10_000, coverageCents: 10_000 });
    expect(h.writes[0][0]).toMatchObject({ localId: PAYMENT, role: "REFUND_REQUEST_CREDIT_NOTE", active: false });
    // Neither a REFUND_CREDIT_NOTE link nor a pointer names the payment, so the void's rule recounts no payment directly.
    expect(h.recount.mock.calls[0][0].linkedPaymentIds).toEqual([]);
    expect(marker(stored(PAYMENT, "REFUND_REQUEST_CREDIT_NOTE"))?.recounted).toBe(true);
  });

  it("retires a link Xero never numbered, naming no number in the audit or the recount", async () => {
    h.db.links[0].xeroObjectNumber = null;
    const result = await retireRefundNoteXeroCannotFind(input);
    expect(result).toMatchObject({ number: null, countedCents: 20_000 });
    expect(h.recount.mock.calls[0][0].creditNote).toEqual({ status: CreditNote.StatusEnum.DELETED, creditNoteNumber: undefined });
  });

  it("writes every other link of the note as the void writes it, leaving the account-credit row alone and telling the recount it is a modification note", async () => {
    payment({ id: "payment-other", bookingId: "booking-2", refundedAmountCents: 4_000 }, 4_000);
    link({ localId: "payment-other", role: "MODIFICATION_CREDIT_NOTE", metadata: { status: "AUTHORISED", total: 40, appliedAmount: 40, remainingCredit: 0 } });
    link({ localId: "payment-credit", role: "ACCOUNT_CREDIT_NOTE" });
    // A payment that points at the note with no link of its own gets one from the reading's rule.
    payment({ id: "payment-pointer", bookingId: "booking-3", refundedAmountCents: 0, xeroRefundCreditNoteId: NOTE });

    await retireRefundNoteXeroCannotFind(input);

    const first = h.writes[0];
    expect(first.map((row) => `${row.localId}:${row.role}`)).toEqual([`${PAYMENT}:REFUND_CREDIT_NOTE`, "payment-other:MODIFICATION_CREDIT_NOTE", "payment-pointer:REFUND_CREDIT_NOTE"]);
    // Each keeps its own stored figures; the pointer's row, never stored, takes the operator's link's.
    expect(first[1].metadata).toMatchObject({ status: "DELETED", total: 40 });
    expect(first[2].metadata).toMatchObject({ status: "DELETED", total: 200 });
    for (const row of first) expect(marker(row)).toEqual({ tenantId: TENANT, organisationName: ORGANISATION, actorId: OFFICER, recounted: false, retiredAt: RETIRED_AT });
    expect(stored("payment-credit", "ACCOUNT_CREDIT_NOTE")).toMatchObject({ active: true, metadata: LIVE_METADATA });
    expect(h.recount.mock.calls[0][0]).toMatchObject({ isModificationNote: true, linkedPaymentIds: [PAYMENT, "payment-pointer"] });
    // The closing updates flag every row the retirement marked, one statement each, and only those.
    expect(h.closings).toEqual([`${PAYMENT}:REFUND_CREDIT_NOTE`, "payment-other:MODIFICATION_CREDIT_NOTE", "payment-pointer:REFUND_CREDIT_NOTE"].map((flagged) => ({ retiredAt: RETIRED_AT, flagged })));
    expect(h.writes).toHaveLength(1);
  });

  it("gives a payment whose pointer is set to the note between the two link passes its own marked link, and recounts it", async () => {
    payment({ id: "payment-late", bookingId: "booking-5", refundedAmountCents: 2_500 }, 2_500);
    h.afterFirstWrite = () => { h.db.payments.get("payment-late")!.xeroRefundCreditNoteId = NOTE; };

    await retireRefundNoteXeroCannotFind(input);

    expect(h.writes).toHaveLength(2);
    expect(h.writes[1]).toEqual([expect.objectContaining({ localModel: "Payment", localId: "payment-late", role: "REFUND_CREDIT_NOTE", xeroObjectNumber: NUMBER, mergeMetadata: true })]);
    expect(h.writes[1][0].metadata).toMatchObject({ status: "DELETED", total: 200 });
    expect(marker(h.writes[1][0])).toEqual({ tenantId: TENANT, organisationName: ORGANISATION, actorId: OFFICER, recounted: false, retiredAt: RETIRED_AT });
    expect(h.recount.mock.calls[0][0].linkedPaymentIds).toEqual([PAYMENT, "payment-late"]);
    expect(marker(stored("payment-late"))?.recounted).toBe(true);
  });

  it("records another payment's cover as unreadable (null) instead of refusing the officer's own retirement", async () => {
    payment({ id: "payment-allocated", bookingId: "booking-2", refundedAmountCents: 5_000 }, 5_000);
    h.db.unreadable.add("payment-allocated");
    h.allocations.mockResolvedValue([{ invoiceId: "invoice-2", paymentId: "payment-allocated" }]);
    recountSets({ [PAYMENT]: { refundedAmountCents: 10_000, coverageCents: 10_000 }, "payment-allocated": { refundedAmountCents: 0 } });
    const result = await retireRefundNoteXeroCannotFind(input);
    expect(result.otherPayments).toEqual([
      { paymentId: "payment-allocated", before: { refundedAmountCents: 5_000, coverageCents: null }, after: { refundedAmountCents: 0, coverageCents: null } },
    ]);
  });
});

describe("retireRefundNoteXeroCannotFind: refusals change nothing (#5233)", () => {
  it.each([
    ["at the confirm itself", ["tenant-b"]],
    ["while the organisation is read", [TENANT, "tenant-b"]],
    ["between the organisation read and its check", [TENANT, TENANT, "tenant-b"]],
    ["after the note was read", [TENANT, TENANT, TENANT, "tenant-b"]],
  ])("refuses when the connection changed since the dialog (%s), writing nothing", async (_when, tenants) => {
    for (const tenantId of tenants) h.connection.mockResolvedValueOnce({ tenantId });
    h.connection.mockResolvedValue({ tenantId: "tenant-b" });
    const { sync } = await refusal();
    expect(sync).toEqual({ message: XERO_CONNECTION_CHANGED_MESSAGE, status: 409 });
    expectNothingWritten();
  });

  it("refuses when the reader finds the session is for another tenant", async () => {
    h.readNote.mockRejectedValue(new XeroCreditNoteReaderTenantChangedError());
    expect((await refusal()).sync).toEqual({ message: XERO_CONNECTION_CHANGED_MESSAGE, status: 409 });
    expectNothingWritten();
  });

  it("retires nothing when Xero holds the note after all, and tells the officer to sync again", async () => {
    // MUTATION: reading the note but never refusing on it (`if ((await readNote(...)) && false)`) fails this test: the link is retired.
    h.readNote.mockResolvedValue(HELD_IN_XERO);
    const { sync, audit } = await refusal();
    expect(sync).toEqual({ message: "Xero has this note; use Sync from Xero now.", status: 409 });
    // The refusal's audit still names the organisation the officer confirmed and what the link counted.
    expect(audit).toMatchObject({ number: NUMBER, countedCents: 20_000, organisationName: ORGANISATION, tenantId: TENANT, before: null, after: null });
    expectNothingWritten();
  });

  it.each([
    ["a timeout", new Error("ETIMEDOUT")],
    ["a Xero server error", Object.assign(new Error("Internal Server Error"), { response: { statusCode: 500 } })],
  ])("never reads %s as the note being absent", async (_what, error) => {
    h.readNote.mockRejectedValue(error);
    const { original, sync } = await refusal();
    expect(original).toBe(error);
    expect(sync).toBeNull();
    expectNothingWritten();
  });

  it.each([
    ["daily-limit", { message: "The app's share of today's Xero calls is used up. Retire the link tomorrow.", status: 429 }],
    ["reconnect", { message: `Xero needs reconnecting (${adminMenuPath("xero")}) before a link can be retired.`, status: 409 }],
  ] as const)("refuses when the read stops for %s", async (reason, expected) => {
    h.readNote.mockRejectedValue(new RevivedReportStop(reason, "stopped"));
    expect((await refusal()).sync).toEqual(expected);
    expectNothingWritten();
  });

  it("refuses a payment that is not on the booking, and a link that does not exist", async () => {
    expect((await refusal({ bookingId: "booking-other" })).sync).toEqual({ message: "Payment not found on this booking.", status: 404 });
    expect((await refusal({ creditNoteId: "note-other" })).sync).toEqual({ message: "Refund-note link not found.", status: 404 });
    expectNothingWritten();
    expect(h.readNote).not.toHaveBeenCalled();
  });

  it("refuses a link that is already inactive for another reason", async () => {
    h.db.links[0].active = false;
    expect((await refusal()).sync).toEqual({ message: "This refund-note link is already inactive.", status: 409 });
    expect(h.readNote).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });

  it("refuses before any write when the payment's own refund-note cover cannot be read", async () => {
    h.db.unreadable.add(PAYMENT);
    expect((await refusal()).sync).toEqual({ message: "Refund-note coverage could not be read. Resolve the Xero operation before retrying.", status: 409 });
    expectNothingWritten();
  });

  it("refuses when Xero is not connected, or the organisation cannot be read", async () => {
    h.requireConnection.mockRejectedValueOnce(new XeroSyncNowError("Xero is not connected.", 409));
    expect((await refusal()).sync).toEqual({ message: "Xero is not connected.", status: 409 });
    h.organisation.mockResolvedValue({ name: ORGANISATION, financialYearEndMonth: null, shortCode: null, baseCurrency: "NZD", readFailure: "timeout" });
    expect((await refusal()).sync).toEqual({ message: "Could not read the Xero organisation. Try again before confirming.", status: 502 });
    expectNothingWritten();
  });

  it("keeps the retirement and asks for a retry when the recount could not settle the payment, leaving its recount owed", async () => {
    recountSets({}, { unsettled: [PAYMENT] });
    const { sync, audit } = await refusal();
    expect(sync).toEqual({ message: "The link is retired, but its refunded total could not be recounted. Retry Retire to finish.", status: 409 });
    expect(audit).toMatchObject({ before: { refundedAmountCents: 30_000, coverageCents: 30_000 }, after: null });
    // The DELETED reading committed; no closing update, so the marker still says the recount is owed.
    expect(h.writes).toHaveLength(1);
    expect(h.closings).toEqual([]);
    expect(stored(PAYMENT)?.active).toBe(false);
    expect(marker(stored(PAYMENT))).toEqual({ tenantId: TENANT, organisationName: ORGANISATION, actorId: OFFICER, recounted: false, retiredAt: RETIRED_AT });
  });
});

describe("a retirement another officer reached first (#5678, INV-PAY-189)", () => {
  /** The rest of the retirement still to write: a payment that points at the note only after the first link is written. */
  const lateLinkAfter = (meanwhile: () => void) => {
    payment({ id: "payment-late", bookingId: "booking-5", refundedAmountCents: 2_500 }, 2_500);
    h.afterFirstWrite = () => {
      h.db.payments.get("payment-late")!.xeroRefundCreditNoteId = NOTE;
      meanwhile();
    };
  };
  const own = () => h.db.links.find((row) => row.localId === PAYMENT)!;

  it("MUTATION: another officer's newer retirement of the same note finishes the work; this one stops before its late link", async () => {
    lateLinkAfter(() => { own().metadata = { ...own().metadata, retiredNotFoundInXero: { tenantId: TENANT, organisationName: ORGANISATION, actorId: "officer-2", recounted: false, retiredAt: "2026-07-01T00:00:05.000Z" } }; });
    expect((await refusal()).sync).toEqual({ status: 409, message: expect.stringContaining("has been retired by another officer as well") });
    expect(stored("payment-late")).toBeUndefined();
    expect(h.closings).toEqual([]);
  });

  it("MUTATION: a retirement undone meanwhile is not written again on a late link", async () => {
    lateLinkAfter(() => { Object.assign(own(), { active: true, metadata: { ...LIVE_METADATA, retirementUndone: { retiredAt: RETIRED_AT, undoneAt: "2026-07-01T00:00:05.000Z", recountOwed: true } } }); });
    expect((await refusal()).sync).toEqual({ status: 409, message: expect.stringContaining("is not retired here, or its retirement was already undone") });
    expect(stored("payment-late")).toBeUndefined();
    expect(marker(own())).toBeNull();
  });

  it("MUTATION: Finish recount stops at a link an undo stopped part way already brought back", async () => {
    Object.assign(own(), { active: false, metadata: { ...LIVE_METADATA, status: "DELETED", retiredNotFoundInXero: { tenantId: TENANT, organisationName: ORGANISATION, actorId: "officer-0", recounted: false, retiredAt: RETIRED_AT } } });
    payment({ id: "payment-other", bookingId: "booking-2", refundedAmountCents: 4_000 }, 4_000);
    link({ localId: "payment-other", metadata: { ...LIVE_METADATA, retirementUndone: { retiredAt: RETIRED_AT, undoneAt: "2026-07-01T00:00:05.000Z", recountOwed: true } } });
    expect((await refusal()).sync).toEqual({ status: 409, message: expect.stringContaining("An officer has started to undo this retirement") });
    expect(stored("payment-other")).toMatchObject({ active: true, metadata: { status: "AUTHORISED" } });
  });
});

describe("retireRefundNoteXeroCannotFind: retry and Finish recount (#5233)", () => {
  const owed = (tenantId: string, recounted: boolean) => {
    h.db.links[0].active = false;
    h.db.links[0].metadata = { ...LIVE_METADATA, status: "DELETED", providerUpdatedAt: null, retiredNotFoundInXero: { tenantId, organisationName: "Earlier Club", actorId: "officer-0", recounted } };
  };

  it("a retry under the same organisation finishes the recount and keeps the first officer's record", async () => {
    owed(TENANT, false);
    const result = await retireRefundNoteXeroCannotFind({ ...input, actorId: "officer-2" });
    expect(result.firstRetiredTenantId).toBeNull();
    expect(marker(h.writes[0][0])).toEqual({ tenantId: TENANT, organisationName: "Earlier Club", actorId: "officer-0", recounted: false, retiredAt: null });
    expect(marker(stored(PAYMENT))).toEqual({ tenantId: TENANT, organisationName: "Earlier Club", actorId: "officer-0", recounted: true, retiredAt: null });
    expect(h.recount).toHaveBeenCalledTimes(1);
  });

  it("Finish recount after a reconnect finishes when the newly confirmed organisation does not hold the note either", async () => {
    owed("tenant-old", false);
    const result = await retireRefundNoteXeroCannotFind(input);
    expect(result).toMatchObject({ tenantId: TENANT, firstRetiredTenantId: "tenant-old", organisationName: ORGANISATION, after: { refundedAmountCents: 10_000, coverageCents: 10_000 } });
    expect(h.readerDeps).toEqual([{ expectedTenantId: TENANT, workflow: "xeroRefundNoteRetireNotFound" }]);
    expect(marker(stored(PAYMENT))).toEqual({ tenantId: "tenant-old", organisationName: "Earlier Club", actorId: "officer-0", recounted: true, retiredAt: null });
  });

  it("Finish recount after a reconnect is refused, changing nothing, when the new organisation holds the note", async () => {
    owed("tenant-old", false);
    const before = structuredClone(h.db.links[0]);
    h.readNote.mockResolvedValue(HELD_IN_XERO);
    const { sync, audit } = await refusal();
    expect(sync).toEqual({ message: "Xero has this note, which was retired here. Use Undo retirement to count it again.", status: 409 });
    expect(audit.firstRetiredTenantId).toBe("tenant-old");
    expect(h.writes).toEqual([]);
    expect(h.recount).not.toHaveBeenCalled();
    expect(h.db.links[0]).toEqual(before);
  });

  it("a recounted retirement is refused under another organisation, before Xero is read", async () => {
    // MUTATION: dropping `!earlier.recounted` from `finishesUnderAnotherTenant` fails this test: the recount is run again.
    owed("tenant-old", true);
    expect((await refusal()).sync).toEqual({ message: "This refund-note link is already inactive.", status: 409 });
    expect(h.readNote).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
    expect(h.recount).not.toHaveBeenCalled();
  });
});

describe("missingRefundNoteOrganisation (#5233)", () => {
  it("names the connected organisation and its tenant for the dialog", async () => {
    expect(await missingRefundNoteOrganisation()).toEqual({ organisationName: ORGANISATION, tenantId: TENANT });
  });

  it.each([
    ["no tenant is connected", () => h.connection.mockResolvedValue({ tenantId: null }), { message: XERO_CONNECTION_CHANGED_MESSAGE, status: 409 }],
    ["the tenant changed during the read", () => h.connection.mockResolvedValueOnce({ tenantId: TENANT }).mockResolvedValue({ tenantId: "tenant-b" }), { message: XERO_CONNECTION_CHANGED_MESSAGE, status: 409 }],
    ["the organisation has no name", () => h.organisation.mockResolvedValue({ name: null, readFailure: null }), { message: "Could not read the Xero organisation. Try again before confirming.", status: 502 }],
  ])("refuses when %s", async (_when, arrange, expected) => {
    arrange();
    const error = await missingRefundNoteOrganisation().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(XeroSyncNowError);
    expect({ message: (error as XeroSyncNowError).message, status: (error as XeroSyncNowError).status }).toEqual(expected);
  });
});

describe("the reading's link rule for the inbound sync (creditNoteReadingLinks, #5233)", () => {
  it("adds an account-credit link only for a resolved payment that holds none, and a pointer link only where no refund link exists", async () => {
    link({ localId: "payment-credited", role: "ACCOUNT_CREDIT_NOTE" });
    payment({ id: "payment-pointer", xeroRefundCreditNoteId: NOTE });
    const links = await creditNoteReadingLinks({
      creditNoteId: NOTE, creditNoteNumber: NUMBER, snapshotFor: (row) => ({ status: "AUTHORISED", for: row.localId }),
      readAccountCreditPaymentIds: async () => ["payment-credited", "payment-new-credit"],
    });
    expect(links.map((row) => `${row.localId}:${row.role}:${String((row.metadata as { for?: string } | undefined)?.for)}`)).toEqual([
      `${PAYMENT}:REFUND_CREDIT_NOTE:${PAYMENT}`,
      "payment-credited:ACCOUNT_CREDIT_NOTE:payment-credited",
      "payment-pointer:REFUND_CREDIT_NOTE:payment-pointer",
      "payment-new-credit:ACCOUNT_CREDIT_NOTE:payment-new-credit",
    ]);
    expect(links.every((row) => row.xeroObjectNumber === NUMBER && row.mergeMetadata === true)).toBe(true);
  });
});

describe("a retired modification note stays retired (keepRetiredModificationNote, #5233)", () => {
  const liveReading = { localModel: "Payment", localId: "payment-other", xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE, role: "MODIFICATION_CREDIT_NOTE", active: true, metadata: { ...LIVE_METADATA, providerUpdatedAt: "2026-06-30T00:00:00.000Z" } };
  const client = (metadata: unknown) => {
    const findUnique = vi.fn(async () => ({ metadata, active: false }));
    return { findUnique, client: { $executeRaw: vi.fn(async () => 1), xeroObjectLink: { findUnique, createMany: vi.fn(async () => ({ count: 0 })) } } };
  };

  it("keeps a marked row off, with its stored DELETED status, against a later live reading", async () => {
    const { client: db } = client({ status: "DELETED", total: 40, providerUpdatedAt: null, retiredNotFoundInXero: { tenantId: TENANT, actorId: OFFICER, organisationName: ORGANISATION, recounted: true } });
    const written = await keepRetiredModificationNote(db as never, liveReading);
    expect(written.active).toBe(false);
    expect(written.metadata).toMatchObject({ status: "DELETED" });
  });

  it("writes an unmarked modification row, and any other role, as read", async () => {
    const unmarked = client({ status: "DELETED", total: 40 });
    expect(await keepRetiredModificationNote(unmarked.client as never, liveReading)).toBe(liveReading);
    const refund = client({});
    const refundLink = { ...liveReading, role: "REFUND_CREDIT_NOTE" };
    expect(await keepRetiredModificationNote(refund.client as never, refundLink)).toBe(refundLink);
    expect(refund.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["no metadata", null],
    ["a marker that is not an object", { retiredNotFoundInXero: "yes" }],
    ["a marker with no officer", { retiredNotFoundInXero: { tenantId: TENANT } }],
  ])("reads %s as never retired", (_what, metadata) => {
    expect(readRetiredNotFoundInXero(metadata)).toBeNull();
  });

  it("reads a marker with no organisation name as naming none", () => {
    expect(readRetiredNotFoundInXero({ retiredNotFoundInXero: { tenantId: TENANT, actorId: OFFICER } })).toEqual({ tenantId: TENANT, organisationName: null, actorId: OFFICER, recounted: false, retiredAt: null });
  });
});
