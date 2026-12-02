// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@/lib/__tests__/support/club-time-render";
import { expectSoundOutline, headingOutline } from "@/lib/__tests__/support/heading-outline";
import {
  STORED_H1_TEXT,
  STORED_H2_TEXT,
  storedInstructionWithH1,
} from "@/lib/__tests__/support/stored-heading-one";

/**
 * #5218 and #5345 (`INV-PUB-006`): an administrator can put Heading 1 and
 * Heading 2 in the lodge instructions. Each screen shows a document under a
 * level-2 section title, so the author's headings nest one level below it (h3,
 * h4) and never add a second level-1 heading. The documents come from the real
 * reader (`getSanitizedLodgeInstructions`) over a stored row, so these fail if
 * the reader stops nesting them.
 */

const mocks = vi.hoisted(() => ({ lodgeInstructionFindMany: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: { lodgeInstruction: { findMany: mocks.lodgeInstructionFindMany } },
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
}));

import { getSanitizedLodgeInstructions } from "@/lib/lodge-instructions";
import LodgeInstructionsPage from "../(authenticated)/lodge-instructions/page";
import { HutLeaderInstructionsClient } from "../(website-dynamic)/hut-leader-instructions/hut-leader-instructions-client";
import { KioskLodgeInstructions } from "@/components/kiosk-lodge-instructions";
import { LodgeRules } from "@/components/lodge-display/modules/lodge-rules";
import type { DisplayState } from "@/lib/lodge-display-state";

async function readerDocuments() {
  return getSanitizedLodgeInstructions();
}

function stubDocumentsFetch(documents: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ documents })),
  );
}

beforeEach(() => {
  mocks.lodgeInstructionFindMany.mockResolvedValue([storedInstructionWithH1()]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The author's two headings, one and two levels below the section title. */
const NESTED_AUTHOR_HEADINGS = [
  { level: 3, name: STORED_H1_TEXT },
  { level: 4, name: STORED_H2_TEXT },
];

/** The reader pages' outline: the page h1, each document's h2, and the author's headings under the first. */
const READER_PAGE_OUTLINE = [
  { level: 1, name: "Lodge Instructions" },
  { level: 2, name: "Opening the Lodge" },
  ...NESTED_AUTHOR_HEADINGS,
  { level: 2, name: "Closing the Lodge" },
  { level: 2, name: "Day-to-Day Running" },
];

describe("headings in stored lodge instructions", () => {
  it("/lodge-instructions nests them under the section title", async () => {
    stubDocumentsFetch(await readerDocuments());
    render(<LodgeInstructionsPage />);

    await screen.findByRole("heading", { name: STORED_H1_TEXT });
    expect(headingOutline()).toEqual(READER_PAGE_OUTLINE);
    expectSoundOutline("Lodge Instructions");
  });

  it("/hut-leader-instructions nests them under the section title once the PIN is accepted", async () => {
    stubDocumentsFetch(await readerDocuments());
    render(<HutLeaderInstructionsClient assignmentId="assignment-1" />);

    await userEvent.type(screen.getByLabelText("Kiosk PIN"), "123456");
    fireEvent.submit(screen.getByRole("button", { name: "View instructions" }).closest("form")!);

    await screen.findByRole("heading", { name: STORED_H1_TEXT });
    expect(headingOutline()).toEqual(READER_PAGE_OUTLINE);
    expectSoundOutline("Lodge Instructions");
  });

  it("the kiosk nests them under its Lodge Instructions heading", async () => {
    stubDocumentsFetch(await readerDocuments());
    render(<KioskLodgeInstructions date="2026-07-01" />);

    // The section title is a level-2 heading even while collapsed; the kiosk
    // page's date is the one h1 above it.
    expect(headingOutline()).toEqual([{ level: 2, name: "Lodge Instructions" }]);

    // Both disclosure buttons report their state (aria-expanded).
    const sectionToggle = screen.getByRole("button", { name: /lodge instructions/i });
    expect(sectionToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(sectionToggle);
    expect(sectionToggle).toHaveAttribute("aria-expanded", "true");

    const documentToggle = await screen.findByRole("button", { name: /opening/i });
    expect(documentToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(documentToggle);
    expect(documentToggle).toHaveAttribute("aria-expanded", "true");

    await screen.findByRole("heading", { name: STORED_H1_TEXT });
    expect(headingOutline()).toEqual([
      { level: 2, name: "Lodge Instructions" },
      ...NESTED_AUTHOR_HEADINGS,
    ]);
  });

  it("the lobby display's rules card nests them under the card title", async () => {
    const documents = await readerDocuments();
    const state = {
      rules: documents.map((doc) => ({ title: doc.title, html: doc.contentHtml })),
    } as DisplayState;
    render(<LodgeRules state={state} />);

    // Only the OPEN document has content, so it is the only card. The wall's
    // h1 is the lodge name in its header (display-screen.test.tsx).
    expect(headingOutline()).toEqual([
      { level: 2, name: "›Opening the Lodge" },
      ...NESTED_AUTHOR_HEADINGS,
    ]);
  });
});
