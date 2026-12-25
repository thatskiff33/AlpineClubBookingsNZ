/**
 * ALP-1102 (`INV-ADDPAY-069`): which voided card notes money that lost its
 * cover is asked about on, and for how much. The reads are the real ones over a
 * fake payment and its links; `$executeRaw` applies each of the module's four
 * writes to those links. The SQL itself, its null-safe sums and its locks are
 * proven on real PostgreSQL (`card-refund-void-hand-resolved-reversal.realdb.test.ts`).
 */
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { refundCreditNoteGap } from "./helpers/refund-credit-note-gap";

const NOW = new Date("2026-07-01T00:00:00.000Z");
const world = vi.hoisted(() => ({ gapCents: 0, coveredCents: 0 }));

interface FakeLink { id: string; localId: string; xeroObjectId: string; updatedAt: Date; metadata: Record<string, unknown> }
let links: FakeLink[] = [];
let payment: { id: string; bookingId: string; refundedAmountCents: number; source: string } | null;
let closeOf: Record<string, string> = {};

/** One of the module's writes, applied to the link it names. */
function apply({ sql, values }: Prisma.Sql): number {
  if (sql.includes("FOR UPDATE NOWAIT")) return 0;
  const id = links.find((link) => values.includes(link.id))!.id;
  const { metadata } = links.find((link) => link.id === id)!;
  const marker = metadata[MARKER] as { outcome: string; amountCents?: number } | undefined;
  if (sql.includes("to_jsonb(")) {
    if (marker) return 0;
    metadata[values[0] as string] = values[1];
    return 1;
  }
  if (!marker) return 0;
  if (sql.includes("jsonb_set(")) {
    metadata[MARKER] = { ...marker, ...JSON.parse(values.find((value) => String(value).startsWith("{")) as string) };
    return 1;
  }
  if (sql.includes("jsonb_build_object(")) metadata[SETTLED] = Number(metadata[SETTLED] ?? 0) + (marker.amountCents ?? 0);
  delete metadata[MARKER];
  Object.assign(metadata, JSON.parse(values.find((value) => String(value).startsWith("{")) as string));
  return 1;
}

const db = {
  payment: { findUnique: vi.fn(async () => payment) },
  xeroObjectLink: { findMany: vi.fn(async () => structuredClone(links)) },
  xeroSyncOperation: {
    findFirst: vi.fn(async ({ where: { xeroObjectId } }: { where: { xeroObjectId: string } }) =>
      closeOf[xeroObjectId] ? { id: "row", correlationKey: null, requestPayload: { paidAnotherWayTaskId: closeOf[xeroObjectId] } } : null),
  },
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => apply(Prisma.sql(strings, ...(values as string[]))),
};

vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_target, key) => db[key as keyof typeof db] }) }));
vi.mock("@/lib/card-refund-paid-another-way-cash", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-paid-another-way-cash")),
  readPaidAnotherWayUncoveredCents: async () => 0,
  readPaidAnotherWayCloseShare: async () => null,
}));
vi.mock("@/lib/xero-refund-credit-note-gap", () => ({
  readRefundCreditNoteGap: async () => refundCreditNoteGap({ uncoveredCents: world.gapCents, cardNoteRaisableCents: world.gapCents, coveredCents: world.coveredCents }),
}));

import { CARD_REFUND_VOID_ASKED_AGAIN_KEY, CARD_REFUND_VOID_SETTLED_KEY as SETTLED, CARD_REFUND_VOID_SHARE_KEY, BANK_REFUND_VOID_MARKER_KEY as MARKER, readCardRefundVoidSettledCents, unsettledCardRefundVoidCents } from "@/lib/bank-refund-void-marker";
import { readCardRefundVoidHold } from "@/lib/card-refund-void-hold";
import { askAgainForReturnedMoney, settleNoneNeededAfterFailure, trimNoneNeededVoids } from "@/lib/card-refund-void-settle";

const tx = db as unknown as Prisma.TransactionClient;

