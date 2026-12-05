import { describe, expect, it } from "vitest";
import { hutFeeGridChanged } from "../hut-fee-grid";
import { accountMappingsChanged, joiningFeeCodesChanged } from "../mappings-form-changes";
import type { AccountMappings } from "../types";

// What the Account Mappings form counts as a change (#5735): the gate on its
// Save, and the choice of which route a save sends.

const WINTER = "type-full_WINTER_ADULT";
const SUMMER = "type-full_SUMMER_ADULT";

describe("hutFeeGridChanged", () => {
  const saved = { [WINTER]: { itemCode: "HUT-A" }, [SUMMER]: { itemCode: "HUT-B" } };

  it("is false for the saved grid, even as a new object", () => {
    expect(hutFeeGridChanged(saved, { ...saved })).toBe(false);
  });

  it("is true for an edited, an added and a cleared cell", () => {
    expect(hutFeeGridChanged(saved, { ...saved, [SUMMER]: { itemCode: "HUT-A" } })).toBe(true);
    expect(hutFeeGridChanged({ [WINTER]: saved[WINTER] }, saved)).toBe(true);
    expect(hutFeeGridChanged(saved, { [WINTER]: saved[WINTER] })).toBe(true);
  });

  it("is false for Clear all on a grid with nothing saved", () => {
    expect(hutFeeGridChanged({}, {})).toBe(false);
  });
});

describe("accountMappingsChanged", () => {
  const saved = {
    goodwillWriteOffs: { code: "429", itemCode: null },
    hutFeeRefundItem: { code: null, itemCode: "REF" },
  } as unknown as AccountMappings;

  it("is false for the same codes, and treats a missing row as unset", () => {
    expect(accountMappingsChanged(saved, structuredClone(saved))).toBe(false);
    const withUnsetRow = { ...saved, stripeFees: { code: null, itemCode: null } } as AccountMappings;
    expect(accountMappingsChanged(saved, withUnsetRow)).toBe(false);
  });

  it("is true for a changed account code or a changed credit-note item code", () => {
    expect(accountMappingsChanged(saved, { ...saved, goodwillWriteOffs: { code: "200", itemCode: null } })).toBe(true);
    expect(accountMappingsChanged(saved, { ...saved, hutFeeRefundItem: { code: null, itemCode: null } })).toBe(true);
  });
});

describe("joiningFeeCodesChanged", () => {
  it("is false for the same codes, and treats a missing row as unset", () => {
    expect(joiningFeeCodesChanged({ ADULT: { itemCode: "J" } }, { ADULT: { itemCode: "J" } })).toBe(false);
    expect(joiningFeeCodesChanged({}, { ADULT: { itemCode: null } })).toBe(false);
  });

  it("is true for an added, an edited and a cleared code", () => {
    expect(joiningFeeCodesChanged({}, { ADULT: { itemCode: "J" } })).toBe(true);
    expect(joiningFeeCodesChanged({ ADULT: { itemCode: "J" } }, { ADULT: { itemCode: "K" } })).toBe(true);
    expect(joiningFeeCodesChanged({ ADULT: { itemCode: "J" } }, { ADULT: { itemCode: null } })).toBe(true);
  });
});
