/**
 * THE "TURNING ON AI DIAGNOSTICS" GUIDE QUOTES THE SCREEN, AND THE SCREEN'S OWN WORDS
 * ARE WHAT IT QUOTES (ALP-947).
 *
 * A guide keyed to on-screen wording is only useful while the words match. Each phrase
 * below is read from the constant or component the screen renders, and the guide must
 * carry it verbatim; the cost figures are derived from the metering constants, so a
 * price change or a different round limit fails here until the guide is updated.
 */

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

// `ai-diagnostics-usage` reaches Prisma for its metering functions; only its constants
// are read here.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  AI_ASSISTANT_DEFAULT_MONTHLY_BUDGET_CENTS,
  AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE,
  AI_DIAGNOSTICS_MAX_MONTHLY_BUDGET_CENTS,
} from "@/config/ai-spend";
import { adminHref } from "@/lib/admin-hubs";
import { adminMenuPath, adminPageLabelById } from "@/lib/admin-menu-path";
import { AI_DIAGNOSTICS_DISCLOSURE } from "@/lib/ai-diagnostics-disclosure";
import {
  DIAGNOSTICS_BLOCKER_OPERATOR_STEPS,
  DIAGNOSTICS_PAGE_ANCHOR_LABELS,
  DIAGNOSTICS_PAGE_ANCHORS,
} from "@/lib/ai-diagnostics-blockers";
import {
  DIAGNOSTICS_MAX_TOOL_ROUNDS,
  WORST_CASE_ROUNDTRIP_CENTS,
} from "@/lib/ai-diagnostics-usage";
import { ANTHROPIC_KEY_STATE_LABELS } from "@/lib/anthropic-key-slots";
import { DIAGNOSTICS_ASK_BLOCKED_COPY } from "@/lib/diagnostics/answer/contract";
import {
  DIAGNOSTICS_NO_PAGE_CONTEXT_COPY,
  DIAGNOSTICS_RECORD_BUTTON_LABEL,
} from "@/lib/diagnostics/consent-copy";

const read = (file: string) =>
  fs.readFileSync(path.join(process.cwd(), file), "utf8");

const flat = (text: string) => text.replace(/\s+/g, " ");
// Line-wrapped prose is compared as one line.
const GUIDE_SOURCE = read("docs/guides/ai-diagnostics.md");
const GUIDE = flat(GUIDE_SOURCE);

const BUDGET_CARD =
  "src/app/(admin)/admin/system/ai-diagnostics/_components/diagnostics-budget-card.tsx";
const STATUS_PAGE = "src/app/(admin)/admin/system/ai-diagnostics/page.tsx";

describe("the guide quotes the words the screens show", () => {
  const steps = DIAGNOSTICS_BLOCKER_OPERATOR_STEPS;
  const keyAnchorLabel =
    DIAGNOSTICS_PAGE_ANCHOR_LABELS[DIAGNOSTICS_PAGE_ANCHORS.key];
  const budgetAnchorLabel =
    DIAGNOSTICS_PAGE_ANCHOR_LABELS[DIAGNOSTICS_PAGE_ANCHORS.budget];
  const blocked = DIAGNOSTICS_ASK_BLOCKED_COPY;

  // [what the guide quotes, the on-screen string it is taken from]
  const QUOTES: ReadonlyArray<readonly [string, string]> = [
    [AI_DIAGNOSTICS_DISCLOSURE.acknowledgementLabel, AI_DIAGNOSTICS_DISCLOSURE.acknowledgementLabel],
    [AI_DIAGNOSTICS_DISCLOSURE.acknowledgementRequired, AI_DIAGNOSTICS_DISCLOSURE.acknowledgementRequired],
    [steps.credential_not_configured.sentence, steps.credential_not_configured.sentence],
    ["The monthly budget is zero, so no question can be answered.", steps.budget_not_set.sentence],
    [
      "The saved Anthropic API key can no longer be read, because the app's encryption settings changed.",
      steps.credential_needs_reentry.sentence,
    ],
    ["The club's settings could not be read just now", steps.module_flags_unreadable.sentence],
    ["Setup could not be checked just now", steps.resolve_error.sentence],
    [keyAnchorLabel, keyAnchorLabel],
    [budgetAnchorLabel, budgetAnchorLabel],
    [`Open ${adminPageLabelById("modules")}`, steps.module_off.action?.label ?? ""],
    [AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE, steps.budget_not_set.sentence.replace("Someone", "someone")],
    [blocked.not_configured.message, blocked.not_configured.message],
    [blocked.not_ready.message, blocked.not_ready.message],
    ["Diagnostics has reached this month's spending limit", blocked.budget_exhausted.message],
    ["Anthropic rejected the API key saved for Diagnostics", blocked.provider_key_rejected.message],
    [DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.heading, DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.heading],
    ...(["not_configured", "saved", "needs_reentry"] as const).map(
      (state) => [ANTHROPIC_KEY_STATE_LABELS[state], ANTHROPIC_KEY_STATE_LABELS[state]] as const,
    ),
  ];

  it.each(QUOTES)("quotes %s", (quote, source) => {
    expect(source).toContain(quote);
    expect(GUIDE).toContain(flat(quote));
  });

  it("quotes the strings only a page or card carries, from the files that render them", () => {
    const SOURCES: ReadonlyArray<readonly [string, string]> = [
      ["Module settings saved.", "src/app/(admin)/admin/settings/modules/page.tsx"],
      ["Switch the module on first", "src/config/modules.ts"],
      ["Not ready yet", STATUS_PAGE],
      ["Ready to use", STATUS_PAGE],
      ["What is still needed", STATUS_PAGE],
      ["Record lookups", "src/app/(admin)/admin/system/ai-diagnostics/_components/record-lookups-status.tsx"],
      ["Saved. The key is write-only and never shown again.", "src/components/admin/anthropic-api-key-card.tsx"],
      ["Save API key", "src/components/admin/anthropic-api-key-card.tsx"],
      ["Spent this month", BUDGET_CARD],
      ["Questions asked", BUDGET_CARD],
      ["The monthly budget is not shown to your admin role.", BUDGET_CARD],
      ["AI Diagnostics is switched off", "src/components/help-widget/diagnostics-view.tsx"],
      ["Confirm it's you", "src/components/confirm-its-you.tsx"],
    ];
    for (const [quote, file] of SOURCES) {
      expect(flat(read(file)), `${file} no longer carries "${quote}"`).toContain(flat(quote));
      expect(GUIDE, `the guide no longer quotes "${quote}"`).toContain(flat(quote));
    }
  });
});

