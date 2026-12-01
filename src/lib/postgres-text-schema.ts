/**
 * PostgreSQL text cannot hold U+0000 (NUL) and raises 22021 on the write, AFTER
 * zod has accepted the value. On a route that is a 500 for what should be a
 * 400; in a loop that writes row by row it is a throw mid-loop. So a schema for
 * free text that will be stored refuses NUL up front with this rule.
 *
 * `INV-SSOT`: the one spelling of the rule. Born in `other-lodges.ts`, moved here
 * when the issue-report route needed it too (#5500); a real-database test
 * (`issue-report-nul.realdb.test.ts`) confirms the refusal it guards against.
 */
export const POSTGRES_TEXT_NUL_MESSAGE = "Text cannot contain the NUL character";

/** True when `value` can be stored in a PostgreSQL text column. */
export const hasNoNul = (value: string) => !value.includes("\u0000");
