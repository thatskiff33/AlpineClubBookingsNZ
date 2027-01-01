/**
 * ALP-1286 (`INV-PAY-190`): what a card refund a bank payment closed is still short of once a refund fails, in cents
 * (`card-refund-short-since-close.ts`). The real-PostgreSQL proof is `card-refund-failed-after-bank-close.realdb.test.ts`.
 */
import type { PaymentRecoveryOperation, Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

import type { CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { closedRowsMadeFor, debtsOfShort, onlyRowMadeFor, shortOnceFailed, shortSinceBankClose } from "@/lib/card-refund-short-since-close";
import { recoveryRowSlices } from "@/lib/member-money/doors";

type Payment = Parameters<typeof shortSinceBankClose>[0];
const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));
const part = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents, ...over });
/** Raised at minute 0 and closed at minute 30. */
const row = (id: string, allocationPlan: ReturnType<typeof part>[], over: object = {}) => ({
  id, type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", attempts: 5, idempotencyKey: `payment_recovery_modification_refund_${id}`, stripeKeyPrefix: `modify_dates_refund_${id}`, bookingId: "b-1", paymentId: "pay-1",
  amountCents: allocationPlan.reduce((cents, each) => cents + each.amountCents, 0), allocationPlan: allocationPlan as unknown as Prisma.JsonArray, paymentTransactionId: null, paymentIntentId: "pi_1", createdAt: at(0), succeededAt: at(30), lastError: null, ...over,
}) as PaymentRecoveryOperation;
const raisedFor = (refundId: string, amountCents: number, over: object = {}) =>
  row(`op-${refundId}`, [part(amountCents, { madeByOperationId: "F" })], { status: "PENDING", idempotencyKey: `card_refund_failed_later_${refundId}`, createdAt: at(40), succeededAt: null, ...over });
const refund = (stripeRefundId: string, amountCents = 7_000, { status = "succeeded", recorded = 5 } = {}) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents, status, createdAt: at(recorded), stripeCreatedAt: at(5) });
const failed = (stripeRefundId: string, amountCents = 7_000, recorded = 5) => refund(stripeRefundId, amountCents, { status: "failed", recorded });
const late = (stripeRefundId: string, status?: string) => refund(stripeRefundId, 7_000, { recorded: 40, ...(status ? { status } : {}) });
const payment = (recoveryOperations: PaymentRecoveryOperation[], refunds: ReturnType<typeof refund>[], dashboardRefundAnswers: CardRefundLiveAnswerRow[] = []): Payment =>
  ({ status: "PARTIALLY_REFUNDED", amountCents: 60_000, refundedAmountCents: 0, recoveryOperations, refunds, dashboardRefundAnswers }) as Payment;
const answer = (stripeRefundId: string, paymentRecoveryOperationId: string | null): CardRefundLiveAnswerRow => ({ stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId, sliceIndex: null });
const closes = (paid: Record<string, number>, kept: Record<string, number> = {}, carriedTo: Map<string, PaymentRecoveryOperation[]> = new Map()) =>
  ({ carriedTo, bankCloses: new Map(Object.entries(paid).map(([id, paidCents]) => [id, { closedAt: at(30), paidCents }])), keptAtClose: new Map(Object.entries(kept)) });

describe("what a bank-closed card refund is short of", () => {
  // F owes $70.00 twice and $20.00; the bank paid $90.00 of it, and the close counted X on the first $70.00.
  const f = (first: object = {}, second: object = {}) => row("F", [part(7_000, { countedAtClose: "X", ...first }), part(7_000, second), part(2_000)]);
  const cents = (rows: PaymentRecoveryOperation[], refunds: ReturnType<typeof refund>[], answers?: CardRefundLiveAnswerRow[], close = closes({ F: 9_000 })) => shortSinceBankClose(payment(rows, refunds, answers), rows[0]!, close)?.cents;

  it("MUTATION: is what the counted refund had paid, once that has failed or an officer has said it paid elsewhere, and nothing before", () => {
    expect(cents([f()], [refund("X")])).toBe(0);
    expect(cents([f()], [failed("X")])).toBe(7_000);
    expect(cents([f()], [refund("X")], [answer("X", null)])).toBe(7_000);
    expect(cents([f()], [failed("X")], undefined, closes({}))).toBeUndefined();
  });

  it("MUTATION: less what the club kept, what a part close left on a row of its own, and what the rows raised for it owe, open or paid", () => {
    expect(cents([f()], [failed("X")], undefined, closes({ F: 8_000 }))).toBe(8_000);
    expect(cents([f()], [failed("X")], undefined, closes({ F: 8_000 }, { F: 1_000 }))).toBe(7_000);
    const rest = row("rest", [part(1_000)], { idempotencyKey: "card_refund_still_owed_record-1" });
    expect(cents([f()], [failed("X")], undefined, closes({ F: 8_000 }, {}, new Map([["F", [rest]]])))).toBe(7_000);
    for (const over of [{}, { status: "SUCCEEDED", succeededAt: at(50) }]) expect(cents([f(), raisedFor("X", 7_000, over)], [failed("X")])).toBe(0);
  });

  it("MUTATION: less a late refund that pays the counted part, marked there or by its amount, but not one marked on a part the bank paid", () => {
    expect(cents([f({ madeRefundId: "L" })], [failed("X"), late("L")])).toBe(0);
    expect(cents([f()], [failed("X"), late("L")])).toBe(0);
    expect(cents([f({}, { madeRefundId: "L" })], [failed("X"), late("L")])).toBe(7_000);
    expect(cents([f({ madeRefundId: "L" })], [failed("X"), late("L", "failed")])).toBe(7_000);
  });

  it("MUTATION: less what one an officer named it for has left", () => {
    expect(cents([f()], [failed("X"), refund("Y", 3_000)], [answer("Y", "F")])).toBe(4_000);
  });

  it("MUTATION: leaves the marks of one marked before the close to that one's own failure", () => {
    const marked = row("F", [part(7_000, { madeRefundId: "M" }), part(7_000, { countedAtClose: "X" }), part(2_000)]);
    const of = (owesItsMarks?: string, rows = [marked]) => shortSinceBankClose(payment(rows, [failed("M"), failed("X")]), marked, closes({ F: 2_000 }), owesItsMarks)?.cents;
    expect(of()).toBe(7_000);
    // Once a row is raised for it, that row says it, and its mark no longer does.
    expect(of(undefined, [marked, raisedFor("M", 7_000)])).toBe(7_000);
    const counted = row("F", [part(7_000, { countedAtClose: "X", madeRefundId: "X" }), part(2_000)]);
    expect(shortSinceBankClose(payment([counted], [failed("X")]), counted, closes({ F: 2_000 }), "X")?.cents).toBe(0);
  });

  it("MUTATION: names the open rows raised for it, and not a paid one", () => {
    const owedOn = (over: object) => shortSinceBankClose(payment([f(), raisedFor("X", 7_000, over)], [failed("X")]), f(), closes({ F: 9_000 }))?.owedOn;
    expect(owedOn({})).toEqual(["op-X"]);
    expect(owedOn({ status: "SUCCEEDED", succeededAt: at(50) })).toEqual([]);
  });
});

