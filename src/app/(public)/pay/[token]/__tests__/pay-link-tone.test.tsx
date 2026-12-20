import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EXPECTED_NARRATIVE_TONE } from "@/lib/__tests__/support/expected-narrative-tones";
import { NarrativeCard } from "../pay-link-presentation";

/**
 * The pay link's card draws every narrative state in the tone the shared map
 * gives it (`booking-narrative-tone.ts`; `INV-SSOT-001`, `INV-PAY-177`), the
 * tone the booking page's banner draws it in
 * (`booking-status-banners-tone.test.tsx`). The card takes no tone of its own
 * to pass, so the page cannot choose a different one. Before the two shared a
 * map, a declined request was amber here and red on the booking page.
 */
function cardTone(state: string) {
  const html = renderToStaticMarkup(
    <NarrativeCard narrative={{ state, headline: "Headline", message: "Message", nextStep: "Next step" }} />,
  );
  const drawn = /<div data-tone="(\w+)" class="([^"]*)"/.exec(html);
  return { tone: drawn?.[1], className: drawn?.[2] ?? "" };
}

describe("the pay link card's tone for each narrative state (#4069 stage 2, ALP-1040)", () => {
  it.each(Object.entries(EXPECTED_NARRATIVE_TONE))("draws %s as %s", (state, tone) => {
    const card = cardTone(state);
    expect(card.tone).toBe(tone);
    expect(card.className).toContain(`text-${tone}-11`);
  });
});
