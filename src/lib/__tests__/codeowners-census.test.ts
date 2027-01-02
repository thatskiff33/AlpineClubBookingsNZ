/**
 * `.github/CODEOWNERS` cannot rot (#3341).
 *
 * The file is the mechanical half of the money gate, and since #3843 of the
 * dependency-audit security gate: once "Require review from
 * Code Owners" is on for `main`, a pull request touching a listed path needs the
 * owner's Approve. GitHub never complains about a pattern that matches nothing —
 * it simply stops gating — so a renamed money module would silently leave the
 * gate while the file still read as complete. This census makes that loud, and
 * holds the file to the three surfaces the owner scoped it to.
 *
 * `git ls-files` is the instrument, because CODEOWNERS is evaluated against the
 * files a pull request changes, which are tracked files. It reads the index, so
 * a shallow CI checkout answers it exactly as a full one does.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const OWNER = "@thatskiff33";

/**
 * The ceiling on the owned share of non-test `src/lib` TypeScript, set from the
 * surface as measured rather than from an estimate. #3341 guessed "about 7%";
 * owning every module that mints, charges, refunds, credits, settles or sizes
 * money — the list grew once review traced the callers of the ask-sizing,
 * refund and settlement functions — measured 137 of 1132 (12.1%). 15% leaves
 * room for new money modules and still reds a glob that starts sweeping in
 * unrelated code; raise it only with the modules that justify it.
 *
 * 16% from 5 Oct 2026, measured at 188-189 of about 1254 (15.0-15.1%), for new
 * money modules: the booking ledger's back-post (#3583,
 * `booking-ledger-back-post*.ts`), #3854's group-settlement poster
 * (`booking-ledger-group-settlement-*.ts`, the census's `-group.ts`), and
 * #3836's applied-credit allocation (`credit-only-card-payment.ts`,
 * `xero-applied-credit-*.ts`, `xero-booking-repair-applied-credit.ts`).
 * And (#3829, epic #3813 composed with main at 185 of 1250, 14.8%): nine
 * new money modules, each owned by an existing glob rather than a widened one -
 * the by-hand refund task and its refusal (`edit-refund-hand-back.ts`,
 * `manual-refund-task-settlement-refusal.ts`, `refund-event-outside-settlement.ts`),
 * the refund-request credit note (`refund-request-credit-note.ts`,
 * `xero-refund-request-credit-note-outbox.ts`), late internet-banking cash
 * credit (`internet-banking-late-cash-credit.ts`), the multi-code price delta
 * and request reader (`booking-modification-promo-delta.ts`,
 * `booking-modify-promo-request.ts`) and the settlement options split out of
 * `booking-modify-settlement.ts` (`booking-modify-settlement-options.ts`):
 * 194 of 1271, 15.3%.
 *
 * And (#3583, #3854, #3836, #3880 on main, 7 Oct): fourteen new money modules,
 * each owned by an existing glob rather than a widened one - the booking-ledger
 * back-post and its report and group split (`booking-ledger-back-post.ts`,
 * `booking-ledger-back-post-report.ts`, `booking-ledger-back-post-group.ts`,
 * `manual-refund-hand-back-route.ts`), group-settled children on the ledger
 * (`booking-ledger-group-settlement-posting.ts`,
 * `booking-ledger-group-settlement-sync.ts`, `booking-ledger-group-child-plan.ts`,
 * `booking-ledger-projection-census-group.ts`, `group-settlement-refund-plan.ts`),
 * the credit-only card invoice allocation (`credit-only-card-payment.ts`,
 * `xero-applied-credit-plan.ts`, `xero-applied-credit-ledger-state.ts`,
 * `xero-booking-repair-applied-credit.ts`) and the one in-flight refund credit
 * note per payment (`xero-refund-note-in-flight.ts`): 208 of 1290, 16.1%, so
 * the ceiling moves to 17%.
 *
 * And (#4104, on main at 234 of 1377, 16.99%): two new money modules, each
 * owned by the existing `*refund*` glob rather than a widened one - a card
 * refund Stripe failed later kept owed (`card-refund-failed-later.ts`) and its
 * cron read-back (`card-refund-status-sync.ts`): 236 of 1381, 17.1%, so the
 * ceiling moves to 18%.
 * And 15 Oct 2026 (#4081, owner decision
 * https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/4137#issuecomment-6182360366):
 * the one writer of a Stripe intent's ledger row, which keeps a captured status
 * and an edit's attribution (`payment-intent-ledger-row-write.ts`), is owned by
 * the existing `payment-*` glob rather than a widened one, inside the same 18%
 * ceiling: 237 of 1382, 17.1%, measured on the tree composed with #4104.
 * And 18 Oct 2026 (#4162, owner decision
 * https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4162#issuecomment-6245873327):
 * seven new money modules, each owned by the
 * existing `*refund*` glob rather than a widened one - the voided bank-transfer
 * refund note's classifier, nightly follow-up, answers, count, copy and key
 * (`bank-refund-void-*.ts`) and the allocation unwind
 * (`refund-allocation-unwind.ts`): 256 of 1420, 18.03%, so the ceiling moves
 * to 18.5%.
 * And 25 Oct 2026 (#4270, owner decision
 * https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4270#issuecomment-6379874460):
 * four new money modules, each owned by the existing `xero-*credit*` glob rather
 * than a widened one - the inbound credit-note mirror, its plan, its sweep and
 * the shared outside-spend comparator (`xero-credit-note-mirror*.ts`,
 * `xero-credit-note-outside-spend.ts`): 270 of 1457, 18.53%, so the ceiling
 * moves to 18.6%.
 * And 25 Oct 2026 (#4270, merged onto #4253's new money modules,
 * which the ceiling above had no room for): the same four mirror modules
 * measured on the composed tree, 277 of 1480, 18.72%, so the ceiling moves to 18.8%.

 * And 25 Oct 2026 (#4320, owner decision
 * https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4320#issuecomment-6391295547,
 * which sets the ceiling at 19%): the reversal's intent hygiene
 * (`manual-settlement-intent-hygiene.ts`), owned by the existing
 * `*settlement*` glob, so the ceiling moves to 19%.
 * And 25 Oct 2026 (#4312, under that same 19% decision): the bank-transfer card
 * refund note modules (`card-refund-own-note*.ts`, `card-refund-resend-answer.ts`),
 * owned by the existing `*refund*` glob, fit under it.
 * And 27 Dec 2026 (#5682, owner decision
 * https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/6116#issuecomment-8116817636):
 * a grant's own deductions, the sorted-in-Xero mark and the wording for a Xero
 * document (`xero-cash-credit-grant-deductions.ts`, `-overlap-mark.ts`,
 * `-kind-words.ts`), owned by the existing `xero-*credit*` glob: 503 of 2645,
 * 19.02%, so the ceiling moves to 20%.
 */