/** A voided note of `cents` (null: unreadable), and what was answered of it. */
function voided(id: string, cents: number | null, given: { outcome?: string; answered?: number; hoursAgo?: number; settled?: number; share?: number; memberId?: string | null } = {}) {
  links.push({
    id, localId: "pay-1", xeroObjectId: `note-${id}`, updatedAt: new Date(NOW.getTime() - (given.hoursAgo ?? 0) * 60 * 60 * 1000),
    metadata: {
      status: "VOIDED", ...(cents === null ? {} : { amountCents: cents }),
      ...(given.settled === undefined ? {} : { [SETTLED]: given.settled }),
      ...(given.share === undefined ? {} : { [CARD_REFUND_VOID_SHARE_KEY]: given.share }),
      ...(given.outcome ? { [MARKER]: { outcome: given.outcome, at: NOW.toISOString(), memberId: given.memberId === undefined ? "officer-1" : given.memberId, ...(given.answered === undefined ? {} : { amountCents: given.answered }) } } : {}),
    },
  });
}
const metadataOf = (id: string) => links.find((link) => link.id === id)!.metadata;
/** The most a note is asked about, once `returned` cents more could be raised than before: [returned value, its share]. */
async function askedOf(returned: number, before = 0) {
  world.gapCents = before + returned;
  return askAgainForReturnedMoney(tx, "pay-1", before);
}
const shareOf = (id: string) => metadataOf(id)[CARD_REFUND_VOID_SHARE_KEY];
const answer = (id: string, outcome: string, amountCents: number) => { metadataOf(id)[MARKER] = { outcome, at: NOW.toISOString(), memberId: "officer-1", amountCents }; };

beforeEach(() => {
  links = [];
  closeOf = {};
  payment = { id: "pay-1", bookingId: "booking-1", refundedAmountCents: 8_000, source: "STRIPE" };
  Object.assign(world, { gapCents: 0, coveredCents: 0 });
});

describe("asking again about money that lost its cover (ALP-1102)", () => {
  it("asks a $50 note answered for $20 about $30 and no more, though $45 came back", async () => {
    voided("a", 5_000, { outcome: "fresh-note", answered: 2_000 });
    expect(await askedOf(3_000)).toBe(3_000);
    expect(shareOf("a")).toBe(3_000);
    expect(readCardRefundVoidSettledCents(metadataOf("a"))).toBe(2_000);
    expect(await askedOf(1_500, 3_000)).toBe(0);
    expect(shareOf("a")).toBe(3_000);
    expect(metadataOf("a").status).toBe("VOIDED");
  });

  it("adds up what each new note or one already made was for, and then has no room left", async () => {
    voided("a", 5_000, { outcome: "fresh-note", answered: 2_000 });
    await askedOf(3_000);
    answer("a", "recorded-in-xero", 3_000);
    expect(await askedOf(1_500)).toBe(0);
    expect(readCardRefundVoidSettledCents(metadataOf("a"))).toBe(2_000);
    expect(metadataOf("a")[MARKER]).toMatchObject({ outcome: "recorded-in-xero" });
  });

  it("adds nothing for a none needed or a spare, whose money has no note", async () => {
    voided("spare", 5_000, { outcome: "spare", answered: 0 });
    expect(await askedOf(4_000)).toBe(4_000);
    expect(metadataOf("spare")).toMatchObject({ [CARD_REFUND_VOID_ASKED_AGAIN_KEY]: { outcome: "none-needed" }, [CARD_REFUND_VOID_SHARE_KEY]: 4_000 });
    expect(metadataOf("spare")).not.toHaveProperty(SETTLED);
  });

  it("takes a none needed back for all of its money and what came back besides", async () => {
    voided("a", 5_000, { outcome: "none-needed", answered: 2_000 });
    expect(await askedOf(1_000, 0)).toBe(1_000);
    expect(shareOf("a")).toBe(3_000);
    expect(metadataOf("a")).not.toHaveProperty(MARKER);
    expect(metadataOf("a")).not.toHaveProperty(SETTLED);
  });

  it("takes the settled cents off a spare's room and off a note held to a share", async () => {
    voided("spare", 5_000, { outcome: "spare", answered: 0, settled: 4_000 });
    voided("held", 5_000, { share: 1_000, settled: 2_000, hoursAgo: 1 });
    expect(await askedOf(9_000)).toBe(3_000);
    expect(shareOf("spare")).toBe(1_000);
    expect(shareOf("held")).toBe(3_000);
  });

  it("asks the newest void first, and leaves the rest to be raised as any missing note", async () => {
    voided("older", 2_000, { outcome: "fresh-note", answered: 0, hoursAgo: 5 });
    voided("newer", 2_000, { outcome: "fresh-note", answered: 0, hoursAgo: 1 });
    expect(await askedOf(3_000)).toBe(3_000);
    expect([shareOf("newer"), shareOf("older")]).toEqual([2_000, 1_000]);
    expect(await askedOf(9_000)).toBeLessThan(9_000);
  });

  it("asks all of it on a note whose amount cannot be read", async () => {
    voided("a", null, { outcome: "fresh-note", answered: 2_000 });
    expect(await askedOf(4_000)).toBe(4_000);
    expect(shareOf("a")).toBe(4_000);
  });

  it("leaves out a close's note, a spare the nightly run marked, a live note, and a payment with none", async () => {
    voided("close", 5_000, { outcome: "fresh-note", answered: 1_000 });
    closeOf = { "note-close": "close-1" };
    voided("nightly", 5_000, { outcome: "spare", memberId: null });
    voided("live", 5_000, { outcome: "fresh-note", answered: 1_000 });
    metadataOf("live").status = "AUTHORISED";
    const before = structuredClone(links);
    expect(await askedOf(4_000)).toBe(0);
    expect(links).toEqual(before);
    payment = null;
    expect(await askedOf(4_000)).toBe(0);
  });

  it("asks nothing where no more can be raised than before", async () => {
    voided("a", 5_000, { outcome: "fresh-note", answered: 2_000 });
    expect(await askedOf(0, 3_000)).toBe(0);
    expect(metadataOf("a")).toHaveProperty(MARKER);
  });
});

