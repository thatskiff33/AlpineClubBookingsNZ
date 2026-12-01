import { describe, expect, it, vi } from "vitest";

// The read module reaches the Prisma client through the give-back read; the guards under test are pure.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { assertOfficerWorkPartyCorrectionCall } from "@/lib/booking-batch-work-party-correction";
import { assertFinishedStayCorrectionCall } from "@/lib/booking-finished-stay-correction";
import { EditPriceChangedError } from "@/lib/edit-quoted-figures";
import { settledAsQuoted } from "@/lib/edit-quoted-figures-read";

const bound = {
  newFinalPriceCents: 10000,
  priceDiffCents: -12000,
  changeFeeCents: 0,
  netChargeCents: -12000,
  unpaidAskOffsetCents: 2000,
  refundOfferCents: 5000,
  creditOfferCents: 8000,
  appliedCreditGiveBackCents: 1500,
  quotedRefundRoute: "CARD" as const,
};

describe("settledAsQuoted (#5516, INV-MOD-064)", () => {
  it("passes a settlement whose give-back matches the bound figure", () => {
    const settled = { appliedCreditGivenBackCents: 1500, refundHeldForDispute: false };
    expect(settledAsQuoted(bound, settled)).toBe(settled);
  });

  it("refuses a give-back that moved under the ledger key, reporting the settled figure", () => {
    const moved = { appliedCreditGivenBackCents: 1499, refundHeldForDispute: false };
    expect(() => settledAsQuoted(bound, moved)).toThrow(EditPriceChangedError);
    try { settledAsQuoted(bound, moved); } catch (error) {
      expect(error).toMatchObject({ figures: { ...bound, appliedCreditGiveBackCents: 1499 } });
    }
  });

  it("refuses a dispute hold the settlement's own read found after the options read (PR #5634 review)", () => {
    const held = { appliedCreditGivenBackCents: 1500, refundHeldForDispute: true };
    expect(() => settledAsQuoted(bound, held)).toThrow(EditPriceChangedError);
    try { settledAsQuoted(bound, held); } catch (error) {
      expect(error).toMatchObject({ figures: { ...bound, quotedRefundRoute: "HELD_FOR_DISPUTE" } });
    }
  });

  it("passes a hold the preview already showed, and refuses one that went away", () => {
    const heldBound = { ...bound, quotedRefundRoute: "HELD_FOR_DISPUTE" as const };
    const held = { appliedCreditGivenBackCents: 1500, refundHeldForDispute: true };
    expect(settledAsQuoted(heldBound, held)).toBe(held);
    expect(() => settledAsQuoted(heldBound, { ...held, refundHeldForDispute: false })).toThrow(EditPriceChangedError);
  });

  it("does not compare with no quote", () => {
    const moved = { appliedCreditGivenBackCents: 0, refundHeldForDispute: true };
    expect(settledAsQuoted(undefined, moved)).toBe(moved);
  });
});

describe("a quote never meets an untiered give-back (#5516 review)", () => {
  const officerCall = { hasCallerTransaction: true, actorRole: "ADMIN" };

  it("refuses preview figures on a finished-stay correction at the batch entry", () => {
    expect(() => assertFinishedStayCorrectionCall({ ...officerCall, adminOverride: false, quotedFigures: true })).toThrow(
      /carries no preview figures/,
    );
    expect(() => assertFinishedStayCorrectionCall({ ...officerCall, adminOverride: false, quotedFigures: false })).not.toThrow();
  });

  it("refuses preview figures on a work-party correction at the batch entry", () => {
    expect(() =>
      assertOfficerWorkPartyCorrectionCall({ ...officerCall, inputKeys: ["promoCodes", "quotedFigures"] }),
    ).toThrow(/not: quotedFigures/);
  });
});

describe("the batch entry wires the finished-stay refusal to the request's figures (PR #5634 review)", () => {
  /** A transaction that fails the test on any read: the refusal must come first. */
  const untouchable = new Proxy({}, {
    get(_target, key) {
      throw new Error(`the refusal read ${String(key)} first`);
    },
  });

  it("refuses a finished-stay correction carrying preview figures before any read", async () => {
    const { modifyBookingBatch } = await import("@/lib/booking-batch-modification-service");
    await expect(modifyBookingBatch({
      bookingId: "booking-finished",
      actor: { id: "officer", role: "ADMIN" as never },
      input: { quotedFigures: bound } as never,
      ipAddress: "127.0.0.1",
      tx: untouchable as never,
      preTransaction: {} as never,
      finishedStayCorrection: { changeRequestId: "request-1" } as never,
    } as never)).rejects.toThrow(/carries no preview figures/);
  });
});
