/**
 * The admin sites that still word a refused reply themselves (#5347), as
 * `section-edit-refusal-census.test.ts` found them when it was widened to
 * every admin file. Each entry is one site: its rule and its syntax, repeated
 * when the file holds the same site more than once.
 *
 * This list only shrinks. The pull request that migrates an area removes that
 * area's entries with the code they name; the last one deletes this file and
 * the census then requires no site. Never add an entry to make a new site
 * pass, and never regenerate the list from a scan: move the site to the
 * shared readers in `src/hooks/use-section-edit-state.ts` instead.
 */
export const pending: Record<string, readonly string[]> = {
  // Finance and Xero
  "src/components/admin/bank-refund-voids-to-answer-panel.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : \"Could not record that.\"",
  ],
  // One-off writes
  "src/app/(admin)/admin/settings/video-meetings/setup/video-meetings-setup.tsx": [
    "raw: data?.error ?? \"Could not store that value.\"",
    "raw: data?.error ?? \"Could not clear that value.\"",
  ],
  "src/components/admin/booking-policies/minimum-night-stay-section.tsx": [
    "generic: apiErrorMessageFromResponse(res, \"Failed to deactivate\")",
    "generic: apiErrorMessageFromResponse(res, \"Failed to update\")",
  ],
  // Local worded checks
  "src/components/admin/email-settings/email-message-settings-panel.tsx": [
    "generic: apiErrorMessageFromBody(body, fallback)",
    "generic: apiRefusalFromResponse(settingsResponse, LOAD_SETTINGS_FALLBACK)",
    "generic: apiRefusalFromResponse(templatesResponse, \"Failed to load email templates\")",
    "status: response.status === 403",
    "generic: apiErrorMessageFromBody(body, \"Failed to save email settings\")",
    "status: response.status === 403",
    "status: response.status === 403",
    "generic: apiErrorMessageFromBody(responseBody, \"Failed to reset email template\")",
  ],
};