const MAX_OWNED_SRC_LIB_SHARE = 0.2;

/**
 * Outside `src/lib`, a share of one directory bounds nothing, so every pattern
 * there must start with one of these prefixes AND the owned files outside
 * `src/lib` stay under a count. Measured 18 when this was set.
 */
const ALLOWED_PREFIXES = [
  "/src/lib/",
  "/src/app/api/webhooks/stripe/",
  "/src/app/api/payments/",
  "/src/app/api/pay/",
  "/src/app/api/bookings/",
  "/src/app/api/admin/payments/",
  "/src/app/api/admin/refund-requests/",
  "/docs/invariants/",
  "/.github/CODEOWNERS",
  // #3843, third owner decision (issuecomment-5967784861): the dependency-audit
  // security gate — mitigation records, the patches they bind, and the two
  // scripts that judge them. Deliberately NOT pnpm-workspace.yaml.
  "/dependency-mitigations.d/",
  "/patches/",
  "/scripts/ci/dependency-mitigation.mjs",
  "/scripts/ci/audit-dependencies.mjs",
  // #3853: required-workflow and npm install configuration must be reviewed.
  "/.github/workflows/",
  "/.npmrc",
  // #5673: the required secret scan's scripts and rule set, which moved the
  // pull request's range logic out of the workflow the line above owns.
  "/scripts/ci/gitleaks-",
  "/.gitleaks.toml",
  "/.gitleaksignore",
];
// #4459 raised this from 40 to 41: the two money-test workflows are CI
// configuration the `/.github/workflows/` pattern already owns, not a widened glob.
// #4759 raised it to 42: #4464's `status-board.yml` is the same kind of owned
// workflow, and merged beside #4459 without its count.
// #4940 raised it to 43: the advisory `load-smoke.yml` workflow, same kind.
// #5252 raised it to 46: the picomatch mitigation record and its two patches,
// which the existing `/dependency-mitigations.d/` and `/patches/` patterns own.
// #5293 retired that record and lowered it to the measured 40: minus those
// three files, and minus three more that #4998 stopped owning when it named the
// manual-refund-task routes instead of globbing them, which had left the
// ceiling three above the count.
// #5673 raised it by six to 46: the four `scripts/ci/gitleaks-*.sh` scripts,
// `.gitleaks.toml` and `.gitleaksignore`, the required secret scan's own files.
const MAX_OWNED_OUTSIDE_SRC_LIB = 46;

