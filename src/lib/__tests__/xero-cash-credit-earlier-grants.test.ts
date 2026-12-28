import { describe, expect, it, vi } from "vitest";
import { earlierOwnMoneyGrantsByDocument } from "@/lib/xero-cash-credit-earlier-grants";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

/**
 * ALP-1205 (`INV-PAY-187`): one grant named by deductions on two overpayments,
 * part of whose own credit an officer deducted too. Real PostgreSQL proof:
 * "named on two overpayments…" in `xero-cash-credit-duplicate-warnings.realdb.test.ts`.
 */
const documents = ["older", "newer"].map((id) => ({ id, xeroContactId: "contact", documentDate: new Date("2026-06-01T00:00:00.000Z") }));

const named = (document: string, cents: number, status = "APPROVED") => ({
  id: `${document}-${cents}`, amountCents: -cents, status,
  overlapXeroCashCredit: { id: document, kind: "OVERPAYMENT", documentDate: documents[0]!.documentDate, totalCents: 40_000, remainingCents: 40_000 },
});

/** A $300.00 grant on its own credit note, and an officer's $150.00 deduction off that note. */
const read = async (overlapMarks: ReturnType<typeof named>[], correction: "COMPLETED" | "RESERVED") => {
  const at = new Date("2026-06-20T00:00:00.000Z");
  const db = {
    member: { findMany: vi.fn(async () => [{ id: "m1", xeroContactId: "contact" }]) },
    adminCreditAdjustmentRequest: { findMany: vi.fn(async () => [{
      id: "grant", memberId: "m1", amountCents: 30_000, ownMoneyReceiptAccount: null, status: "APPROVED", reviewedAt: at, createdAt: at, ownMoneyGrantConfirmation: null,
      approvedCredit: { id: "lot", xeroCreditNoteId: "note", xeroCashCreditId: null, createdAt: at }, overlapMarks,
    }]) },
    memberCredit: { findMany: vi.fn()
      .mockResolvedValueOnce([{ xeroCreditNoteId: "note" }])
      .mockResolvedValueOnce([{ memberId: "m1", xeroCreditNoteId: "note", amountCents: -15_000, deductionCorrectionLine: { correction: { status: correction } } }]),
      // Nobody is merged while these are read.
      groupBy: vi.fn(async () => [{ memberId: "m1", _count: { _all: 2 } }]) },
  };
  const byDocument = await earlierOwnMoneyGrantsByDocument(db as never, documents);
  return documents.map(({ id }) => byDocument!.get(id)!.map(({ roomCents, adviceCents, namedHereCents }) => ({ roomCents, adviceCents, namedHereCents }))[0]);
};

describe("a grant named on two overpayments, with half its own credit deducted too", () => {
  it("holds back and resolves each cent left on one overpayment only, the older deduction first", async () => {
    expect(await read([named("older", 10_000), named("newer", 15_000)], "COMPLETED")).toEqual([
      { roomCents: 10_000, adviceCents: 0, namedHereCents: 10_000 },
      { roomCents: 5_000, adviceCents: 0, namedHereCents: 5_000 },
    ]);
  });

  it("while that deduction's Xero correction is queued, frees no room to convert but already asks to resolve each cent once", async () => {
    expect(await read([named("older", 10_000), named("newer", 15_000)], "RESERVED")).toEqual([
      { roomCents: 15_000, adviceCents: 0, namedHereCents: 10_000 },
      { roomCents: 20_000, adviceCents: 0, namedHereCents: 5_000 },
    ]);
  });

  it("gives a deduction still waiting for approval none of them", async () => {
    expect(await read([named("older", 10_000, "PENDING"), named("newer", 15_000)], "COMPLETED")).toEqual([
      { roomCents: 0, adviceCents: 0, namedHereCents: 0 },
      { roomCents: 15_000, adviceCents: 0, namedHereCents: 15_000 },
    ]);
  });
});
