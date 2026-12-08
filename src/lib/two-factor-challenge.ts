/**
 * Proof kinds prefixed into a two-factor session challenge, and which of them
 * answer a required officer's sign-in challenge (INV-AUTH-008, INV-AUTH-012).
 *
 * Split out of `two-factor.ts`, which re-exports the public names, so callers
 * and test doubles keep importing from `@/lib/two-factor`.
 * `officer-two-factor-claims.ts` imports `answersOfficerChallenge` from here.
 * Importing it from `two-factor.ts` closed a value-import cycle through the
 * factor reset (INV-SSOT-008).
 */

/**
 * Prefixed into the hashed session challenge before the secret.
 * `TOTP_ENROLMENT` and `EMAIL_ENROLMENT` are the codes that set up a new app
 * or emailed code: they finish sign-in but write no proof time and no
 * second step (INV-AUTH-008), so a factor just added proves nothing.
 */
const TWO_FACTOR_CHALLENGE_PROOFS = [
  "TOTP",
  "TOTP_ENROLMENT",
  "EMAIL",
  "EMAIL_ENROLMENT",
  "RECOVERY",
  "PASSKEY",
] as const;

export type TwoFactorChallengeProof = (typeof TWO_FACTOR_CHALLENGE_PROOFS)[number];

/**
 * Kinds that answer a required officer's sign-in challenge (INV-AUTH-012).
 * An emailed code does not, including the code that sets one up.
 */
const OFFICER_CHALLENGE_ANSWERS = [
  "TOTP",
  "TOTP_ENROLMENT",
  "PASSKEY",
  "RECOVERY",
] as const satisfies readonly TwoFactorChallengeProof[];

export function answersOfficerChallenge(kind: unknown): boolean {
  return (OFFICER_CHALLENGE_ANSWERS as readonly unknown[]).includes(kind);
}

function isTwoFactorChallengeProof(value: unknown): value is TwoFactorChallengeProof {
  return (TWO_FACTOR_CHALLENGE_PROOFS as readonly unknown[]).includes(value);
}

/**
 * The proof prefixed into a session-challenge token, or null when the token
 * has none. A token minted before the prefix (two-minute life, no migration)
 * is null, so it cannot start the recent-proof clock.
 */
export function twoFactorChallengeProofKind(
  token: string,
): TwoFactorChallengeProof | null {
  const separator = token.indexOf(".");
  if (separator <= 0) return null;
  const prefix = token.slice(0, separator);
  return isTwoFactorChallengeProof(prefix) ? prefix : null;
}
