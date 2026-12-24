import { describe, expect, it, vi } from "vitest";
import { foldMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold";

/** Two captured rows, $200 then $100, the older with $150 already recorded back. */
const rows = () => [
  { id: "older", amountCents: 20000, refundedAmountCents: 15000 },
  { id: "newer", amountCents: 10000, refundedAmountCents: 0 },
];

async function fold(status: string, options?: { acceptFullyRefunded?: boolean }, heldBack?: ReadonlyMap<string, number>) {
  const read = vi.fn(rows);
  const placed: Array<[string, number]> = [];
  await foldMirrorRefundIntoLedger(
    { status, refundedAmountCents: 25000 },
    read,
    (row, cents) => {
      const took = Math.min(cents, row.amountCents - row.refundedAmountCents);
      placed.push([row.id, took]);
      return took;
    },
    heldBack,
    options,
  );
  return { placed, reads: read.mock.calls.length };
}

describe("folding a mirror-only refund onto the captured rows (#1491, ALP-1068)", () => {
  it("places what no row shows oldest first, each row up to what it will take", async () => {
    expect((await fold("PARTIALLY_REFUNDED")).placed).toEqual([["older", 5000], ["newer", 5000]]);
  });

  it("leaves the cents something else still owes on a row", async () => {
    expect((await fold("PARTIALLY_REFUNDED", undefined, new Map([["older", 5000], ["newer", 8000]]))).placed).toEqual([["newer", 2000]]);
  });

  it("MUTATION (ALP-1068) folds a payment refunded in full only when the caller says so: the group cancel does not", async () => {
    expect(await fold("REFUNDED")).toEqual({ placed: [], reads: 0 });
    expect(await fold("REFUNDED", {})).toEqual({ placed: [], reads: 0 });
    expect((await fold("REFUNDED", { acceptFullyRefunded: true })).placed).toEqual([["older", 5000], ["newer", 5000]]);
  });

  it.each(["SUCCEEDED", "PENDING", "FAILED"])("never folds a %s payment, even then", async (status) => {
    expect(await fold(status, { acceptFullyRefunded: true })).toEqual({ placed: [], reads: 0 });
  });
});
