import type { DataMigrationVerification } from "./types";

/**
 * ALP-1472 (`INV-MONEY-051`): the day an approval brought a returning member
 * back, filled from the approval's audit entry. Billing counts a part season
 * from it, so a wrong day is a wrong bill.
 *
 * One claim reads every seeded member, so a member wrongly written fails it as
 * surely as one wrongly missed.
 */
const MAPPED = "MEMBER_APPLICATION_MAPPED_TO_EXISTING";

const member = (id: string, joinedDate: string | null, rejoinedOn: string | null = null) => `
  INSERT INTO "Member" ("id", "email", "passwordHash", "firstName", "lastName", "joinedDate", "rejoinedOn", "updatedAt")
  VALUES ('${id}', '${id}@example.test', 'hash', 'Re', 'Joiner',
          ${joinedDate ? `DATE '${joinedDate}'` : "NULL"}, ${rejoinedOn ? `DATE '${rejoinedOn}'` : "NULL"}, TIMESTAMP '2026-01-01 00:00:00');`;

const audit = (id: string, memberId: string, at: string, skipped: boolean | null, action = MAPPED) => `
  INSERT INTO "AuditLog" ("id", "action", "subjectMemberId", "createdAt", "metadata")
  VALUES ('${id}', '${action}', '${memberId}', TIMESTAMP '${at}', '${skipped === null ? "{}" : `{"skippedSeasonalAssignment": ${skipped}}`}');`;

const zone = (timeZone: string) => `
  INSERT INTO "ClubTimeSettings" ("id", "timeZone") VALUES ('default', '${timeZone}');`;

const EVERY_MEMBER = `
  SELECT "id", to_char("rejoinedOn", 'YYYY-MM-DD') AS "rejoinedOn", to_char("joinedDate", 'YYYY-MM-DD') AS "joinedDate",
         to_char("updatedAt", 'YYYY-MM-DD HH24:MI:SS') AS "updatedAt"
  FROM "Member" ORDER BY "id"`;
const row = (id: string, rejoinedOn: string | null, joinedDate: string | null) =>
  ({ id, rejoinedOn, joinedDate, updatedAt: "2026-01-01 00:00:00" });

