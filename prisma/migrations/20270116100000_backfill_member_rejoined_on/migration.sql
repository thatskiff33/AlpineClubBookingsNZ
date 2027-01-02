-- ALP-1472 (INV-MONEY-051): fill "Member"."rejoinedOn" for returns approved before the
-- column existed, from the approval's own audit entry. Its own migration, so this runs
-- under row locks only, after the column's exclusive lock on "Member" is released.
--
-- The latest approval that mapped an application onto the member and did not skip them as
-- already covered this season ("skippedSeasonalAssignment" false), as the club's day.
--  * No club time settings row: nothing is written, because the day cannot be known.
--  * A Joined Date on or after that day already says when they joined, so it is left alone.
--  * An empty Joined Date is filled too: approvals made before one was stamped left it so.
--
-- Writes only the new column, never "updatedAt" or "joinedDate". Idempotent: it fills an
-- empty value only, so a day a new pod wrote during the deploy stands.
UPDATE "Member" AS m
SET "rejoinedOn" = approval."clubDay"
FROM (
  SELECT
    a."subjectMemberId" AS "memberId",
    max((a."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE z."timeZone")::date) AS "clubDay"
  FROM "AuditLog" AS a
  JOIN "ClubTimeSettings" AS z ON z."id" = 'default'
  WHERE a."action" = 'MEMBER_APPLICATION_MAPPED_TO_EXISTING'
    AND a."metadata"->'skippedSeasonalAssignment' = 'false'::jsonb
  GROUP BY a."subjectMemberId"
) AS approval
WHERE m."id" = approval."memberId"
  AND m."rejoinedOn" IS NULL
  AND (m."joinedDate" IS NULL OR m."joinedDate" < approval."clubDay");
