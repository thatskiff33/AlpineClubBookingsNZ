import { describe, expect, it } from "vitest";

import { DEFAULT_ACCESS_ROLE_DEFINITIONS } from "@/lib/access-role-definitions";
import { getAdminPermissionMatrix } from "@/lib/admin-permissions";
import { officerAssignmentFromAccessRole } from "@/lib/officer-two-factor";
import { requireClubTimeZone } from "@/lib/club-time";
import { normalizeOfficerTwoFactorPolicy } from "@/lib/login-security-settings";
import { OFFICER_SIGN_IN_ENFORCED } from "@/lib/officer-sign-in-switch";
import {
  buildOfficerTwoFactorClaims,
  officerClaimsAreGated,
} from "@/lib/officer-two-factor-claims";
import {
  officerGraceClosedByReset,
  officerGraceHasEnded,
  officerGraceStartAfterAheadReset,
  officerTwoFactorGraceEnd,
  officerGraceDeadlineDate,
  formatOfficerGraceDeadline,
} from "@/lib/officer-two-factor-grace";
import {
  isOfficerTwoFactorRequired,
  type OfficerTwoFactorAssignment,
} from "@/lib/second-factor-enrolment";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { isLoginRevokedSession } from "@/lib/session-member-security";
import { isTwoFactorSessionBlocked } from "@/lib/two-factor-gate";

const ZONE = requireClubTimeZone("Pacific/Auckland");
const FROZEN_NOW = new Date("2026-07-01T00:00:00.000Z");

function assignment(
  role: string | null,
  requiresTwoFactor: boolean | null,
  financeLevel: string | null,
  supportLevel: string | null,
): OfficerTwoFactorAssignment {
  return { role, requiresTwoFactor, financeLevel, supportLevel };
}

function seeded(systemRole: string): OfficerTwoFactorAssignment {
  const definition = DEFAULT_ACCESS_ROLE_DEFINITIONS.find(
    (row) => row.systemRole === systemRole,
  );
  if (!definition) throw new Error(`no seeded definition for ${systemRole}`);
  return assignment(
    systemRole,
    null,
    definition.financeLevel,
    definition.supportLevel,
  );
}

