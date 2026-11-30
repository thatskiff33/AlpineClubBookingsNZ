/**
 * Every route that adds or removes a factor asks for a recent proof
 * (INV-AUTH-008, #5585 review).
 *
 * A session left open must not add a factor of its own, remove one, or mint
 * recovery codes, because each of those can later pass "Confirm it's you" or
 * an officer's sign-in challenge. Recovery-code regeneration slipped through
 * once because nothing listed the callers; this census does. Any file under
 * `src/` that calls one of the factor writers below must call
 * `requireEnrolmentProof` (directly, or through the passkey guard's
 * `registrationAllowed`) before the writer. The scanner's discrimination is
 * proved against synthetic sources at the bottom.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const FACTOR_WRITERS = [
  "enrollTwoFactor",
  "replaceRecoveryCodes",
  "verifyPasskeyRegistration",
  "deletePasskey",
] as const;

/** Calls that carry the proof check. `registrationAllowed` is pinned below to call it. */
const PROOF_CALLS = ["requireEnrolmentProof", "registrationAllowed"] as const;

/** The modules that define the writers; they are the writers, not callers. */
const DEFINING_MODULES = new Set(["src/lib/two-factor.ts", "src/lib/webauthn.ts"]);

/** Every caller today. A new one is added here once it carries the proof. */
const EXPECTED_CALLERS = [
  "src/app/api/auth/2fa/enroll/email/route.ts",
  "src/app/api/auth/2fa/enroll/totp/route.ts",
  "src/app/api/auth/2fa/recovery/regenerate/route.ts",
  "src/app/api/auth/2fa/webauthn/[id]/route.ts",
  "src/app/api/auth/2fa/webauthn/register/verify/route.ts",
];

const GUARD = "src/app/api/auth/2fa/webauthn/guard.ts";

function firstCallIndex(source: string, names: readonly string[]): number {
  let first = -1;
  for (const name of names) {
    const match = new RegExp(`\\b${name}\\s*\\(`).exec(source);
    if (match && (first === -1 || match.index < first)) first = match.index;
  }
  return first;
}

/** Callers of a factor writer, and those whose first writer call has no proof call before it. */
function scanFactorChangeProof(files: Map<string, string>) {
  const callers: string[] = [];
  const unproved: string[] = [];
  for (const [file, text] of files) {
    if (DEFINING_MODULES.has(file)) continue;
    // A call named only in a comment is not a call.
    const source = stripComments(text);
    const writerAt = firstCallIndex(source, FACTOR_WRITERS);
    if (writerAt === -1) continue;
    callers.push(file);
    const proofAt = firstCallIndex(source, PROOF_CALLS);
    if (proofAt === -1 || proofAt > writerAt) unproved.push(file);
  }
  return { callers: callers.sort(), unproved: unproved.sort() };
}

function readSourceTree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        files.set(relative(process.cwd(), full).split(sep).join("/"), readFileSync(full, "utf8"));
      }
    }
  };
  walk(root);
  return files;
}

describe("factor change proof census (#5585 review)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  it("finds every factor writer's caller, and each asks for the proof first", () => {
    const result = scanFactorChangeProof(readSourceTree(join(process.cwd(), "src")));
    expect(result.callers).toEqual(EXPECTED_CALLERS);
    expect(result.unproved).toEqual([]);
  });

  it("pins the passkey guard's registrationAllowed to call requireEnrolmentProof", () => {
    const source = stripComments(readFileSync(join(process.cwd(), GUARD), "utf8"));
    const body = source.slice(source.indexOf("export async function registrationAllowed"));
    const end = body.indexOf("\n}\n");
    expect(body.slice(0, end)).toMatch(/\brequireEnrolmentProof\s*\(/);
  });

  it("flags a caller with no proof call, one made after the writer, or one only in a comment", () => {
    const result = scanFactorChangeProof(
      new Map([
        ["src/app/api/probe/none/route.ts", "await replaceRecoveryCodes({});"],
        [
          "src/app/api/probe/late/route.ts",
          "await enrollTwoFactor({});\nawait requireEnrolmentProof(session, member);",
        ],
        [
          "src/app/api/probe/ok/route.ts",
          "await registrationAllowed(guard);\nawait deletePasskey({});",
        ],
        [
          "src/app/api/probe/commented/route.ts",
          "// await requireEnrolmentProof(session, member);\nawait enrollTwoFactor({});",
        ],
        ["src/lib/two-factor.ts", "export async function enrollTwoFactor() {}\nenrollTwoFactor();"],
      ]),
    );
    expect(result.callers).toEqual([
      "src/app/api/probe/commented/route.ts",
      "src/app/api/probe/late/route.ts",
      "src/app/api/probe/none/route.ts",
      "src/app/api/probe/ok/route.ts",
    ]);
    expect(result.unproved).toEqual([
      "src/app/api/probe/commented/route.ts",
      "src/app/api/probe/late/route.ts",
      "src/app/api/probe/none/route.ts",
    ]);
  });
});
