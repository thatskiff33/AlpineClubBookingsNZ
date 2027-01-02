/**
 * #4250 (`INV-INT-025`): what a refund-note create an officer resolved by hand
 * in Xero covers, by the state of its note's link. A live link already counts
 * the note, so the row adds nothing; no link means the officer's hand-made
 * note, so the row adds its recorded amount; a link recording the note
 * VOIDED or DELETED means Xero holds no note, so the row adds nothing and its
 * amount is never read. The real-PostgreSQL proof, through the card
 * self-heal, is `resolved-voided-refund-note-coverage.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageOfRowsCents } from "@/lib/xero-resolved-in-xero-fences";
import { countsTowardRefundNoteCoverage } from "@/lib/xero-refund-note-status";

const PAYMENT_ID = "pay-4250";
const NOTE_ID = "note-n1";

type Link = { role?: string; xeroObjectId: string; active: boolean; metadata: unknown };

type Row = { id: string; createdAt?: Date; correlationKey: string | null; requestPayload: unknown; xeroObjectId: string | null; responsePayload?: unknown };

/** The two reads the reader makes, over in-memory rows; links honour the `active` and `xeroObjectId` filters. */
function fakeDb(requestPayload: unknown, links: Link[], rows?: Row[]) {
  return {
    xeroSyncOperation: {
      findMany: vi.fn(async () => (rows ?? [{ id: "row-n1", correlationKey: "key-n1", requestPayload, xeroObjectId: NOTE_ID }]).map((row, index) => ({ createdAt: new Date(Date.UTC(2026, 5, 20, 0, index)), ...row }))),
    },
    xeroObjectLink: {
      findMany: vi.fn(async ({ where }: { where: { active?: boolean; xeroObjectId?: { in: string[] } } }) =>
        links.filter(
          (link) =>
            (where.active === undefined || link.active === where.active) &&
            (where.xeroObjectId === undefined || where.xeroObjectId.in.includes(link.xeroObjectId)),
        ),
      ),
    },
  } as unknown as Parameters<typeof readResolvedRefundCreditNoteCoverage>[1];
}

const READABLE = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 25_000, watermarkCents: 25_000 };
const UNREADABLE = { queueType: "REFUND_CREDIT_NOTE" };
const link = (active: boolean, status: string): Link => ({ xeroObjectId: NOTE_ID, active, metadata: { amountCents: 25_000, status } });

