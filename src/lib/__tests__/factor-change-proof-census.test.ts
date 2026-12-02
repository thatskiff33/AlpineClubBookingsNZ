/**
 * Every route that adds or removes a factor asks for a recent proof
 * (INV-AUTH-008, #5585 review).
 *
 * A session left open must not add a factor of its own, remove one, or mint
 * recovery codes, because each of those can later pass "Confirm it's you" or
 * an officer's sign-in challenge. Recovery-code regeneration slipped through
 * once because nothing listed the callers; this census does. Any file under
 * `src/` that calls one of the factor writers below, under any imported
 * name or local alias, must make every writer call inside an exported
 * handler that calls `requireEnrolmentProof` (directly, or through the
 * passkey guard's `registrationAllowed`) at its own top level before that
 * call, keeps the result, and returns the refusal in the next statement. A
 * writer called outside an exported handler (a module-level helper) is
 * flagged, since nothing ties it to a proof. That check follows direct calls
 * only, so a second one refuses every other way of reaching a writer: outside
 * the defining modules a writer's name may appear only in a plain import and
 * as a direct call. Re-exporting or assigning it under another name, an
 * aliased import, destructuring it from a namespace, `.bind`/`.call`/`.apply`,
 * a string key and passing it as a value are all refused, whether or not a
 * proof is near (#5585 review, third round). Neither check reads the proof's
 * arguments. The scanner's discrimination is proved against synthetic sources
 * at the bottom.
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

/**
 * Calls that carry the proof check, and the refusal each must be followed by.
 * `registrationAllowed` is pinned below to call `requireEnrolmentProof` and
 * hand back its refusal.
 */
const PROOF_CALLS = {
  requireEnrolmentProof: (v: string) => `if (!${v}.ok) return ${v}.response;`,
  registrationAllowed: (v: string) => `if (${v}) return ${v};`,
} as const;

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

/** Every regular-expression metacharacter, the backslash included, so a name is matched literally. */
const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The names a file can call each of `names` by: the name itself, any local
 * alias from an import or a destructured dynamic import (`a as b`, `a: b`),
 * and `ns.name` for a namespace import or a whole-module dynamic import.
 * Resolution is by name, whatever the module, so a rename never hides a call.
 */
function callableNames(source: string, names: readonly string[]): Map<string, string[]> {
  const byName = new Map(names.map((name) => [name, [name]]));
  const lists = [
    ...source.matchAll(/\bimport\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\b/g),
    ...source.matchAll(/\{([^{}]*)\}\s*=\s*(?:await\s+)?import\s*\(/g),
  ];
  for (const list of lists) {
    for (const spec of list[1].split(",")) {
      const parts = spec.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/);
      if (parts.length === 2 && byName.has(parts[0])) byName.get(parts[0])?.push(parts[1].trim());
    }
  }
  const namespaces = [
    ...source.matchAll(/\bimport\s+\*\s+as\s+(\w+)/g),
    ...source.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?import\s*\(/g),
  ].map((match) => match[1]);
  for (const [name, locals] of byName) {
    for (const ns of namespaces) locals.push(`${ns}.${name}`);
    addAssignedAliases(source, locals);
  }
  return byName;
}

/**
 * Adds every local a name is assigned to (`const mint = replaceRecoveryCodes;`,
 * `fn = mint;`), repeatedly, so a chain of assignments is followed too.
 */
function addAssignedAliases(source: string, locals: string[]): void {
  for (let i = 0; i < locals.length; i += 1) {
    const assigned = new RegExp(
      `(?<![\\w$.])([A-Za-z_$][\\w$]*)\\s*(?::[^=;]+)?=\\s*${escape(locals[i])}\\s*[;,\\n)]`,
      "g",
    );
    for (const match of source.matchAll(assigned)) {
      if (!locals.includes(match[1])) locals.push(match[1]);
    }
  }
}

/** Where every call to any of `locals` starts. */
function callIndexes(source: string, locals: readonly string[]): number[] {
  const at: number[] = [];
  for (const local of locals) {
    for (const match of source.matchAll(new RegExp(`(?<![\\w$])${escape(local)}\\s*\\(`, "g"))) {
      if (match.index !== undefined) at.push(match.index);
    }
  }
  return at.sort((a, b) => a - b);
}

