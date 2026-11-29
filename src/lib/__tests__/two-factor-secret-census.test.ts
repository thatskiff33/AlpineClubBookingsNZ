/**
 * The two-factor secret census, as a gate (#3454).
 *
 * Every statement that writes a member's second factor — the authenticator-app
 * secret, the two-factor switch and method, or the recovery codes — is pinned
 * below with how it is audited. A new writer fails this test by name until it
 * is added with that answer. The scanner's own discrimination is proved against
 * synthetic trees at the bottom, because the real tree contains no unaudited
 * writer and would pass whether the walk worked or not.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  OTPAUTH_IMPORTER,
  scanOtpauthImporters,
  scanTwoFactorSecretCensus,
  TOTP_LAST_ACCEPTED_STEP_FIELD,
} from "../../../scripts/audit/two-factor-secret-census";

/**
 * Every write site, with how it is recorded. The audited ones write their row
 * through `recordTwoFactorMutation` in the same transaction.
 */
const TWO_FACTOR_WRITE_SITES: Record<string, string> = {
  "src/lib/two-factor.ts::enrollTwoFactor#0":
    "member.update{totpSecret,twoFactorEnabled,twoFactorMethod} — enrolment; `security.two_factor.enrolled` in the same transaction",
  "src/lib/two-factor.ts::enrollTwoFactor#1":
    "twoFactorRecoveryCode.deleteMany — enrolment's code rotation, same transaction and row",
  "src/lib/two-factor.ts::enrollTwoFactor#2":
    "twoFactorRecoveryCode.createMany — enrolment's code rotation, same transaction and row",
  "src/lib/two-factor.ts::replaceRecoveryCodes#0":
    "twoFactorRecoveryCode.deleteMany — `security.two_factor.recovery_codes_replaced` in the same transaction",
  "src/lib/two-factor.ts::replaceRecoveryCodes#1":
    "twoFactorRecoveryCode.createMany — same transaction and row",
  "src/lib/two-factor.ts::claimStoredTotpCode.claimed#0":
    "member.updateMany{totpLastAcceptedStep}: claims ONE authenticator code's step during sign-in or identity re-check (#5610), guarded on the step being lower and the secret unchanged; it mints and clears nothing, and is a sign-in event rather than a credential change",
  "src/lib/two-factor.ts::consumeRecoveryCode.updated#0":
    "twoFactorRecoveryCode.updateMany — marks ONE code used during sign-in; it mints and clears nothing, and is a sign-in event rather than a credential change",
  "src/app/api/admin/deletion-requests/[id]/route.ts::POST#0":
    "member.update{totpSecret,twoFactorEnabled,twoFactorMethod} — the erasure's anonymisation; `security.two_factor.cleared` via `recordErasureTwoFactorClear` in the same transaction",
  "src/app/api/admin/deletion-requests/[id]/route.ts::POST#1":
    "twoFactorRecoveryCode.deleteMany — the erasure's revocation of every second-factor artefact, same transaction as the clear's row",
  "src/lib/privacy-retention-anonymise.ts::anonymiseFormerMember.claim#0":
    "member.updateMany{totpSecret,twoFactorEnabled,twoFactorMethod} — retention anonymisation of a former member (#4457); `security.two_factor.cleared` via `recordTwoFactorClear`, actor the named system job `former-member-anonymisation`, in the same transaction once the claim succeeds",
  "src/lib/two-factor-rekey.ts::rewrapTwoFactorSecret.claimed#0":
    "member.updateMany{totpSecret} guarded on the value read — the data-key re-encrypt re-wrapping the SAME secret under the current key (#4456 PR 2); `security.two_factor.secret_rewrapped`, actor the named system job `data-key-reencrypt`, in the same transaction once the claim succeeds",
  "src/lib/two-factor-rekey.ts::retireLegacyRecoveryCodes.claimed#0":
    "twoFactorRecoveryCode.updateMany{codeHash} guarded on the hash read and `usedAt: null` — the re-encrypt retiring an unused legacy code (#4456 PR 2, owner decision of 1 Nov 2026); `security.two_factor.recovery_codes_retired` with the count, actor `data-key-reencrypt`, in the same transaction",
  "src/lib/officer-factor-reset.ts::clearMemberSecondFactors.claimed#0":
    "member.updateMany{totpSecret,twoFactorEnabled,twoFactorMethod} — an officer factor reset by a Full Admin or the `officer-factor-reset` command (#4618); `security.two_factor.cleared` via `recordTwoFactorClear` (always, even with nothing to clear), in the same transaction under the member row lock",
  "src/lib/officer-factor-reset.ts::clearMemberSecondFactors#0":
    "twoFactorRecoveryCode.deleteMany — the reset's revocation of every second-factor artefact, same transaction as the clear's row",
  "src/lib/privacy-retention-anonymise.ts::anonymiseFormerMember#0":
    "twoFactorRecoveryCode.deleteMany — the anonymisation's revocation of every second-factor artefact, same transaction as the clear's row",
};