describe("readResolvedRefundCreditNoteCoverage: a resolved row by its note's link (#4250)", () => {
  it("unlinked (the officer's hand-made note): covers its recorded amount", async () => {
    const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(READABLE, []));
    expect(coverage).toEqual({
      coveredCents: 25_000,
      correlationKeys: ["key-n1"],
      operationIds: ["row-n1"],
      unreadableOperationIds: [],
      countedRows: [{
        operationId: "row-n1",
        xeroObjectId: NOTE_ID,
        xeroObjectNumber: null,
        amountCents: 25_000,
        handBackTaskId: null,
        refundRequestId: null,
      }],
    });
  });

  it("a live link: adds nothing here, as the link already counts the note", async () => {
    const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(READABLE, [link(true, "AUTHORISED")]));
    expect(coverage.coveredCents).toBe(0);
    expect(coverage.operationIds).toEqual(["row-n1"]);
    expect(coverage.countedRows).toEqual([]);
  });

  it("an inactive link Xero never recorded cancelled: still covers its recorded amount", async () => {
    const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(READABLE, [link(false, "AUTHORISED")]));
    expect(coverage.coveredCents).toBe(25_000);
  });

  it.each([
    ["VOIDED", false],
    ["DELETED", false],
    // A mirror still active from before #4091: the link counts nothing either (`recoverRefundCreditNoteLinkAmountCents`).
    ["VOIDED", true],
  ] as const)("MUTATION: a link recording the note %s (active: %s) - covers nothing; its id is reported, never its key", async (status, active) => {
    const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(READABLE, [link(active, status)]));
    // Review (money P2): a re-raise's key can equal the voided row's, so no key fence may see it.
    expect(coverage).toEqual({ coveredCents: 0, correlationKeys: [], operationIds: ["row-n1"], unreadableOperationIds: [], countedRows: [] });
  });

  it("an unreadable amount: refused when the note may be live, never once Xero voided it", async () => {
    expect((await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(UNREADABLE, []))).unreadableOperationIds).toEqual(["row-n1"]);
    const voided = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(UNREADABLE, [link(false, "VOIDED")]));
    expect(voided).toEqual({ coveredCents: 0, correlationKeys: [], operationIds: ["row-n1"], unreadableOperationIds: [], countedRows: [] });
  });

  it("a legacy row whose payload says account credit is never reported, voided or not", async () => {
    const payload = { creditNotes: [{ lineItems: [{ unitAmount: 250 }] }] };
    const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(payload, [link(false, "VOIDED")]));
    expect(coverage.operationIds).toEqual([]);
  });

  it("MUTATION: reads the payment's refund-note links once, whatever the rows (review, concurrency F1)", async () => {
    const db = fakeDb(READABLE, [link(false, "VOIDED")], [
      { id: "row-n1", correlationKey: "key-n1", requestPayload: READABLE, xeroObjectId: NOTE_ID },
      { id: "row-n2", correlationKey: "key-n2", requestPayload: READABLE, xeroObjectId: "note-n2" },
    ]);
    await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, db);
    expect((db as unknown as { xeroObjectLink: { findMany: ReturnType<typeof vi.fn> } }).xeroObjectLink.findMany).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: each reported key's id sits at its index; rows reported without a key follow (the enqueue's fence reads by index)", async () => {
    const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(READABLE, [link(false, "VOIDED")], [
      { id: "row-voided", correlationKey: "key-voided", requestPayload: READABLE, xeroObjectId: NOTE_ID },
      { id: "row-keyless", correlationKey: null, requestPayload: READABLE, xeroObjectId: null },
      { id: "row-live", correlationKey: "key-live", requestPayload: READABLE, xeroObjectId: null },
    ]));
    expect(coverage.correlationKeys).toEqual(["key-live"]);
    expect(coverage.operationIds[coverage.correlationKeys.indexOf("key-live")]).toBe("row-live");
    expect(coverage.operationIds).toEqual(["row-live", "row-voided", "row-keyless"]);
    expect(coverage.coveredCents).toBe(50_000);
  });
});

/**
 * #4265 (owner decision 26 Oct 2026): a row's coverage is its OWN note, LIVE,
 * and never a refund request's. Folded in: #4258's row closed as covered by
 * another refund's note. The real-PostgreSQL proof, through the real outbox,
 * resolve route and bank-void follow-up, is
 * `own-live-refund-note-coverage.realdb.test.ts`.
 */
