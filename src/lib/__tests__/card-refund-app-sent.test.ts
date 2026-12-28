/** ALP-1203 (`INV-PAY-190`): what the app says it sent of a card refund, where an officer said a person refunded some or all of it by hand. */
import { describe, expect, it, vi } from "vitest";
import { assertCutRestSent, readAppSent } from "@/lib/card-refund-app-sent";

const slice = (amountCents: number, madeRefundId?: string) => ({ paymentTransactionId: "txn-1", amountCents, ...(madeRefundId ? { madeRefundId } : {}) });
const sent = (plan: ReturnType<typeof slice>[], byHand: string[]) =>
  readAppSent({ cardRefundDashboardAnswer: { findMany: vi.fn(async () => byHand.map((stripeRefundId) => ({ stripeRefundId }))) } } as never, plan);

describe("what the app sent of a card refund", () => {
  it("is all of it where nobody refunded any by hand", async () => {
    expect(await sent([slice(8_000, "re_app")], [])).toMatchObject({ cents: 8_000, part: false });
  });

  it("is the rest where a person refunded part of it", async () => {
    expect(await sent([slice(3_000, "re_app"), slice(5_000, "re_x")], ["re_x"])).toEqual({ cents: 3_000, part: true, madeByHand: new Set(["re_x"]) });
  });

  it("MUTATION: tells one a person refunded whole as it always was: the member has it", async () => {
    expect(await sent([slice(8_000, "re_x")], ["re_x"])).toMatchObject({ cents: 8_000, part: false });
  });
});

describe("closing a superseded charge that holds nothing more", () => {
  const cutFrom = [{ paymentTransactionId: "txn-1", amountCents: 8_000, stripeKey: "whole" }];

  it("is refused while the rest an answer cut was never sent, so it stays owed", () => {
    expect(() => assertCutRestSent([{ ...slice(3_000), cutFrom }, { ...slice(5_000, "re_x"), cutFrom }])).toThrow(/rest of this refund was never sent/);
  });

  it("goes on where the rest was sent, or nothing was cut", () => {
    expect(() => assertCutRestSent([{ ...slice(3_000, "re_app"), cutFrom }, { ...slice(5_000, "re_x"), cutFrom }])).not.toThrow();
    expect(() => assertCutRestSent([slice(8_000)])).not.toThrow();
  });
});
