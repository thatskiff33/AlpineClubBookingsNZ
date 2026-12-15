import { describe, expect, it } from "vitest";

import type { GuestStayRangeDriftAuditResult } from "@/lib/guest-stay-range-drift-audit";
import {
  GUEST_STAY_RANGE_DRIFT_NOTHING_CHANGED,
  formatGuestStayRangeDriftReport,
  parseGuestStayRangeDriftAuditArgs,
} from "@/lib/guest-stay-range-drift-audit-report";

const DRIFTED: GuestStayRangeDriftAuditResult = {
  guestsChecked: 12,
  guestsWithoutNights: 2,
  drifted: [
    {
      reference: "ABCD1234",
      bookingId: "abcd1234-booking",
      guestId: "guest-one",
      status: "CONFIRMED",
      deleted: false,
      stored: { stayStart: "2026-07-10", stayEnd: "2026-07-12" },
      fromNights: { stayStart: "2026-07-10", stayEnd: "2026-07-13" },
    },
    {
      reference: "EFGH5678",
      bookingId: "efgh5678-booking",
      guestId: "guest-two",
      status: "CANCELLED",
      deleted: true,
      stored: { stayStart: "2026-08-01", stayEnd: "2026-08-02" },
      fromNights: { stayStart: "2026-08-01", stayEnd: "2026-08-04" },
    },
  ],
};

describe("formatGuestStayRangeDriftReport", () => {
  it("opens with the counts and ends with the no-change line", () => {
    const lines = formatGuestStayRangeDriftReport(DRIFTED).split("\n");
    // Ten guests had nights to judge; the two without are reported, not judged.
    expect(lines[0]).toContain("2 drifted of 10 guest(s) with nights");
    expect(lines[0]).toContain("2 guest(s) without nights not judged");
    expect(lines.at(-1)).toBe(GUEST_STAY_RANGE_DRIFT_NOTHING_CHANGED);
  });

  it("lists each drifted guest with both ranges, marking a deleted booking", () => {
    const report = formatGuestStayRangeDriftReport(DRIFTED);
    expect(report).toContain(
      "ABCD1234 | abcd1234-booking | guest-one | CONFIRMED | 2026-07-10 to 2026-07-12 | 2026-07-10 to 2026-07-13",
    );
    expect(report).toContain(
      "EFGH5678 | efgh5678-booking | guest-two | CANCELLED (deleted) | 2026-08-01 to 2026-08-02 | 2026-08-01 to 2026-08-04",
    );
  });

  it("prints no booking reference or id under --summary", () => {
    const report = formatGuestStayRangeDriftReport(DRIFTED, { summaryOnly: true });
    expect(report).not.toContain("ABCD1234");
    expect(report).not.toContain("guest-one");
    expect(report.split("\n").at(-1)).toBe(GUEST_STAY_RANGE_DRIFT_NOTHING_CHANGED);
  });

  it("prints no list when nothing drifted", () => {
    const report = formatGuestStayRangeDriftReport({
      guestsChecked: 3,
      guestsWithoutNights: 0,
      drifted: [],
    });
    expect(report.split("\n")[0]).toContain("0 drifted of 3 guest(s) with nights");
    expect(report).not.toContain("## Drifted guests");
  });
});

describe("parseGuestStayRangeDriftAuditArgs", () => {
  it("reads the three flags and ignores a forwarded --", () => {
    expect(parseGuestStayRangeDriftAuditArgs(["--", "--summary"])).toEqual({
      help: false,
      json: false,
      summary: true,
    });
    expect(parseGuestStayRangeDriftAuditArgs(["--json"]).json).toBe(true);
    expect(parseGuestStayRangeDriftAuditArgs(["-h"]).help).toBe(true);
  });

  it("refuses --apply: there is no write path to switch on", () => {
    expect(() => parseGuestStayRangeDriftAuditArgs(["--apply"])).toThrow(
      "Unknown argument: --apply",
    );
  });

  it("refuses --summary with --json, which would print every id", () => {
    expect(() => parseGuestStayRangeDriftAuditArgs(["--summary", "--json"])).toThrow(/Choose one/);
  });
});
