// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TokenCatalogueSections, menuForClub } from "@/components/admin/token-help-dialog";
import { ClubIdentityProvider } from "@/components/club-identity-provider";
import { clubIdentity } from "@/config/club-identity";
import { DEFAULT_HUT_LEADER_LABEL } from "@/config/hut-leader-label";
import { adminMenuPath } from "@/lib/admin-menu-path";
import {
  HTML_TOKEN_CATALOGUE,
  resolveTokenDescription,
} from "@/lib/token-catalogue";

// The hut-leader token's help points at the Hut Leaders page. The sidebar
// names that page with the club's own term (#3976), so the help must too
// (ALP-909; INV-CONFIG-001): the path is built when the help is shown, from
// the label the provider holds, never once when the catalogue loads.
function renderHelp(hutLeaderLabel: string) {
  render(
    <ClubIdentityProvider value={{ ...clubIdentity, hutLeaderLabel }}>
      <TokenCatalogueSections context="lodge-instructions" />
    </ClubIdentityProvider>,
  );
  const sentence = screen.getByText(/Manage who currently holds the role under/);
  return sentence.textContent ?? "";
}

describe("token help: the hut-leader direction", () => {
  it("names the Hut Leaders page with the club's own term, as the menu does", () => {
    const text = renderHelp("Lodge Leader");
    expect(text).toContain(
      `under ${adminMenuPath("hut-leaders", { hutLeaderLabel: "Lodge Leader" })}.`,
    );
    expect(text).toMatch(/ → Lodge Leaders\./);
    expect(text).not.toContain("Hut Leaders");
  });

  it("keeps the club's term even when a description passes its own options", () => {
    const menu = menuForClub("Lodge Leader");
    expect(menu("hut-leaders", { hutLeaderLabel: "Warden" })).toMatch(/ → Lodge Leaders$/);
    // Its other options still pass through.
    expect(menu("hut-leaders", { within: ["Roster"] })).toMatch(/ → Lodge Leaders → Roster$/);
  });

  it("names the page by the default term when the club has set none", () => {
    // The default is given outright: `clubIdentity` reads the local club config,
    // which a developer's machine may set to something else.
    const text = renderHelp(DEFAULT_HUT_LEADER_LABEL);
    expect(text).toMatch(/ → Hut Leaders\./);
    expect(text).toContain(`under ${adminMenuPath("hut-leaders")}.`);
  });
});

describe("resolveTokenDescription", () => {
  const hutLeader = HTML_TOKEN_CATALOGUE.find((t) => t.token === "hut-leader")!;

  it("hands the menu wording to a description that is a function", () => {
    const text = resolveTokenDescription(hutLeader, (id) => `<${id}>`);
    expect(text).toContain("under <hut-leaders>.");
  });

  it("returns a plain description unchanged, never calling the menu", () => {
    const plain = HTML_TOKEN_CATALOGUE.find((t) => typeof t.description === "string")!;
    const text = resolveTokenDescription(plain, () => {
      throw new Error("a plain description never reads the menu");
    });
    expect(text).toBe(plain.description);
  });
});