describe("isOfficerTwoFactorRequired (#4618)", () => {
  it("covers a Full Admin on a club that never saved the policy (#4620)", () => {
    // The release switch and the stored policy's defaults together decide
    // whether an upgrade covers officers with no settings change.
    const { policyEnabled } = normalizeOfficerTwoFactorPolicy(null);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: OFFICER_SIGN_IN_ENFORCED,
        policyEnabled,
        kiosk: false,
        assignments: [assignment("ADMIN", false, "NONE", "NONE")],
      }),
    ).toBe(true);
  });

  it("requires a Full Admin whenever the policy and the release are on", () => {
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [assignment("ADMIN", false, "NONE", "NONE")],
      }),
    ).toBe(true);
  });

  it("never requires the kiosk, a signed-out member, or a club with the policy off", () => {
    const admin = [assignment("ADMIN", null, null, null)];
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: true,
        assignments: admin,
      }),
    ).toBe(false);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        canLogin: false,
        assignments: admin,
      }),
    ).toBe(false);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: false,
        kiosk: false,
        assignments: admin,
      }),
    ).toBe(false);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: false,
        policyEnabled: true,
        kiosk: false,
        assignments: [seeded("FINANCE_ADMIN")],
      }),
    ).toBe(false);
  });

  it("covers every system role at the seeded Default", () => {
    const required = new Set(["ADMIN", "FINANCE_ADMIN"]);
    const roles = [
      "USER",
      "ADMIN",
      "ADMIN_READONLY",
      "ADMIN_BOOKINGS",
      "ADMIN_MEMBERSHIP",
      "ADMIN_CONTENT",
      "LODGE",
      "FINANCE_USER",
      "FINANCE_ADMIN",
      "ORG",
    ];
    for (const role of roles) {
      const row =
        role === "ADMIN" || role === "LODGE" || role === "USER" || role === "ORG"
          ? assignment(role, null, null, null)
          : seeded(role);
      expect(
        isOfficerTwoFactorRequired({
          releaseEnabled: true,
          policyEnabled: true,
          kiosk: false,
          assignments: [row],
        }),
        role,
      ).toBe(required.has(role));
    }
  });

  // #4618 review (INV-SSOT): the officer rule reads Finance and Support from
  // the same per-row resolution `requireAdmin` does, for a bare enum row and a
  // definition-backed one, including a definition that differs from its bundle.
  it("reads each role's Finance and Support exactly as the admin matrix does", () => {
    const rows = DEFAULT_ACCESS_ROLE_DEFINITIONS.flatMap((definition) => [
      { role: definition.systemRole, roleDefinition: null },
      {
        role: definition.systemRole,
        roleDefinition: {
          financeLevel: definition.financeLevel,
          supportLevel: definition.supportLevel,
        },
      },
      {
        role: definition.systemRole,
        roleDefinition: { financeLevel: "EDIT" as const, supportLevel: "NONE" as const },
      },
    ]);
    for (const row of rows) {
      const matrix = getAdminPermissionMatrix({ accessRoles: [row], canLogin: true });
      const resolved = officerAssignmentFromAccessRole(row);
      expect(resolved.financeLevel ?? "NONE").toBe(matrix.finance.toUpperCase());
      expect(resolved.supportLevel ?? "NONE").toBe(matrix.support.toUpperCase());
    }
  });

  it("lets Not required drop only that role", () => {
    const customView = assignment("custom", false, "EDIT", "EDIT");
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [customView],
      }),
    ).toBe(false);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [customView, seeded("FINANCE_ADMIN")],
      }),
    ).toBe(true);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [assignment("ADMIN", null, null, null), customView],
      }),
    ).toBe(true);
  });

  it("requires a custom role that is Required, or Default with finance or support edit", () => {
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [assignment(null, true, "VIEW", "VIEW")],
      }),
    ).toBe(true);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [assignment("custom", null, "VIEW", "EDIT")],
      }),
    ).toBe(true);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [assignment("custom", null, "EDIT", "VIEW")],
      }),
    ).toBe(true);
    expect(
      isOfficerTwoFactorRequired({
        releaseEnabled: true,
        policyEnabled: true,
        kiosk: false,
        assignments: [assignment("custom", null, "VIEW", "VIEW")],
      }),
    ).toBe(false);
  });

  it("keeps the existing challenge equal to the club-wide module, policy or not", () => {
    for (const moduleOn of [true, false]) {
      for (const policy of [true, false]) {
        for (const release of [true, false]) {
          for (const role of ["USER", "FINANCE_ADMIN", "ADMIN"] as const) {
            const officer = isOfficerTwoFactorRequired({
              releaseEnabled: release,
              policyEnabled: policy,
              kiosk: false,
              assignments: [
                role === "FINANCE_ADMIN"
                  ? seeded("FINANCE_ADMIN")
                  : assignment(role, null, null, null),
              ],
            });
            // `twoFactorRequired` is the module flag; the officer claims sit
            // beside it and never decide today's challenge.
            const blocked = isTwoFactorSessionBlocked({
              sessionUser: {
                twoFactorRequired: moduleOn,
                twoFactorVerified: false,
                officerTwoFactorRequired: officer,
                twoFactorSatisfiesOfficer: false,
                officerTwoFactorGraceEndsAt: null,
              },
            });
            expect(blocked).toBe(moduleOn);
          }
        }
      }
    }
  });
});

