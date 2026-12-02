import { describe, expect, it } from "vitest";
import { batchModifySchema } from "@/lib/booking-modify-request";
import {
  modifyQuoteSchema,
  OVERRIDE_DATE_ONLY_FIELDS,
  isDateOnlyOverrideViolation,
} from "@/lib/booking-modify-quote-request";
import {
  assertEditQuotedFigures,
  EditFiguresRequiredError,
  EditPriceChangedError,
  editQuotedFigures,
  editQuotedRefundRoute,
  requireEditQuotedFigures,
} from "@/lib/edit-quoted-figures";

const price = { newFinalPriceCents: 10000, priceDiffCents: -12000, changeFeeCents: 0, netChargeCents: -12000 };
const figures = {
  ...price,
  unpaidAskOffsetCents: 2000,
  refundOfferCents: 5000,
  creditOfferCents: 8000,
  appliedCreditGiveBackCents: 1500,
  quotedRefundRoute: "CARD" as const,
};
// The settlement options' route flags for a member's own card payment, no dispute.
const CARD_OPTIONS = {
  cardRefundAmountCents: 0,
  accountCreditAmountCents: 0,
  returnsToOrganiser: false,
  organiserRefundByBankTransfer: false,
  refundByBankTransfer: false,
  refundHeldForDispute: false,
};
// What a page served before #5516 sends: the price alone.
const priceOnly = { newFinalPriceCents: 10000, priceDiffCents: -12000, changeFeeCents: 0, netChargeCents: -12000 };

describe("booking edit approval (#4924)", () => {
  it("keeps each linked booking's accepted figures on the save request", () => {
    const linkedQuotedFigures = [{ bookingId: "dependent", figures }];
    const parsed = batchModifySchema.parse({ checkIn: "2026-08-01", quotedFigures: figures, linkedQuotedFigures });
    expect(parsed).toMatchObject({ quotedFigures: figures, linkedQuotedFigures });
  });

  it("reads price-only figures from an older page as none, so the save asks for a reload (#5516)", () => {
    const parsed = batchModifySchema.parse({
      checkIn: "2026-08-01",
      quotedFigures: priceOnly,
      linkedQuotedFigures: [{ bookingId: "dependent", figures: priceOnly }],
    });
    expect(parsed.quotedFigures).toBeUndefined();
    expect(parsed.linkedQuotedFigures).toBeUndefined();
    expect(() => requireEditQuotedFigures(parsed)).toThrow(EditFiguresRequiredError);
  });

  it("asks for a reload when only a linked booking's figures are price-only (#5516)", () => {
    const parsed = batchModifySchema.parse({
      checkIn: "2026-08-01",
      quotedFigures: figures,
      linkedQuotedFigures: [{ bookingId: "dependent", figures: priceOnly }],
    });
    expect(parsed.quotedFigures).toEqual(figures);
    expect(parsed.linkedQuotedFigures).toBeUndefined();
    expect(() => requireEditQuotedFigures({ ...parsed, hostingCoverageLinkedMove: { choice: "MOVE_BOTH" } })).toThrow(
      EditFiguresRequiredError,
    );
  });

  it("reads the split off the edit's one ask read, its options and its give-back (#5516)", () => {
    const { unpaidAskOffsetCents, refundOfferCents, creditOfferCents, appliedCreditGiveBackCents } = figures;
    const settlementOptions = { ...CARD_OPTIONS, cardRefundAmountCents: refundOfferCents, accountCreditAmountCents: creditOfferCents };
    expect(
      editQuotedFigures(price, { reduction: { offsetCents: unpaidAskOffsetCents }, settlementOptions, appliedCreditGiveBackCents }),
    ).toEqual(figures);
    // No options: nothing captured to return, or an increase.
    expect(
      editQuotedFigures(price, { reduction: { offsetCents: 0 }, settlementOptions: null, appliedCreditGiveBackCents: 0 }),
    ).toEqual({ ...price, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0, quotedRefundRoute: "NONE" as const });
  });

  it("binds where the money goes: organiser, bank transfer, dispute hold, card or none (PR #5634 review)", () => {
    expect(editQuotedRefundRoute(null)).toBe("NONE");
    expect(editQuotedRefundRoute(CARD_OPTIONS)).toBe("CARD");
    expect(editQuotedRefundRoute({ ...CARD_OPTIONS, refundHeldForDispute: true })).toBe("HELD_FOR_DISPUTE");
    expect(editQuotedRefundRoute({ ...CARD_OPTIONS, refundByBankTransfer: true })).toBe("BANK_TRANSFER");
    // The save's hold needs a card to return to, so a bank transfer is never held.
    expect(editQuotedRefundRoute({ ...CARD_OPTIONS, refundByBankTransfer: true, refundHeldForDispute: true })).toBe("BANK_TRANSFER");
    expect(editQuotedRefundRoute({ ...CARD_OPTIONS, returnsToOrganiser: true })).toBe("ORGANISER_CARD");
    expect(editQuotedRefundRoute({ ...CARD_OPTIONS, returnsToOrganiser: true, organiserRefundByBankTransfer: true })).toBe(
      "ORGANISER_BANK_TRANSFER",
    );
    // A dispute opening between preview and save moves no amount, yet refuses the save.
    const held = editQuotedFigures(price, {
      reduction: { offsetCents: 2000 },
      settlementOptions: { ...CARD_OPTIONS, cardRefundAmountCents: 5000, accountCreditAmountCents: 8000, refundHeldForDispute: true },
      appliedCreditGiveBackCents: 1500,
    });
    expect(held).toEqual({ ...figures, quotedRefundRoute: "HELD_FOR_DISPUTE" });
    expect(() => assertEditQuotedFigures(figures, held)).toThrow(EditPriceChangedError);
  });

  it("derives every preview field without redefining it", () => {
    for (const key of Object.keys(modifyQuoteSchema.shape) as Array<keyof typeof modifyQuoteSchema.shape>) {
      expect(batchModifySchema.shape[key], key).toBe(modifyQuoteSchema.shape[key]);
    }
  });

  it.each(OVERRIDE_DATE_ONLY_FIELDS)("refuses %s on a date-only override", (field) => {
    expect(isDateOnlyOverrideViolation({ [field]: field === "removePromoCode" ? true : ["change"] })).toBe(true);
  });

  it.each([{ applyCreditCents: 0 }, { otherLodgeId: null }])("refuses falsy elections: %j", (data) => {
    expect(isDateOnlyOverrideViolation(data)).toBe(true);
  });

  it("allows dates and empty change lists", () => {
    expect(isDateOnlyOverrideViolation({ checkIn: "2026-08-01", addGuests: [], promoCode: "" })).toBe(false);
  });

  it.each(Object.keys(figures) as Array<keyof typeof figures>)("compares %s independently", (field) => {
    // Cents move by one; the route (the fixture's "CARD") becomes another route.
    const value = figures[field];
    const fresh = { ...figures, [field]: typeof value === "number" ? value + 1 : "BANK_TRANSFER" };
    expect(fresh[field]).not.toBe(value);
    expect(() => assertEditQuotedFigures(figures, fresh)).toThrow(EditPriceChangedError);
    try { assertEditQuotedFigures(figures, fresh); } catch (error) {
      expect(error).toMatchObject({ figures: fresh });
    }
  });

  it("accepts matching figures and the temporary old-client window", () => {
    expect(() => assertEditQuotedFigures(figures, { ...figures })).not.toThrow();
    expect(() => assertEditQuotedFigures(undefined, figures)).not.toThrow();
  });
});