describe("the guide's cost figures come from the metering constants", () => {
  const dollars = (cents: number) => `NZ$${(cents / 100).toFixed(2)}`;

  it("states the round limit, the held-back amount and the worst-case question", () => {
    expect(GUIDE).toContain(`up to ${DIAGNOSTICS_MAX_TOOL_ROUNDS} round trips`);
    expect(GUIDE).toContain(`holds back ${WORST_CASE_ROUNDTRIP_CENTS} cents`);
    expect(GUIDE).toContain(
      `**${dollars(WORST_CASE_ROUNDTRIP_CENTS * DIAGNOSTICS_MAX_TOOL_ROUNDS)}**`,
    );
    expect(GUIDE).toContain(`under ${dollars(WORST_CASE_ROUNDTRIP_CENTS)} cannot start`);
  });

  it("states the suggested starting budget as the AI help assistant's default, and the ceiling", () => {
    expect(GUIDE).toContain(
      `suggested first month: NZ$${AI_ASSISTANT_DEFAULT_MONTHLY_BUDGET_CENTS / 100}**`,
    );
    // The ceiling is in the club's currency, so the guide gives the number with no
    // currency symbol and says whose currency it is.
    const ceiling = (AI_DIAGNOSTICS_MAX_MONTHLY_BUDGET_CENTS / 100).toLocaleString("en-NZ", {
      minimumFractionDigits: 2,
    });
    expect(GUIDE).toContain(`${ceiling} in the club's currency`);
    expect(GUIDE).not.toContain(`$${ceiling}`);
  });

  it("says Spent this month is the app's estimate, not the provider's invoice", () => {
    expect(GUIDE).toMatch(/Spent this month\*\* is the app's own estimate/);
    expect(GUIDE).toContain("It is not Anthropic's invoice");
  });

  it("does not invent a typical cost: it says none has been measured", () => {
    expect(GUIDE).toContain("No typical figure has been measured");
  });
});

describe("the guide calls the record control what the screen shows (ALP-947)", () => {
  it("says the stethoscope is a small icon and gives its accessible name", () => {
    expect(DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.body).toContain("stethoscope icon");
    expect(GUIDE).toContain("stethoscope icon");
    expect(GUIDE).toContain(`"${DIAGNOSTICS_RECORD_BUTTON_LABEL}" button`);
  });

  it("does not claim record lookups never change what can be answered", () => {
    expect(GUIDE).not.toContain("Nothing to do; the next deploy fixes it");
    expect(GUIDE).not.toMatch(/never changes it: questions are answered either way/);
    expect(GUIDE).toContain("needs a lookup");
  });

  it("does not hard-code the currency label of the budget box", () => {
    expect(GUIDE).not.toContain("**Monthly budget (NZD)**");
  });
});

describe("the AI Diagnostics docs name the page where the menu puts it (ALP-947)", () => {
  const PAGE_PATH = adminHref("ai-diagnostics");
  const MENU_PATH = adminMenuPath("ai-diagnostics");

  it("serves the page where the docs say it is", () => {
    expect(PAGE_PATH).toBe("/admin/system/ai-diagnostics");
    expect(MENU_PATH).toBe("Admin → Help & system → AI Diagnostics");
    expect(flat(GUIDE_SOURCE)).toContain(MENU_PATH);
    expect(GUIDE_SOURCE).toContain(PAGE_PATH);
  });

  it.each([
    "docs/ai-diagnostics/README.md",
    "docs/ai-diagnostics/ux.md",
    "docs/ai-diagnostics/deployment.md",
    "docs/guides/modules.md",
    "docs/UX_FLOW_MAP.md",
  ])("%s has no stale hub name or bare old page path", (file) => {
    const source = read(file);
    expect(source).not.toContain("Monitoring & Support");
    if (file === "docs/ai-diagnostics/ux.md") {
      expect(source).not.toContain("`/admin/ai-diagnostics`");
    }
  });

  it("UPGRADING.md never sends an officer to a menu path that lacks the hub", () => {
    expect(read("docs/UPGRADING.md")).not.toContain("Admin → AI Diagnostics");
  });
});
