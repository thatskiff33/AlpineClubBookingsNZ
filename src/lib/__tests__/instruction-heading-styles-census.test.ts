import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { sanitizePageContentHtml } from "../page-content-html";
import { INSTRUCTION_HTML_CLASSES } from "@/components/instruction-html-classes";

/**
 * #5345 (`INV-PUB-006`, `INV-SSOT`): the lodge-instructions reader nests an
 * author's headings with `headingPlacement: "underSectionTitle"`, and three
 * stylesheets style the levels that come out. This census asks the sanitiser
 * which levels it can emit, rather than restating them, and checks each
 * stylesheet has a rule for every one. If the mapping changes, a stylesheet
 * that misses a new level fails here instead of rendering it unstyled.
 */

const ROOT = process.cwd();

function readSource(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), "utf8");
}

/** Every heading level the sanitiser emits under a section title, whatever level a document starts at. */
function emittedSectionHeadingLevels(): number[] {
  const levels = new Set<number>();
  for (let start = 1; start <= 6; start += 1) {
    let html = "";
    for (let level = start; level <= 6; level += 1) {
      html += `<h${level}>L${level}</h${level}>`;
    }
    const output = sanitizePageContentHtml(html, { headingPlacement: "underSectionTitle" });
    for (const match of output.matchAll(/<h([1-6])[\s>]/g)) {
      levels.add(Number(match[1]));
    }
  }
  return [...levels].sort((a, b) => a - b);
}

/** The literal class string a constant holds in a source file. */
function classStringConstant(relativePath: string, name: string): string {
  const match = readSource(relativePath).match(
    new RegExp(`const ${name} =\\s*"([^"]*)"`),
  );
  if (!match) throw new Error(`${name} not found in ${relativePath}`);
  return match[1];
}

/** The heading levels a `.display-rules-body` rule in display.css names. */
function displayRulesBodyHeadingLevels(): Set<number> {
  const css = readSource("src/app/display/display.css");
  const levels = new Set<number>();
  for (const rule of css.matchAll(/([^{}]*\.display-rules-body[^{}]*)\{/g)) {
    for (const heading of rule[1].matchAll(/\bh([1-6])\b/g)) {
      levels.add(Number(heading[1]));
    }
  }
  return levels;
}

function utilityLevels(classes: string): Set<number> {
  return new Set(Array.from(classes.matchAll(/\[&_h([1-6])\]:/g), (m) => Number(m[1])));
}

describe("instruction heading styles cover every level the sanitiser emits (#5345)", () => {
  const emitted = emittedSectionHeadingLevels();

  it("the sanitiser emits h3 to h6 under a section title", () => {
    // Pins the census's own input: an empty or shifted list would pass every
    // check below vacuously.
    expect(emitted).toEqual([3, 4, 5, 6]);
  });

  it.each([
    ["the reader pages' INSTRUCTION_HTML_CLASSES", () => utilityLevels(INSTRUCTION_HTML_CLASSES)],
    [
      "the kiosk's KIOSK_HTML_CLASSES",
      () =>
        utilityLevels(
          classStringConstant("src/components/kiosk-lodge-instructions.tsx", "KIOSK_HTML_CLASSES"),
        ),
    ],
    ["the lobby display's .display-rules-body rules", displayRulesBodyHeadingLevels],
  ])("%s style every emitted level", (_name, styledLevels) => {
    const styled = styledLevels();
    expect(emitted.filter((level) => !styled.has(level))).toEqual([]);
  });
});
