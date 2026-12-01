import { describe, expect, it } from "vitest";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { editPriceChangedMessage } from "@/components/edit-booking/edit-price-changed";
import type { EditQuotedFigures } from "@/lib/edit-quoted-figures";

/** A reduction the member was shown refunding to their card or crediting, before a dispute opened. */
const PREVIEWED: EditQuotedFigures = {
  newFinalPriceCents: 5000,
  priceDiffCents: -5000,
  changeFeeCents: 0,
  netChargeCents: -5000,
  unpaidAskOffsetCents: 0,
  refundOfferCents: 2500,
  creditOfferCents: 4000,
  appliedCreditGiveBackCents: 0,
  quotedRefundRoute: "CARD",
};

describe("editPriceChangedMessage: where the money goes (PR #5634 review, INV-MOD-064)", () => {
  it("names a dispute hold that opened after the preview, when no amount moved", () => {
    expect(editPriceChangedMessage(PREVIEWED, { ...PREVIEWED, quotedRefundRoute: "HELD_FOR_DISPUTE" }, CLUB_FORMAT_TEST)).toBe(
      "What comes back changed since you previewed it: a payment dispute now holds the money, so the treasurer returns it and no account credit is given. Review the new figures and save again.",
    );
  });

  it("names a card refund that became a bank transfer", () => {
    expect(editPriceChangedMessage(PREVIEWED, { ...PREVIEWED, quotedRefundRoute: "BANK_TRANSFER" }, CLUB_FORMAT_TEST)).toBe(
      "What comes back changed since you previewed it: the refund now comes back by bank transfer. Review the new figures and save again.",
    );
  });

  it("names a bank transfer that became a card refund, in the card refund's one wording", () => {
    const bank = { ...PREVIEWED, quotedRefundRoute: "BANK_TRANSFER" as const };
    expect(editPriceChangedMessage(bank, PREVIEWED, CLUB_FORMAT_TEST)).toBe(
      "What comes back changed since you previewed it: the refund now comes back to your card. Review the new figures and save again.",
    );
  });
});