describe("officer grace (#4618)", () => {
  it("ends 14 days later at the next club midnight, naming 16 March", () => {
    const startedAt = new Date("2026-03-01T23:00:00.000Z");
    expect(
      officerGraceDeadlineDate({ startedAt, graceDays: 14, zone: ZONE }),
    ).toBe("2026-03-16");
    const end = officerTwoFactorGraceEnd({ startedAt, graceDays: 14, zone: ZONE });
    expect(officerGraceHasEnded(new Date(end.getTime() - 1000), end)).toBe(false);
    expect(officerGraceHasEnded(end, end)).toBe(true);
    expect(formatOfficerGraceDeadline(end, ZONE, CLUB_FORMAT_TEST)).toContain("16");
  });

  it("gates immediately when grace is 0, and after 60 club days", () => {
    const end0 = officerTwoFactorGraceEnd({
      startedAt: FROZEN_NOW,
      graceDays: 0,
      zone: ZONE,
    });
    expect(end0).toBe(FROZEN_NOW);
    expect(officerGraceDeadlineDate({ startedAt: FROZEN_NOW, graceDays: 0, zone: ZONE })).toBe(
      null,
    );
    expect(officerGraceHasEnded(FROZEN_NOW, end0)).toBe(true);
    expect(officerGraceHasEnded(new Date(FROZEN_NOW.getTime() - 1000), end0)).toBe(false);

    const end60 = officerTwoFactorGraceEnd({
      startedAt: FROZEN_NOW,
      graceDays: 60,
      zone: ZONE,
    });
    expect(
      officerGraceDeadlineDate({ startedAt: FROZEN_NOW, graceDays: 60, zone: ZONE }),
    ).toBe("2026-08-30");
    expect(officerGraceHasEnded(new Date(end60.getTime() - 1000), end60)).toBe(false);
    expect(officerGraceHasEnded(end60, end60)).toBe(true);
  });

  it("does not start another grace period after a reset", () => {
    const started = new Date("2026-03-01T23:00:00.000Z");
    const reset = new Date("2026-06-01T00:00:00.000Z");
    const now = FROZEN_NOW;
    expect(
      officerGraceClosedByReset({ graceStartedAt: started, factorsResetAt: reset, now }),
    ).toBe(true);
    // A required officer's reset writes a null stamp with the reset's own
    // instant, so the two are equal and grace is closed.
    expect(
      officerGraceClosedByReset({ graceStartedAt: reset, factorsResetAt: reset, now }),
    ).toBe(true);
    expect(
      officerGraceClosedByReset({ graceStartedAt: reset, factorsResetAt: started, now }),
    ).toBe(false);
    expect(
      officerGraceClosedByReset({ graceStartedAt: null, factorsResetAt: null, now }),
    ).toBe(false);
  });

  it("treats a reset still ahead of now as not having happened", () => {
    const ahead = new Date(FROZEN_NOW.getTime() + 13 * 60 * 60 * 1000);
    expect(
      officerGraceClosedByReset({
        graceStartedAt: FROZEN_NOW,
        factorsResetAt: ahead,
        now: FROZEN_NOW,
      }),
    ).toBe(false);
    // The same instant still closes.
    expect(
      officerGraceClosedByReset({
        graceStartedAt: FROZEN_NOW,
        factorsResetAt: FROZEN_NOW,
        now: FROZEN_NOW,
      }),
    ).toBe(true);

    // A stamp already stored is not moved, even when it sits before the reset.
    expect(
      officerGraceStartAfterAheadReset({
        now: FROZEN_NOW,
        graceStartedAt: FROZEN_NOW,
        factorsResetAt: ahead,
      }),
    ).toBeNull();
    const placed = officerGraceStartAfterAheadReset({
      now: FROZEN_NOW,
      graceStartedAt: null,
      factorsResetAt: ahead,
    });
    expect(placed?.getTime()).toBe(ahead.getTime() + 1);
    expect(
      officerGraceStartAfterAheadReset({
        now: ahead,
        graceStartedAt: FROZEN_NOW,
        factorsResetAt: ahead,
      }),
    ).toBeNull();

    // Once the clock passes the old stamp, grace that starts after it is the
    // full period, not a close at the reset.
    const after = buildOfficerTwoFactorClaims({
      releaseEnabled: true,
      policyEnabled: true,
      graceDays: 14,
      kiosk: false,
      canLogin: true,
      assignments: [assignment("ADMIN", null, null, null)],
      twoFactorEnabled: true,
      twoFactorMethod: "EMAIL",
      hasPasskey: false,
      graceStartedAt: placed,
      factorsResetAt: ahead,
      zone: ZONE,
      now: new Date(ahead.getTime() + 60_000),
    });
    expect(after.shouldStampGrace).toBe(false);
    expect(after.officerTwoFactorGraceEndsAt).toBe(
      officerTwoFactorGraceEnd({ startedAt: placed!, graceDays: 14, zone: ZONE }).getTime(),
    );
    expect(officerClaimsAreGated(after, new Date(ahead.getTime() + 60_000))).toBe(false);

    // And while the stamp is still ahead, the period is the 14 days from the
    // grace already on the row, not the reset instant.
    const during = buildOfficerTwoFactorClaims({
      releaseEnabled: true,
      policyEnabled: true,
      graceDays: 14,
      kiosk: false,
      canLogin: true,
      assignments: [assignment("ADMIN", null, null, null)],
      twoFactorEnabled: true,
      twoFactorMethod: "EMAIL",
      hasPasskey: false,
      graceStartedAt: FROZEN_NOW,
      factorsResetAt: ahead,
      zone: ZONE,
      now: FROZEN_NOW,
    });
    expect(during.officerTwoFactorGraceEndsAt).toBe(
      officerTwoFactorGraceEnd({ startedAt: FROZEN_NOW, graceDays: 14, zone: ZONE }).getTime(),
    );
    expect(officerClaimsAreGated(during, FROZEN_NOW)).toBe(false);
  });

  // #4618 review: an ordinary member reset before any officer role still gets
  // the grace the admin card promises, on first exposure after promotion.
  it("gives a member reset before promotion their first grace period", () => {
    const reset = new Date("2026-03-01T00:00:00.000Z");
    expect(
      officerGraceClosedByReset({ graceStartedAt: null, factorsResetAt: reset, now: FROZEN_NOW }),
    ).toBe(false);

    const promoted = {
      releaseEnabled: true,
      policyEnabled: true,
      graceDays: 14,
      kiosk: false,
      canLogin: true,
      assignments: [assignment("ADMIN", null, null, null)],
      twoFactorEnabled: true,
      twoFactorMethod: "EMAIL",
      hasPasskey: false,
      factorsResetAt: reset,
      zone: ZONE,
      now: FROZEN_NOW,
    };
    const firstRefresh = buildOfficerTwoFactorClaims({ ...promoted, graceStartedAt: null });
    expect(firstRefresh.shouldStampGrace).toBe(true);
    expect(firstRefresh.officerTwoFactorGraceEndsAt).toBeNull();

    const stamped = buildOfficerTwoFactorClaims({ ...promoted, graceStartedAt: FROZEN_NOW });
    expect(stamped.shouldStampGrace).toBe(false);
    expect(stamped.officerTwoFactorGraceEndsAt).toBe(
      officerTwoFactorGraceEnd({ startedAt: FROZEN_NOW, graceDays: 14, zone: ZONE }).getTime(),
    );
    expect(officerClaimsAreGated(stamped, FROZEN_NOW)).toBe(false);

    // The same officer reset while required: grace closed at the reset.
    const resetWhileRequired = buildOfficerTwoFactorClaims({
      ...promoted,
      graceStartedAt: reset,
    });
    expect(resetWhileRequired.officerTwoFactorGraceEndsAt).toBe(reset.getTime());
    expect(officerClaimsAreGated(resetWhileRequired, FROZEN_NOW)).toBe(true);
  });
});

