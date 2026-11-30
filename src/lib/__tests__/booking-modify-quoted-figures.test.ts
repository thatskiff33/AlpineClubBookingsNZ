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
  requireEditQuotedFigures,
} from "@/lib/edit-quoted-figures";

const figures = {
  newFinalPriceCents: 10000,
  priceDiffCents: -12000,
  changeFeeCents: 0,
  netChargeCents: -12000,
  unpaidAskOffsetCents: 2000,
  refundOfferCents: 5000,
  creditOfferCents: 8000,
  appliedCreditGiveBackCents: 1500,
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
    const { unpaidAskOffsetCents, refundOfferCents, creditOfferCents, appliedCreditGiveBackCents, ...price } = figures;
    const settlementOptions = { cardRefundAmountCents: refundOfferCents, accountCreditAmountCents: creditOfferCents };
    expect(
      editQuotedFigures(price, { reduction: { offsetCents: unpaidAskOffsetCents }, settlementOptions, appliedCreditGiveBackCents }),
    ).toEqual(figures);
    // No options: nothing captured to return, or an increase.
    expect(
      editQuotedFigures(price, { reduction: { offsetCents: 0 }, settlementOptions: null, appliedCreditGiveBackCents: 0 }),
    ).toEqual({ ...price, unpaidAskOffsetCents: 0, refundOfferCents: 0, creditOfferCents: 0, appliedCreditGiveBackCents: 0 });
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
    const fresh = { ...figures, [field]: figures[field] + 1 };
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
