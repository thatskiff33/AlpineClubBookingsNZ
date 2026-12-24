/**
 * Prefix for synthetic (non-member) audit actor ids. A row whose actor id starts
 * with this was written by a system process — the boot-time config bootstrap
 * importer, the email-inheritance sweep — never by a person, and the id is not a
 * `Member` row (`AuditLog.actorMemberId` carries no foreign key, so it stores as
 * written).
 *
 * The one definition. Everything that writes such an id builds it from this, and
 * everything that decides whether an actor is a person compares against it, so the
 * writers, the admin audit display and AI Diagnostics cannot disagree. A leaf with
 * no imports, so the display layer can use it without the server-only bootstrap
 * module.
 */
export const SYSTEM_AUDIT_ACTOR_PREFIX = "system:";
