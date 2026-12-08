import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomInt,
} from "crypto";
import * as OTPAuth from "otpauth";
import type { TwoFactorMethod } from "@prisma/client";
import { getClubIdentitySync } from "@/lib/club-identity-settings";
import {
  DataKeyRingError,
  LEGACY_AUTH_SECRET_KEY_ID,
  deriveDataSubkey,
  legacySecretOf,
  type DataKey,
} from "@/lib/data-encryption-key-material";
import {
  LEGACY_READS_RETIRED_MESSAGE,
  codeHashKeys,
  currentDataKey,
  dataKeyById,
  legacyReadsRetired,
} from "@/lib/data-encryption-keys";
import { assertLegacyWriteAllowed } from "@/lib/data-encryption-legacy-write-guard";
import { assertEnrolmentNotSuperseded } from "@/lib/officer-factor-reset";
import { memberNotLockedOutAt } from "@/lib/two-factor-lockout";
import { prisma } from "@/lib/prisma";
import {
  LEGACY_ENCRYPTION_VERSION,
  RING_ENCRYPTION_VERSION,
  codeHashKeyId,
  keyedCodeHash,
  parseTwoFactorSecret,
  type TwoFactorSecretEnvelope,
} from "@/lib/two-factor-key-format";
import {
  assertTwoFactorActorMayAct,
  recordTwoFactorMutation,
  TWO_FACTOR_AUDIT_ACTIONS,
  type TwoFactorPersonActor,
  type TwoFactorRequestContext,
} from "@/lib/two-factor-audit";

// The failed-attempt count and lockout live in their own module (#5610).
export {
  clearTwoFactorLockout,
  getActiveTwoFactorLockout,
  recordTwoFactorFailure,
  TWO_FACTOR_MAX_FAILED_ATTEMPTS,
} from "@/lib/two-factor-lockout";

const ENCRYPTION_ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
/** HKDF purpose of the authenticator ring sub-key; the legacy label below stays frozen. */
const TOTP_SECRET_RING_PURPOSE = "two-factor-secret:v2";
const NO_KEY_MESSAGE =
  "AUTH_SECRET or NEXTAUTH_SECRET is required for two-factor authentication";

const TWO_FACTOR_EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
export const TWO_FACTOR_SESSION_CHALLENGE_TTL_MS = 2 * 60 * 1000;
const TWO_FACTOR_RECOVERY_CODE_COUNT = 10;
const TWO_FACTOR_TOTP_PERIOD_SECONDS = 30;
const TWO_FACTOR_TOTP_WINDOW = 1;

/**
 * The key every two-factor WRITE uses (`data-encryption-keys.ts`): the ring's
 * current key, or the auth secret while no ring is set — in which case every
 * format below is byte-for-byte what it was before #4456.
 */
function writeKey(): DataKey {
  const key = currentDataKey();
  if (!key) throw new Error(NO_KEY_MESSAGE);
  return key;
}

/**
 * Refuse a durable two-factor write (an enrolment, replacement recovery codes)
 * that would fall back to the auth secret while stored data names a ring key
 * (#4456 review): the same rule, from the same place, as credential capture
 * (`data-encryption-legacy-write-guard.ts`). Throws `DataKeyRingMissingError`,
 * which the route reports as a server error. A ring write never asks. Email
 * codes and session challenges are short-lived and exempt; see the note above
 * `createTwoFactorEmailCode`.
 */
async function assertTwoFactorWriteAllowed(
  db: Parameters<typeof assertLegacyWriteAllowed>[0],
): Promise<void> {
  if (writeKey().legacy) await assertLegacyWriteAllowed(db);
}

/** The AES key for an authenticator secret: frozen legacy formula, or ring sub-key. */
function totpEncryptionKey(key: DataKey): Buffer {
  if (!key.legacy) return deriveDataSubkey(key, TOTP_SECRET_RING_PURPOSE);
  return createHash("sha256")
    .update(legacySecretOf(key))
    .update(":two-factor-secret:v1")
    .digest();
}

