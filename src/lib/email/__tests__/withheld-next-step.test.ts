import { describe, expect, it } from "vitest";

import { ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES } from "@/lib/booking-email-suppression";
import { EMAIL_TEMPLATE_KEY_SET } from "@/lib/email-message-registry";
import { NON_RETRYABLE_EMAIL_LOG_TEMPLATES, shouldPersistEmailHtml } from "@/lib/email/internal";
import { withheldEmailNextStep } from "@/lib/email/withheld-next-step";

type RowWrite = Parameters<typeof withheldEmailNextStep>[0]["rowWrite"];

/** The next step under the real rule for keeping a body. */
function nextStep(templateName: string, rowWrite: RowWrite) {
  return withheldEmailNextStep({
    templateName,
    keepsCopy: shouldPersistEmailHtml(templateName),
    rowWrite,
  });
}

const OWN_FEATURE = ["hosting-coverage-lost", "pre-arrival-reminder"];

describe("withheldEmailNextStep", () => {
  it("leaves an email whose row kept its body to the retry job, even when the row could not be updated", () => {
    // A refused write leaves the row QUEUED with its body: the sweep hands it on.
    expect(nextStep("booking-modified", "written")).toBe("retry-job");
    expect(nextStep("booking-modified", "failed")).toBe("retry-job");
  });

  it("promises nothing for an email that has no row", () => {
    expect(nextStep("booking-modified", undefined)).toBe("not-recorded");
  });

  it("asks for a fresh one when no copy is kept, whether or not there is a row", () => {
    for (const rowWrite of ["written", "failed", undefined] as const) {
      expect(nextStep("booking-confirmed", rowWrite)).toBe("by-hand");
    }
  });

  it.each([...OWN_FEATURE, "split-guest-payment-link", "booking-confirmed", "booking-modified"])(
    "says nothing once another job has taken the row: %s",
    (templateName) => {
      expect(nextStep(templateName, "taken")).toBeNull();
    },
  );

  it("follows the row, not the template, when the recipient's address was withheld from the log", () => {
    // A redacted recipient keeps no body even for a template that normally does.
    expect(
      withheldEmailNextStep({ templateName: "booking-modified", keepsCopy: false, rowWrite: "written" }),
    ).toBe("by-hand");
  });

  // A new booking email that keeps no copy lands here: decide whether its own
  // feature sends it again (`FEATURE_RESENT_TEMPLATES`) or an officer must.
  it("sorts every booking email that keeps no copy by who sends it again", () => {
    const steps = Object.fromEntries(
      [...NON_RETRYABLE_EMAIL_LOG_TEMPLATES]
        .filter((name) => ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES.has(name))
        .map((name) => [name, nextStep(name, "written")]),
    );
    expect(steps).toEqual({
      "booking-confirmed": "by-hand",
      "booking-request-approved": "by-hand",
      "booking-review-approved": "by-hand",
      "booking-review-approved-payment-link": "by-hand",
      "chore-roster": "by-hand",
      "school-attendee-confirmation": "by-hand",
      "hosting-coverage-lost": "own-feature",
      "pre-arrival-reminder": "own-feature",
      "split-guest-payment-link": "fresh-link",
    });
  });

  it.each(OWN_FEATURE)("%s is a real template and keeps no copy the retry job could also send", (templateName) => {
    expect(EMAIL_TEMPLATE_KEY_SET.has(templateName)).toBe(true);
    expect(shouldPersistEmailHtml(templateName)).toBe(false);
    for (const rowWrite of ["written", "failed", undefined] as const) {
      expect(nextStep(templateName, rowWrite)).toBe("own-feature");
    }
  });
});
