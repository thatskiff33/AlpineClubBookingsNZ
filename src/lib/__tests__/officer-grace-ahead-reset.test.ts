/**
 * Who the ahead-reset grace move writes for (#4620, INV-AUTH-012).
 *
 * A reset stored 12 to 13 hours ahead has not happened yet, so a required
 * officer who does not yet satisfy, and who has no stamp yet, has grace
 * placed just after it. A stamp already stored is left where it is: moving
 * it later would open a fresh period. The same stored reset must not stamp
 * anyone the rule does not require: they still get their first period when
 * the rule reaches them. A reset that commits between the read and the write
 * changes `factorsResetAt`, and the update matches nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  executeRaw: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $executeRaw: mocks.executeRaw,
    member: { findUnique: mocks.findUnique },
  },
}));

import { requireClubTimeZone } from "@/lib/club-time";
import { resolveOfficerTwoFactorClaims } from "@/lib/officer-two-factor";

const ZONE = requireClubTimeZone("Pacific/Auckland");
const NOW = new Date("2026-07-01T00:00:00.000Z");
const AHEAD = new Date(NOW.getTime() + 13 * 60 * 60 * 1000);

function member(overrides: Record<string, unknown> = {}) {
  return {
    id: "member-1",
    canLogin: true,
    role: "ADMIN",
    financeAccessLevel: "NONE",
    accessRoles: [{ role: "ADMIN" }],
    twoFactorEnabled: true,
    twoFactorMethod: "EMAIL",
    hasPasskey: false,
    twoFactorGraceStartedAt: NOW,
    factorsResetAt: AHEAD,
    ...overrides,
  };
}

function sqlOf(call: unknown[]): string {
  return (call[0] as readonly string[]).join("?");
}

function boundInstants(call: unknown[]): number[] {
  return call.filter((value) => value instanceof Date).map((value) => (value as Date).getTime());
}

describe("ahead-reset grace advance (#4620)", () => {
  beforeEach(() => {
    mocks.executeRaw.mockReset().mockResolvedValue(1);
    mocks.findUnique.mockReset().mockResolvedValue({
      twoFactorGraceStartedAt: new Date(AHEAD.getTime() + 1),
      factorsResetAt: AHEAD,
    });
  });

  function resolve(
    overrides: Record<string, unknown> = {},
    releaseEnabled = true,
  ) {
    return resolveOfficerTwoFactorClaims({
      releaseEnabled,
      policyEnabled: true,
      graceDays: 14,
      member: member(overrides),
      zone: ZONE,
      now: NOW,
    });
  }

  it("does not stamp a member the rule does not require", async () => {
    const claims = await resolve({
      role: "USER",
      accessRoles: [],
      twoFactorGraceStartedAt: null,
    });
    expect(claims.officerTwoFactorRequired).toBe(false);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("does not move grace for an officer who already has an app or a passkey", async () => {
    const claims = await resolve({ hasPasskey: true });
    expect(claims.twoFactorSatisfiesOfficer).toBe(true);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("does not move grace while the release is off", async () => {
    const claims = await resolve({}, false);
    expect(claims.officerTwoFactorRequired).toBe(false);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("does not move a grace stamp that is already stored when the reset is still ahead", async () => {
    const claims = await resolve();
    expect(claims.officerTwoFactorRequired).toBe(true);
    expect(claims.twoFactorSatisfiesOfficer).toBe(false);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
    expect(claims.shouldStampGrace).toBe(false);
  });

  it("places a required officer's grace just after the ahead reset, and only while that reset is still stored", async () => {
    const claims = await resolve({ twoFactorGraceStartedAt: null });
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    const call = mocks.executeRaw.mock.calls[0] as unknown[];
    const sql = sqlOf(call);
    expect(sql).toContain('"twoFactorGraceStartedAt" IS NULL');
    expect(sql).not.toContain('"twoFactorGraceStartedAt" <');
    expect(sql).toContain('"factorsResetAt" =');
    expect(boundInstants(call)).toEqual(
      expect.arrayContaining([AHEAD.getTime() + 1, AHEAD.getTime()]),
    );
    expect(boundInstants(call)).not.toContain(NOW.getTime());
    expect(claims.shouldStampGrace).toBe(false);
    expect(claims.officerTwoFactorGraceEndsAt).not.toBeNull();
  });

  it("stamps first grace at the app clock when the reset is no longer ahead", async () => {
    const past = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
    mocks.findUnique.mockResolvedValue({
      twoFactorGraceStartedAt: NOW,
      factorsResetAt: past,
    });
    await resolve({ twoFactorGraceStartedAt: null, factorsResetAt: past });
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    const call = mocks.executeRaw.mock.calls[0] as unknown[];
    expect(sqlOf(call)).toContain("IS NULL");
    expect(sqlOf(call)).not.toContain('"factorsResetAt" =');
    expect(boundInstants(call)).toContain(NOW.getTime());
  });
});
