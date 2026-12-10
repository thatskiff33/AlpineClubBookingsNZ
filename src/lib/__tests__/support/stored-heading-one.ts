import { expect } from "vitest";

/**
 * A stored lodge-instructions body whose author used Heading 1 and Heading 2,
 * and what every surface that reads it must hand back (#5218, #5345;
 * `INV-PUB-006`).
 *
 * One copy, so the screen test (`instruction-screen-headings.test.tsx`), the
 * three instruction routes and the lobby display state all mean the same thing
 * by "the author's headings nest under the section title".
 */

/** The stored Heading 1's text, for tests that look the nested heading up by name. */
export const STORED_H1_TEXT = "Arriving at the lodge";

/** The stored Heading 2's text. */
export const STORED_H2_TEXT = "Turning the power on";

const STORED_WITH_H1 = `<h1>${STORED_H1_TEXT}</h1><h2>${STORED_H2_TEXT}</h2><p>Flip the main switch.</p>`;

/** The stored row, as `prisma.lodgeInstruction.findMany` returns it. */
export function storedInstructionWithH1() {
  return {
    key: "OPEN" as const,
    contentHtml: STORED_WITH_H1,
    updatedAt: new Date("2026-06-10T00:00:00Z"),
    lodgeId: null,
  };
}

/**
 * Every screen shows a document under a level-2 section title, so the author's
 * Heading 1 comes back as an h3 and Heading 2 as an h4, and no level-1 or
 * level-2 heading is left in the HTML.
 */
export function expectStoredHeadingsNested(html: string) {
  expect(html).not.toMatch(/<h[12][\s>]/i);
  expect(html).toContain(`<h3>${STORED_H1_TEXT}</h3>`);
  expect(html).toContain(`<h4>${STORED_H2_TEXT}</h4>`);
}