/**
 * THE REVERSE CHECK: modules known to move money, which must stay owned. A
 * pattern that goes stale reds the "matches a tracked file" case; a money file
 * that simply never got a pattern reds this one. The seam modules are added from
 * `MONEY_SEAMS` itself (read from the census source, so the list lives once).
 */
const MUST_BE_OWNED = [
  "src/lib/stripe.ts",
  "src/lib/stripe-webhook-service.ts",
  "src/lib/additional-payment-ask.ts",
  "src/lib/booking-modify-settlement.ts",
  "src/lib/payment-recovery.ts",
  "src/lib/edit-financial-review-charge.ts",
  "src/lib/edit-financial-review-charge-sync.ts",
  "src/lib/edit-financial-review-charge-raise-claim.ts",
  "src/lib/edit-financial-review-charge-recovery.ts",
  "src/lib/internet-banking-payment-cron.ts",
  "src/lib/cancelled-booking-late-capture.ts",
  "src/lib/xero-operation-outbox.ts",
  "src/lib/group-cancel.ts",
  "src/lib/booking-ledger-write.ts",
  "src/lib/member-credit.ts",
  "src/app/api/webhooks/stripe/route.ts",
  "src/app/api/payments/create-payment-intent/route.ts",
  // #5959 removed the guest-add route, and its line in CODEOWNERS with it.
  "src/app/api/bookings/[id]/modify-quote/route.ts",
];

interface Rule {
  readonly pattern: string;
  readonly owners: readonly string[];
  readonly line: number;
}

function rules(): Rule[] {
  return readFileSync(path.join(ROOT, ".github", "CODEOWNERS"), "utf8")
    .split("\n")
    .map((text, index) => ({ text: text.trim(), line: index + 1 }))
    .filter(({ text }) => text !== "" && !text.startsWith("#"))
    .map(({ text, line }) => {
      const [pattern, ...owners] = text.split(/\s+/);
      return { pattern, owners, line };
    });
}

/**
 * A CODEOWNERS pattern as GitHub reads it (gitignore syntax): `*` and `?` stay
 * inside one path segment, `**` crosses them, and a pattern naming a directory
 * owns everything beneath it. Only anchored patterns are allowed here, so the
 * unanchored "match at any depth" rule is deliberately not implemented.
 */