describe("two-factor secret census: the tree (#3454)", { timeout: 180_000 }, () => {
  const census = scanTwoFactorSecretCensus();

  it("resolved a real population, so a clean report means something", () => {
    expect(census.filesScanned).toBeGreaterThan(1500);
    expect(census.sites.length).toBeGreaterThanOrEqual(6);
  });

  it("pins every writer of a member's second factor, with how it is audited", () => {
    expect(
      // Both sides in one order: the scanner sorts by localeCompare, which puts
      // `name.claim#0` before `name#0`, unlike the default sort below.
      census.sites.map((site) => site.id).sort(),
      "A writer of `totpSecret`, `twoFactorEnabled`, `twoFactorMethod` or the " +
        "recovery codes appeared or moved. Route it through the audited paths in " +
        "`src/lib/two-factor.ts` / `two-factor-audit.ts` (INV-PRIV-020), then add " +
        "its row to TWO_FACTOR_WRITE_SITES saying how it is recorded.",
    ).toEqual(Object.keys(TWO_FACTOR_WRITE_SITES).sort());
  });

  // #5610: the accepted step belongs to the secret. A writer that sets or
  // clears `totpSecret` without the step would let a new authenticator inherit
  // the old one's step (refusing its first codes) or leave a cleared one's
  // step behind. The one exception re-wraps the SAME secret under a new key.
  const SAME_SECRET_REWRAP = "src/lib/two-factor-rekey.ts::rewrapTwoFactorSecret.claimed#0";

  it("MUTATION: every writer of the authenticator secret writes its accepted step too, bar the same-secret re-wrap (#5610)", () => {
    const secretWriters = census.sites.filter((site) =>
      /[{,]totpSecret[,}]/.test(site.statement),
    );
    expect(secretWriters.map((site) => site.id)).toContain(SAME_SECRET_REWRAP);
    expect(
      secretWriters
        .filter((site) => site.id !== SAME_SECRET_REWRAP)
        .filter((site) => !site.statement.includes(TOTP_LAST_ACCEPTED_STEP_FIELD))
        .map((site) => `${site.id} (${site.statement})`),
      "Set `totpLastAcceptedStep` in the same write: null when the secret is " +
        "cleared, the enrolling code's step when one is saved.",
    ).toEqual([]);
  });
});

