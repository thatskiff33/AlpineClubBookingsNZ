import { describe, expect, it } from "vitest";
import {
  CARD_TITLE_OPEN,
  headingClassification,
  lineOf,
  read,
  SOURCE_FILES,
} from "./support/card-title-source";

/**
 * #4951 (`INV-PUB-006`) — every `CardTitle` classifies itself.
 *
 * The owner decided on #2796 (D1) that every card title says whether it is a
 * heading and at what level: `headingLevel={1…6}`, or `headingLevel="none"`
 * when the call site has looked and decided it is not part of the outline.
 * The card-title sweeps (#5216) classified every title, area by area, under a
 * falling baseline; at zero the prop became required by the type, so leaving
 * it out no longer compiles.
 *
 * This census is the second line: it reads the source, so it also catches a
 * spelling the type lets through (`headingLevel={undefined}` in a file the
 * typecheck does not see) and names the line. It stays at zero; there is no
 * baseline to raise.
 */

function unclassifiedCardTitles(): string[] {
  const sites: string[] = [];
  for (const file of SOURCE_FILES) {
    const source = read(file);
    for (const match of source.matchAll(CARD_TITLE_OPEN)) {
      if (headingClassification(match[1] ?? "") === "omitted") {
        sites.push(`${file}:${lineOf(source, match.index)}`);
      }
    }
  }
  return sites;
}

describe("every CardTitle declares a heading level or \"none\" (#4951)", () => {
  it("no CardTitle omits headingLevel", () => {
    const unclassified = unclassifiedCardTitles();
    expect(
      unclassified,
      "Give each of these CardTitles a headingLevel from its page's real " +
        "outline: 1 when the card is the page's whole content and nothing else " +
        "renders an h1 in that state, 2 under an existing h1, and \"none\" when " +
        "it is not a heading at all (INV-PUB-006; docs/ARCHITECTURE.md, \"Card " +
        "titles and heading semantics\"):\n" +
        unclassified.join("\n")
    ).toEqual([]);
  });

  it("scans a tree that actually contains what it claims to", () => {
    // A census that silently finds nothing passes for the wrong reason.
    expect(SOURCE_FILES.length).toBeGreaterThan(100);
    const titles = SOURCE_FILES.flatMap((file) => [...read(file).matchAll(CARD_TITLE_OPEN)]);
    expect(titles.length).toBeGreaterThan(300);
  });
});

describe("headingClassification reads every spelling a call site can use", () => {
  it.each([
    ["", "omitted"],
    [' className="text-sm"', "omitted"],
    [" headingLevel={1}", "heading"],
    [" headingLevel={ 2 } className=\"x\"", "heading"],
    [' headingLevel="none"', "none"],
    [' headingLevel={"none"}', "none"],
    [" headingLevel={level}", "heading"],
    [" headingLevel={undefined}", "omitted"],
    [" headingLevel={ null }", "omitted"],
    [' headingLevel="undefined"', "heading"],
  ] as const)("%j is %s", (attrs, expected) => {
    expect(headingClassification(attrs)).toBe(expected);
  });
});
