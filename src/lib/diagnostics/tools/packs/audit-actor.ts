/**
 * AI Diagnostics — WHO IS RECORDED AGAINST AN AUDIT EVENT (owner decision,
 * 18 Dec 2026, Sekreton ALP-946, relaxing the audit-actor exclusion of #2375).
 *
 * The five correlation entries and the per-record histories say WHAT was recorded and
 * WHEN, and have never said by whom. These five answer that one question, for one
 * event at a time: `diagnostics.{system,booking,membership,finance,lodge}_event_actor`.
 *
 * IT IS THE MEMBER RECORDED, NOT NECESSARILY THE PERSON WHO ACTED, and every string
 * here says so. `createAuditLog` (`src/lib/audit.ts`) stores the row's `memberId` as
 * the actor when a writer names none, and on some events `memberId` is the person the
 * event was ABOUT. Nothing on the row says which of the two happened, so the tool
 * cannot either.
 *
 * WHAT BOUNDS IT. An audit event is not a record an operator can select, and the person
 * it names may be nobody they selected, so the consent ledger has nothing to say.
 * `personalReadExemption: "audit_event_actor"` puts four other bounds in its place:
 *
 *  - the personal-details tick, and `DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX` lookups a
 *    question across all five entries (gate 4b);
 *  - the same admin areas the domain's correlation entry needs, from the same map;
 *  - ONE exact event reference, matched together with the ENTRY's own categories, so
 *    another domain's event, or a row with no category, returns nothing here: a denial
 *    on one entry cannot be worked around through another;
 *  - one name per row and no identifier. The actor's id is joined on and never
 *    projected, so an answer is not a key into any other tool, and nothing joins the
 *    investigation. The NAME can still be searched for, but only where the operator
 *    also ticked people search and holds the membership area; an EXACT search on the
 *    result can then join that member, as one of the three that search allows.
 *
 * `not_recorded` IS A FACT ABOUT ONE COLUMN, NOT ABOUT THE EVENT. Most automatic writers
 * (payment callbacks, the hold reaper, the age-up job) leave `actorMemberId` null, often
 * beside a subject; only two write a `system:` name. A row from before that column
 * existed has only `memberId`, which the Audit Log falls back to (`audit-query.ts`) and
 * this role holds no grant on. So the strings say what is stored, not who was involved.
 *
 * NEVER RETURNED: a member id, `summary`, `details`, `metadata`, an address, a network
 * or device identifier. The role holds no grant on any of those columns.
 */

import "server-only";

import { z } from "zod";

import { adminMenuPath } from "@/lib/admin-menu-path";
import {
  AUDIT_CORRELATION_DOMAIN_AREAS,
  auditCategoriesForCorrelationDomain,
  type AuditCorrelationDomain,
} from "@/lib/audit-categories";
import { SYSTEM_AUDIT_ACTOR_PREFIX } from "@/lib/audit-system-actor";
import { deletedAccountSql } from "@/lib/deleted-account";
import { DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX } from "@/lib/diagnostics/consent-copy";

import { defineDiagnosticsTool, type DiagnosticsToolEntry } from "../define";
import { AID6B_SINGLE_ROW_BYTE_LIMIT, personNameOrNull } from "./booking-shared";
import {
  instantOrNull,
  recordRefOrNull,
  stableCodeOrNull,
  utcInstant,
} from "./finance-shared";
import { projectAuditActionCode } from "./support-correlation";

export const DIAGNOSTICS_EVENT_ACTOR_TOOL_IDS: Readonly<
  Record<AuditCorrelationDomain, string>
> = {
  system: "diagnostics.system_event_actor",
  booking: "diagnostics.booking_event_actor",
  membership: "diagnostics.membership_event_actor",
  finance: "diagnostics.finance_event_actor",
  lodge: "diagnostics.lodge_event_actor",
};

/** The one hedge every string about an actor carries. See the module docblock. */
const RECORDED_AGAINST =
  "the member recorded against the event, who may be the person it was about";

/**
 * An audit event's own id, exactly as an earlier result printed it. Wider than
 * `RECORD_ID` because not every row's id is a cuid: the audit rows a migration writes
 * are given `gen_random_uuid()`. It is the class `recordRefOrNull` projects, so an id
 * another entry can show is an id this one accepts.
 */
const EVENT_REF = z
  .string()
  .min(20)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);

const eventActorArgsSchema = z.object({ eventRef: EVENT_REF }).strict();

type EventActorArgs = z.infer<typeof eventActorArgsSchema>;

/** The same test `isDeletedAccountRecord` applies, over the joined member. */
const ACTOR_IS_DELETED = deletedAccountSql('m."deletedAt"', 'm."email"');

/**
 * One statement for all five entries, and the only one in the registry that names
 * `actorMemberId`.
 *
 * THE ORDER OF THE STATES IS THE CONTRACT. No stored actor and a `system:` name
 * are decided from the audit row alone, before the join is asked anything; a member who
 * erased their account is `account_deleted` and THE STATEMENT ITSELF returns null for
 * their name, so the name of an erased member never leaves the database.
 *
 * The category filter is a bound parameter closed over by the entry, never an argument,
 * and an uncategorised row is matched by no entry.
 */
