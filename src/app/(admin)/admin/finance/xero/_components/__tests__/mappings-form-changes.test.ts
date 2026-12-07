import { describe, expect, it } from "vitest";
import {
  mappingsFormChanged,
  mappingsFormRequests,
  mappingsSaveRequests,
  saveBodyChanged,
  type MappingsForm,
} from "../mappings-form-changes";
import type { AccountMappings, HutFeeMap } from "../types";

// What the Account Mappings form counts as a change (#5735): the gate on its
// Save, and the body each route is sent.

const WINTER = "type-full_WINTER_ADULT";
const SUMMER = "type-full_SUMMER_ADULT";

describe("mappingsSaveRequests — the hut-fee grid", () => {
  const saved = { [WINTER]: { itemCode: "HUT-A" }, [SUMMER]: { itemCode: "HUT-B" } };
  /** Whether a save would send the item-code route for this grid alone. */
  function hutFeeGridChanged(snapshot: HutFeeMap, current: HutFeeMap) {
    const accounts = {} as AccountMappings;
    return mappingsSaveRequests({
      accounts: { saved: accounts, current: accounts },
      hutFees: { saved: snapshot, current },
      joiningFees: { saved: {}, current: {} },
    }).itemCodes !== null;
  }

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

  // INV-SSOT (#5750 review): the save sends each cell whole, so the check
  // reads the save body whole. A comparison that listed `itemCode` would let
  // a field added to a cell later be sent without ever enabling Save.
  it("is true for a change to a cell field the check does not name", () => {
    const withNewField = { ...saved, [WINTER]: { ...saved[WINTER], trackingOption: "North" } };
    expect(hutFeeGridChanged(saved, withNewField)).toBe(true);
    expect(hutFeeGridChanged(withNewField, structuredClone(withNewField))).toBe(false);
  });
});

describe("saveBodyChanged — the account mappings", () => {
  const saved = {
    goodwillWriteOffs: { code: "429", itemCode: null },
    hutFeeRefundItem: { code: null, itemCode: "REF" },
  } as unknown as AccountMappings;

  it("is false for the same codes, and treats a missing row as unset", () => {
    expect(saveBodyChanged(saved, structuredClone(saved))).toBe(false);
    const withUnsetRow = { ...saved, stripeFees: { code: null, itemCode: null } } as AccountMappings;
    expect(saveBodyChanged(saved, withUnsetRow)).toBe(false);
    expect(saveBodyChanged(withUnsetRow, saved)).toBe(false);
  });

  it("treats a missing field and a null field as the same unset", () => {
    const withoutItemCode = { ...saved, goodwillWriteOffs: { code: "429" } } as unknown as AccountMappings;
    expect(saveBodyChanged(saved, withoutItemCode)).toBe(false);
  });

  it("is false for the same rows in another order", () => {
    const reordered = { hutFeeRefundItem: saved.hutFeeRefundItem, goodwillWriteOffs: saved.goodwillWriteOffs };
    expect(saveBodyChanged(saved, reordered)).toBe(false);
  });

  it("is true for a changed account code or a changed credit-note item code", () => {
    expect(saveBodyChanged(saved, { ...saved, goodwillWriteOffs: { code: "200", itemCode: null } })).toBe(true);
    expect(saveBodyChanged(saved, { ...saved, hutFeeRefundItem: { code: null, itemCode: null } })).toBe(true);
  });

  // INV-SSOT (#5750 review): the save sends each row whole, so the check reads
  // each row whole. A comparator that listed `code` and `itemCode` would let a
  // field added to a mapping row later be sent without ever enabling Save.
  it("is true for a change to a field the check does not name", () => {
    const withNewField = { ...saved, goodwillWriteOffs: { code: "429", itemCode: null, trackingOption: "North" } };
    expect(saveBodyChanged(saved, withNewField)).toBe(true);
    expect(saveBodyChanged(withNewField, structuredClone(withNewField))).toBe(false);
  });
});