/**
 * The exported handlers' bodies, from the `export` line to the closing brace
 * at column 0: `export async function POST(…) {` and
 * `export const POST = async (…) => {`.
 */
function exportedHandlers(source: string): Array<{ start: number; end: number }> {
  const handlers: Array<{ start: number; end: number }> = [];
  const heads = /^export\s+(?:(?:async\s+)?function\s+\w+|const\s+\w+\s*=\s*(?:async\b)?)/gm;
  for (const head of source.matchAll(heads)) {
    if (head.index === undefined) continue;
    const close = source.indexOf("\n}", head.index);
    handlers.push({ start: head.index, end: close === -1 ? source.length : close + 2 });
  }
  return handlers;
}

/**
 * Whether a proof call is made before `writerAt` at the handler's top level
 * (two-space indent, so not inside a branch that may not run), its result is
 * kept, and the very next statement returns its refusal.
 */
function provedBefore(source: string, writerAt: number, proofNames: Map<string, string[]>): boolean {
  for (const [name, locals] of proofNames) {
    const check = PROOF_CALLS[name as keyof typeof PROOF_CALLS];
    for (const local of locals) {
      const call = new RegExp(`^  const (\\w+) = await ${escape(local)}\\s*\\(`, "gm");
      for (const match of source.matchAll(call)) {
        if (match.index === undefined || match.index > writerAt) continue;
        const end = source.indexOf(";\n", match.index);
        if (end === -1 || end > writerAt) continue;
        const next = source.slice(end + 2).split("\n").find((line) => line.trim() !== "");
        if (next === `  ${check(match[1])}`) return true;
      }
    }
  }
  return false;
}

/**
 * Callers of a factor writer, and those with any writer call that is not
 * inside an exported handler refusing on the proof before it.
 */
function scanFactorChangeProof(files: Map<string, string>) {
  const callers: string[] = [];
  const unproved: string[] = [];
  for (const [file, text] of files) {
    if (DEFINING_MODULES.has(file)) continue;
    // A call named only in a comment is not a call.
    const source = stripComments(text);
    const writers = [...callableNames(source, FACTOR_WRITERS).values()].flat();
    const writerCalls = callIndexes(source, writers);
    // Re-exporting a writer under any name hands it on unchecked.
    const reExports = new RegExp(`\\bexport\\s*\\{[^}]*\\b(?:${FACTOR_WRITERS.join("|")})\\b[^}]*\\}`).test(source);
    if (writerCalls.length === 0 && !reExports) continue;
    callers.push(file);
    const proofs = callableNames(source, Object.keys(PROOF_CALLS));
    const handlers = exportedHandlers(source);
    const everyCallProved = writerCalls.every((at) => {
      const handler = handlers.find((h) => h.start <= at && at < h.end);
      if (!handler) return false;
      return provedBefore(source.slice(handler.start, handler.end), at - handler.start, proofs);
    });
    if (reExports || !everyCallProved) unproved.push(file);
  }
  return { callers: callers.sort(), unproved: unproved.sort() };
}

/**
 * Files that reach a writer other than by a plain import and a direct call.
 * `scanFactorChangeProof` proves direct calls; every other mention would hand
 * the writer on unchecked, so it is refused outright.
 */
