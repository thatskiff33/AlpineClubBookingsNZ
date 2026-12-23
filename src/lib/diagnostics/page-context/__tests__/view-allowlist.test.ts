/**
 * NARROWING THE BROWSER'S RAW VIEW STATE (#2816). Extracted from the ask route
 * unchanged (ALP-947), so these cases pin the behaviour it had there: the filter can
 * only narrow what reaches the selector parser, never widen it.
 */

import { describe, expect, it } from "vitest";

import type { MatchedDiagnosticsRoute } from "../match";
import { allowlistDiagnosticsView } from "../view-allowlist";
import { DIAGNOSTICS_PAGE_CONTEXT_BOUNDS } from "../types";

const matched = {
  route: {
    key: "synthetic",
    tabs: ["overview", "payment-pending"],
    steps: ["one"],
    statuses: ["payment-pending"],
    errorCodes: ["e-1"],
    filterKeys: ["q", "lodge"],
  },
} as unknown as MatchedDiagnosticsRoute;

describe("allowlistDiagnosticsView", () => {
  it("returns nothing without a matched route or a view", () => {
    expect(allowlistDiagnosticsView(null, { tab: "overview" })).toEqual({});
    expect(allowlistDiagnosticsView(matched, undefined)).toEqual({});
  });

  it("normalises enum casing to the registry's tokens and drops unknown ones", () => {
    expect(
      allowlistDiagnosticsView(matched, {
        tab: "OVERVIEW",
        status: "PAYMENT_PENDING",
        step: "two",
        errorCode: "nope",
      }),
    ).toEqual({ tab: "overview", status: "payment-pending" });
  });

  it("keeps only declared filter keys, trimmed, and drops unusable values", () => {
    const tooLong = "x".repeat(DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.filterValueMaxChars + 1);
    expect(
      allowlistDiagnosticsView(matched, {
        filters: {
          q: "  smith  ",
          lodge: tooLong,
          page: "2",
        },
      }),
    ).toEqual({ filters: { q: "smith" } });
    expect(
      allowlistDiagnosticsView(matched, {
        filters: { q: "a\u0085b", lodge: "   " },
      }),
    ).toEqual({});
  });

  it("stops at the filter count bound", () => {
    const wide = {
      route: {
        ...matched.route,
        filterKeys: Array.from({ length: DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.maxFilters + 2 }, (_, i) => `k${i}`),
      },
    } as unknown as MatchedDiagnosticsRoute;
    const filters = Object.fromEntries(wide.route.filterKeys.map((key) => [key, "v"]));
    const out = allowlistDiagnosticsView(wide, { filters });
    expect(Object.keys(out.filters ?? {})).toHaveLength(DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.maxFilters);
  });
});