describe("what a refund of the app's own leaves short once it fails", () => {
  const f = row("F", [part(7_000, { countedAtClose: "X" }), part(2_000)]);
  const g = row("G", [part(7_000, { countedAtClose: "Y" }), part(1_500)]);
  const both = closes({ F: 2_000, G: 1_500 });
  const short = (refunds: ReturnType<typeof refund>[], { counted, alsoFailing = [], rows = [f, g], madeFor = [f], amountCents = 7_000, by = both }: { counted?: PaymentRecoveryOperation; alsoFailing?: string[]; rows?: PaymentRecoveryOperation[]; madeFor?: PaymentRecoveryOperation[]; amountCents?: number; by?: ReturnType<typeof closes> } = {}) => {
    const found = shortOnceFailed(payment(rows, refunds), { amountCents }, madeFor, counted, by, new Set(alsoFailing));
    return found && { short: found.short.map((each) => [each.row.id, each.cents]), owedOn: found.owedOn };
  };
  const all = [failed("X"), failed("Y"), late("L", "failed")];

  it("MUTATION: is the one its amount had counted it on first, unless a refund that one counted fails with it, and never more than it was", () => {
    expect(short(all, { counted: g })).toEqual({ short: [["G", 7_000]], owedOn: [] });
    expect(short(all, { counted: g, alsoFailing: ["Y"] })).toEqual({ short: [["F", 7_000]], owedOn: [] });
    expect(short(all, { counted: g, amountCents: 9_000 })).toEqual({ short: [["G", 7_000], ["F", 2_000]], owedOn: [] });
  });

  it("MUTATION: is nothing more where an open row owes it, and not said where none does or no bank payment closed it", () => {
    expect(short(all, { rows: [f, g, raisedFor("X", 7_000)] })).toEqual({ short: [], owedOn: ["op-X"] });
    expect(short([refund("X"), late("L", "failed")])).toBeNull();
    expect(short(all, { by: closes({ G: 1_500 }), counted: g })).toBeNull();
    // It could have been made for either, and only one is owed so.
    expect(short([failed("X"), refund("Y"), late("L", "failed")], { rows: [f, g, raisedFor("X", 7_000)], madeFor: [f, g] })).toBeNull();
  });
});

it("MUTATION: the rows it can have been made for: the closed ones, and the one alone where its key says so", () => {
  const f = row("F", [part(7_000)]);
  const r = row("R", [part(7_000)], { status: "FAILED", succeededAt: null });
  const of = payment([f, r], [late("L")]);
  const made = (sliceKey?: string) => ({ id: "L", paymentTransactionId: "txn-1", amountCents: 7_000, sliceKey });
  expect(closedRowsMadeFor(of, ["F", "R"], made()).map(({ id }) => id)).toEqual(["F"]);
  expect(onlyRowMadeFor(of, ["F", "R"], made())).toBeNull();
  expect(onlyRowMadeFor(of, ["F", "R"], made(recoveryRowSlices(f).slices[0]!.attemptKey))).toBe("F");
  expect(onlyRowMadeFor(of, [], made())).toBeNull();
});

it("MUTATION: those cents by debt, each once, and what no debt names on its own", () => {
  expect(debtsOfShort(7_000, [{ amountCents: 3_000, carriedDebt: "a" }, { amountCents: 2_000, carriedDebt: "b" }, { amountCents: 1_000, carriedDebt: "a" }])).toEqual([
    { amountCents: 4_000, debt: { carriedDebt: "a" } }, { amountCents: 2_000, debt: { carriedDebt: "b" } }, { amountCents: 1_000 },
  ]);
  expect(debtsOfShort(2_000, [{ amountCents: 7_000, carriedDebt: "a" }])).toEqual([{ amountCents: 2_000, debt: { carriedDebt: "a" } }]);
  expect(debtsOfShort(2_000, [])).toEqual([{ amountCents: 2_000 }]);
});