function indirectWriterMentions(files: Map<string, string>): string[] {
  const flagged: string[] = [];
  const names = FACTOR_WRITERS.join("|");
  const plainImport = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["'][^"']+["'];?/g;
  for (const [file, text] of files) {
    if (DEFINING_MODULES.has(file)) continue;
    let aliased = false;
    const source = stripComments(text).replace(plainImport, (_match, body: string) => {
      if (new RegExp(`\\b(?:${names})\\s+as\\b`).test(body)) aliased = true;
      return "";
    });
    const handedOn = new RegExp(`\\b(?:${names})\\b(?!\\s*\\()`).test(source);
    if (aliased || handedOn) flagged.push(file);
  }
  return flagged.sort();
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

  it("finds no file that reaches a factor writer other than by a plain import and a direct call", () => {
    expect(indirectWriterMentions(readSourceTree(join(process.cwd(), "src")))).toEqual([]);
  });

  it.each([
    ["re-exported under another name", 'import { replaceRecoveryCodes } from "@/lib/two-factor";\nexport const mint = replaceRecoveryCodes;\n'],
    ["imported under an alias", 'import { deletePasskey as d } from "@/lib/webauthn";\nexport { d as drop };\n'],
    ["destructured from a namespace", 'import * as tf from "@/lib/two-factor";\nconst { replaceRecoveryCodes: mint } = tf;\nexport const go = () => mint({});\n'],
    ["bound", 'import * as tf from "@/lib/two-factor";\nexport const go = tf.enrollTwoFactor.bind(null);\n'],
    ["reached by a string key", 'import * as tf from "@/lib/two-factor";\nexport const go = () => tf["enrollTwoFactor"]({});\n'],
    ["passed as a value", 'import { replaceRecoveryCodes } from "@/lib/two-factor";\nexport const go = () => withRetry(replaceRecoveryCodes, 3);\n'],
    ["destructured from a dynamic import", 'export async function POST() {\n  const { enrollTwoFactor } = await import("@/lib/two-factor");\n  return enrollTwoFactor({});\n}\n'],
  ])("refuses a writer %s", (_label, source) => {
    expect(indirectWriterMentions(new Map([["src/lib/wrapper.ts", source]]))).toEqual(["src/lib/wrapper.ts"]);
  });

  it.each([
    ["a plain import and a direct call", 'import { enrollTwoFactor } from "@/lib/two-factor";\nexport async function POST() {\n  return enrollTwoFactor({});\n}\n'],
    ["a call through a namespace import", 'import * as tf from "@/lib/two-factor";\nexport async function POST() {\n  return tf.replaceRecoveryCodes({});\n}\n'],
    ["a mention only in a comment", '// deletePasskey calls this\nexport const x = 1;\n'],
  ])("allows %s", (_label, source) => {
    expect(indirectWriterMentions(new Map([["src/app/api/x/route.ts", source]]))).toEqual([]);
  });

  it("leaves the defining modules out of the indirect-mention check", () => {
    expect(indirectWriterMentions(new Map([["src/lib/two-factor.ts", "export const mint = replaceRecoveryCodes;\n"]]))).toEqual([]);
  });

  it("pins the passkey guard's registrationAllowed to call requireEnrolmentProof and return its refusal", () => {
    const source = stripComments(readFileSync(join(process.cwd(), GUARD), "utf8"));
    const body = source.slice(source.indexOf("export async function registrationAllowed"));
    const end = body.indexOf("\n}\n");
    const fn = body.slice(0, end);
    expect(fn).toMatch(/^  const proof = await requireEnrolmentProof\s*\(/m);
    expect(fn).toMatch(/^  return proof\.ok \? null : proof\.response;$/m);
  });

  const PROVED = "  const proof = await requireEnrolmentProof(session, member);\n  if (!proof.ok) return proof.response;\n";

  /**
   * A route file whose one exported handler runs `body`. Import and export
   * lines in `body` go to the top of the file; `extra` follows the handler.
   */
  function route(body: string, extra = ""): string {
    const lines = body.split("\n");
    const top = lines.filter((line) => /^(?:import|export) /.test(line));
    const inner = lines.filter((line) => !/^(?:import|export) /.test(line)).join("\n");
    return `${top.join("\n")}\nexport async function POST() {\n${inner}}\n${extra}`;
  }

  it.each([
    ["no proof call", "  await replaceRecoveryCodes({});\n"],
    ["a proof call after the writer", `  await enrollTwoFactor({});\n${PROVED}`],
    ["a proof call only in a comment", "  // await requireEnrolmentProof(session, member);\n  await enrollTwoFactor({});\n"],
    ["a proof whose result is never checked", "  const proof = await requireEnrolmentProof(session, member);\n  await enrollTwoFactor({});\n"],
    ["a proof call not awaited into a result", "  await requireEnrolmentProof(session, member);\n  await enrollTwoFactor({});\n"],
    [
      "a proof checked only after other work",
      "  const proof = await requireEnrolmentProof(session, member);\n  await log();\n  if (!proof.ok) return proof.response;\n  await enrollTwoFactor({});\n",
    ],
    [
      "a proof inside a branch",
      "  if (flag) {\n    const proof = await requireEnrolmentProof(session, member);\n    if (!proof.ok) return proof.response;\n  }\n  await enrollTwoFactor({});\n",
    ],
    [
      "a passkey refusal that is not returned",
      "  const refused = await registrationAllowed(guard);\n  await deletePasskey({});\n",
    ],
    [
      "a writer imported under another name",
      `import { enrollTwoFactor as enrol } from "@/lib/two-factor";\n  await enrol({});\n`,
    ],
    [
      "a writer from a dynamic import under another name",
      `  const { replaceRecoveryCodes: mint } = await import("@/lib/two-factor");\n  await mint({});\n`,
    ],
    [
      "a writer through a namespace import",
      `import * as tf from "@/lib/two-factor";\n  await tf.enrollTwoFactor({});\n`,
    ],
    ["a writer re-exported under another name", `export { deletePasskey as drop } from "@/lib/webauthn";\n`],
    [
      "a writer aliased by assignment",
      "  const mint = replaceRecoveryCodes;\n  await mint({});\n",
    ],
    [
      "a writer aliased through a chain of assignments",
      "  const a = deletePasskey;\n  let b;\n  b = a;\n  await b({});\n",
    ],
  ])("flags %s", (_name, body) => {
    const result = scanFactorChangeProof(new Map([["src/app/api/probe/route.ts", route(body)]]));
    expect(result.callers).toEqual(["src/app/api/probe/route.ts"]);
    expect(result.unproved).toEqual(["src/app/api/probe/route.ts"]);
  });

  it.each([
    ["a checked proof", `${PROVED}  await enrollTwoFactor({});\n`],
    [
      "a checked passkey refusal",
      "  const refused = await registrationAllowed(guard);\n  if (refused) return refused;\n\n  await deletePasskey({});\n",
    ],
    [
      "a checked proof imported under another name, before a renamed writer",
      `import { requireEnrolmentProof as prove } from "@/lib/require-recent-auth";\nimport { enrollTwoFactor as enrol } from "@/lib/two-factor";\n  const proof = await prove(session, member);\n  if (!proof.ok) return proof.response;\n  await enrol({});\n`,
    ],
    [
      "a checked proof before a writer aliased by assignment",
      `${PROVED}  const mint = replaceRecoveryCodes;\n  await mint({});\n`,
    ],
  ])("accepts %s", (_name, body) => {
    const result = scanFactorChangeProof(new Map([["src/app/api/probe/route.ts", route(body)]]));
    expect(result.callers).toEqual(["src/app/api/probe/route.ts"]);
    expect(result.unproved).toEqual([]);
  });

  // #5585 re-review: the proof must be in the same exported handler as each
  // writer call, not merely somewhere earlier in the file.
  it.each([
    [
      "a second handler with no proof beside a proved one",
      route(`${PROVED}  await deletePasskey({});\n`, "export async function PATCH() {\n  await deletePasskey({});\n}\n"),
    ],
    [
      "a proof only inside a module-level helper the handler never calls",
      `async function helper() {\n${PROVED}}\n${route("  await enrollTwoFactor({});\n")}`,
    ],
    [
      "a writer called only from a module-level helper",
      `async function mint() {\n  return replaceRecoveryCodes({});\n}\n${route(`${PROVED}  await mint();\n`)}`,
    ],
    [
      "a proved handler followed by a second writer call in an unproved arrow handler",
      route(`${PROVED}  await enrollTwoFactor({});\n`, "export const PUT = async () => {\n  await enrollTwoFactor({});\n};\n"),
    ],
  ])("flags %s", (_name, source) => {
    const result = scanFactorChangeProof(new Map([["src/app/api/probe/route.ts", source]]));
    expect(result.callers).toEqual(["src/app/api/probe/route.ts"]);
    expect(result.unproved).toEqual(["src/app/api/probe/route.ts"]);
  });

  it("accepts two handlers that each refuse on their own proof", () => {
    const source = route(
      `${PROVED}  await deletePasskey({});\n`,
      `export async function PATCH() {\n${PROVED}  await deletePasskey({});\n}\n`,
    );
    const result = scanFactorChangeProof(new Map([["src/app/api/probe/route.ts", source]]));
    expect(result.unproved).toEqual([]);
  });

  it("leaves the defining modules out", () => {
    const result = scanFactorChangeProof(
      new Map([["src/lib/two-factor.ts", "export async function enrollTwoFactor() {}\nenrollTwoFactor();"]]),
    );
    expect(result.callers).toEqual([]);
  });
});