const verification: DataMigrationVerification = {
  migration: "20270116100000_backfill_member_rejoined_on",
  intent:
    "Fill Member.rejoinedOn with the club day of the latest approval that mapped an application onto the member without skipping them as already covered, where no later Joined Date says it. Change no other column.",
  idempotentReRun: true,
  cases: [
    {
      name: "a New Zealand club with returning members, and members the approval day must not touch",
      seed: [
        zone("Pacific/Auckland"),
        member("a-returned", "2015-05-01"),
        audit("audit-a", "a-returned", "2026-07-01 00:00:00", false),
        // 13:00 UTC on 2 September is 1 am on the 3rd in the club.
        member("b-zone-edge", "2015-05-01"),
        audit("audit-b", "b-zone-edge", "2026-09-02 13:00:00", false),
        member("c-no-joined-date", null),
        audit("audit-c", "c-no-joined-date", "2026-07-01 00:00:00", false),
        member("d-skipped", "2015-05-01"),
        audit("audit-d", "d-skipped", "2026-07-01 00:00:00", true),
        member("e-same-day", "2026-07-01"),
        audit("audit-e", "e-same-day", "2026-07-01 00:00:00", false),
        member("f-twice", "2015-05-01"),
        audit("audit-f1", "f-twice", "2025-08-01 00:00:00", false),
        audit("audit-f2", "f-twice", "2026-07-01 00:00:00", false),
        audit("audit-f3", "f-twice", "2026-10-01 00:00:00", true),
        member("g-other-action", "2015-05-01"),
        audit("audit-g", "g-other-action", "2026-07-01 00:00:00", false, "MEMBER_UPDATED"),
        // A new pod's approval between the two migrations.
        member("h-already-filled", "2015-05-01", "2027-01-16"),
        audit("audit-h", "h-already-filled", "2026-07-01 00:00:00", false),
        member("i-never-mapped", "2015-05-01"),
        // A Joined Date after the approval already says when they joined.
        member("j-joined-later", "2026-08-01"),
        audit("audit-j", "j-joined-later", "2026-07-01 00:00:00", false),
        // An entry that does not say whether the member was skipped proves no return.
        member("k-no-flag", "2015-05-01"),
        audit("audit-k", "k-no-flag", "2026-07-01 00:00:00", null),
      ].join("\n"),
      expectations: [
        {
          claim: "only a returning member with no later Joined Date gets the club day of their latest counted approval, and nothing else moves",
          sql: EVERY_MEMBER,
          rows: [
            row("a-returned", "2026-07-01", "2015-05-01"),
            row("b-zone-edge", "2026-09-03", "2015-05-01"),
            row("c-no-joined-date", "2026-07-01", null),
            row("d-skipped", null, "2015-05-01"),
            row("e-same-day", null, "2026-07-01"),
            row("f-twice", "2026-07-01", "2015-05-01"),
            row("g-other-action", null, "2015-05-01"),
            row("h-already-filled", "2027-01-16", "2015-05-01"),
            row("i-never-mapped", null, "2015-05-01"),
            row("j-joined-later", null, "2026-08-01"),
            row("k-no-flag", null, "2015-05-01"),
          ],
        },
      ],
    },
    {
      name: "a club behind UTC, where the same instant is the day before",
      seed: [
        zone("America/Denver"),
        member("a-returned", "2015-05-01"),
        audit("audit-a", "a-returned", "2026-07-01 00:00:00", false),
      ].join("\n"),
      expectations: [
        { claim: "the day is the club's own, not the UTC day", sql: EVERY_MEMBER, rows: [row("a-returned", "2026-06-30", "2015-05-01")] },
      ],
    },
    {
      name: "a club with no time settings row",
      seed: [member("a-returned", "2015-05-01"), audit("audit-a", "a-returned", "2026-07-01 00:00:00", false)].join("\n"),
      expectations: [
        { claim: "the day cannot be known, so nothing is written", sql: EVERY_MEMBER, rows: [row("a-returned", null, "2015-05-01")] },
      ],
    },
  ],
  mutants: [
    {
      name: "count an approval that skipped the member as already covered",
      harm: "A member all season is billed from the day an application was mapped to them.",
      find: `    AND a."metadata"->'skippedSeasonalAssignment' = 'false'::jsonb\n`,
      replace: "",
    },
    {
      name: "count an approval whose entry does not say whether it skipped the member",
      harm: "An entry that proves no return becomes the day a member is billed from.",
      find: `= 'false'::jsonb`,
      replace: `IS DISTINCT FROM 'true'::jsonb`,
    },
    {
      name: "count any audit entry",
      harm: "An unrelated change to a member becomes the day they are billed from.",
      find: `a."action" = 'MEMBER_APPLICATION_MAPPED_TO_EXISTING'`,
      replace: "TRUE",
    },
    {
      name: "take the first approval, not the latest",
      harm: "A member who returned twice is billed this season as if they never left.",
      find: "max((",
      replace: "min((",
    },
    {
      name: "read the UTC day",
      harm: "An approval in the club's morning is dated the day before, which can bill another month.",
      find: ` AT TIME ZONE z."timeZone"`,
      replace: "",
    },
    {
      name: "fall back to a fixed zone when the club has no settings row",
      harm: "A club elsewhere gets days in a zone it never chose.",
      find: `JOIN "ClubTimeSettings" AS z ON z."id" = 'default'`,
      replace: `CROSS JOIN (SELECT coalesce((SELECT "timeZone" FROM "ClubTimeSettings" WHERE "id" = 'default'), 'Pacific/Auckland') AS "timeZone") AS z`,
    },
    {
      name: "overwrite a day already stored",
      harm: "An approval made while the deploy ran loses its own day to an older one.",
      find: `  AND m."rejoinedOn" IS NULL\n`,
      replace: "",
    },
    {
      name: "write over a Joined Date on the same day or later",
      harm: "A new member is recorded as a returning one.",
      find: ` AND (m."joinedDate" IS NULL OR m."joinedDate" < approval."clubDay")`,
      replace: "",
    },
    {
      name: "count a Joined Date on the approval day as earlier",
      harm: "A new member, whose Joined Date is the approval day, is recorded as a returning one.",
      find: `m."joinedDate" < approval."clubDay"`,
      replace: `m."joinedDate" <= approval."clubDay"`,
    },
    {
      name: "write a return earlier than the Joined Date",
      harm: "A member who joined after the approval is recorded as returning before they joined.",
      find: `m."joinedDate" < approval."clubDay"`,
      replace: `m."joinedDate" <> approval."clubDay"`,
    },
    {
      name: "leave out a member with no Joined Date",
      harm: "One approved before Joined Dates were stamped is billed from their birthday instead of their return.",
      find: `m."joinedDate" IS NULL OR `,
      replace: "",
    },
  ],
};

export default verification;
