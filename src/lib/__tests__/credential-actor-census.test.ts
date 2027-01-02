/**
 * The credential-actor census CONTRACT (#2723).
 *
 * WHAT THIS GATE IS FOR. Every mutation of the encrypted `IntegrationCredential`
 * store must carry explicit actor context — a Full Admin, or a NAMED background
 * writer. Before #2723 the store took `updatedByUserId?: string | null`, so a
 * write with no attribution compiled, ran, and stored exactly the `null` a
 * deliberate background write stores. Ten of its eighteen production call sites
 * were in that state, and nothing in the repository could say so.
 *
 * THREE LINES, IN ORDER OF STRENGTH, and this file is the third:
 *
 *  1. the TYPE — `actor` is a required argument, so omission does not compile;
 *  2. the RUNTIME assertion — `assertCredentialActor`, for the holes a type
 *     always has: an `as never` cast, untyped JavaScript, a forwarded value;
 *  3. this CENSUS — for the writer that skips the store altogether.
 *
 * IT COUNTS FROM THE TREE. Every number below is measured by walking `src/`,
 * `scripts/`, `e2e/` and `prisma/` on the run, never read off a list of paths
 * somebody maintains. A population measured by name is not the population.
 *
 * WHY IT PINS EXACT SETS RATHER THAN CEILINGS. "No more than fourteen forwarded
 * actors" passes when one is made explicit and another appears. The sets are
 * pinned by stable symbol id, so changing one means editing this file in the
 * same diff and a reviewer sees it.
 *
 * Scanned from disk, so `vitest related` cannot reach it from a route change:
 * this is a CI-caught contract by design, like the other census tests here. Run
 * it by name — `pnpm run test:named credential-actor-census` — or print the
 * measurement with `pnpm run credential:census`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  CREDENTIAL_SYSTEM_ACTORS,
  type CredentialSystemActor,
} from "@/lib/integration-credential-actor";

import {
  CREDENTIAL_BOUNDARY_MODULES,
  CREDENTIAL_MUTATORS,
  TOKEN_MIRROR_BOUNDARY_MODULES,
  TOKEN_MIRROR_SQL_EXEMPT_PATHS,
  describeCredentialActor,
  describeCredentialExpectation,
  scanCredentialActorCensus,
  type CredentialWriteSite,
} from "../../../scripts/audit/credential-actor-census";

/** One scan for the whole file; parsing the tree costs a couple of seconds. */
let cached: ReturnType<typeof scanCredentialActorCensus> | null = null;
function census() {
  cached ??= scanCredentialActorCensus();
  return cached;
}

function ids(sites: readonly { id: string }[]): string[] {
  return sites.map((site) => site.id).sort();
}

/**
 * EVERY PLACE THE CURRENT POPULATION IS PUBLISHED.
 *
 * A census whose failure says only "expected 21, got 22" sends its reader
 * hunting for the other copies of the number, and the copy that gets missed is
 * the one that then reads as authoritative. So the message names them all, and
 * this constant is the single list the message is built from — which means
 * publishing the figure somewhere new is an edit here, in the same diff.
 */
const FIGURE_PUBLISHERS = [
  "src/lib/__tests__/credential-actor-census.test.ts (this file: CREDENTIAL_WRITE_SITES, ACTOR_FORWARDED_SITES, APPROVED_STORE_BYPASSES)",
  "scripts/audit/credential-actor-census.ts (the module header's description of what counts as a site)",
] as const;

