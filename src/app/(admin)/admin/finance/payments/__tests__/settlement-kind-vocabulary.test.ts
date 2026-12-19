import { describe, expect, it } from "vitest";

import { settlementFilters } from "@/lib/admin-operational-state";
import { findMcpAction } from "@/lib/mcp/catalogue";

import { settlementFilterLabel, settlementKindChip, settlementKindLabel } from "../_payment-chips";

const KINDS = settlementFilters.filter((value) => value !== "all");

// ALP-1009: a settlement kind added to `settlementFilters` (as `otherRefund`
// was) must reach every place that names one: the row's chip, the Settlement
// filter's option, and the `list_payments` description an AI app reads.
// The chip and label fall back to "None" for a kind they do not know, so a
// missing case would print a refund as no settlement at all.
describe("every settlement kind is named on the payments list and to an AI app (ALP-1009)", () => {
  it("gives each kind its own chip label and filter option", () => {
    expect(new Set(KINDS.map(settlementKindLabel)).size).toBe(KINDS.length);
    expect(new Set(KINDS.map(settlementFilterLabel)).size).toBe(KINDS.length);
  });

  it.each(KINDS.filter((kind) => kind !== "none"))("%s has a chip of its own, not the fallback for no settlement", (kind) => {
    expect(settlementKindChip(kind).tone).not.toBe(settlementKindChip("none").tone);
  });

  it("names the two refund kinds by whether the refund went to a card", () => {
    expect(settlementKindLabel("cardRefund")).toBe("Card refund");
    expect(settlementKindLabel("otherRefund")).toBe("Refund or credit");
    expect(settlementFilterLabel("cardRefund")).toBe("Card refund");
    expect(settlementFilterLabel("otherRefund")).toBe("Refund or credit (not to card)");
    expect(settlementFilterLabel("all")).toBe("All settlements");
  });

  // The shape's source comment never reaches a client; the catalogue summary
  // is what an AI app is told, so a kind it omits is a kind it cannot read.
  it.each(KINDS)("the list_payments summary an AI app reads names %s", (kind) => {
    const summary = findMcpAction("list_payments")?.summary ?? "";
    expect(summary).toContain(`\`${kind}\``);
  });

  it("the list_payments summary says cardRefund is a card payment's refund only", () => {
    const summary = findMcpAction("list_payments")?.summary ?? "";
    expect(summary).toMatch(/`cardRefund` is a refund of a card payment only/);
    expect(summary).toMatch(/`otherRefund` is a refund of any other payment/);
  });
});