describe("two-factor secret census: the scanner discriminates (#3454)", () => {
  const roots: string[] = [];
  afterEach(() => {
    while (roots.length) {
      const root = roots.pop();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  function tree(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "two-factor-census-"));
    roots.push(root);
    for (const dir of ["src", "scripts", "e2e", "prisma"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const [path, contents] of Object.entries(files)) {
      const full = join(root, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, contents, "utf8");
    }
    return scanTwoFactorSecretCensus(root).sites.map((site) => site.statement);
  }

  it("REPORTS a write of the secret, the switch and the codes outside the audited paths", () => {
    expect(
      tree({
        "src/lane.ts": `
          export async function reset(tx: any, totpSecret: null) {
            await tx.member.update({ where: { id: "m" }, data: { totpSecret: null } });
            await tx.member.updateMany({ where: {}, data: { twoFactorEnabled: false } });
            await tx.member.upsert({ where: {}, create: {}, update: { totpSecret } });
            await tx.twoFactorRecoveryCode.deleteMany({ where: {} });
          }
        `,
      }),
    ).toEqual([
      "member.update{totpSecret}",
      "member.updateMany{twoFactorEnabled}",
      "member.upsert{totpSecret}",
      "twoFactorRecoveryCode.deleteMany",
    ]);
  });

  it("REPORTS a write of the accepted authenticator step, alone or beside the secret (#5610)", () => {
    expect(
      tree({
        "src/lane.ts": `
          export async function step(tx: any) {
            await tx.member.updateMany({ where: { totpLastAcceptedStep: null }, data: { totpLastAcceptedStep: 7 } });
            await tx.member.update({ where: { id: "m" }, data: { totpSecret: null, totpLastAcceptedStep: null } });
            await tx.member.findMany({ where: { totpLastAcceptedStep: { lt: 7 } } });
          }
        `,
      }),
    ).toEqual(["member.updateMany{totpLastAcceptedStep}", "member.update{totpLastAcceptedStep,totpSecret}"]);
  });

  it("REPORTS nested relation writes of the secret and of the recovery codes", () => {
    expect(
      tree({
        "src/lane.ts": `
          export async function nested(tx: any) {
            await tx.member.update({
              where: { id: "m" },
              data: { twoFactorRecoveryCodes: { deleteMany: {} } },
            });
            await tx.user.update({
              where: { id: "u" },
              data: { member: { update: { totpSecret: null } } },
            });
            await tx.member.update({
              where: { id: "m" },
              data: { firstName: "x", partner: { update: { where: { twoFactorEnabled: true }, data: { lastName: "y" } } } },
            });
          }
        `,
      }),
    ).toEqual(["member.update{twoFactorRecoveryCodes}", "user.update{totpSecret}"]);
  });

  it("does NOT report a read, a select or a filter", () => {
    expect(
      tree({
        "src/lane.ts": `
          export async function read(tx: any) {
            await tx.member.findUnique({ where: { id: "m" }, select: { totpSecret: true } });
            await tx.member.update({ where: { twoFactorEnabled: true }, data: { firstName: "x" } });
            await tx.twoFactorRecoveryCode.findMany({ where: {} });
            await enroll({ totpSecret: "x" });
          }
        `,
      }),
    ).toEqual([]);
  });
});

// #5610: an authenticator code is accepted once only because every check of a
// stored code claims its step in two-factor.ts. A second module loading
// otpauth under src/ could check codes without claiming them.
describe("otpauth is loaded under src/ by two-factor.ts alone (#5610)", { timeout: 180_000 }, () => {
  it("MUTATION: finds exactly the one importer in the tree", () => {
    expect(
      scanOtpauthImporters(),
      "Check authenticator codes only through src/lib/two-factor.ts " +
        "(claimStoredTotpCode or verifyTotpEnrolmentCode), never a second otpauth import.",
    ).toEqual([OTPAUTH_IMPORTER]);
  });

  it("MUTATION: reports every way of loading it, subpaths included, and skips tests and e2e", () => {
    const root = mkdtempSync(join(tmpdir(), "otpauth-importers-"));
    try {
      const files: Record<string, string> = {
        "src/lib/two-factor.ts": "import * as OTPAuth from \"otpauth\";",
        "src/lib/static.ts": "import { TOTP } from \"otpauth\";",
        "src/lib/reexport.ts": "export { TOTP } from \"otpauth\";",
        "src/lib/dynamic.ts": "export const load = () => import(\"otpauth\");",
        "src/lib/required.ts": "export const otp = require(\"otpauth\");",
        "src/lib/import-equals.ts": "import OTPAuth = require(\"otpauth\");\nexport const otp = OTPAuth;",
        "src/lib/slim.ts": "import { TOTP } from \"otpauth/slim\";",
        "src/lib/dist.ts": "export const load = () => import(\"otpauth/dist/otpauth.esm.js\");",
        "src/lib/lookalike.ts": "import { x } from \"otpauthx\";",
        "src/lib/unrelated.ts": "import { z } from \"zod\"; export const s = \"otpauth\";",
        "src/lib/__tests__/codes.test.ts": "import * as OTPAuth from \"otpauth\";",
        "e2e/helpers/auth.ts": "import * as OTPAuth from \"otpauth\";",
      };
      for (const [path, contents] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), contents, "utf8");
      }
      expect(scanOtpauthImporters(root)).toEqual([
        "src/lib/dist.ts",
        "src/lib/dynamic.ts",
        "src/lib/import-equals.ts",
        "src/lib/reexport.ts",
        "src/lib/required.ts",
        "src/lib/slim.ts",
        "src/lib/static.ts",
        "src/lib/two-factor.ts",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