/**
 * THE OTHER FIGURE, AND WHY IT IS NOT IN THAT LIST.
 *
 * Several documents state how bad things were BEFORE #2723 — ten of eighteen
 * production call sites storing no attribution. The first draft of this file
 * listed them as publishers of "the figure" and told a future editor to
 * re-measure by running the census. That instruction cannot work, and following
 * it would replace a historical measurement with a present-day one: the census
 * walks TODAY'S tree, where the answer is zero by construction, because that is
 * the whole point of the gate.
 *
 * A pre-change figure is re-measured against the pre-change tree. This is the
 * command, and it is the one the figure came from:
 *
 *     git grep -nE '\b(setIntegrationCredential|ensureGeneratedCredential|deleteIntegrationCredential)\(' \
 *       origin/epic/2725-mad -- src ':!src/**\/__tests__/**' | grep -v 'export async function'
 *
 * 18 lines — the production call sites. Eight of them pass `updatedByUserId`
 * (six in the backups route, one in the credentials route, one forwarded
 * through `setServerNzApiKey`); the other ten pass nothing, seven of those
 * because `deleteIntegrationCredential` and `ensureGeneratedCredential` took no
 * attribution argument at all. Three more sites live under `e2e/`.
 *
 * If the figure ever has to change, re-run that against the same base ref and
 * update: `src/lib/integration-credential-actor.ts` (module header),
 * `docs/SECURITY-ATTACK-SURFACE.md`, `docs/invariants/analytics-and-privacy.md`
 * (INV-PRIV-020). See issue #2723 for the original change.
 */
const HISTORICAL_FIGURE_IS_NOT_RE_MEASURABLE_HERE = true;

function publishersNote(what: string): string {
  return (
    `${what}\n\nRe-MEASURE rather than increment — run \`pnpm run credential:census\`. ` +
    "Then update EVERY place the current population is published:\n" +
    FIGURE_PUBLISHERS.map((where) => `  - ${where}`).join("\n")
  );
}

/**
 * Every call of a store mutator in the tree, by stable id, with the actor and
 * expectation each declares. Adding a credential writer means adding a row
 * here, which is the point: a reviewer sees the new writer and what it claims.
 */
