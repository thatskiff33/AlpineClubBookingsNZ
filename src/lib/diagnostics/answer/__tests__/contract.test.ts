/**
 * THE REFUSAL COPY NEVER INVITES A RELOAD (#2378; #2804, owner decision 12 Aug 2026).
 *
 * The conversation lives only in the browser (owner decision Q5 — nothing is
 * persisted), so "refresh the page" is the one suggestion that costs the operator
 * their whole investigation. `contract.ts` calls the rule "a requirement rather
 * than a style choice" over the whole blocked-copy table, and the contract review
 * (13 Aug 2026) found it enforced by nothing — in a PR that built derived censuses
 * for smaller claims, a new reason shipping with "refresh the page and try again"
 * would have passed every gate.
 *
 * The census is derived: it walks whatever entries the table HAS, so a new refusal
 * reason is covered the moment it exists. The client's own transport/session
 * sentences (the ones no server copy exists for) are held to the same rule.
 */

import { describe, expect, it } from "vitest";

import { AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE } from "@/config/ai-spend";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { ADMIN_PERMISSION_AREAS } from "@/lib/admin-permissions";
import { DIAGNOSTICS_PAGE_ANCHORS } from "@/lib/ai-diagnostics-blockers";
import { DIAGNOSTICS_ASK_BLOCKED_COPY } from "../contract";
import {
  DIAGNOSTICS_NETWORK_FAILURE_COPY,
  DIAGNOSTICS_RATE_LIMITED_COPY,
  DIAGNOSTICS_SESSION_FAILURE_COPY,
  DIAGNOSTICS_UNAVAILABLE_COPY,
} from "@/components/help-widget/use-diagnostics-chat";

const INVITES_RELOAD = /reload|refresh|f5|start (the page )?again/i;

describe("no diagnostics refusal invites a reload (#2804)", () => {
  it("holds for every entry in the server's blocked-copy table", () => {
    const entries = Object.entries(DIAGNOSTICS_ASK_BLOCKED_COPY);
    // Non-vacuity: the table exists and is the size the contract module declares.
    expect(entries.length).toBeGreaterThan(0);
    for (const [reason, copy] of entries) {
      const text = JSON.stringify(copy);
      // "you do not need to reload" states the rule and is the one permitted use.
      const stripped = text.replace(/do not need to reload( the page)?/gi, "");
      expect(stripped, `blocked copy for "${reason}" invites a reload`).not.toMatch(
        INVITES_RELOAD,
      );
    }
  });

  it("holds for the client's own transport and session sentences", () => {
    for (const copy of [
      DIAGNOSTICS_NETWORK_FAILURE_COPY,
      DIAGNOSTICS_RATE_LIMITED_COPY,
      DIAGNOSTICS_SESSION_FAILURE_COPY,
      DIAGNOSTICS_UNAVAILABLE_COPY,
    ]) {
      const stripped = copy.replace(/do not need to reload( the page)?/gi, "");
      expect(stripped, copy).not.toMatch(INVITES_RELOAD);
    }
  });
});

describe("who can fix it is named correctly (ALP-947)", () => {
  it("never sends an operator to 'support access' to add the key or finish setup", () => {
    // Only a Full Admin can save the Anthropic key (the credentials route), so
    // pointing at "support access" for it sent officers to someone who could not.
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.not_ready.nextStep).toMatch(/Full Admin/);
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.not_ready.nextStep).not.toMatch(
      /support access/i,
    );
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.not_configured.nextStep).toMatch(/Full Admin/);
  });

  it("a rejected key is its own message, distinct from 'could not be reached'", () => {
    const rejected = DIAGNOSTICS_ASK_BLOCKED_COPY.provider_key_rejected;
    expect(rejected.message).toMatch(/rejected the API key/);
    expect(rejected.message).not.toBe(
      DIAGNOSTICS_ASK_BLOCKED_COPY.provider_unavailable.message,
    );
    expect(rejected.nextStep).toMatch(/Full Admin/);
  });
});

describe("a refusal that links to the AI Diagnostics page also says where it is (ALP-947)", () => {
  it("every linkTo entry's sentence names that page, so the link and the words agree", () => {
    const linked = Object.entries(DIAGNOSTICS_ASK_BLOCKED_COPY).filter(
      ([, copy]) => copy.linkTo?.page === "ai-diagnostics",
    );
    expect(linked.length).toBeGreaterThan(0);
    for (const [reason, copy] of linked) {
      expect(copy.nextStep, reason).toContain(adminMenuPath("ai-diagnostics"));
    }
  });
});

describe("a refusal links to the section that holds its fix (ALP-947)", () => {
  it("the key refusals go to the key card and the budget refusal to the budget", () => {
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.provider_key_rejected.linkTo?.anchor).toBe(
      DIAGNOSTICS_PAGE_ANCHORS.key,
    );
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.not_configured.linkTo?.anchor).toBe(
      DIAGNOSTICS_PAGE_ANCHORS.key,
    );
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.budget_exhausted.linkTo?.anchor).toBe(
      DIAGNOSTICS_PAGE_ANCHORS.budget,
    );
    // Not-ready has no single fix, so it links to the page's status block.
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.not_ready.linkTo?.anchor).toBeUndefined();
  });
});

describe("one wording for who can change the budget (ALP-947)", () => {
  it("the budget-used-up refusal names the same person the status page and module card do", () => {
    expect(DIAGNOSTICS_ASK_BLOCKED_COPY.budget_exhausted.nextStep).toContain(
      AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE.slice(1),
    );
  });

  it("the shared phrase names the admin area by its label on the access-roles screen", () => {
    const support = ADMIN_PERMISSION_AREAS.find((area) => area.key === "support");
    expect(support).toBeDefined();
    expect(AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE).toContain(support!.label);
  });
});
