import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { memberMoneyEventKeys, readSubscriptionCensus } from "@/lib/member-money";

/**
 * #4519 (Ledger M7): the subscription census's rules, over rows shaped by hand,
 * for the faults the app's own writers cannot make. The faults they can reach,
 * and the queries, are proved in `subscription-journal-writers.realdb.test.ts`.
 */
const SINCE = new Date("2026-06-01T00:00:00Z");
type Row = { subscriptionId?: string; released?: boolean; status?: string; hand?: boolean; left?: boolean; newestCharge?: string };
interface Case {
  charge?: { id?: string; status?: string; cents?: number; createdAt?: Date; appOnly?: boolean; xeroInvoiceId?: string | null; covered?: Row[] };
  /** What R18 posted, or null for none. */
  posted?: number | null;
  reversed?: boolean;
  extraCharge?: boolean;
  live?: number;
  receipts?: { kind: "manual" | "xero"; cents: number; applied: number }[];
  /** Part was let off first, so what was left was corrected away and R18 still stands. */
  withdrawn?: boolean;
  /** Brought back since: that reversal was itself reversed. */
  broughtBack?: boolean;
  /** Season rows whose member has another invoice this app knows of. */
  onAnotherInvoice?: string[];
  /** An earlier voided charge over the same subscription, and what it still asks for. */
  voidedLive?: number;
  strayEvent?: boolean;
}

async function census(input: Case) {
  const id = input.charge?.id ?? "c1";
  const cents = input.charge?.cents ?? 11_500;
  const posted = input.posted === undefined ? cents : input.posted;
  const covered = input.charge?.covered ?? [{}];
  const charge = {
    id, seasonYear: 2026, status: input.charge?.status ?? "QUEUED", billingBasis: "PER_MEMBER", appOnly: input.charge?.appOnly ?? false,
    xeroInvoiceId: input.charge?.xeroInvoiceId ?? null, chargedAmountCents: cents, createdAt: input.charge?.createdAt ?? new Date("2026-07-01T00:00:00Z"), ageUpAdjustment: null,
    coverage: covered.map((row, index) => ({ subscriptionId: row.subscriptionId ?? `s${index}`, releasedAt: row.released ? SINCE : null,
      subscription: { status: row.status ?? "NOT_INVOICED", manuallyMarkedPaidAt: row.hand ? SINCE : null, member: { cancelledAt: row.left ? SINCE : null }, chargeCoverage: [{ chargeId: row.newestCharge ?? id }] } })),
  };
  const event = (chargeId: string, face: number, over = {}) => ({ eventKey: memberMoneyEventKeys.subscriptionCharge(chargeId), kind: "CHARGE", sourceIdentity: chargeId,
    journal: { id: `r18-${chargeId}`, obligations: [{ faceCents: face }] }, ...over });
  const reversals = input.reversed ? [{ id: "back-out", reversesJournalId: `r18-${id}` }, ...(input.broughtBack ? [{ id: "back-in", reversesJournalId: "back-out" }] : [])] : [];
  const events = [
    ...(posted === null ? [] : [event(id, posted)]),
    ...(input.extraCharge ? [event(id, cents, { eventKey: "other" })] : []),
    ...(input.voidedLive === undefined ? [] : [event("old", input.voidedLive)]),
  ];
  const leg = (chargeId: string, grossCents: number) => ({ chargeIdentity: `subscription:${chargeId}:k`, side: "CREDIT", grossCents, amountCents: grossCents });
  const legs = [leg(id, input.live ?? posted ?? 0), ...(input.voidedLive === undefined ? [] : [leg("old", input.voidedLive)])];
  const receipts = (input.receipts ?? []).map((receipt, index) => ({ sourceId: id, journal: { id: `j${index}`,
    event: { eventKey: receipt.kind === "manual" ? memberMoneyEventKeys.subscriptionManualReceipt(id) : memberMoneyEventKeys.subscriptionXeroReceipt("t", `p${index}`) },
    lines: [{ amountCents: receipt.cents, evidence: {}, applications: receipt.applied ? [{ amountCents: receipt.applied, journalId: "a" }] : [] }] } }));
  const tx = {
    membershipSubscriptionCharge: { findMany: async ({ cursor, where }: { cursor?: unknown; where?: { xeroInvoiceId?: unknown } }) => (where ? (where.xeroInvoiceId ? [] : [{ id }]) : cursor ? [] : [charge]) },
    memberMoneyEvent: { findMany: async ({ where }: { where: { sourceIdentity?: { in: string[] }; eventKey?: { in?: string[] }; kind: unknown } }) =>
      where.kind === "ADJUSTMENT" ? (input.withdrawn ? [{ sourceIdentity: id, journal: { id: "withdrawal" } }] : [])
        : events.filter((row) => where.eventKey?.in?.includes(row.eventKey) ?? where.sourceIdentity?.in.includes(row.sourceIdentity) ?? false) },
    memberMoneyJournal: { findMany: async ({ where }: { where: { reversesJournalId: { in: string[] } } }) => reversals.filter((row) => where.reversesJournalId.in.includes(row.reversesJournalId)) },
    memberSubscription: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => (input.onAnotherInvoice ?? []).filter((row) => where.id.in.includes(row)).map((row) => ({ id: row, xeroInvoiceId: `for-${row}` })) },
    memberMoneyLine: { findMany: async ({ where }: { where: { OR: { chargeIdentity: { startsWith: string } }[] } }) =>
      legs.filter((row) => where.OR.some((or) => row.chargeIdentity.startsWith(or.chargeIdentity.startsWith))) },
    memberMoneySourceLink: { findMany: async ({ where, cursor }: { where: { sourceId?: { in: string[] } }; cursor?: unknown }) =>
      where.sourceId ? receipts.filter((row) => where.sourceId!.in.includes(row.sourceId))
        : cursor || !input.strayEvent ? [] : [{ id: "l", sourceId: "gone", journal: { lines: [{ amountCents: 700 }] } }] },
    membershipSubscriptionChargeCoverage: { findMany: async () => (input.voidedLive === undefined ? [] : [{ chargeId: "old", subscriptionId: "s0" }]) },
    xeroObjectLink: { findMany: async () => [] },
    memberJoiningFeeCharge: { findMany: async () => [] },
    xeroSyncOperation: { findMany: async () => [] },
  } as unknown as Prisma.TransactionClient;
  const result = await readSubscriptionCensus(tx, { since: SINCE });
  const pairs = (rows: { kind: string; cents: number }[]) => rows.map((row) => [row.kind, row.cents]);
  return { faults: pairs(result.faults), information: pairs(result.information) };
}
const none: unknown[] = [];