const CREDENTIAL_WRITE_SITES: Record<string, string> = {
  "e2e/setup/seed-stripe-credentials.ts::main#0":
    "setIntegrationCredential (forwarded) actor / any",
  "e2e/setup/seed-stripe-credentials.ts::main#1":
    "setIntegrationCredential (forwarded) actor / any",
  "e2e/setup/seed-stripe-credentials.ts::main#2":
    "setIntegrationCredential (forwarded) actor / any",
  "src/app/api/admin/backups/config/route.ts::POST#0":
    "setIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#1":
    "setIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#2":
    "deleteIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#3":
    "setIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#4":
    "deleteIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#5":
    "setIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#6":
    "deleteIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#7":
    "setIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  "src/app/api/admin/backups/config/route.ts::POST#8":
    "setIntegrationCredential (forwarded) actor / (forwarded) writeExpectation",
  // #3454: a Xero client id or secret is written INSIDE the verify-reset's
  // transaction, so the token destruction it causes commits with it; every
  // other credential takes the ordinary writer, except ServerNZ, whose key
  // goes through `setServerNzApiKey` under the connection fence (#4436).
  "src/app/api/admin/integrations/credentials/route.ts::POST#0":
    "setIntegrationCredentialInTransaction admin / any",
  "src/app/api/admin/integrations/credentials/route.ts::POST#1":
    "setIntegrationCredential admin / any",
  // #5520: a Full Admin removes a relay mail service's webhook secret. A
  // read-modify-write (the page showed a secret is stored), so it names the
  // version it was shown, as the MiroTalk clear does.
  "src/app/api/admin/integrations/mail-feedback/credentials/route.ts::DELETE#0":
    "deleteIntegrationCredential admin / version",
  // #4470: the push secret is stored inside the answer fence's transaction for
  // the connection the registration was sent on, so it is the in-transaction form.
  "src/lib/servernz-push-registration.ts::ensurePushRegistration#0":
    "setIntegrationCredentialInTransaction (forwarded) actor / any",
  "src/lib/google-config.ts::clearGoogleVerified#0":
    "deleteIntegrationCredential (forwarded) actor / any",
  "src/lib/google-config.ts::recordGoogleVerified#0":
    "setIntegrationCredential system / any",
  // #2940 — the first CLUB-EDITABLE consumer of the store, and the first pair
  // of sites that declare a real expectation rather than `any`. The screen read
  // the status and says what it was shown; a second administrator who saved in
  // between makes the write lose. The clear is the one that needs it most: it
  // is a genuine read-modify-write, and an unconditional delete would remove
  // whatever replaced the secret and report success.
  "src/lib/mirotalk-config-write.ts::clearMirotalkSecret#0":
    "deleteIntegrationCredential (forwarded) params.actor / (forwarded) params.expect",
  // The THIRD #2940 site, and the one that does not follow the pair above: it
  // declares `any` on purpose. Changing the meeting server address clears the
  // secrets paired with the old server, which is a consequence of a different
  // write rather than a read-modify-write an administrator performed — the
  // intended end state is "gone" however many times somebody replaced it in
  // between, so a version fence here would make the clear lose for the wrong
  // reason. Its own docblock carries that argument.
  "src/lib/mirotalk-config-write.ts::clearMirotalkSecretsForAddressMove#0":
    "deleteIntegrationCredential (forwarded) params.actor / any",
  "src/lib/mirotalk-config-write.ts::setMirotalkSecret#0":
    "setIntegrationCredential (forwarded) params.actor / (forwarded) params.expect",
  "src/lib/servernz-config.ts::clearServerNzApiKey#0":
    "deleteIntegrationCredentialInTransaction (forwarded) actor / any",
  // #4470: the address move and the key replacement remove the old push
  // secret too, each in its own fenced transaction; `any` for the reason the
  // mirotalk address move gives above — the intended end state is "gone".
  "src/lib/servernz-config.ts::clearServerNzPushSecret#0":
    "deleteIntegrationCredentialInTransaction (forwarded) actor / any",
  "src/lib/servernz-config.ts::setServerNzApiKey.saved#0":
    "setIntegrationCredentialInTransaction (forwarded) actor / any",
  "src/lib/stripe-config.ts::clearStripeWebhookVerified#0":
    "deleteIntegrationCredential (forwarded) actor / any",
  "src/lib/stripe-config.ts::recordStripeWebhookVerified#0":
    "setIntegrationCredential system / any",
  // #3454 — the Xero OAuth token set. The refresh declares the version it read
  // with the lease; a connect replaces whatever was stored; destroying the
  // tokens wants them gone whatever they were.
  "src/lib/xero-token-store.ts::deleteXeroTokensInTransaction.storeRemoved#0":
    "deleteIntegrationCredentialInTransaction (forwarded) params.actor / any",
  "src/lib/xero-token-store.ts::saveXeroTokens#0":
    "setIntegrationCredentialInTransaction (forwarded) options.actor / version",
  "src/lib/xero-token-store.ts::saveXeroTokens#1":
    "setIntegrationCredentialInTransaction (forwarded) options.actor / any",
  // #3806 R2 — the retired wrapped token key, deleted by the next connect,
  // disconnect or verify-reset under that operation's actor and cause.
  "src/lib/xero-token-store.ts::deleteRetiredTokenKey#0":
    "deleteIntegrationCredentialInTransaction (forwarded) context.actor / any",
  // #4456 PR 2 — the data-key re-encrypt: the same value under the current
  // key, claimed on the version read on its own transaction.
  "src/lib/data-encryption-reencrypt.ts::moveCredential#0":
    "setIntegrationCredentialInTransaction system / version",
  // #5517 — the bounce mailbox password, written with the server it is for in
  // one transaction, and removed with the settings when reading is turned off.
  "src/lib/email/bounce-mailbox-config.ts::saveBounceMailboxSettings#0":
    "setIntegrationCredentialInTransaction (forwarded) actor / any",
  "src/lib/email/bounce-mailbox-config.ts::turnOffBounceMailbox.droppedGrant#0":
    "deleteIntegrationCredentialInTransaction (forwarded) params.actor / any",
  // #5518 — a Google or Microsoft bounce mailbox: the pending sign-in, its
  // claim and the secrets it leaves; a password save removing them; and the
  // refresh token Microsoft replaces, stored by the job on the version it spent.
  "src/lib/email/bounce-mailbox-config.ts::deleteOAuthSecrets#0":
    "deleteIntegrationCredentialInTransaction (forwarded) actor / any",
  "src/lib/email/bounce-mailbox-config.ts::saveRotatedBounceMailboxRefreshToken#0":
    "setIntegrationCredentialInTransaction system / version",
  "src/lib/email/bounce-mailbox-sign-in.ts::startBounceMailboxSignIn#0":
    "setIntegrationCredentialInTransaction (forwarded) actor / any",
  "src/lib/email/bounce-mailbox-sign-in.ts::completeBounceMailboxSignIn.claimed#0":
    "deleteIntegrationCredentialInTransaction (forwarded) actor / version",
  "src/lib/email/bounce-mailbox-sign-in.ts::completeBounceMailboxSignIn#0":
    "setIntegrationCredentialInTransaction (forwarded) actor / any",
  "src/lib/email/bounce-mailbox-sign-in.ts::completeBounceMailboxSignIn#1":
    "deleteIntegrationCredentialInTransaction (forwarded) actor / any",
  // #5518 review: the callback marks the pending sign-in as exchanging before
  // the code goes to the provider, and removes one that ended unconnected.
  "src/lib/email/mailbox-pending-sign-in.ts::markExchanging.written#0":
    "setIntegrationCredentialInTransaction (forwarded) actor / version",
  "src/lib/email/mailbox-pending-sign-in.ts::removeEndedSignIn#0":
    "deleteIntegrationCredentialInTransaction (forwarded) actor / version",
};