// test seam
export function encryptTwoFactorSecret(plaintext: string): string {
  const key = writeKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ENCRYPTION_ALGORITHM, totpEncryptionKey(key), iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag();
  return [
    ...(key.legacy ? [LEGACY_ENCRYPTION_VERSION] : [RING_ENCRYPTION_VERSION, key.id]),
    iv.toString("hex"),
    authTag.toString("hex"),
    encrypted,
  ].join(":");
}

/**
 * The key a stored authenticator secret names — `v1` the legacy key, `v2` its
 * ring id — and that key alone; never the others in turn. The envelope is read
 * by `parseTwoFactorSecret`, the same parser the setup count uses.
 */
function totpKeyFor(stored: string): { key: DataKey; envelope: TwoFactorSecretEnvelope } {
  const envelope = parseTwoFactorSecret(stored);
  if (!envelope) {
    throw new Error("Invalid encrypted two-factor secret format");
  }
  const key = dataKeyById(envelope.keyId);
  if (!key) {
    throw new Error(
      envelope.keyId === LEGACY_AUTH_SECRET_KEY_ID
        ? legacyReadsRetired()
          ? `This two-factor secret cannot be read: ${LEGACY_READS_RETIRED_MESSAGE}`
          : NO_KEY_MESSAGE
        : `The data-encryption key "${envelope.keyId}" this two-factor secret was written under is not in DATA_ENCRYPTION_KEYS`,
    );
  }
  return { key, envelope };
}

