import { cleanNullableString } from "@/lib/member-application-fields";

/** The approval's follow-up warnings, kept with the officer's own notes. */
export function appendPostApprovalWarnings(
  adminNotes: string | null | undefined,
  warnings: string[]
) {
  if (warnings.length === 0) {
    return cleanNullableString(adminNotes);
  }

  const warningBlock = [
    "Post-approval follow-up warnings:",
    ...warnings.map((warning) => `- ${warning}`),
  ].join("\n");
  const existingNotes = cleanNullableString(adminNotes);

  return existingNotes
    ? `${existingNotes}\n\n${warningBlock}`
    : warningBlock;
}