/**
 * Sites whose actor is decided somewhere this walk cannot read it. A LEGITIMATE
 * shape, pinned rather than forbidden — but each has to earn its entry, because
 * "decided elsewhere" is also what an actorless writer would look like if the
 * walk were wrong about it.
 */
const ACTOR_FORWARDED_SITES: Record<string, string> = {
  "e2e/setup/seed-stripe-credentials.ts::main#0":
    "one `e2e-stripe-seed` system actor hoisted for the three keys the stack seeds",
  "e2e/setup/seed-stripe-credentials.ts::main#1": "same hoisted seed actor",
  "e2e/setup/seed-stripe-credentials.ts::main#2": "same hoisted seed actor",
  "src/app/api/admin/backups/config/route.ts::POST#0":
    "one admin actor hoisted from the request guard for the handler's nine writes",
  "src/app/api/admin/backups/config/route.ts::POST#1": "same hoisted admin actor",
  "src/app/api/admin/backups/config/route.ts::POST#2": "same hoisted admin actor",
  "src/app/api/admin/backups/config/route.ts::POST#3": "same hoisted admin actor",
  "src/app/api/admin/backups/config/route.ts::POST#4": "same hoisted admin actor",
  "src/app/api/admin/backups/config/route.ts::POST#5": "same hoisted admin actor",
  "src/app/api/admin/backups/config/route.ts::POST#6": "same hoisted admin actor",
  "src/app/api/admin/backups/config/route.ts::POST#7": "same hoisted admin actor",
  "src/app/api/admin/backups/config/route.ts::POST#8": "same hoisted admin actor",
  "src/lib/email/bounce-mailbox-config.ts::saveBounceMailboxSettings#0":
    "the actor is this helper's own required admin parameter, built by the bounce mailbox route from the acting Full Admin; the expectation is a literal `any` because the form posts the password it wants stored outright, paired with the server in the same transaction (#5517)",
  "src/lib/email/bounce-mailbox-config.ts::turnOffBounceMailbox.droppedGrant#0":
    "the actor is this helper's own required admin parameter, built by the bounce mailbox route from the acting Full Admin; turning reading off wants the password gone whatever it was (#5517)",
  "src/lib/email/bounce-mailbox-config.ts::deleteOAuthSecrets#0":
    "the actor is the password save's own admin actor, passed down: a password mailbox keeps no Google or Microsoft sign-in, finished or not, whatever it was (#5518)",
  "src/lib/email/bounce-mailbox-sign-in.ts::startBounceMailboxSignIn#0":
    "the actor is this helper's own required admin parameter, built by the sign-in route from the acting Full Admin; a newer start replaces an unfinished one outright, so only the latest can finish (#5518)",
  "src/lib/email/bounce-mailbox-sign-in.ts::completeBounceMailboxSignIn.claimed#0":
    "the actor is this helper's own required admin parameter, built by the callback from the Full Admin who started the sign-in; the claim is on the version of the pending sign-in it read (#5518)",
  "src/lib/email/bounce-mailbox-sign-in.ts::completeBounceMailboxSignIn#0":
    "same admin actor; the client secret and refresh token are written outright once the pending sign-in is claimed in the same transaction (#5518)",
  "src/lib/email/bounce-mailbox-sign-in.ts::completeBounceMailboxSignIn#1":
    "same admin actor; a sign-in removes any password whatever it was, one method at a time (#5518)",
  "src/lib/email/mailbox-pending-sign-in.ts::markExchanging.written#0":
    "the actor is the callback's own admin, the Full Admin whose sign-in this is; the mark is claimed on the version of the pending sign-in it read, so a second callback for the same code loses and asks the provider nothing (#5518 review)",
  "src/lib/email/mailbox-pending-sign-in.ts::removeEndedSignIn#0":
    "the actor is the callback's own admin, once the state and administrator checks have passed; the removal is claimed on the version read, so a newer start or another callback's mark stands (#5518 review)",
  "src/lib/google-config.ts::clearGoogleVerified#0":
    "the actor is this helper's own required parameter: a verify-reset belongs to the administrator whose credential write caused it, not to a background job",
  "src/lib/mirotalk-config-write.ts::clearMirotalkSecret#0":
    "the actor and the expectation are both this helper's own required parameters, supplied by the admin route that holds the acting member and the version the screen was shown",
  "src/lib/mirotalk-config-write.ts::clearMirotalkSecretsForAddressMove#0":
    "the actor is this helper's own required parameter, supplied by the settings route that holds the acting member; the expectation is a deliberate literal `any` rather than a forwarded one, argued at the site",
  "src/lib/mirotalk-config-write.ts::setMirotalkSecret#0":
    "the actor and the expectation are both this helper's own required parameters, supplied by the admin route that holds the acting member and the version the screen was shown",
  "src/lib/servernz-config.ts::clearServerNzApiKey#0":
    "the actor is this helper's own required parameter, forwarded from saveServerNzConnectionSettings's own required admin actor, which the settings route builds from the acting member (#4436)",
  "src/lib/servernz-config.ts::clearServerNzPushSecret#0":
    "the actor is this helper's own required parameter, forwarded from saveServerNzConnectionSettings's own required admin actor (the settings route's acting member) or from setServerNzApiKey's (the credentials route's) (#4470)",
  "src/lib/servernz-config.ts::setServerNzApiKey.saved#0":
    "the actor is this helper's own required parameter, supplied by its caller",
  "src/lib/servernz-push-registration.ts::ensurePushRegistration#0":
    "the actor is this function's own parameter: the mirror pass's `servernz-push-registration` system actor by default, or the administrator whose API key save registerAfterKeySave registers for (#4720 review)",
  "src/lib/stripe-config.ts::clearStripeWebhookVerified#0":
    "the actor is this helper's own required parameter: the admin credential route supplies the officer, and recordStripeWebhookVerified supplies its system actor when taking back a marker that raced a signing-secret swap",
  "src/lib/xero-token-store.ts::deleteXeroTokensInTransaction.storeRemoved#0":
    "the actor is this helper's own required parameter: the administrator disconnecting, or the one whose credential write caused the verify-reset",
  "src/lib/xero-token-store.ts::saveXeroTokens#0":
    "the actor is the token store's own required parameter, the named `xero-token-refresh` job supplied by the API client's refresh; the expectation is the version read with the lease",
  "src/lib/xero-token-store.ts::saveXeroTokens#1":
    "the actor is the token store's own required parameter, the connecting administrator supplied by the OAuth callback",
  "src/lib/xero-token-store.ts::deleteRetiredTokenKey#0":
    "the actor is the connect's, disconnect's or verify-reset's own, passed through: the retired key goes with whatever operation replaced or destroyed the tokens (#3806 R2)",
};