describe("the subscription census (#4519)", () => {
  it("finds nothing wrong with a posted, unpaid charge, nor with one from before the deploy", async () => {
    expect(await census({})).toEqual({ faults: none, information: none });
    expect(await census({ posted: null, charge: { createdAt: new Date("2026-05-01T00:00:00Z") } })).toEqual({ faults: none, information: none });
  });

  it.each<[string, Case, unknown[]]>([
    ["a charge since the deploy with no entry", { posted: null }, [["CHARGE_WITHOUT_EVENT", 11_500]]],
    ["an entry for another amount", { posted: 9_200 }, [["CHARGE_AMOUNT_DRIFT", 2_300]]],
    ["a second charge entry", { extraCharge: true }, [["CHARGE_POSTED_TWICE", 11_500]]],
    ["an entry whose charge is gone", { strayEvent: true }, [["EVENT_WITHOUT_CHARGE", 700]]],
    ["a charge read as paid with no payment", { charge: { covered: [{ status: "PAID" }] } }, [["PAID_WITHOUT_PROOF", 11_500]]],
    ["a voided charge whose members are paid with no payment", { charge: { status: "VOIDED", covered: [{ status: "PAID", released: true }, { status: "NOT_REQUIRED", released: true }] } }, [["PAID_WITHOUT_PROOF", 11_500]]],
    ["a hand payment standing beside an unpaid member", { charge: { covered: [{ status: "PAID" }, {}] }, receipts: [{ kind: "manual", cents: 11_500, applied: 11_500 }] }, [["PAYMENT_ON_UNSETTLED_CHARGE", 11_500]]],
    ["a replaced charge still in the books", { voidedLive: 11_500 }, [["REPLACED_CHARGE_STILL_OWED", 11_500]]],
    ["a live charge that was reversed", { reversed: true, live: 0 }, [["REVERSAL_DRIFT", 11_500]]],
    ["a charge closed as paid and still owed", { charge: { status: "NOT_REQUIRED", covered: [{ status: "PAID", released: true }] } }, [["REVERSAL_DRIFT", 11_500]]],
    ["a mark no bill records, once the rest of its family was billed again", { charge: { status: "VOIDED", covered: [{ status: "PAID", released: true, hand: true }, { released: true, newestCharge: "later" }] }, reversed: true, live: 0 }, [["MARK_WITHOUT_RECEIPT_AFTER_REBILL", 11_500]]],
    ["the same when part of that bill was let off first, so it was withdrawn and not reversed", { charge: { status: "VOIDED", covered: [{ status: "PAID", released: true, hand: true }, { released: true, newestCharge: "later" }] }, withdrawn: true, live: 0 }, [["MARK_WITHOUT_RECEIPT_AFTER_REBILL", 11_500]]],
    ["an app-only charge with an invoice", { charge: { appOnly: true, xeroInvoiceId: "x" } }, [["APP_ONLY_CHARGE_IN_XERO", 11_500]]],
  ])("names %s", async (_name, input, faults) => {
    expect((await census(input)).faults).toEqual(faults);
  });

  it("leaves a replaced bill alone when the mark belongs to a later one, or its cash is still recorded here", async () => {
    const replaced = (covered: Row): Case => ({ charge: { status: "VOIDED", covered: [{ status: "PAID", released: true, hand: true, ...covered }, { released: true, newestCharge: "later" }] }, reversed: true, live: 0 });
    expect((await census(replaced({ newestCharge: "later" }))).faults).toEqual(none);
    expect((await census({ ...replaced({}), receipts: [{ kind: "manual", cents: 11_500, applied: 0 }] })).faults).toEqual(none);
  });

  // ALP-1396: a voided bill another invoice covers is taken out of the books, and nothing replaced it.
  describe("a voided bill cleared because another invoice covers everyone on it", () => {
    const cleared = (over: Case = {}, covered: Row[] = [{ released: true }]): Case => ({ charge: { status: "VOIDED", covered }, reversed: true, live: 0, ...over });

    it("is quiet while each of them has one, paid or not, however it was taken out", async () => {
      expect(await census(cleared({ onAnotherInvoice: ["s0"] }))).toEqual({ faults: none, information: none });
      expect(await census(cleared({ onAnotherInvoice: ["s0"] }, [{ released: true, status: "PAID" }]))).toEqual({ faults: none, information: none });
      expect(await census(cleared({ reversed: false, withdrawn: true, onAnotherInvoice: ["s0"] }))).toEqual({ faults: none, information: none });
    });

    it("is a fault once one of them has none, and a let-off or replaced bill never is", async () => {
      expect((await census(cleared())).faults).toEqual([["CLEARED_WITHOUT_COVER", 11_500]]);
      expect((await census(cleared({ onAnotherInvoice: ["s0"] }, [{ released: true }, { released: true }]))).faults).toEqual([["CLEARED_WITHOUT_COVER", 11_500]]);
      expect((await census(cleared({ reversed: false, withdrawn: true }))).faults).toEqual([["CLEARED_WITHOUT_COVER", 11_500]]);
      expect((await census(cleared({ reversed: false }))).faults).toEqual(none);
      expect((await census(cleared({}, [{ released: true, newestCharge: "later" }]))).faults).toEqual(none);
      // Someone who has left does not get it back, so nothing is wrong.
      expect((await census(cleared({}, [{ released: true, left: true }]))).faults).toEqual(none);
    });

    it("is listed as owed again once the debt is back", async () => {
      expect(await census(cleared({ broughtBack: true, live: 11_500 }))).toEqual({ faults: none, information: [["VOIDED_DEBT_STANDS", 11_500]] });
    });
  });

  it.each<[string, Case, unknown[]]>([
    ["cash held on a closed charge", { charge: { status: "NOT_REQUIRED", covered: [{ status: "PAID", released: true }] }, live: 0, receipts: [{ kind: "manual", cents: 11_500, applied: 0 }] }, [["CASH_HELD", 11_500]]],
    ["a family only part marked", { charge: { covered: [{ status: "PAID", hand: true }, {}] } }, [["PART_MARKED_FAMILY", 11_500]]],
    ["an app-only bill after everyone it covers has left", { charge: { appOnly: true, covered: [{ left: true }] } }, [["NOBODY_LEFT_TO_PAY", 11_500]]],
    ["a voided debt nobody has billed again", { charge: { status: "VOIDED", covered: [{ released: true }] } }, [["VOIDED_DEBT_STANDS", 11_500]]],
    ["a voided family debt part marked, while its bill is still in the books", { charge: { status: "VOIDED", covered: [{ status: "PAID", released: true, hand: true }, { released: true }] } }, [["VOIDED_DEBT_STANDS", 11_500]]],
  ])("lists %s without calling it a fault", async (_name, input, information) => {
    expect(await census(input)).toEqual({ faults: none, information });
  });
});