describe("what a voided note may hold once some of it is settled (ALP-1102)", () => {
  it("holds its amount less the settled cents, and none is read from a link that records none", async () => {
    voided("a", 5_000, { settled: 2_000 });
    const { notes } = await readCardRefundVoidHold(tx, "pay-1", 9_000);
    expect(notes).toMatchObject([{ capCents: 3_000, awaitingOfficerCents: 3_000 }]);
    expect(readCardRefundVoidSettledCents({ amountCents: 1 })).toBe(0);
    expect(readCardRefundVoidSettledCents({ [SETTLED]: -1 })).toBe(0);
    expect(unsettledCardRefundVoidCents(1_000, { [SETTLED]: 3_000 })).toBe(0);
    expect(unsettledCardRefundVoidCents(null, { [SETTLED]: 3_000 })).toBeNull();
  });
});

describe("a none needed once the money it was about moved (#6010)", () => {
  it("is trimmed to what it still holds, and to a spare where that is nothing", async () => {
    voided("a", 5_000, { outcome: "none-needed", answered: 3_000 });
    world.gapCents = 1_000;
    const { notes } = await readCardRefundVoidHold(tx, "pay-1", world.gapCents);
    expect(await trimNoneNeededVoids(tx, "pay-1", notes[0]!)).toBe(1);
    expect(metadataOf("a")[MARKER]).toMatchObject({ outcome: "none-needed", amountCents: 1_000 });
    world.gapCents = 0;
    await trimNoneNeededVoids(tx, "pay-1", notes[0]!);
    expect(metadataOf("a")[MARKER]).toMatchObject({ outcome: "spare", amountCents: 0 });
    expect(await trimNoneNeededVoids(tx, "pay-1", notes[0]!)).toBe(0);
  });

  it("after a failure keeps what is still refunded when it was about all of it, and else is asked again", async () => {
    voided("a", 5_000, { outcome: "none-needed", answered: 5_000 });
    await settleNoneNeededAfterFailure(tx, "pay-1", 0);
    world.gapCents = 2_000;
    await settleNoneNeededAfterFailure(tx, "pay-1", 3_000);
    expect(metadataOf("a")[MARKER]).toMatchObject({ outcome: "none-needed", amountCents: 2_000 });
    world.coveredCents = 1_000;
    await settleNoneNeededAfterFailure(tx, "pay-1", 1_000);
    expect(metadataOf("a")).toMatchObject({ [CARD_REFUND_VOID_ASKED_AGAIN_KEY]: { outcome: "none-needed" }, [CARD_REFUND_VOID_SHARE_KEY]: 2_000 });
  });
});
