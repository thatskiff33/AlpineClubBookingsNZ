import { describe, expect, it } from "vitest";
import { answerOutcomeWords, debtName, leftOwedAdvice, type AnswerWords } from "@/components/admin/dashboard-refund-answer-copy";
import type { AnswerDebt, AnswerOption, AnswerOutcome } from "@/lib/card-refund-answer-options";

/** ALP-1203: the officer reads what an answer does before giving it, in these words, and again after it. */

const words: AnswerWords = {
  money: (cents) => `$${(cents / 100).toFixed(2)}`,
  date: (iso) => iso.slice(0, 10),
  dateTime: (iso) => iso.slice(0, 16),
  time: (iso) => iso.slice(11, 16),
};
const mine: AnswerDebt = { operationId: "op-1", amountCents: 8_000, raisedAt: "2026-06-20T01:00:00.000Z", closed: false };
const other: AnswerDebt = { ...mine, operationId: "op-2", raisedAt: "2026-06-21T01:00:00.000Z" };
const does = (overrides: Partial<AnswerOutcome>): AnswerOutcome => ({ operationId: "op-1", kind: "part", sendCents: 3_000, sendAt: null, on: [], reason: null, ...overrides });
const says = (rows: AnswerOutcome[], debt: AnswerDebt | null = mine) =>
  answerOutcomeWords(rows, { rowId: "op-1", debts: [mine, other], option: { debt, refusal: null, rows } }, words);

describe("what an answer does, in words", () => {
  it.each<[string, Partial<AnswerOutcome>, string]>([
    ["sent now", {}, "The app will send $30.00 to the card now."],
    ["sent whole", { kind: "release", sendCents: 8_000 }, "The app will send $80.00 to the card now."],
    ["sent once the wait is over", { sendAt: "2026-07-01T14:35:00.000Z" }, "The app will send $30.00 to the card at 14:35."],
    ["fully covered", { kind: "close", sendCents: 0 }, "This card refund is fully repaid, so it closes and nothing is sent."],
    ["another refund unanswered", { kind: "waits", sendCents: 0, on: ["re_b"] }, "Nothing will be sent yet: what Stripe refund re_b was for also has to be settled first."],
    ["still held", { kind: "held", sendCents: 0, on: ["re_b", "re_c"] }, "Nothing will be sent. It stays on hold, because Stripe refunds re_b, re_c may have paid it."],
    ["the app's own refund went late", { kind: "late", sendCents: 0, on: ["re_own"] }, "Nothing is sent: Stripe shows the app's own refund of it, re_own, was made after all. Check it in Stripe."],
    ["not on hold", { kind: "marked", sendCents: 0 }, "This card refund is recorded as repaid by this Stripe refund, up to its amount. This answer sends nothing."],
    ["not sent after all", { sendCents: 0, reason: "Stripe failed an earlier refund." }, "This card refund is not sent, and stays on hold: Stripe failed an earlier refund."],
  ])("%s", (_case, outcome, sentence) => expect(says([does(outcome)])).toBe(sentence));

  it("speaks of the row the answer is given from first, and names every other", () => {
    expect(says([does({ operationId: "op-2", sendCents: 6_000, sendAt: "2026-07-01T14:35:00.000Z" }), does({ kind: "close", sendCents: 0 })])).toBe(
      "This card refund is fully repaid, so it closes and nothing is sent. The app will send $60.00 to the card at 14:35 for the card refund of $80.00 raised on 2026-06-21.",
    );
    expect(says([does({ operationId: "op-2", kind: "waits", sendCents: 0, on: ["re_b"] })])).toBe(
      "Nothing will be sent yet for the card refund of $80.00 raised on 2026-06-21: what Stripe refund re_b was for also has to be settled first.",
    );
  });

  it("says nothing is sent where nothing is on hold for the refund, and only goodwill leaves the debt to settle", () => {
    expect(says([], null)).toBe("This answer sends nothing. What is still owed stays owed.");
    expect(says([], other)).toBe("That card refund is closed already, and nothing else is on hold for this refund, so this answer sends nothing.");
    const option = (debt: AnswerDebt | null, rows: AnswerOutcome[]): AnswerOption => ({ debt, refusal: null, rows });
    expect(leftOwedAdvice(option(null, []))).toBe(" Settle it with Try the card again or Paid another way, if its row offers them.");
    expect(leftOwedAdvice(option(null, [does({})]))).toBe("");
    expect(leftOwedAdvice(option(other, []))).toBe("");
  });

  it("MUTATION: tells two card refunds of one amount and one day apart by the time", () => {
    expect(debtName(mine, [mine, other], words)).toBe("card refund of $80.00 raised on 2026-06-20");
    const sameDay = { ...other, raisedAt: "2026-06-20T04:00:00.000Z" };
    expect(debtName(mine, [mine, sameDay], words)).toBe("card refund of $80.00 raised on 2026-06-20T01:00");
    expect(debtName(mine, [mine, { ...sameDay, amountCents: 5_000 }], words)).toBe("card refund of $80.00 raised on 2026-06-20");
  });
});
