// @vitest-environment jsdom

/**
 * How a call site's font size meets the base `leading-none` of `CardTitle`,
 * `DialogTitle` and `Label` (#5601).
 *
 * Each base carries `leading-none`, and a few hundred call sites pass a bare
 * size such as `text-lg`. The rule `cn` keeps is that the size replaces the
 * base line height, so the title takes the size's own one. tailwind-merge
 * 3.7.1 briefly kept the earlier `leading-*` instead, rendering every such
 * title at line-height 1; the next major makes that the default again. These
 * cases pin the exact merged class string, so a dependency change that moves
 * it fails here rather than in a cramped wrapped title.
 */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

function cardTitleClass(className?: string): string {
  render(
    <CardTitle headingLevel="none" className={className}>
      Title
    </CardTitle>,
  );
  return screen.getByText("Title").className;
}

function dialogTitleClass(className?: string): string {
  render(
    <Dialog open>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle className={className}>Title</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  return screen.getByText("Title").className;
}

function labelClass(className?: string): string {
  render(<Label className={className}>Title</Label>);
  return screen.getByText("Title").className;
}

describe("CardTitle line height", () => {
  it.each([
    [undefined, "font-semibold leading-none tracking-tight"],
    ["text-lg", "font-semibold tracking-tight text-lg"],
    ["text-base/7", "font-semibold tracking-tight text-base/7"],
    ["leading-snug", "font-semibold tracking-tight leading-snug"],
    ["md:text-2xl", "font-semibold leading-none tracking-tight md:text-2xl"],
  ])("className %s merges to %s", (className, expected) => {
    expect(cardTitleClass(className)).toBe(expected);
  });
});

describe("DialogTitle line height", () => {
  it.each([
    [undefined, "text-lg font-semibold leading-none tracking-tight"],
    ["text-xl", "font-semibold tracking-tight text-xl"],
    ["text-base/7", "font-semibold tracking-tight text-base/7"],
    ["leading-snug", "text-lg font-semibold tracking-tight leading-snug"],
    ["md:text-2xl", "text-lg font-semibold leading-none tracking-tight md:text-2xl"],
  ])("className %s merges to %s", (className, expected) => {
    expect(dialogTitleClass(className)).toBe(expected);
  });
});

describe("Label line height", () => {
  const rest = "peer-disabled:cursor-not-allowed peer-disabled:opacity-70";
  it.each([
    [undefined, `text-sm font-medium leading-none ${rest}`],
    ["text-base", `font-medium ${rest} text-base`],
    ["text-base/7", `font-medium ${rest} text-base/7`],
    ["leading-snug", `text-sm font-medium ${rest} leading-snug`],
    ["md:text-2xl", `text-sm font-medium leading-none ${rest} md:text-2xl`],
  ])("className %s merges to %s", (className, expected) => {
    expect(labelClass(className)).toBe(expected);
  });
});

describe("cn font size against leading", () => {
  it("lets a later bare font size remove an earlier leading-*", () => {
    expect(cn("leading-6", "text-sm")).toBe("text-sm");
  });

  it("lets a later leading-* stand after a font size", () => {
    expect(cn("text-lg", "leading-none")).toBe("text-lg leading-none");
  });
});