// test seam
export function decryptTwoFactorSecret(encrypted: string): string {
  const { key, envelope } = totpKeyFor(encrypted);
  const { ivHex, authTagHex, ciphertextHex: ciphertext } = envelope;
  const authTag = Buffer.from(authTagHex, "hex");
  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error("Invalid encrypted two-factor secret authentication tag length");
  }
  const decipher = createDecipheriv(
    ENCRYPTION_ALGORITHM,
    totpEncryptionKey(key),
    Buffer.from(ivHex, "hex"),
    { authTagLength: AUTH_TAG_LENGTH },
  );
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(ciphertext, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

function normalizeOtpCode(code: string) {
  return code.replace(/\s+/g, "").trim();
}

function normalizeRecoveryCode(code: string) {
  return code.replace(/[\s-]+/g, "").trim().toUpperCase();
}

/** The hash a new code is STORED under: the current key's (test seam). */
export function hashTwoFactorCode(code: string) {
  return keyedCodeHash(writeKey(), code);
}

/**
 * Every hash a presented code may be stored under, for a LOOKUP (`codeHash IN
 * …`): one per ring key, or the legacy hash alone while no ring is set. Once a
 * ring is set the legacy hash is not a candidate, which is what retires the
 * recovery codes issued under the auth secret (owner decision on #4456).
 */
export function twoFactorCodeHashCandidates(code: string): string[] {
  const keys = codeHashKeys();
  if (keys.length === 0) throw new Error(NO_KEY_MESSAGE);
  return keys.map((key) => keyedCodeHash(key, code));
}

// test seam
export function hashEmailOtpCode(code: string) {
  return hashTwoFactorCode(normalizeOtpCode(code));
}

// test seam
export function hashRecoveryCode(code: string) {
  return hashTwoFactorCode(normalizeRecoveryCode(code));
}

/**
 * Is a stored recovery-code hash one no lookup can match any more — written
 * under a key `codeHashKeys()` no longer returns? A legacy (unprefixed) hash is
 * retired the moment a ring is set; a ring hash, when its key leaves the ring.
 */
export function isRetiredRecoveryCodeHash(codeHash: string): boolean {
  const id = codeHashKeyId(codeHash);
  return !codeHashKeys().some((key) => key.id === id);
}


/**
 * Does this member still hold unused recovery codes that can no longer sign
 * them in? Drives the notice telling them to generate a new set (owner
 * decision on #4456: legacy codes are invalidated at cut-over and the affected
 * members are told). Advisory, so an invalid ring answers false rather than
 * breaking the page that asks; the sign-in itself still fails closed.
 */
export async function memberHoldsRetiredRecoveryCodes(memberId: string): Promise<boolean> {
  const codes = await prisma.twoFactorRecoveryCode.findMany({
    where: { memberId, usedAt: null },
    select: { codeHash: true },
  });
  try {
    return codes.some((code) => isRetiredRecoveryCodeHash(code.codeHash));
  } catch (error) {
    if (error instanceof DataKeyRingError) return false;
    throw error;
  }
}

function generateEmailOtpCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function generateRecoveryCode() {
  const raw = randomBytes(6).toString("hex").toUpperCase();
  return raw.match(/.{1,4}/g)?.join("-") ?? raw;
}

function generateRecoveryCodes(count = TWO_FACTOR_RECOVERY_CODE_COUNT) {
  return Array.from({ length: count }, () => generateRecoveryCode());
}

function buildTotp(secretBase32: string, label: string) {
  return new OTPAuth.TOTP({
    // DB-first club name via the self-warming sync accessor (E3 #1929): the
    // TOTP issuer/label can lag a rename by up to the sync cache TTL, which only
    // affects NEW enrolments (existing authenticators keep their embedded issuer).
    issuer: getClubIdentitySync().name,
    label,
    algorithm: "SHA1",
    digits: 6,
    period: TWO_FACTOR_TOTP_PERIOD_SECONDS,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
}

export function generateTotpEnrollment(label: string) {
  const secret = new OTPAuth.Secret({ size: 20 });
  const secretBase32 = secret.base32;
  const totp = buildTotp(secretBase32, label);

  return {
    secret: secretBase32,
    otpauthUrl: totp.toString(),
    issuer: getClubIdentitySync().name,
    label,
  };
}

/**
 * The RFC 6238 time step (counter, `floor(unix seconds / 30)`) a presented
 * authenticator code matches for this secret at `nowMs`, or null when it
 * matches none inside the window (the current step and one either side).
 *
 * Pure and NOT exported (#5610, INV-AUTH-014): accepting a code means
 * recording its step, so the only exported doors are `claimStoredTotpCode`
 * (a stored secret: claims the step) and `verifyTotpEnrolmentCode` (a secret
 * not stored yet: hands the step to the enrolment write). There is no exported
 * way to accept a code without its step being recorded.
 *
 * One instant feeds both the match and the counter it is measured from, so a
 * step boundary between two clock reads cannot shift the answer by one.
 *
 * `usedStep` (the stored last accepted step) is skipped, with every step
 * before it: otpauth 9 `afterCounter` tests only steps above it. validate()
 * tries the current step, then the one before, then the one after, and keeps
 * the first match, so without this a code that also happens to match a used
 * step would be matched to that step and refused. The claim stays the
 * authority; this only stops a used step hiding a fresh one.
 */
function matchTotpStep(
  secretBase32: string,
  code: string,
  nowMs: number,
  usedStep: number | null = null,
): number | null {
  const token = normalizeOtpCode(code);
  if (!/^\d{6}$/.test(token)) {
    return null;
  }

  // The label is metadata only — validate() ignores it, computing from the
  // secret/algorithm/digits/period — so the sync accessor's short lag is
  // irrelevant to verification here. validate() returns the matched step's
  // offset from the counter at `timestamp` (otpauth 9: `i - counter`), or null.
  const delta = buildTotp(secretBase32, getClubIdentitySync().bookingsName).validate({
    token,
    timestamp: nowMs,
    window: TWO_FACTOR_TOTP_WINDOW,
    afterCounter: usedStep,
  });
  if (delta === null) return null;
  return OTPAuth.TOTP.counter({ period: TWO_FACTOR_TOTP_PERIOD_SECONDS, timestamp: nowMs }) + delta;
}

declare const totpEnrolmentProofBrand: unique symbol;

/**
 * A code checked against an authenticator secret that is not stored yet, and
 * the step it matched. Only `verifyTotpEnrolmentCode` makes one, and
 * `enrollTwoFactor` takes nothing else, so an authenticator cannot be enrolled
 * without the enrolling code's step being saved with it (#5610).
 */
type TotpEnrolmentProof = {
  readonly secret: string;
  readonly step: number;
  readonly [totpEnrolmentProofBrand]: true;
};

/**
 * Check the first code from a new authenticator, during enrolment only. For a
 * secret already stored use `claimStoredTotpCode`, which records the step.
 */
export function verifyTotpEnrolmentCode(
  secretBase32: string,
  code: string,
): TotpEnrolmentProof | null {
  const step = matchTotpStep(secretBase32, code, Date.now());
  if (step === null) return null;
  return { secret: secretBase32, step } as TotpEnrolmentProof;
}

// Not refused while a ring is missing (#4456 review), unlike the durable writers
// that call assertTwoFactorWriteAllowed, and nor is the session challenge below.
// Both are short-lived — an email code ten minutes, a challenge two — so a legacy
// hash leaves nothing depending on AUTH_SECRET once it expires. Refusing them
// would lock out every email two-factor member, admins included, who then could
// not reach Admin → Setup to see why.
export async function createTwoFactorEmailCode(memberId: string) {
  const code = generateEmailOtpCode();
  const expiresAt = new Date(Date.now() + TWO_FACTOR_EMAIL_CODE_TTL_MS);

  await prisma.$transaction([
    prisma.twoFactorEmailCode.deleteMany({
      where: { memberId, used: false },
    }),
    prisma.twoFactorEmailCode.create({
      data: {
        memberId,
        codeHash: hashEmailOtpCode(code),
        expiresAt,
      },
    }),
  ]);

  return { code, expiresAt };
}

export async function verifyTwoFactorEmailCode(memberId: string, code: string) {
  const record = await prisma.twoFactorEmailCode.findFirst({
    where: { memberId, codeHash: { in: twoFactorCodeHashCandidates(normalizeOtpCode(code)) } },
  });

  const now = new Date();
  if (
    !record ||
    record.memberId !== memberId ||
    record.used ||
    record.expiresAt.getTime() <= now.getTime()
  ) {
    return false;
  }

  // Not while the member is locked out, in the claim itself (#5610).
  const updated = await prisma.twoFactorEmailCode.updateMany({
    where: { id: record.id, used: false, member: { is: memberNotLockedOutAt(now) } },
    data: { used: true },
  });
  return updated.count === 1;
}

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

// Mints a single-use, server-side proof that this member just passed a
// two-factor challenge. Only the HMAC hash is stored; the raw token travels
// through the Auth.js session update within the same request and is consumed
// by the jwt callback, so a client-forged POST to /api/auth/session can never
// flip twoFactorVerified.
//
// The proof kind (`TWO_FACTOR_CHALLENGE_PROOFS`) is a prefix of that token
// and is inside the hashed secret, so swapping the prefix fails the hash.
//
// Not refused while a ring is missing (#4456 review): short-lived, like the email
// code above. It never leaves the sign-in that mints it, lives two minutes and is
// consumed under the same key.
export async function createTwoFactorSessionChallenge(
  memberId: string,
  proof: TwoFactorChallengeProof,
) {
  const token = `${proof}.${randomBytes(32).toString("hex")}`;
  const expiresAt = new Date(Date.now() + TWO_FACTOR_SESSION_CHALLENGE_TTL_MS);

  await prisma.$transaction([
    // Housekeeping only: expired tokens are already unusable. Live tokens for
    // the member are left alone so concurrent challenges cannot race.
    prisma.twoFactorSessionChallenge.deleteMany({
      where: { memberId, expiresAt: { lte: new Date() } },
    }),
    prisma.twoFactorSessionChallenge.create({
      data: {
        memberId,
        tokenHash: hashTwoFactorCode(token),
        expiresAt,
      },
    }),
  ]);

  return token;
}

export async function consumeTwoFactorSessionChallenge(
  memberId: string,
  token: string,
) {
  // Delete-and-count keeps consumption atomic: of two concurrent updates
  // presenting the same token, exactly one can succeed.
  const deleted = await prisma.twoFactorSessionChallenge.deleteMany({
    where: {
      tokenHash: { in: twoFactorCodeHashCandidates(token) },
      memberId,
      expiresAt: { gt: new Date() },
    },
  });

  return deleted.count === 1;
}

/**
 * Accept an authenticator code against the member's stored secret ONCE
 * (#5610, INV-AUTH-014; RFC 6238 section 5.2).
 *
 * The code is matched to its time step, then the step is claimed with one
 * guarded `updateMany`: it matches only while the stored step is null or lower
 * than the matched one, and sets it to the matched step. So the same code, or
 * any code for the same or an earlier step, is refused once a step is
 * recorded, and of two requests presenting one code at the same moment
 * PostgreSQL lets exactly one update the row: the other re-checks the guard
 * after the first commits, matches nothing and is refused. No advisory lock and
 * no transaction (INV-LOCK-001): one single-row statement is the whole claim.
 *
 * The same update also requires the member not to be locked out at the
 * instant the code is matched, so a correct code that arrives after another
 * request wrote the lock is refused, and the lock stays: the routes check the
 * lock on an earlier read, which cannot see a lock written since.
 *
 * The claim is also guarded on the ciphertext read, as recovery codes are on
 * their hash (#4456), so a secret cleared or replaced since the read is not
 * claimed. A data-key re-wrap of the same secret committing between the read
 * and the update refuses that attempt, which the caller counts as a failure;
 * no step was recorded, so the same code works again on a retry.
 *
 * Returns false for a wrong, reused or locked-out code, so a caller treats all
 * three the same way: same message, same status, same failure count.
 */
export async function claimStoredTotpCode(memberId: string, code: string): Promise<boolean> {
  const member = await prisma.member.findUnique({
    where: { id: memberId },
    select: { totpSecret: true, totpLastAcceptedStep: true },
  });

  if (!member?.totpSecret) {
    return false;
  }

  const nowMs = Date.now();
  const step = matchTotpStep(
    decryptTwoFactorSecret(member.totpSecret),
    code,
    nowMs,
    member.totpLastAcceptedStep,
  );
  if (step === null) return false;

  const claimed = await prisma.member.updateMany({
    where: {
      id: memberId,
      totpSecret: member.totpSecret,
      AND: [
        { OR: [{ totpLastAcceptedStep: null }, { totpLastAcceptedStep: { lt: step } }] },
        memberNotLockedOutAt(new Date(nowMs)),
      ],
    },
    data: { totpLastAcceptedStep: step },
  });
  return claimed.count === 1;
}

export async function consumeRecoveryCode(memberId: string, code: string) {
  const record = await prisma.twoFactorRecoveryCode.findFirst({
    where: { memberId, codeHash: { in: twoFactorCodeHashCandidates(normalizeRecoveryCode(code)) } },
  });

  if (!record || record.memberId !== memberId || record.usedAt) {
    return false;
  }

  // Claimed on the hash it matched too, so a code the data-key re-encrypt
  // retired meanwhile (its hash rewritten) is not used after all (#4456); and
  // not while the member is locked out (#5610).
  const now = new Date();
  const updated = await prisma.twoFactorRecoveryCode.updateMany({
    where: {
      id: record.id,
      codeHash: record.codeHash,
      usedAt: null,
      member: { is: memberNotLockedOutAt(now) },
    },
    data: { usedAt: now },
  });
  return updated.count === 1;
}

export async function replaceRecoveryCodes(params: {
  memberId: string;
  /** Who replaced them: the member themself on the regenerate route (#3454). Never a job. */
  actor: TwoFactorPersonActor;
  request?: TwoFactorRequestContext;
  /** Issue time of the session writing the codes. A reset newer than it refuses. */
  sessionIssuedAt?: Date | null;
}) {
  const { memberId } = params;
  assertTwoFactorActorMayAct(
    TWO_FACTOR_AUDIT_ACTIONS.recoveryCodesReplaced,
    params.actor,
    memberId,
  );
  const recoveryCodes = generateRecoveryCodes();

  // ONE interactive transaction, so the audit row commits with the new codes
  // or neither does (#3454): replacing them invalidates every unused code, the
  // same class of credential change as an enrolment.
  await prisma.$transaction(async (tx) => {
    await assertEnrolmentNotSuperseded(tx, memberId, params.sessionIssuedAt ?? null);
    await assertTwoFactorWriteAllowed(tx);
    await tx.twoFactorRecoveryCode.deleteMany({ where: { memberId } });
    await tx.twoFactorRecoveryCode.createMany({
      data: recoveryCodes.map((code) => ({
        memberId,
        codeHash: hashRecoveryCode(code),
      })),
    });
    await recordTwoFactorMutation(tx, {
      action: TWO_FACTOR_AUDIT_ACTIONS.recoveryCodesReplaced,
      actor: params.actor,
      subjectMemberId: memberId,
      method: null,
      authenticatorApp: false,
      recoveryCodesIssued: recoveryCodes.length,
      request: params.request,
    });
  });

  return recoveryCodes;
}

/**
 * What is being enrolled. An authenticator comes only with the proof from
 * `verifyTotpEnrolmentCode`, which carries the step its enrolling code matched,
 * so a TOTP enrolment without it does not compile (#5610).
 */
type EnrolledFactor =
  | { method: Extract<TwoFactorMethod, "TOTP">; authenticator: TotpEnrolmentProof }
  | { method: Extract<TwoFactorMethod, "EMAIL">; authenticator?: never };

/**
 * The step to store with an enrolment. A new secret starts from its enrolling
 * code's step. Re-enrolling the secret already stored never moves its step
 * backwards, so a code already accepted for it stays used (#5610). An
 * unreadable stored secret is treated as a different one.
 */
function enrolmentStep(proof: TotpEnrolmentProof, stored: { totpSecret: string | null; totpLastAcceptedStep: number | null } | null): number {
  if (!stored?.totpSecret || stored.totpLastAcceptedStep === null) return proof.step;
  let sameSecret = false;
  try {
    sameSecret = decryptTwoFactorSecret(stored.totpSecret) === proof.secret;
  } catch {
    sameSecret = false;
  }
  return sameSecret ? Math.max(proof.step, stored.totpLastAcceptedStep) : proof.step;
}

export async function enrollTwoFactor(params: EnrolledFactor & {
  memberId: string;
  /** Who enrolled — the member themself on the enrolment routes (#3454). Never a job. */
  actor: TwoFactorPersonActor;
  request?: TwoFactorRequestContext;
  /** Issue time of the session enrolling. A reset newer than it refuses. */
  sessionIssuedAt?: Date | null;
}) {
  // A member actor must be the member being enrolled (#3454 review).
  assertTwoFactorActorMayAct(TWO_FACTOR_AUDIT_ACTIONS.enrolled, params.actor, params.memberId);
  const recoveryCodes = generateRecoveryCodes();
  const authenticator = params.method === "TOTP" ? params.authenticator : null;
  const storesTotpSecret = authenticator !== null;
  const encryptedTotpSecret = authenticator ? encryptTwoFactorSecret(authenticator.secret) : null;

  // ONE interactive transaction, so the audit row commits with the enrolment
  // or neither does (#3454). It was an array transaction, which cannot write a
  // row through `createAuditLog`.
  await prisma.$transaction(async (tx) => {
    await assertEnrolmentNotSuperseded(tx, params.memberId, params.sessionIssuedAt ?? null);
    await assertTwoFactorWriteAllowed(tx);
    // Read under the member row lock the check above took, so the comparison
    // with the stored secret holds until this transaction writes.
    const stored = authenticator
      ? await tx.member.findUnique({
          where: { id: params.memberId },
          select: { totpSecret: true, totpLastAcceptedStep: true },
        })
      : null;
    await tx.member.update({
      where: { id: params.memberId },
      data: {
        twoFactorEnabled: true,
        twoFactorMethod: params.method,
        totpSecret: encryptedTotpSecret,
        // The enrolling code's step (never behind the stored step of the same
        // secret), or null with no authenticator (#5610).
        totpLastAcceptedStep: authenticator ? enrolmentStep(authenticator, stored) : null,
        twoFactorEnrolledAt: new Date(),
        twoFactorFailedAttempts: 0,
        twoFactorLockedUntil: null,
      },
    });
    await tx.twoFactorRecoveryCode.deleteMany({
      where: { memberId: params.memberId },
    });
    await tx.twoFactorRecoveryCode.createMany({
      data: recoveryCodes.map((code) => ({
        memberId: params.memberId,
        codeHash: hashRecoveryCode(code),
      })),
    });
    await tx.twoFactorEmailCode.deleteMany({
      where: { memberId: params.memberId },
    });
    await recordTwoFactorMutation(tx, {
      action: TWO_FACTOR_AUDIT_ACTIONS.enrolled,
      actor: params.actor,
      subjectMemberId: params.memberId,
      method: params.method,
      authenticatorApp: storesTotpSecret,
      request: params.request,
    });
  });

  return recoveryCodes;
}
