import { describe, expect, it, vi } from "vitest";

// Shown in the two Xero panels, so nothing here may reach the database client.
vi.mock("@/lib/prisma", () => {
  throw new Error("the refusals and their explanation must not reach the database client");
});
vi.mock("server-only", () => {
  throw new Error("the refusals and their explanation must not import a server-only module");
});

import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE } from "@/lib/xero-operation-error-codes";
import * as refusals from "@/lib/xero-supplementary-invoice-refusals";
import { xeroSyncErrorFields } from "@/lib/xero-sync-error-text";

const OPERATION_ID = "cmoperation0000000000example";
const { withCard, withOtherChanges, ...texts } = refusals;

/** Every sentence of the module: a new one is tested the day it is added. */
const REASONS = Object.entries(texts).flatMap(([name, reason]): Array<[string, string]> => {
  if (typeof reason === "string") return [[name, reason]];
  return (["larger", "stored"] as const).map((other) => [`${name} (${other})`, reason(OPERATION_ID, other, "cmoperation0000000000marked")]);
});

const SHOWN = REASONS.flatMap(([name, reason]) => [
  [name, reason],
  [`${name}, with the card sentences`, withCard(reason)],
  [`${name}, with the other changes`, withOtherChanges(reason, ["change_1", "change_2"])],
  [`${name}, with both`, withCard(withOtherChanges(reason, ["change_1", "change_2"]))],
]);

/** What the row records of a stop, then what the panel makes of it (it redacts again). */
function shown(message: string, lastErrorMessage?: string) {
  const stopped = Object.assign(new Error(message), { code: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE });
  const recorded = xeroSyncErrorFields(stopped, lastErrorMessage);
  return explainXeroFailure({ code: recorded.lastErrorCode, message: redactSensitiveText(recorded.lastErrorMessage), entityType: "INVOICE" });
}

describe("a stopped extra invoice, as the officer reads it (ALP-1125, INV-PAY-183)", () => {
  it("covers the refusals of the gate and of Retry", () => {
    expect(REASONS.length).toBeGreaterThanOrEqual(24);
    expect(SHOWN.some(([, message]) => /already paid/.test(message!))).toBe(true);
  });

  it.each(SHOWN)("%s is shown whole, and never as paid, stale or timed out", (_name, message) => {
    const explanation = shown(message!);
    expect(explanation.kind).toBe("INVOICE_STOPPED");
    expect(explanation.whatItMeans).toBe(message);
    expect(`${explanation.headline} ${explanation.nextStep}`).not.toMatch(/already fully paid|nothing more is needed|clear the row|lost track|did not answer|Retry in background/i);
  });

  it.each(SHOWN)("%s is shown whole on the queued retry's own row too", (_name, message) => {
    const wrapped = `Retry of Xero operation ${OPERATION_ID} (INVOICE CREATE) failed: ${message!.replace(/\.\s*$/, "")}. The original operation is still FAILED.`;
    expect(shown(message!, wrapped)).toMatchObject({ kind: "INVOICE_STOPPED", whatItMeans: wrapped });
  });

  it("says so where the reason itself was lost, and invents none", () => {
    for (const message of ["", "[REDACTED]"]) {
      const explanation = explainXeroFailure({ code: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE, message, entityType: "INVOICE" });
      expect(explanation.kind).toBe("INVOICE_STOPPED");
      expect(explanation.whatItMeans).toBe("The reason was not recorded.");
    }
  });

  it("does not send the officer away from an unanswered invoice believing the app will send no other", () => {
    expect(refusals.MAY_BE_IN_XERO_REASON(OPERATION_ID)).not.toMatch(/will not send another/);
  });

  // ALP-1179: a Retry pressed while they look could otherwise still send the app's own beside theirs.
  it.each(REASONS.filter(([, reason]) => /by hand (?:in Xero|only|for)|raising one by hand|invoice by hand/.test(reason)))("%s says to mark the change's failed operations before raising anything by hand", (_name, reason) => {
    expect(reason).toMatch(/^.*Before you raise anything by hand, press Mark non-replayable on every failed operation for (?:this|those) booking changes?/);
  });

  it("puts the mark before the look in Xero, and the resolve last", () => {
    const said = ["press Mark non-replayable", "Then check Xero", "raise by hand only what is missing", "Once the full amount is billed, mark every failed operation"].map((step) => refusals.RAISE_ONLY_WHAT_IS_MISSING.indexOf(step));
    expect(said.every((at) => at >= 0)).toBe(true);
    expect([...said].sort((left, right) => left - right)).toEqual(said);
  });

  it("MUTATION: says what becomes of an amount settled after a mark: billed alone or left to an officer, never added to the marked part", () => {
    for (const said of [refusals.MARK_BEFORE_RAISING, refusals.MARK_BEFORE_RAISING_FOR_CHANGES]) {
      expect(said).toContain("so that none of them can be sent again beside yours");
      expect(said).toMatch(/An amount settled after that on (?:the same change|one of them) is billed on an invoice of its own or left to an officer in the booking's history, never added to the part you marked\. Check Xero for what the app sent\.$/);
    }
    for (const reason of Object.values(REASONS).map(([, text]) => text)) expect(reason).not.toMatch(/the app cannot send (?:one|its own)|can still be billed at the full total/);
  });

  it("MUTATION: a mark on another amount never reads as money already billed: the officer looks, and bills that part too where nothing was raised (ALP-1258)", () => {
    const reason = refusals.RETRY_BESIDE_OFFICER_MARKED_REASON(OPERATION_ID);
    expect(reason).toMatch(/^An officer marked an earlier Xero invoice .* retrying this one could bill it twice\. Look in Xero first for what was billed by hand\. If nothing was raised for that part, it is still to be billed by hand too\. /);
    expect(reason.endsWith(refusals.RAISE_ONLY_WHAT_IS_MISSING)).toBe(true);
    // Either mark on the smaller one would now stop the larger one it is being sent to.
    expect(refusals.RETRY_THE_OTHER_REASON(OPERATION_ID, "larger")).toContain("Do not mark this one first, in either way");
  });

  it("keeps the Retry of a row whose way out is a Retry", () => {
    for (const reason of [refusals.RETRY_THE_OTHER_REASON(OPERATION_ID, "larger"), refusals.CLAIM_ENDED_REASON, refusals.GATE_NOT_PASSED_REASON, refusals.CHANGED_MEANWHILE_REASON]) expect(reason).not.toContain("non-replayable");
    expect(refusals.ALREADY_IN_XERO_REASON).toContain("mark nothing non-replayable for that");
    expect(refusals.MARK_BEFORE_RAISING).toContain("Leave a PARTIAL one");
  });
});
