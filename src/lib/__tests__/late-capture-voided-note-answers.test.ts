import { describe, expect, it } from "vitest";

/**
 * #6010 (`INV-ADDPAY-069`, `INV-PAY-179`): WHAT A LATE CAPTURE'S VOIDED CARD
 * NOTE COUNTS FOR ONCE AN OFFICER HAS ANSWERED. Before an answer it still counts
 * as asked, so nothing raises it again, and as one to check in Xero first. An
 * answer settles only the refund money it was about, so a later refund of the
 * same capture is asked for in full.
 */
import { readLateCaptureCardNotes, readLateCaptureCardNotesInXero } from "@/lib/late-capture-card-notes-in-xero";

const INTENT = "pi_late";

type Link = { id: string; noteId: string; cents: number; voided?: boolean; metadata?: Record<string, unknown> };
type Row = { id: string; noteId?: string; cents: number; status?: string; retryOf?: string; lastErrorCode?: string };

function store(links: Link[], rows: Row[]) {
  return {
    xeroObjectLink: {
      findMany: async () =>
        links.map(({ id, noteId, cents, voided, metadata }) => ({
          id, localId: "pay-1", xeroObjectId: noteId, xeroObjectNumber: noteId, active: !voided,
          metadata: { status: voided ? "VOIDED" : "AUTHORISED", amountCents: cents, paymentIntentId: INTENT, ...metadata },
        })),
    },
    xeroSyncOperation: {
      findMany: async () =>
        rows.map(({ id, noteId, cents, status = "SUCCEEDED", retryOf, lastErrorCode = null }, index) => ({
          id, createdAt: new Date(Date.UTC(2026, 5, 20, 0, index)), status, lastErrorCode, xeroObjectId: noteId ?? null, manuallyResolvedAt: null, correlationKey: id,
          queueType: retryOf ? null : "REFUND_CREDIT_NOTE",
          requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: cents, paymentIntentId: INTENT, refundMethod: "card", ...(retryOf ? { retryOfOperationId: retryOf } : {}) },
        })),
    },
  } as never;
}

const answered = (outcome: string, amountCents: number) => ({ bankRefundVoid: { outcome, at: "2026-07-01T00:00:00.000Z", amountCents } });
const askedOf = async (db: never) => (await readLateCaptureCardNotes("pay-1", INTENT, {}, db)).map((note) => note.askedCents);
const inXeroOf = (db: never) => readLateCaptureCardNotesInXero("pay-1", INTENT, db);

describe("a late capture's voided card note, once an officer has answered (#6010)", () => {
  it("CONTROL: unanswered, a $50 note still counts as asked, and is one to check in Xero first", async () => {
    const db = store([{ id: "l1", noteId: "cn-1", cents: 5_000, voided: true }], [{ id: "op-1", noteId: "cn-1", cents: 5_000 }]);
    expect(await askedOf(db)).toEqual([5_000]);
    expect(await inXeroOf(db)).toEqual({ inXeroCents: 0, checkFirstCents: 5_000, noneNeededCents: 0 });
  });

  it("MUTATION: \"make a new note\" leaves the voided one asking for nothing: its replacement's own row does", async () => {
    const db = store(
      [{ id: "l1", noteId: "cn-1", cents: 5_000, voided: true, metadata: answered("fresh-note", 5_000) }, { id: "l2", noteId: "cn-2", cents: 5_000 }],
      [{ id: "op-1", noteId: "cn-1", cents: 5_000 }, { id: "op-2", noteId: "cn-2", cents: 5_000 }],
    );
    expect(await askedOf(db)).toEqual([0, 5_000]);
    expect(await inXeroOf(db)).toEqual({ inXeroCents: 5_000, checkFirstCents: 0, noneNeededCents: 0 });
  });

  it("MUTATION: \"already made\" and \"none needed\" keep asking for the money they were about, and no more", async () => {
    const byHand = store(
      [
        { id: "l1", noteId: "cn-1", cents: 5_000, voided: true, metadata: answered("recorded-in-xero", 3_000) },
        { id: "l2", noteId: "cn-hand", cents: 3_000, metadata: { recordedByHand: true, voidedLinkId: "l1" } },
      ],
      [{ id: "op-1", noteId: "cn-1", cents: 5_000 }],
    );
    expect(await askedOf(byHand)).toEqual([3_000]);
    expect(await inXeroOf(byHand)).toEqual({ inXeroCents: 3_000, checkFirstCents: 2_000, noneNeededCents: 0 });

    const none = store([{ id: "l1", noteId: "cn-1", cents: 5_000, voided: true, metadata: answered("none-needed", 3_000) }], [{ id: "op-1", noteId: "cn-1", cents: 5_000 }]);
    expect(await askedOf(none)).toEqual([3_000]);
    expect(await inXeroOf(none)).toEqual({ inXeroCents: 0, checkFirstCents: 2_000, noneNeededCents: 3_000 });
  });

  it("MUTATION: a hand-made note later voided and answered \"make a new note\" takes the first note's ask with it", async () => {
    const db = store(
      [
        { id: "l1", noteId: "cn-1", cents: 5_000, voided: true, metadata: answered("recorded-in-xero", 5_000) },
        { id: "l2", noteId: "cn-hand", cents: 5_000, voided: true, metadata: { recordedByHand: true, voidedLinkId: "l1", ...answered("fresh-note", 5_000) } },
        { id: "l3", noteId: "cn-3", cents: 5_000 },
      ],
      [{ id: "op-1", noteId: "cn-1", cents: 5_000 }, { id: "op-3", noteId: "cn-3", cents: 5_000 }],
    );
    expect(await askedOf(db)).toEqual([0, 5_000]);
  });

  it("MUTATION: the failed row an officer retried is one note with its retry, so its answer settles both", async () => {
    const db = store(
      [{ id: "l1", noteId: "cn-1", cents: 5_000, voided: true, metadata: answered("fresh-note", 5_000) }],
      [{ id: "op-1", cents: 5_000, status: "FAILED" }, { id: "op-2", noteId: "cn-1", cents: 5_000, retryOf: "op-1" }],
    );
    // The retry's own row has no queue type, so the ask reads the original alone.
    expect(await askedOf(db)).toEqual([0]);
  });

  it("a note frozen beside another's answer asks for the share it kept", async () => {
    const db = store([{ id: "l1", noteId: "cn-1", cents: 5_000, voided: true, metadata: { cardRefundVoidShareCents: 2_000 } }], [{ id: "op-1", noteId: "cn-1", cents: 5_000 }]);
    expect(await askedOf(db)).toEqual([2_000]);
  });
});
