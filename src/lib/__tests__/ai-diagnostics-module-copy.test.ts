/**
 * THE AI DIAGNOSTICS MODULE CARD NAMES EVERY PREREQUISITE, IN PLAIN ENGLISH (ALP-947).
 *
 * The card used to say "retrieve bounded, permission-scoped operational evidence"
 * and mention two of the things that must be true before Diagnostics answers
 * anything. An officer deciding whether to switch it on needs all of them.
 */

import { describe, expect, it } from "vitest";

import { AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE } from "@/config/ai-spend";
import { MODULE_DEFINITIONS, resolveModuleDependencies } from "@/config/modules";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { ANTHROPIC_API_KEY_CARD_HEADING } from "@/lib/anthropic-key-slots";

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const card = MODULE_DEFINITIONS.aiDiagnostics;
const steps = resolveModuleDependencies(card, CLUB_FORMAT_TEST, adminMenuPath);
const all = [card.description, ...steps].join("\n");

describe("AI Diagnostics module card", () => {
  it("says what it is for, in words an officer uses", () => {
    expect(card.description).toMatch(/why a booking, member, payment or job/);
    expect(card.description).toMatch(/never changes anything/);
    // The words it used to hide behind.
    expect(all).not.toMatch(/bounded|permission-scoped|operational evidence|security model/i);
  });

  it("names every prerequisite", () => {
    // 1. The order: the setup page is not there until the module is on.
    expect(steps[0]).toMatch(/Switch the module on first/);
    expect(steps[0]).toContain(adminMenuPath("ai-diagnostics"));
    // 2. The dedicated key, who may save it, and where.
    expect(steps[1]).toContain(
      adminMenuPath("ai-diagnostics", { within: [ANTHROPIC_API_KEY_CARD_HEADING] }),
    );
    expect(steps[1]).toMatch(/different key from the AI help assistant/);
    expect(steps[1]).toMatch(/Full Admin/);
    // 3. A budget above zero, which ships at zero.
    expect(steps[2]).toMatch(/budget above zero/);
    // ...and who can change it, in the words the status page uses.
    expect(steps[2]).toContain(AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE);
    // 4. The database login, which needs nothing from the officer.
    expect(steps[3]).toMatch(/read-only database login/);
    expect(steps[3]).toMatch(/Nothing to set up/);
    // 5. How to know it worked, and where to ask.
    expect(steps[4]).toMatch(/Ready to use/);
    expect(steps[4]).toMatch(/Help button/);
  });

  it("tells the officer about the data tick before they meet it", () => {
    expect(steps[0]).toMatch(/Anthropic/);
  });
});
