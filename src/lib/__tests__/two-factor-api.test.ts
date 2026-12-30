import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  updateSession: vi.fn().mockResolvedValue(null),
  clearTwoFactorLockout: vi.fn().mockResolvedValue(undefined),
  createTwoFactorSessionChallenge: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: mocks.auth,
  updateSession: mocks.updateSession,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { member: { findUnique: vi.fn() } },
}));

vi.mock("@/lib/two-factor", () => ({
  answersOfficerChallenge: (kind: unknown) =>
    kind === "TOTP" || kind === "TOTP_ENROLMENT" || kind === "PASSKEY" || kind === "RECOVERY",
  clearTwoFactorLockout: mocks.clearTwoFactorLockout,
  createTwoFactorSessionChallenge: mocks.createTwoFactorSessionChallenge,
  getActiveTwoFactorLockout: (member?: { twoFactorLockedUntil?: Date | null }) =>
    member?.twoFactorLockedUntil && member.twoFactorLockedUntil.getTime() > Date.now()
      ? member.twoFactorLockedUntil
      : null,
}));

vi.mock("@/lib/webauthn", () => ({
  memberHasStoredPasskey: vi.fn().mockResolvedValue(true),
}));

import {
  getTwoFactorStatusPayload,
  markTwoFactorSessionVerified,
  refusedTwoFactorCodeResponse,
} from "@/lib/two-factor-api";

describe("markTwoFactorSessionVerified", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createTwoFactorSessionChallenge.mockResolvedValue("minted-token");
  });

  it.each(["TOTP", "EMAIL", "RECOVERY"] as const)(
    "mints a %s challenge and passes that proof through the session update",
    async (proof) => {
      mocks.auth.mockResolvedValue({ user: { id: "member-1" } });
      mocks.createTwoFactorSessionChallenge.mockResolvedValue(`${proof}.minted`);

      await markTwoFactorSessionVerified(proof);

      expect(mocks.clearTwoFactorLockout).toHaveBeenCalledWith("member-1");
      expect(mocks.createTwoFactorSessionChallenge).toHaveBeenCalledWith(
        "member-1",
        proof,
      );
      expect(mocks.updateSession).toHaveBeenCalledWith({
        user: {
          twoFactorVerified: true,
          twoFactorChallengeToken: `${proof}.minted`,
        },
      });
    },
  );

  it("does not update the session when there is no authenticated member", async () => {
    mocks.auth.mockResolvedValue(null);

    await markTwoFactorSessionVerified("TOTP");

    expect(mocks.clearTwoFactorLockout).not.toHaveBeenCalled();
    expect(mocks.createTwoFactorSessionChallenge).not.toHaveBeenCalled();
    expect(mocks.updateSession).not.toHaveBeenCalled();
  });
});

// ALP-810: the password and emailed-link sign-in pages read `required` here to
// decide whether to detour to /login/verify, so an officer's challenge must
// show up in it even with the club-wide module off.
describe("getTwoFactorStatusPayload", () => {
  const member = {
    id: "member-1",
    email: "officer@example.test",
    forcePasswordChange: false,
    twoFactorEnabled: true,
    twoFactorMethod: "EMAIL",
    twoFactorLockedUntil: null,
  };

  it.each([
    ["an officer, module off", { twoFactorRequired: false, officerSignInChallenge: true }, true, false],
    ["an officer, module on", { twoFactorRequired: true, officerSignInChallenge: true }, true, false],
    ["a member, module on", { twoFactorRequired: true, officerSignInChallenge: false }, true, true],
    ["a member, module off", { twoFactorRequired: false }, false, true],
  ])("%s: required %s, email accepted %s", async (_name, claims, required, emailAccepted) => {
    const payload = await getTwoFactorStatusPayload(
      { user: { id: "member-1", twoFactorVerified: false, ...claims } } as never,
      member as never,
    );
    expect(payload).toEqual(
      expect.objectContaining({ required, verified: false, enrolled: true, emailAccepted }),
    );
  });
});

describe("refusedTwoFactorCodeResponse", () => {
  it("answers with the lock message while the lock is in force", async () => {
    const lockedUntil = new Date(Date.now() + 60_000);
    const response = refusedTwoFactorCodeResponse(lockedUntil);
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Too many invalid two-factor attempts",
      lockedUntil: lockedUntil.toISOString(),
    });
  });

  it.each([
    ["no lock", null],
    ["a lock that has ended", new Date(0)],
  ])("answers a wrong code with %s as an invalid code", async (_name, lockedUntil) => {
    const response = refusedTwoFactorCodeResponse(lockedUntil);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid code" });
  });
});