const EVENT_ACTOR_SQL = `SELECT
  a."id" AS event_ref,
  a."action" AS action_code,
  a."category" AS category_code,
  ${utcInstant('a."createdAt"')} AS occurred_at_utc,
  CASE
    WHEN a."actorMemberId" IS NULL THEN 'not_recorded'
    WHEN pg_catalog.starts_with(a."actorMemberId", $3::text) THEN 'system'
    WHEN m."id" IS NULL THEN 'member_record_missing'
    WHEN ${ACTOR_IS_DELETED} THEN 'account_deleted'
    ELSE 'named'
  END AS actor_state,
  CASE WHEN ${ACTOR_IS_DELETED} THEN NULL ELSE m."firstName" END AS actor_first_name,
  CASE WHEN ${ACTOR_IS_DELETED} THEN NULL ELSE m."lastName" END AS actor_last_name
FROM public."AuditLog" a
LEFT JOIN public."Member" m ON m."id" = a."actorMemberId"
WHERE a."id" = $1::text
  AND a."category" = ANY ($2::text[])
ORDER BY a."id" ASC`;

/** The states that carry no name, whatever else the row holds. */
const NAMELESS_ACTOR_STATES: ReadonlySet<string> = new Set([
  "not_recorded",
  "system",
  "member_record_missing",
  "account_deleted",
]);

/**
 * The state and the name, decided together so they cannot disagree. A name is returned
 * ONLY beside `named`, `named` is returned only with a name, and a state this function
 * does not know is reported as exactly that rather than guessed at.
 */
function projectActor(row: {
  actor_state?: unknown;
  actor_first_name?: unknown;
  actor_last_name?: unknown;
}): { actorState: string; actorName: string | null } {
  const state = String(row.actor_state ?? "");
  if (NAMELESS_ACTOR_STATES.has(state)) {
    return { actorState: state, actorName: null };
  }
  if (state !== "named") {
    return { actorState: "unrecognised_state", actorName: null };
  }
  const actorName = personNameOrNull(
    `${String(row.actor_first_name ?? "")} ${String(row.actor_last_name ?? "")}`,
  );
  return actorName === null
    ? { actorState: "name_unavailable", actorName: null }
    : { actorState: "named", actorName };
}

function defineEventActorTool(
  domain: AuditCorrelationDomain,
  label: string,
): DiagnosticsToolEntry {
  const categories = auditCategoriesForCorrelationDomain(domain);
  return defineDiagnosticsTool<EventActorArgs>({
    id: DIAGNOSTICS_EVENT_ACTOR_TOOL_IDS[domain],
    source: "select_only_sql",
    label,
    description: `Names ${RECORDED_AGAINST}, for ONE audit event in the categories ${categories.join(", ")}. Use it when a question is about who, and an earlier result already gave you the event: eventRef must be copied from an event-correlation or audit-history result. Report the name as "${RECORDED_AGAINST}" and never as proof that they did it. actorState says what was found: named; not_recorded (no acting member is stored in the field this tool reads: usual for automatic jobs and payment-provider callbacks; the event may still concern a member, and an older entry may still show a name on the Audit Log); system (written under a system name, not a member; few events are, so most automatic ones read not_recorded); account_deleted (they have since deleted their account, so no name is given); member_record_missing; name_unavailable. At most ${DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX} events in one question can be looked up across every event-actor tool, and a lookup is used up even if it finds nothing, so choose the events that matter. It needs the personal-details tick. It never returns a member id, an event description, stored metadata, an IP address or a device, and it is READ ONLY.`,
    requiredAreas: AUDIT_CORRELATION_DOMAIN_AREAS[domain],
    evidenceScope: `One audit event, matched only in the categories ${categories.join(", ")}, and ${RECORDED_AGAINST}. Nothing returned means no event with that reference is filed in THOSE categories: it may be filed in another domain's, or carry no category, which no diagnostics tool can read. It does not mean nobody was recorded. And not_recorded does not mean the event concerns no member. ${adminMenuPath("audit-log")} shows every event, with the actor it lists.`,
    argsSchema: eventActorArgsSchema,
    inputSchema: {
      type: "object",
      properties: {
        eventRef: {
          type: "string",
          description:
            "The EXACT eventRef of one audit event, copied from an earlier result.",
        },
      },
      required: ["eventRef"],
      additionalProperties: false,
    },
    sql: EVENT_ACTOR_SQL,
    // The event, the ENTRY's own categories and the shared system prefix. The last two
    // are module constants, never arguments.
    bind: (args) => [
      args.eventRef,
      [...categories],
      SYSTEM_AUDIT_ACTOR_PREFIX,
    ],
    project: (row) => ({
      eventRef: recordRefOrNull(row.event_ref) ?? "",
      action: projectAuditActionCode(row.action_code),
      categoryCode: stableCodeOrNull(row.category_code),
      occurredAtUtc: instantOrNull(row.occurred_at_utc) ?? "",
      ...projectActor(row),
    }),
    rowLimit: 1,
    byteLimit: AID6B_SINGLE_ROW_BYTE_LIMIT,
    surfacesPersonalData: true,
    personalDetail: "names_or_free_text",
    personalReadExemption: "audit_event_actor",
  });
}

export const DIAGNOSTICS_EVENT_ACTOR_TOOLS: readonly DiagnosticsToolEntry[] = [
  defineEventActorTool("system", "Who a system or security event was recorded against"),
  defineEventActorTool("booking", "Who a booking event was recorded against"),
  defineEventActorTool("membership", "Who a membership event was recorded against"),
  defineEventActorTool("finance", "Who a finance or Xero event was recorded against"),
  defineEventActorTool("lodge", "Who a lodge event was recorded against"),
];