describe("a row's coverage is its own live, non-request note (#4265, #4258)", () => {
  const REQUEST_PAYLOAD = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 30_000, refundMethod: "internet-banking", refundRequestId: "req-1" };
  const REQUEST_KEY = `payment:${PAYMENT_ID}:refund-request-credit-note:req-1:v1`;
  const COVERED = { existingCreditNoteId: NOTE_ID, coveredByExistingNote: true };

  it("the predicate: an ordinary row counts; a refund request's (by payload or by key) and a covered-by-existing row do not", () => {
    expect(countsTowardRefundNoteCoverage({ requestPayload: READABLE, responsePayload: null, correlationKey: "key-n1" })).toBe(true);
    expect(countsTowardRefundNoteCoverage({ requestPayload: REQUEST_PAYLOAD, responsePayload: null })).toBe(false);
    // A row whose payload was lost is still a request's by its key.
    expect(countsTowardRefundNoteCoverage({ requestPayload: null, responsePayload: null, correlationKey: REQUEST_KEY })).toBe(false);
    expect(countsTowardRefundNoteCoverage({ requestPayload: READABLE, responsePayload: COVERED })).toBe(false);
  });

  it("MUTATION: a refund request's note resolved by hand covers nothing; its key is still reported for the request's own fence", async () => {
    // Its link is request-role, which the payment's refund-note sets never read, live or voided: no link here.
    const coverage = await readResolvedRefundCreditNoteCoverage(
      PAYMENT_ID,
      fakeDb(REQUEST_PAYLOAD, [], [{ id: "row-rq", correlationKey: REQUEST_KEY, requestPayload: REQUEST_PAYLOAD, xeroObjectId: NOTE_ID }]),
    );
    expect(coverage).toEqual({ coveredCents: 0, correlationKeys: [REQUEST_KEY], operationIds: ["row-rq"], unreadableOperationIds: [], countedRows: [] });
  });

  it("MUTATION: a refund request's row whose amount cannot be read refuses nothing - its amount is never read", async () => {
    const coverage = await readResolvedRefundCreditNoteCoverage(
      PAYMENT_ID,
      fakeDb(null, [], [{ id: "row-rq", correlationKey: REQUEST_KEY, requestPayload: null, xeroObjectId: null }]),
    );
    expect(coverage).toEqual({ coveredCents: 0, correlationKeys: [REQUEST_KEY], operationIds: ["row-rq"], unreadableOperationIds: [], countedRows: [] });
  });

  it("an ordinary resolved row beside it still covers its recorded amount", async () => {
    const coverage = await readResolvedRefundCreditNoteCoverage(
      PAYMENT_ID,
      fakeDb(READABLE, [], [
        { id: "row-rq", correlationKey: REQUEST_KEY, requestPayload: REQUEST_PAYLOAD, xeroObjectId: "note-rq" },
        { id: "row-n1", correlationKey: "key-n1", requestPayload: READABLE, xeroObjectId: null },
      ]),
    );
    expect(coverage.coveredCents).toBe(25_000);
    expect(coverage.correlationKeys).toEqual([REQUEST_KEY, "key-n1"]);
  });

  it("MUTATION (#4258): one refund's rows - a row closed as covered by another refund's live note counts nothing of it; the raising row still does", async () => {
    const covered = { id: "row-covered", correlationKey: "key-b", requestPayload: READABLE, xeroObjectId: NOTE_ID, responsePayload: COVERED };
    const raising = { id: "row-n1", correlationKey: "key-n1", requestPayload: READABLE, xeroObjectId: NOTE_ID, responsePayload: null };
    const liveLink = [link(true, "AUTHORISED")];
    expect(await sumRefundCreditNoteCoverageOfRowsCents(PAYMENT_ID, { id: "row-covered" }, fakeDb(READABLE, liveLink, [covered]) as never)).toBe(0);
    expect(await sumRefundCreditNoteCoverageOfRowsCents(PAYMENT_ID, { id: "row-n1" }, fakeDb(READABLE, liveLink, [raising]) as never)).toBe(25_000);
    // Both asked together: the note counts once, through the row that raised it.
    expect(await sumRefundCreditNoteCoverageOfRowsCents(PAYMENT_ID, {}, fakeDb(READABLE, liveLink, [covered, raising]) as never)).toBe(25_000);
  });
});

