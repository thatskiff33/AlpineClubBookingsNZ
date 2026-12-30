/**
 * What a counted two-factor try allows (INV-AUTH-018): one code check, made
 * before its `checkCodeAsCountedTry` ends, and an answer that cannot be left
 * out. The counting itself is proved in `two-factor-totp-single-use.test.ts`
 * and, on PostgreSQL, in `two-factor-counted-try.realdb.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  member: { findUnique: vi.fn(), updateMany: vi.fn() },
  twoFactorEmailCode: { findFirst: vi.fn() },
  twoFactorRecoveryCode: { findFirst: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

import {
  checkCodeAsCountedTry,
  claimStoredTotpCode,
  consumeRecoveryCode,
  verifyTotpEnrolmentCode,
  verifyTwoFactorEmailCode,
} from "@/lib/two-factor";
import type { CountedTwoFactorTry } from "@/lib/two-factor-lockout";

const MEMBER_ID = "member-1";
const SECRET = "JBSWY3DPEHPK3PXP";
const SPENT = "good for one code check";

// Type-level, never run: each line compiles only with its directive, so
// `pnpm run typecheck` fails if `check` or a code check is ever widened.
const refusedByTheCompiler = () => [
  // @ts-expect-error a check may not leave out its answer
  checkCodeAsCountedTry(MEMBER_ID, async () => {}),
  // @ts-expect-error nor leave it out on one branch
  checkCodeAsCountedTry(MEMBER_ID, async (counted) => { if (counted.memberId) return true; }),
  // @ts-expect-error a string is not an answer
  checkCodeAsCountedTry(MEMBER_ID, async () => "matched"),
  // @ts-expect-error a check is async
  checkCodeAsCountedTry(MEMBER_ID, () => true),
  // @ts-expect-error a copy of a try is not a counted try
  checkCodeAsCountedTry(MEMBER_ID, async (counted) => claimStoredTotpCode({ ...counted }, "123456")),
  // @ts-expect-error an uncounted authenticator check
  claimStoredTotpCode({ memberId: MEMBER_ID }, "123456"),
  // @ts-expect-error an uncounted emailed-code check
  verifyTwoFactorEmailCode({ memberId: MEMBER_ID }, "123456"),
  // @ts-expect-error an uncounted recovery-code check
  consumeRecoveryCode({ memberId: MEMBER_ID }, "ABCD-EFGH-JKLM"),
  // @ts-expect-error an uncounted enrolment check
  verifyTotpEnrolmentCode({ memberId: MEMBER_ID }, SECRET, "123456"),
];
void refusedByTheCompiler;

const CHECKS: Array<[string, (counted: CountedTwoFactorTry) => Promise<unknown>]> = [
  ["claimStoredTotpCode", (counted) => claimStoredTotpCode(counted, "123456")],
  ["verifyTwoFactorEmailCode", (counted) => verifyTwoFactorEmailCode(counted, "123456")],
  ["consumeRecoveryCode", (counted) => consumeRecoveryCode(counted, "ABCD-EFGH-JKLM")],
  ["verifyTotpEnrolmentCode", async (counted) => verifyTotpEnrolmentCode(counted, SECRET, "123")],
];

describe("a counted try is good for one code check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AUTH_SECRET", "counted-try-secret");
    mockPrisma.member.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.member.findUnique.mockResolvedValue(null);
    mockPrisma.twoFactorEmailCode.findFirst.mockResolvedValue(null);
    mockPrisma.twoFactorRecoveryCode.findFirst.mockResolvedValue(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(CHECKS)("MUTATION: %s uses its try, and no check takes it again", async (_name, check) => {
    const outcomes: unknown[] = [];
    await checkCodeAsCountedTry(MEMBER_ID, async (counted) => {
      outcomes.push(await check(counted));
      for (const [, again] of CHECKS) {
        outcomes.push(await again(counted).catch((error: Error) => error.message));
      }
      return false;
    });

    expect(outcomes[0]).toBeFalsy();
    expect(outcomes.slice(1)).toEqual(CHECKS.map(() => expect.stringContaining(SPENT)));
  });

  it.each([
    ["matched", async () => true as const],
    ["did not match", async () => false as const],
    ["threw", async () => { throw new Error("the check stopped"); }],
  ])("MUTATION: a try kept after its check %s is refused, and nothing is read", async (_name, answer) => {
    let kept: CountedTwoFactorTry | undefined;
    await checkCodeAsCountedTry<true>(MEMBER_ID, (counted) => {
      kept = counted;
      return answer();
    }).catch(() => undefined);
    vi.clearAllMocks();

    for (const [, check] of CHECKS) {
      await expect(check(kept!)).rejects.toThrow(SPENT);
    }
    expect(mockPrisma.member.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.twoFactorEmailCode.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.twoFactorRecoveryCode.findFirst).not.toHaveBeenCalled();
  });
});
