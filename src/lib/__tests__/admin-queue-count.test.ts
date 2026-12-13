import { describe, expect, it } from "vitest";
import {
  queueCountPillText,
  queueCountSpokenText,
} from "@/lib/admin-queue-count";

/*
  The wording every queue count is spoken in (ALP-897). The hub menu, the hub
  landing, the dashboard cards and the legacy sidebar all read it from here.
  The browser specs match it with `hubLinkName` (e2e/helpers/hub-link-name.ts),
  so a change here is a change there.
*/
describe("queue count wording", () => {
  it("says how many are waiting", () => {
    expect(queueCountSpokenText({ count: 3, danger: false })).toBe("3 waiting");
  });

  it("says a danger queue is urgent, not only shows it in red", () => {
    expect(queueCountSpokenText({ count: 3, danger: true })).toBe(
      "3 waiting, urgent",
    );
  });

  it("speaks the real number past the pill's cap", () => {
    expect(queueCountSpokenText({ count: 120, danger: false })).toBe(
      "120 waiting",
    );
  });

  it("caps the drawn number at 99+", () => {
    expect(queueCountPillText(99)).toBe("99");
    expect(queueCountPillText(100)).toBe("99+");
  });
});