/**
 * Direct writes to the credential table that are allowed to exist.
 *
 * EMPTY, and it should stay that way. The store's two boundary modules are
 * excluded by the scanner (they ARE the implementation); everything else that
 * reaches the table without going through them escapes the required argument
 * entirely, which is the one hole a type cannot close.
 */
const APPROVED_STORE_BYPASSES: Record<string, string> = {};

/**
 * Writes of the retired Xero token delegate that are allowed to exist.
 *
 * EMPTY. #3806 R3 dropped the table. Any such write, including one in the token
 * store, is a bypass above.
 */
const TOKEN_MIRROR_WRITES: Record<string, string> = {};

/**
 * A guard against this whole file going vacuous. If the walk ever resolves
 * nothing — a rename of the mutators, a move of the store, a broken import —
 * every assertion below would pass over an empty set and report a clean bill of
 * health for a population nobody had checked. These floors are deliberately far
 * below the measurement so ordinary movement never trips them.
 */
const MINIMUM_FILES_SCANNED = 1500;
const MINIMUM_WRITE_SITES = 15;

describe("credential-actor census: the tree names an actor everywhere (#2723)", { timeout: 180_000 }, () => {
  it("measures the present tree, which is why the BEFORE figure lives elsewhere", () => {
    // The census answers "how many writers omit an actor TODAY", and the answer
    // is zero by construction once the gate holds. The pre-#2723 figure the
    // documents publish is a measurement of a different tree and is re-measured
    // against that ref — see the comment above this constant for the command.
    expect(HISTORICAL_FIGURE_IS_NOT_RE_MEASURABLE_HERE).toBe(true);
    expect(census().actorless).toEqual([]);
  });

  it("resolved a real population, so a clean report means something", () => {
    expect(census().filesScanned).toBeGreaterThan(MINIMUM_FILES_SCANNED);
    expect(census().sites.length).toBeGreaterThanOrEqual(MINIMUM_WRITE_SITES);
    // Three writers, plus the in-transaction forms of set and delete (#3454).
    expect(CREDENTIAL_MUTATORS.length).toBe(5);
    // Two modules are exempt from the bypass check because they ARE the
    // implementation: the store and the compare-and-set claim (the create-only
    // generator was the third until #3806 R2 retired it). Pinned, because every
    // addition widens the one check that can see a writer which skips the store.
    expect(CREDENTIAL_BOUNDARY_MODULES.length).toBe(2);
    // No module may write the retired Xero token delegate (#3806 R3).
    expect(TOKEN_MIRROR_BOUNDARY_MODULES).toEqual([]);
    expect(TOKEN_MIRROR_SQL_EXEMPT_PATHS).toEqual([
      "prisma/migrations/20261210100000_contract_drop_xero_token/rollback.sql",
    ]);
  });

  it("has NO writer that omits actor context", () => {
    // THE ACCEPTANCE CRITERION. The scanner self-test proves this assertion
    // discriminates, by seeding a writer that lands here.
    const offenders = census().actorless.map(
      (site) => `${site.id} (${site.mutator}, line ${site.line})`,
    );
    expect(
      offenders,
      publishersNote(
        "A credential writer reached the store without naming an actor. Every " +
          "mutation of the encrypted store must pass `actor: { kind: \"admin\", " +
          "memberId }` or `{ kind: \"system\", actor }` from " +
          "@/lib/integration-credential-actor — an omission stores the same NULL " +
          "a deliberate background write stores, so no reader can tell them apart.",
      ),
    ).toEqual([]);
  });

  it("has NO set or delete that omits its write expectation", () => {
    const offenders = census().expectationless.map(
      (site) => `${site.id} (${site.mutator}, line ${site.line})`,
    );
    expect(
      offenders,
      publishersNote(
        "A credential set or delete declared no write expectation. Pass " +
          "`{ expect: \"absent\" }`, `{ expect: \"version\", version }` or " +
          "`{ expect: \"any\" }` — an undeclared write cannot be told apart from " +
          "one that never considered a concurrent writer.",
      ),
    ).toEqual([]);
  });

  it("has NO writer that reaches the credential table directly", () => {
    const offenders = census().bypasses.map(
      (bypass) => `${bypass.id} (${bypass.statement}, line ${bypass.line})`,
    );
    expect(
      offenders,
      publishersNote(
        "Something writes `IntegrationCredential` without going through the " +
          "store, so no required argument can make it name an actor. Route it " +
          "through `setIntegrationCredential` / " +
          "`deleteIntegrationCredential`, or — if it genuinely cannot be — " +
          "record it in APPROVED_STORE_BYPASSES with the reason.",
      ),
    ).toEqual(Object.keys(APPROVED_STORE_BYPASSES).sort());
  });
});