// #4618 review (INV-SSOT): one reading of the policy row for the refresh, the
// report, the reset and the last-factor refusal.
describe("normalizeOfficerTwoFactorPolicy (#4618)", () => {
  it("reads an absent row as on and 14 days, and clamps a stored grace", () => {
    expect(normalizeOfficerTwoFactorPolicy(null)).toEqual({ policyEnabled: true, graceDays: 14 });
    expect(
      normalizeOfficerTwoFactorPolicy({ officerTwoFactorPolicy: false, officerTwoFactorGraceDays: 0 }),
    ).toEqual({ policyEnabled: false, graceDays: 0 });
    expect(
      normalizeOfficerTwoFactorPolicy({ officerTwoFactorPolicy: true, officerTwoFactorGraceDays: 90 }),
    ).toEqual({ policyEnabled: true, graceDays: 60 });
    expect(
      normalizeOfficerTwoFactorPolicy({ officerTwoFactorPolicy: null, officerTwoFactorGraceDays: -3 }),
    ).toEqual({ policyEnabled: true, graceDays: 0 });
  });
});

describe("rollback shape (#4618)", () => {
  it("still ends a session issued before a reset under the old revocation check", () => {
    const resetAt = new Date("2026-07-01T00:00:00.000Z");
    // A reset row as the new columns leave it; old code reads only the two
    // revocation columns.
    const row = {
      canLogin: true,
      sessionsRevokedAt: resetAt,
      factorsResetAt: resetAt,
      twoFactorGraceStartedAt: null,
    };
    expect(isLoginRevokedSession(row, resetAt.getTime() - 1, "member-1")).toBe(true);
    expect(isLoginRevokedSession(row, resetAt.getTime() + 1, "member-1")).toBe(false);
  });
});
