import { describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, readStripeFeeInputGstCents } from "@/lib/member-money";

// #4997: the journal's input GST on one Stripe fee, as the Xero fee poster claims it. A debit is GST claimed on a fee
// Stripe kept (positive, Stripe's sign); a credit is GST given back with a fee Stripe returned (negative).

function dbHolding(event: { journal: { lines: Array<{ side: "DEBIT" | "CREDIT"; amountCents: number }> } | null } | null) {
  const findUnique = vi.fn().mockResolvedValue(event);
  return { db: { memberMoneyEvent: { findUnique } } as never, findUnique };
}

describe("readStripeFeeInputGstCents", () => {
  it("reads a charge fee's input-GST debit as positive, by the fee's own event key and only its INPUT_GST lines", async () => {
    const { db, findUnique } = dbHolding({ journal: { lines: [{ side: "DEBIT", amountCents: 86 }] } });
    await expect(readStripeFeeInputGstCents(db, "txn_charge")).resolves.toBe(86);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventKey: memberMoneyEventKeys.stripeFee("txn_charge") },
      select: { journal: { select: { lines: expect.objectContaining({ where: { account: "INPUT_GST" } }) } } },
    }));
  });

  it("reads a refunded fee's input-GST credit as negative, so it is never claimed as GST paid", async () => {
    const { db } = dbHolding({ journal: { lines: [{ side: "CREDIT", amountCents: 16 }] } });
    await expect(readStripeFeeInputGstCents(db, "txn_refund")).resolves.toBe(-16);
  });

  it("nets lines on both sides, and reads zero when the R16 put the tax on Stripe fees", async () => {
    expect(await readStripeFeeInputGstCents(dbHolding({ journal: { lines: [{ side: "DEBIT", amountCents: 86 }, { side: "CREDIT", amountCents: 6 }] } }).db, "txn_1")).toBe(80);
    expect(await readStripeFeeInputGstCents(dbHolding({ journal: { lines: [] } }).db, "txn_1")).toBe(0);
  });

  it("answers null when the journal holds no R16 for the fee", async () => {
    expect(await readStripeFeeInputGstCents(dbHolding(null).db, "txn_1")).toBeNull();
    expect(await readStripeFeeInputGstCents(dbHolding({ journal: null }).db, "txn_1")).toBeNull();
  });
});