describe("credential-actor census: the pinned populations (#2723)", { timeout: 180_000 }, () => {
  it("pins every write to the retired Xero token delegate, and finds none (#3806)", () => {
    expect(
      ids(census().tokenMirrorWrites),
      publishersNote(
        "A write of the retired Xero token delegate was inventoried instead of " +
          "reported as a bypass. The table is gone; every such write belongs in " +
          "the bypass list.",
      ),
    ).toEqual(Object.keys(TOKEN_MIRROR_WRITES).sort());
  });

  it("the one exempt rollback inserts empty token columns, not a real token (#3806)", () => {
    const path = TOKEN_MIRROR_SQL_EXEMPT_PATHS[0];
    expect(path).toBe(
      "prisma/migrations/20261210100000_contract_drop_xero_token/rollback.sql",
    );
    const sql = readFileSync(path, "utf8");
    expect(sql).toMatch(/SELECT\s+'r3-rollback'\s*,\s*''\s*,\s*''/s);
    expect(sql).toContain('"accessToken"');
    expect(sql).toContain('"refreshToken"');
  });

  it("pins every mutator call site, with what it declares", () => {
    const measured: Record<string, string> = {};
    for (const site of census().sites) {
      measured[site.id] =
        `${site.mutator} ${describeCredentialActor(site.actor)} / ` +
        `${describeCredentialExpectation(site.expectation)}`;
    }
    expect(
      measured,
      publishersNote(
        "The set of credential writers moved. Adding one is fine and is meant " +
          "to be visible: add its row here so a reviewer reads what it claims.",
      ),
    ).toEqual(CREDENTIAL_WRITE_SITES);
  });

  it("pins the sites whose actor is decided elsewhere", () => {
    expect(
      ids(census().actorForwarded),
      publishersNote(
        "A site's actor stopped being readable at the call, or a new one " +
          "forwards. Forwarding is legitimate — a route hoists one actor for " +
          "nine writes — but it is also what an actorless writer would look " +
          "like if this walk were wrong, so each entry states its reason.",
      ),
    ).toEqual(Object.keys(ACTOR_FORWARDED_SITES).sort());
  });

  it("writes as either a person or a named background actor, never a third thing", () => {
    const kinds = new Set(
      census()
        .sites.filter((site) => site.actor.kind === "literal")
        .map((site) => (site.actor as { value: string }).value),
    );
    expect([...kinds].sort()).toEqual(["admin", "system"]);
  });

  it("keeps the system-actor vocabulary closed and free of duplicates", () => {
    const unique = new Set<CredentialSystemActor>(CREDENTIAL_SYSTEM_ACTORS);
    expect(unique.size).toBe(CREDENTIAL_SYSTEM_ACTORS.length);
    for (const actor of CREDENTIAL_SYSTEM_ACTORS) {
      // A name says WHICH writer. A generic one ("system", "cron", "backend")
      // is exactly the ambiguity the closed list exists to abolish.
      expect(["system", "cron", "backend", "app", "server"]).not.toContain(actor);
    }
  });
});

describe("credential-actor census: reads stay out of it (#2723)", { timeout: 180_000 }, () => {
  it("counts no read as a mutation, so a status check makes no audit noise", () => {
    // Half a dozen config modules read the table directly on purpose, and the
    // Xero token path reads the token set on every API call. If a read counted
    // here, the population would be dominated by traffic nobody
    // needs to attribute — and the census would be ignored.
    const readers: CredentialWriteSite[] = census().sites.filter((site) =>
      site.mutator.startsWith("get") || site.mutator.startsWith("resolve"),
    );
    expect(readers).toEqual([]);
  });
});
