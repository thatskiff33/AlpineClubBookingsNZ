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
  return (["larger", "stored"] as const).map((other) => [`${name} (${other})`, reason(OPERATION_ID, other)]);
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
});
