/**
 * Officer sign-in (#4615) is on (#4620). Not a club setting: this constant is
 * the one-line rollback. Set it to false and deploy, and everything below
 * stops at once; no migration or data change is needed either way.
 *
 * While it is true:
 * - listed destructive routes ask for a fresh proof (`requireRecentAuth`);
 * - adding or removing a sign-in factor asks for one too
 *   (`requireEnrolmentProof`);
 * - the officer two-factor requirement (#4618) applies: required officers
 *   get a grace period, then must hold an authenticator app or a passkey, and
 *   the officer card and report are shown. The policy's database default is
 *   already on, so this constant is the only switch; do not also change that
 *   column default.
 *
 * The lost-factor reset (the Full Admin route, its button and the break-glass
 * command) is not keyed on this constant alone: it is also open whenever the
 * club-wide two-factor module is on (`factorResetAvailable`, owner decision
 * 30 Nov 2026 on #4620), so it survives a rollback there.
 */
export const OFFICER_SIGN_IN_ENFORCED = true;