describe("saveBodyChanged — the joining-fee item codes", () => {
  it("is false for the same codes, and treats a missing row as unset", () => {
    expect(saveBodyChanged({ ADULT: { itemCode: "J" } }, { ADULT: { itemCode: "J" } })).toBe(false);
    expect(saveBodyChanged({}, { ADULT: { itemCode: null } })).toBe(false);
  });

  it("is true for an added, an edited and a cleared code", () => {
    expect(saveBodyChanged({}, { ADULT: { itemCode: "J" } })).toBe(true);
    expect(saveBodyChanged({ ADULT: { itemCode: "J" } }, { ADULT: { itemCode: "K" } })).toBe(true);
    expect(saveBodyChanged({ ADULT: { itemCode: "J" } }, { ADULT: { itemCode: null } })).toBe(true);
  });

  it("is true for a change to a field the check does not name", () => {
    expect(saveBodyChanged({ ADULT: { itemCode: "J" } }, { ADULT: { itemCode: "J", taxType: "NONE" } })).toBe(true);
  });
});

describe("mappingsSaveRequests", () => {
  const accounts = { goodwillWriteOffs: { code: "429", itemCode: null } } as unknown as AccountMappings;
  const hutFees = { [WINTER]: { itemCode: "HUT-A" } };
  const joiningFees = { ADULT: { itemCode: "J" } };
  const unchanged = {
    accounts: { saved: accounts, current: accounts },
    hutFees: { saved: hutFees, current: hutFees },
    joiningFees: { saved: joiningFees, current: joiningFees },
  };

  it("has nothing to send for an unchanged form", () => {
    expect(mappingsSaveRequests(unchanged)).toEqual({ accounts: null, itemCodes: null });
  });

  it("sends the whole account form, and only it, when an account changed", () => {
    const current = { ...accounts, goodwillWriteOffs: { code: "200", itemCode: null } };
    expect(mappingsSaveRequests({ ...unchanged, accounts: { saved: accounts, current } })).toEqual({
      accounts: current,
      itemCodes: null,
    });
  });

  it("sends the hut-fee save body and the joining fees, and only them, when either changed", () => {
    expect(mappingsSaveRequests({ ...unchanged, hutFees: { saved: hutFees, current: {} } })).toEqual({
      accounts: null,
      itemCodes: { hutFees: { [WINTER]: null }, entranceFees: joiningFees },
    });
    const cleared = { ADULT: { itemCode: null } };
    expect(mappingsSaveRequests({ ...unchanged, joiningFees: { saved: joiningFees, current: cleared } })).toEqual({
      accounts: null,
      itemCodes: { hutFees, entranceFees: cleared },
    });
  });
});

// INV-SSOT (#5752): the Save gate is read off the bodies the save sends, so a
// field added to an account mapping or a joining-fee row later reaches the
// request and enables Save together, without either naming it.
describe("mappingsFormChanged — the Save gate is what the save sends", () => {
  const saved: MappingsForm = {
    accounts: { goodwillWriteOffs: { code: "429", itemCode: null } } as unknown as AccountMappings,
    hutFees: { [WINTER]: { itemCode: "HUT-A" } },
    joiningFees: { ADULT: { itemCode: "J" } },
  };

  it("is false for the saved form", () => {
    expect(mappingsFormChanged(saved, structuredClone(saved))).toBe(false);
  });

  it("a new field on an account mapping is in the account body and enables Save", () => {
    const current = {
      ...saved,
      accounts: { goodwillWriteOffs: { code: "429", itemCode: null, trackingOption: "North" } } as unknown as AccountMappings,
    };
    const requests = mappingsFormRequests(saved, current);
    expect(requests.accounts).toEqual(current.accounts);
    expect(requests.itemCodes).toBeNull();
    expect(mappingsFormChanged(saved, current)).toBe(true);
  });

  it("a new field on a joining-fee row is in the item-code body and enables Save", () => {
    const current = { ...saved, joiningFees: { ADULT: { itemCode: "J", taxType: "NONE" } } };
    const requests = mappingsFormRequests(saved, current);
    expect(requests.itemCodes?.entranceFees).toEqual(current.joiningFees);
    expect(requests.accounts).toBeNull();
    expect(mappingsFormChanged(saved, current)).toBe(true);
  });
});
