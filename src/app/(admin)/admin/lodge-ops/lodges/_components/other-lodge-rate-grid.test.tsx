// @vitest-environment jsdom

import { describe, expect, it } from "vitest";

import { ClubFormatProvider } from "@/components/club-format-provider";
import { render, screen } from "@/lib/__tests__/support/club-time-render";
import { OTHER_LODGE_RATE_FIELDS, type OtherLodgeRateField } from "@/lib/other-lodges";

import { OtherLodgeRateGrid } from "./other-lodge-rate-grid";

/*
  The non-member rates are the Alpine Central Server's New Zealand dollars
  (`SERVER_RATE_CURRENCY`), not the club's currency (#5748), so the heading
  says NZD for every club, a euro club included.
*/
const rates = Object.fromEntries(
  OTHER_LODGE_RATE_FIELDS.map((field) => [field, ""]),
) as Record<OtherLodgeRateField, string>;

describe("other-lodge rate grid currency (#5748)", () => {
  it.each([
    ["an NZD club (en-NZ)", "NZD", "en-NZ"],
    ["a euro club (de-DE)", "EUR", "de-DE"],
  ])("labels the rates NZD for %s", (_name, currencyCode, locale) => {
    render(
      <ClubFormatProvider currencyCode={currencyCode} locale={locale}>
        <OtherLodgeRateGrid rates={rates} onRateChange={() => {}} />
      </ClubFormatProvider>,
    );
    expect(
      screen.getByText("Non-member rates per person per night (NZD, incl. GST)"),
    ).toBeTruthy();
    expect(screen.queryByText(/EUR/)).toBeNull();
  });
});
