import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { settlementFilters } from "@/lib/admin-operational-state";

import { settlementFilterLabel, settlementKindChip, settlementKindLabel } from "../_payment-chips";

const KINDS = settlementFilters.filter((value) => value !== "all");

// ALP-1009: a settlement kind added to `settlementFilters` (as `otherRefund`
// was) must reach every place that names one: the row's chip, the Settlement
// filter's option, and the AI-app payment shape's description of the field.
// The chip and label fall back to "None" for a kind they do not know, so a
// missing case would print a refund as no settlement at all.
describe("every settlement kind is named on the payments list and in the AI-app shape (ALP-1009)", () => {
  it("gives each kind its own chip label and filter option", () => {
    expect(new Set(KINDS.map(settlementKindLabel)).size).toBe(KINDS.length);
    expect(new Set(KINDS.map(settlementFilterLabel)).size).toBe(KINDS.length);
  });

  it.each(KINDS.filter((kind) => kind !== "none"))("%s has a chip of its own, not the fallback for no settlement", (kind) => {
    expect(settlementKindChip(kind).tone).not.toBe(settlementKindChip("none").tone);
  });

  it("names the two refund kinds by whether the refund went to a card", () => {
    expect(settlementKindLabel("cardRefund")).toBe("Card refund");
    expect(settlementKindLabel("otherRefund")).toBe("Refund");
    expect(settlementFilterLabel("otherRefund")).toBe("Refund (not to card)");
    expect(settlementFilterLabel("all")).toBe("All settlements");
  });

  it.each(KINDS)("the AI-app payments shape describes %s", (kind) => {
    const shape = readFileSync(join(process.cwd(), "src/lib/connection-shapes/finance-payments.ts"), "utf8");
    expect(shape).toContain(`\`${kind}\``);
  });
});
