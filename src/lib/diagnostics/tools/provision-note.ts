/**
 * The deploy's note on the AI Diagnostics read-only role (ALP-944). A module of
 * its own, with no imports, because both sides need it: the provisioning step
 * that writes it (`provision-role.ts`, the deploy script) and the status
 * surfaces that read it (`database.ts`, the AI Diagnostics page).
 */

/**
 * The note a deploy leaves on the role it set up (ALP-944), and the only two
 * functions that know its shape. PostgreSQL keeps a role's comment in the shared
 * catalogue, where the role itself can read it back
 * (`shobj_description(oid, 'pg_authid')`), so the status page can say what the
 * last deploy did without a table, a migration or a second connection.
 *
 * NOT A CONTROL. Nothing trusts it: whether the role is safe is decided by the
 * privilege probe in `database.ts`, every time. The note is only ever shown, and
 * only after `parseAiDiagnosticsProvisionNote` has reduced it to a timestamp and
 * a release id of a fixed alphabet — anything else on the role reads as "no
 * note".
 */
const PROVISION_NOTE_PREFIX = "ai_diagnostics_provisioned";
const PROVISION_NOTE_UNKNOWN_RELEASE = "unknown";
/** The release-id alphabet, the one source for writing and reading the note. */
const PROVISION_NOTE_RELEASE_SOURCE = "[A-Za-z0-9._-]{1,64}";
const PROVISION_NOTE_RELEASE_PATTERN = new RegExp(`^${PROVISION_NOTE_RELEASE_SOURCE}$`);
const PROVISION_NOTE_PATTERN = new RegExp(
  `^${PROVISION_NOTE_PREFIX} at=(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z) release=(${PROVISION_NOTE_RELEASE_SOURCE})$`,
);

/** What a deploy recorded on the role it set up. */
export interface AiDiagnosticsProvisionRecord {
  /** When the deploy ran the provisioning, as an ISO-8601 UTC instant. */
  at: string;
  /** The release that ran it, or null when the deploy could not say. */
  release: string | null;
}

export function formatAiDiagnosticsProvisionNote(input: {
  at: Date;
  release: string | undefined;
}): string {
  const release =
    input.release && PROVISION_NOTE_RELEASE_PATTERN.test(input.release)
      ? input.release
      : PROVISION_NOTE_UNKNOWN_RELEASE;
  return `${PROVISION_NOTE_PREFIX} at=${input.at.toISOString()} release=${release}`;
}

export function parseAiDiagnosticsProvisionNote(
  value: unknown,
): AiDiagnosticsProvisionRecord | null {
  if (typeof value !== "string") return null;
  const match = PROVISION_NOTE_PATTERN.exec(value);
  if (!match) return null;
  const [, atText, releaseText] = match;
  if (atText === undefined || releaseText === undefined) return null;
  // A real instant, written the way `formatAiDiagnosticsProvisionNote` writes
  // one. `Date.parse` alone rolls 30 February forward to March, and the page's
  // own date formatting refuses such a value by throwing.
  const at = new Date(atText);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== atText) return null;
  return {
    at: atText,
    release: releaseText === PROVISION_NOTE_UNKNOWN_RELEASE ? null : releaseText,
  };
}