function matcher(pattern: string): RegExp {
  const body = pattern
    .slice(1)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${body}(?:/.*)?$`);
}

const tracked = execSync("git ls-files", { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\n")
  .map((file) => file.trim())
  .filter(Boolean);

describe(".github/CODEOWNERS covers the money surface, dependency-audit and CI-config gates, and nothing stale (#3341, #3843, #3853)", () => {
  it("anchors every pattern and names the one owner", () => {
    const malformed = rules()
      .filter((rule) => !rule.pattern.startsWith("/") || rule.owners.join(" ") !== OWNER)
      .map((rule) => `line ${rule.line}: ${rule.pattern} ${rule.owners.join(" ")}`);
    expect(
      malformed,
      `Every CODEOWNERS rule is an anchored path owned by ${OWNER} alone. An unanchored pattern matches at any depth, which is how a money glob quietly starts owning unrelated code.`,
    ).toEqual([]);
  });

  it("matches at least one tracked file with every pattern", () => {
    const dead = rules()
      .filter((rule) => !tracked.some((file) => matcher(rule.pattern).test(file)))
      .map((rule) => `line ${rule.line}: ${rule.pattern}`);
    expect(
      dead,
      "These CODEOWNERS patterns match no tracked file, so they gate nothing. A money module was probably renamed or moved: point the pattern at its new path in the same pull request rather than deleting the line.",
    ).toEqual([]);
  });

  it("owns the guards that enforce the money gate, including itself", () => {
    const owned = (file: string) => rules().some((rule) => matcher(rule.pattern).test(file));
    for (const guard of [
      ".github/CODEOWNERS",
      "src/lib/__tests__/money-seam-mock-census.test.ts",
      "src/lib/__tests__/superseded-additional-ask-integration.test.ts",
      "src/lib/__tests__/codeowners-census.test.ts",
    ]) {
      expect(tracked, `${guard} must be tracked`).toContain(guard);
      expect(owned(guard), `${guard} must be code-owned, or a PR can weaken the gate unreviewed`).toBe(true);
    }
  });

  it("stays scoped: the owned share of non-test src/lib TypeScript is under the ceiling", () => {
    const srcLib = tracked.filter(
      (file) =>
        /^src\/lib\/.+\.tsx?$/.test(file) &&
        !file.includes("/__tests__/") &&
        !/\.(?:test|spec)\.tsx?$/.test(file),
    );
    const patterns = rules().map((rule) => matcher(rule.pattern));
    const owned = srcLib.filter((file) => patterns.some((pattern) => pattern.test(file)));
    // Non-vacuous: the money modules are really in the owned set.
    expect(owned).toContain("src/lib/booking-payment-cleanup.ts");
    expect(owned).toContain("src/lib/payment-transactions.ts");
    expect(
      owned.length / srcLib.length,
      `CODEOWNERS now owns ${owned.length} of ${srcLib.length} non-test src/lib files, above the ${MAX_OWNED_SRC_LIB_SHARE * 100}% ceiling set from the measured money surface. A glob has probably gone too broad: tighten it. Raise the ceiling only for new money modules, and say which.`,
    ).toBeLessThanOrEqual(MAX_OWNED_SRC_LIB_SHARE);
  });

  it("stays scoped outside src/lib: every pattern starts with an allowed prefix, and few files are owned there", () => {
    const outside = rules()
      .filter((rule) => !ALLOWED_PREFIXES.some((prefix) => rule.pattern.startsWith(prefix)))
      .map((rule) => `line ${rule.line}: ${rule.pattern}`);
    expect(
      outside,
      "CODEOWNERS owns the money surface, dependency-audit gate, and CI configuration boundary only. A pattern outside these prefixes needs the prefix added to ALLOWED_PREFIXES with the owner decision that widens it, in the same pull request.",
    ).toEqual([]);
    const patterns = rules().map((rule) => matcher(rule.pattern));
    const ownedOutside = tracked.filter(
      (file) => !file.startsWith("src/lib/") && patterns.some((pattern) => pattern.test(file)),
    );
    expect(ownedOutside.length).toBeGreaterThan(0);
    expect(
      ownedOutside.length,
      `CODEOWNERS owns ${ownedOutside.length} files outside src/lib (ceiling ${MAX_OWNED_OUTSIDE_SRC_LIB}). A route or docs glob has gone too broad: name the money routes instead.`,
    ).toBeLessThanOrEqual(MAX_OWNED_OUTSIDE_SRC_LIB);
  });

  it("owns the dependency-audit security gate, and not the workspace file (#3843)", () => {
    const owned = (file: string) => rules().some((rule) => matcher(rule.pattern).test(file));
    for (const file of [
      "dependency-mitigations.d/README.md",
      "dependency-mitigations.d/9999-any-future-record.json",
      "patches/.gitkeep",
      "patches/any-future.patch",
      "scripts/ci/dependency-mitigation.mjs",
      "scripts/ci/audit-dependencies.mjs",
    ]) {
      expect(owned(file), `${file} must be code-owned, or a PR can turn the required audit green unreviewed`).toBe(true);
    }
    expect(owned("pnpm-workspace.yaml"), "the owner decided NOT to own pnpm-workspace.yaml").toBe(false);
    expect(owned("pnpm-lock.yaml")).toBe(false);
  });

  it("owns every CI workflow and npm configuration, but not package.json (#3853)", () => {
    const owned = (file: string) => rules().some((rule) => matcher(rule.pattern).test(file));
    const workflows = tracked.filter(
      (file) => file.startsWith(".github/workflows/") && /\.ya?ml$/.test(file),
    );
    expect(workflows.length).toBeGreaterThan(0);
    for (const file of [
      ...workflows,
      ".github/workflows/any-future-workflow.yml",
      ".github/workflows/any/future-workflow.yaml",
      ".npmrc",
    ]) {
      expect(owned(file), `${file} must be code-owned, or a PR can weaken CI security unreviewed`).toBe(true);
    }
    expect(owned("package.json"), "#3853 deliberately leaves package.json unowned").toBe(false);
  });

  it("owns the required secret scan's scripts and rule set (#5673)", () => {
    const owned = (file: string) => rules().some((rule) => matcher(rule.pattern).test(file));
    const scripts = tracked.filter((file) => /^scripts\/ci\/gitleaks-[^/]+\.sh$/.test(file));
    expect(scripts).toContain("scripts/ci/gitleaks-pr-range.sh");
    for (const file of [...scripts, "scripts/ci/gitleaks-any-future.sh", ".gitleaks.toml", ".gitleaksignore"]) {
      expect(owned(file), `${file} must be code-owned: it decides what the required secret scan reads`).toBe(true);
    }
  });

  it("owns every module known to move money, including every money seam", () => {
    const seamModules = [
      ...readFileSync(path.join(ROOT, "src", "lib", "__tests__", "money-seam-mock-census.test.ts"), "utf8").matchAll(
        /\bmodule:\s*"(src\/[^"]+)"/g,
      ),
    ].map((match) => `${match[1]}.ts`);
    expect(seamModules.length).toBeGreaterThanOrEqual(3);
    const patterns = rules().map((rule) => matcher(rule.pattern));
    const unowned = [...MUST_BE_OWNED, ...seamModules].filter(
      (file) => !patterns.some((pattern) => pattern.test(file)),
    );
    const untracked = [...MUST_BE_OWNED, ...seamModules].filter((file) => !tracked.includes(file));
    expect(untracked, "A known money module moved: update MUST_BE_OWNED and CODEOWNERS together.").toEqual([]);
    expect(
      unowned,
      "These modules move money and no CODEOWNERS pattern owns them, so a change to them needs no owner Approve. Add a pattern.",
    ).toEqual([]);
  });
});