describe("#4051 case 1: a resolved original and its retry count once", () => {
  type CreateRow = Row & { manuallyResolvedAt: Date | null };
  const RESOLVED_AT = new Date("2026-06-20T00:00:00.000Z");
  const RETRY_NOTE = "note-retry";
  const liveRetryLink: Link = { xeroObjectId: RETRY_NOTE, active: true, metadata: { amountCents: 25_000, status: "AUTHORISED" } };
  /** A FAILED original an officer resolved before #4424, naming no note. */
  const original = (overrides: Partial<CreateRow> = {}): CreateRow => ({
    id: "row-original", correlationKey: "key-n1", requestPayload: READABLE, xeroObjectId: null, manuallyResolvedAt: RESOLVED_AT, ...overrides,
  });
  /** The officer's retry, on a new row, that landed the note. */
  const retry = (overrides: Partial<CreateRow> = {}): CreateRow => ({
    id: "row-retry", correlationKey: "key-n1", requestPayload: { ...READABLE, retryOfOperationId: "row-original" }, xeroObjectId: RETRY_NOTE, manuallyResolvedAt: null, ...overrides,
  });

  /** The reader's two row reads: the resolved rows, and (#4051) every create row on the payment. */
  function groupsDb(rows: CreateRow[], links: Link[]) {
    const dated = rows.map((row) => ({ createdAt: new Date("2026-06-19T00:00:00.000Z"), ...row }));
    return {
      xeroSyncOperation: {
        findMany: vi.fn(async ({ where }: { where: { manuallyResolvedAt?: unknown } }) =>
          where.manuallyResolvedAt === undefined ? dated : dated.filter((row) => row.manuallyResolvedAt !== null),
        ),
      },
      xeroObjectLink: { findMany: vi.fn(async () => links) },
    } as unknown as Parameters<typeof readResolvedRefundCreditNoteCoverage>[1];
  }
  const coveredOf = async (rows: CreateRow[], links: Link[] = [liveRetryLink]) =>
    (await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, groupsDb(rows, links))).coveredCents;

  it("MUTATION: same key - the retry's live link counts the note, so the resolved original adds nothing; its key and id are still reported", async () => {
    const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, groupsDb([original(), retry()], [liveRetryLink]));
    expect(coverage).toMatchObject({ coveredCents: 0, correlationKeys: ["key-n1"], operationIds: ["row-original"], countedRows: [] });
  });

  it("MUTATION: keys differ - the retry's recorded original links the two", async () => {
    expect(await coveredOf([original(), retry({ correlationKey: "key-at-retry" })])).toBe(0);
  });

  it("a resolved row no retry names, with another key, still covers its recorded amount", async () => {
    expect(await coveredOf([original(), retry({ correlationKey: "key-other", requestPayload: READABLE })])).toBe(25_000);
  });

  it("the retry's note voided or never linked: the original's hand resolve stands", async () => {
    expect(await coveredOf([original(), retry()], [{ ...liveRetryLink, active: false, metadata: { amountCents: 25_000, status: "VOIDED" } }])).toBe(25_000);
    expect(await coveredOf([original(), retry()], [])).toBe(25_000);
  });

  it("MUTATION: the retry's note voided, its link still active until the nightly cleanup: the hand resolve stands", async () => {
    expect(await coveredOf([original(), retry()], [{ ...liveRetryLink, metadata: { amountCents: 25_000, status: "VOIDED" } }])).toBe(25_000);
  });

  it("MUTATION (ALP-1270): one row that names no refund and two that name different ones cover the same, whatever order they are read in", async () => {
    const at = (day: number) => ({ createdAt: new Date(Date.UTC(2026, 5, day)) });
    const none = original({ id: "none", ...at(1) });
    const first = original({ id: "first", ...at(2), requestPayload: { ...READABLE, cardRefundId: "re_1" } });
    const second = retry({ id: "second", ...at(3), requestPayload: { ...READABLE, cardRefundId: "re_2" }, xeroObjectId: null, manuallyResolvedAt: RESOLVED_AT });
    for (const rows of [[none, first, second], [none, second, first], [first, none, second], [first, second, none], [second, none, first], [second, first, none]]) {
      expect(await coveredOf(rows, [])).toBe(50_000);
      // The first refund's note is in Xero too: the row that names none is that note.
      expect(await coveredOf(rows.map((row) => (row === first ? { ...first, xeroObjectId: RETRY_NOTE, manuallyResolvedAt: null } : row)))).toBe(25_000);
    }
  });

  it("MUTATION: an original and its retry both resolved naming no note count one amount", async () => {
    expect(await coveredOf([original(), retry({ xeroObjectId: null, manuallyResolvedAt: RESOLVED_AT })], [])).toBe(25_000);
  });
});

describe("#4391: a refund request's own voided note reports no key", () => {
  const request = { ...READABLE, refundRequestId: "rr-1" };
  const requestLink = (active: boolean, status: string): Link => ({ ...link(active, status), role: "REFUND_REQUEST_CREDIT_NOTE" });

  it("MUTATION: its fresh note, whose settlement asks for its keys, is not taken for the one an officer resolved", async () => {
    for (const active of [false, true]) {
      const db = fakeDb(request, [requestLink(active, "VOIDED")]);
      const coverage = await readResolvedRefundCreditNoteCoverage(PAYMENT_ID, db);
      expect(coverage).toMatchObject({ coveredCents: 0, correlationKeys: [], operationIds: ["row-n1"], unreadableOperationIds: [] });
      // Both roles' links in the one read.
      expect((db as unknown as { xeroObjectLink: { findMany: ReturnType<typeof vi.fn> } }).xeroObjectLink.findMany).toHaveBeenCalledTimes(1);
    }
  });

  it("a live one, or one with no link, keeps its key and covers nothing of the payment's", async () => {
    for (const links of [[requestLink(true, "AUTHORISED")], []]) {
      await expect(readResolvedRefundCreditNoteCoverage(PAYMENT_ID, fakeDb(request, links))).resolves.toMatchObject({ coveredCents: 0, correlationKeys: ["key-n1"] });
    }
  });
});
