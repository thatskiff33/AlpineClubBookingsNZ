/**
 * The grace stamp a factor reset writes (#4618, ALP-810).
 *
 * The reset is open under the club-wide module before officer sign-in is
 * switched on (owner decision, 30 Nov 2026, #4620). While the switch is off
 * the officer rule has reached nobody, so a reset there must not close a
 * grace period that has not started (INV-AUTH-012). The transaction itself
 * is proved on PostgreSQL in `officer-two-factor.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  switchOn: { value: false },
  isMemberOfficerTwoFactorRequired: vi.fn(),
  executeRaw: vi.fn(),
  recordTwoFactorClear: vi.fn(),
  ticketDelete: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/officer-sign-in-switch", () => ({
  get OFFICER_SIGN_IN_ENFORCED() {
    return mocks.switchOn.value;
  },
}));
vi.mock("@/lib/second-factor-requirement", () => ({
  isMemberOfficerTwoFactorRequired: mocks.isMemberOfficerTwoFactorRequired,
}));
vi.mock("@/lib/two-factor-audit", () => ({
  readTwoFactorClearEvidence: vi.fn().mockResolvedValue({}),
  recordTwoFactorClear: mocks.recordTwoFactorClear,
}));
vi.mock("@/lib/prisma", () => {
  const deleteMany = () => ({ deleteMany: vi.fn().mockResolvedValue({ count: 0 }) });
  const tx = {
    $executeRaw: mocks.executeRaw,
    member: {
      findUnique: vi.fn().mockResolvedValue({
        id: "member-2",
        email: "member@example.com",
        firstName: "Mere",
        role: "ADMIN",
        financeAccessLevel: "NONE",
        canLogin: true,
        accessRoles: [{ role: "ADMIN" }],
        factorsResetAt: new Date("2026-07-01T00:00:00.000Z"),
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    twoFactorRecoveryCode: deleteMany(),
    twoFactorEmailCode: deleteMany(),
    twoFactorSessionChallenge: deleteMany(),
    sessionReauthChallenge: deleteMany(),
    webAuthnCredential: deleteMany(),
    webAuthnChallenge: deleteMany(),
    webAuthnSignInTicket: { deleteMany: mocks.ticketDelete },
  };
  return {
    prisma: { $transaction: (run: (client: typeof tx) => unknown) => run(tx) },
  };
});

import { clearMemberSecondFactors } from "@/lib/officer-factor-reset";

/** The `officerRequired` value bound into the reset's stamping `UPDATE`. */
function graceStampBinding(): unknown {
  const stamping = mocks.executeRaw.mock.calls.find(([strings]) =>
    (strings as readonly string[]).join("?").includes("twoFactorGraceStartedAt"),
  );
  expect(stamping).toBeDefined();
  // The value bound right after `WHEN`: the template part before value k is strings[k].
  const strings = stamping![0] as readonly string[];
  const k = strings.findIndex((part) => part.trimEnd().endsWith("WHEN"));
  expect(k).toBeGreaterThanOrEqual(0);
  return stamping![k + 1];
}

function reset() {
  return clearMemberSecondFactors({
    memberId: "member-2",
    actor: { kind: "admin", memberId: "admin-1" },
  });
}

describe("factor reset and the officer grace stamp (ALP-810)", () => {
  beforeEach(() => {
    mocks.switchOn.value = false;
    mocks.executeRaw.mockReset().mockResolvedValue(1);
    mocks.recordTwoFactorClear.mockReset().mockResolvedValue(undefined);
    mocks.ticketDelete.mockReset().mockResolvedValue({ count: 0 });
    mocks.isMemberOfficerTwoFactorRequired.mockReset().mockResolvedValue(true);
  });

  it("stamps no grace for a Full Admin reset while officer sign-in is off", async () => {
    expect((await reset()).ok).toBe(true);
    expect(graceStampBinding()).toBe(false);
    expect(mocks.isMemberOfficerTwoFactorRequired).not.toHaveBeenCalled();
    // The reset itself is still written and audited.
    expect(mocks.recordTwoFactorClear).toHaveBeenCalledTimes(1);
    expect(mocks.ticketDelete).toHaveBeenCalledWith({ where: { memberId: "member-2" } });
  });

  it("closes a required officer's grace once officer sign-in is on", async () => {
    mocks.switchOn.value = true;
    expect((await reset()).ok).toBe(true);
    expect(graceStampBinding()).toBe(true);
    // A stamp moved past an ahead reset is pulled back to this reset. COALESCE
    // alone would keep that later stamp and leave grace open (INV-AUTH-012).
    const stamping = mocks.executeRaw.mock.calls.find(([strings]) =>
      (strings as readonly string[]).join("?").includes("twoFactorGraceStartedAt"),
    );
    expect((stamping![0] as readonly string[]).join("?")).toContain(
      'LEAST(COALESCE("twoFactorGraceStartedAt"',
    );
  });

  it("leaves a member the rule does not require unstamped with officer sign-in on", async () => {
    mocks.switchOn.value = true;
    mocks.isMemberOfficerTwoFactorRequired.mockResolvedValue(false);
    expect((await reset()).ok).toBe(true);
    expect(graceStampBinding()).toBe(false);
  });
});
