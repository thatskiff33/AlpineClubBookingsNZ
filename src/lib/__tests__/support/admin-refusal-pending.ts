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
  // Lodge operations
  "src/app/(admin)/admin/lodge-ops/chores/page.tsx": [
    "generic: apiRefusalFromResponse(res, fallback)",
    "status: res.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON, requestedScope)",
    "status: res.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON, requestedScope)",
    "status: res.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON, requestedScope)",
  ],
  "src/app/(admin)/admin/lodge-ops/display/builder/display-builder.tsx": [
    "raw: friendlySaveError(layoutJson?.error)",
    "raw: friendlySaveError(templateJson?.error)",
    "raw: body?.error ?? \"Could not start the preview.\"",
  ],
  "src/app/(admin)/admin/lodge-ops/display/devices/page.tsx": [
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: response.status === 403 ? ADMIN_FORBIDDEN_SAVE_REASON : body?.error ?? \"Pairing failed\"",
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/display/layouts/page.tsx": [
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/display/preview/page.tsx": [
    "raw: body?.error ?? \"Could not start the preview.\"",
  ],
  "src/app/(admin)/admin/lodge-ops/display/setup/display-wizard-steps.tsx": [
    "status: current?.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response?.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response?.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: created?.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: bindResponse?.status === 403",
    "reason: ADMIN_FORBIDDEN_SAVE_REASON} The screen was not set to show ${",
    "status: armed?.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/display/templates/page.tsx": [
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setMessage(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/display/templates/restore-built-ins.tsx": [
    "status: status === 403",
    "status: response.status === 403",
    "reason: onResult(ADMIN_FORBIDDEN_SAVE_REASON, false)",
  ],
  "src/app/(admin)/admin/lodge-ops/hut-leaders/page.tsx": [
    "generic: apiErrorMessageFromResponse(res, ADMIN_LOAD_FAILED_ERROR)",
    "generic: apiErrorMessageFromResponse(res, ADMIN_LOAD_FAILED_ERROR)",
    "status: res.status === 403",
    "reason: message: ADMIN_FORBIDDEN_SAVE_REASON",
    "status: res.status === 403",
    "reason: message: ADMIN_FORBIDDEN_SAVE_REASON",
    "status: res.status === 403",
    "reason: message: ADMIN_FORBIDDEN_SAVE_REASON",
    "status: res.status === 403",
    "reason: res.status === 403 ? ADMIN_FORBIDDEN_SAVE_REASON : await apiErrorMessageFromResponse(res, \"Failed to reset PIN\")",
  ],
  "src/app/(admin)/admin/lodge-ops/lockers/page.tsx": [
    "generic: apiRefusalFromResponse(response, fallback)",
    "status: response.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON, requestedScope)",
    "status: response.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON, requestedScope)",
    "status: response.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON, requestedScope)",
  ],
  "src/app/(admin)/admin/lodge-ops/lodge/page.tsx": [
    "status: res.status === 403",
    "reason: text: ADMIN_FORBIDDEN_SAVE_REASON",
    "status: res.status === 403",
    "reason: text: ADMIN_FORBIDDEN_SAVE_REASON",
  ],
  "src/app/(admin)/admin/lodge-ops/lodges/[id]/_components/lodge-display-settings-card.tsx": [
    "status: response.status === 403",
    "reason: response.status === 403 ? ADMIN_FORBIDDEN_SAVE_REASON : body?.error ?? \"Save failed\"",
  ],
  "src/app/(admin)/admin/lodge-ops/lodges/[id]/page.tsx": [
    "status: res.status === 403",
    "reason: text: ADMIN_FORBIDDEN_SAVE_REASON",
  ],
  "src/app/(admin)/admin/lodge-ops/lodges/[id]/setup/_components/wizard-capacity.tsx": [
    "status: res.status === 403",
    "reason: failure.fail(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/lodges/[id]/setup/page.tsx": [
    "status: res.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: createRes.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: createRes.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/lodges/_components/other-lodge-hide.tsx": [
    "raw: data?.error ?? \"Failed to hide the lodge\"",
  ],
  "src/app/(admin)/admin/lodge-ops/lodges/_components/other-lodges-panel.tsx": [
    "status: response.status === 403",
    "reason: data?.code === OTHER_LODGE_NOT_OWNED_CODE && data.error ? data.error : ADMIN_FORBIDDEN_SAVE_REASON",
  ],
  "src/app/(admin)/admin/lodge-ops/lodges/page.tsx": [
    "status: response.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: failAction(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/roster/page.tsx": [
    "raw: typeof body === \"object\" && body !== null && \"error\" in body && typeof body.error === \"string\" ? body.error : \"Roster could not be loaded. Try again.\"",
    "status: response.status === 403",
    "reason: new Error(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/lodge-ops/work-parties/_components/event-bookings.tsx": [
    "generic: apiRefusalFromResponse(res, DETAIL_FALLBACK)",
  ],
  "src/app/(admin)/admin/lodge-ops/work-parties/page.tsx": [
    "generic: apiRefusalFromResponse(res, fallback)",
    "status: res.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/components/admin/lodge-capacity-card.tsx": [
    "status: response.status === 403",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/components/admin/lodge-details-panel.tsx": [
    "status: response.status === 403",
  ],
  "src/components/admin/lodge-instructions-panel.tsx": [
    "status: res.status === 403",
    "raw: body?.error ?? `Failed to save ${title}`",
    "status: res.status === 403",
    "raw: body?.error ?? `Failed to remove the ${title} override`",
  ],
  "src/components/admin/maintenance/maintenance-qr-section.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : \"Failed to create the sign\"",
    "raw: typeof data.error === \"string\" ? data.error : \"That change was refused.\"",
  ],
  "src/components/admin/maintenance/maintenance-queue-section.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : \"That change was refused.\"",
  ],
  "src/components/admin/rooms-beds-manager.tsx": [
    "status: response.status === 403",
    "generic: apiErrorMessageFromResponse(response, \"Request failed\")",
    "generic: apiErrorMessageFromResponse(response, \"Failed to delete room\")",
  ],
  // Membership
  "src/app/(admin)/admin/membership/committee/page.tsx": [
    "generic: apiErrorMessageFromBody(rolesBody, \"Failed to load committee roles\")",
    "generic: apiErrorMessageFromBody(assignmentsBody, \"Failed to load committee assignments\")",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/membership/deletion-requests/deletion-requests-client.tsx": [
    "raw: body.error || \"Failed\"",
    "raw: body.error || \"Failed\"",
  ],
  "src/app/(admin)/admin/membership/family-groups/page.tsx": [
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "raw: data.error || `Could not revoke the invitation to ${invite.invitedEmail}. It may have just been claimed or already revoked.`",
  ],
  "src/app/(admin)/admin/membership/member-applications/_components/approval-mapping-panel.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"Could not build the mapping preview.\")",
    "generic: apiErrorMessageFromResponse(response, \"Could not search members.\")",
  ],
  "src/app/(admin)/admin/membership/member-applications/page.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"Could not load member applications.\")",
    "generic: apiErrorMessageFromResponse(response, \"Could not update the application.\")",
    "generic: apiErrorMessageFromResponse(response, \"Could not refresh the nomination workflow.\")",
    "generic: apiErrorMessageFromResponse(response, \"Could not search members.\")",
    "generic: apiErrorMessageFromResponse(response, \"Could not replace the nominator.\")",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/member-billing-family-card.tsx": [
    "generic: apiRefusalFromResponse(response, \"Failed to update billing family\")",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/member-committee-assignments-card.tsx": [
    "generic: apiErrorMessageFromBody(body, \"Failed to load committee roles\")",
    "generic: apiErrorMessageFromBody(body, \"Failed to save committee assignment\")",
    "generic: apiErrorMessageFromBody(body, \"Failed to remove committee assignment\")",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/member-lodge-access-card.tsx": [
    "generic: apiRefusalFromResponse(res, LOAD_FALLBACK)",
    "generic: apiRefusalFromResponse(res, SAVE_FALLBACK)",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/member-partner-link-card.tsx": [
    "raw: data.error || \"Failed to assign partner\"",
    "raw: data.error || \"Failed to remove partner link\"",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/member-seasonal-membership-card.tsx": [
    "generic: apiErrorMessageFromBody(body, \"Failed to load membership types\")",
    "generic: apiErrorMessageFromBody(body, \"Failed to preview membership change\")",
    "generic: apiErrorMessageFromBody(body, \"Failed to save membership change\")",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/member-subscription-category-field.tsx": [
    "generic: apiErrorMessageFromBody(body, \"Failed to load subscription categories\")",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/officer-factor-reset-button.tsx": [
    "raw: body?.error ?? \"The reset did not run.\"",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_components/subject-access-report.tsx": [
    "raw: body.error ?? \"Could not produce the report.\"",
    "raw: body.error ?? \"Could not search guests.\"",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-credits.ts": [
    "generic: apiErrorMessageFromBody(data, \"Failed to save adjustment\")",
    "generic: apiRefusalFromResponse(res, \"Failed to review adjustment\")",
    "generic: apiRefusalFromResponse(res, \"Failed to cancel Xero correction\")",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-delete.ts": [
    "raw: data.error || \"Failed to create delete request\"",
    "raw: data.error || \"Failed to review delete request\"",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-dependent-dialog.ts": [
    "raw: data.error || \"Failed to link dependent\"",
    "generic: formatValidationErrorResponse(data, { defaultMessage: \"Failed to create dependent\", })",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-group-edit.ts": [
    "generic: formatValidationErrorResponse(data)",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-lifecycle-actions.ts": [
    "raw: data.error || \"Failed to unarchive member\"",
    "raw: data.error || \"Failed to request archive\"",
    "raw: data.error || \"Failed to review archive request\"",
    "raw: data.error || \"Failed to request cancellation\"",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-parent-link.ts": [
    "raw: data.error || \"Failed to link parent\"",
  ],
  "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-relationships.ts": [
    "raw: data.error || \"Failed to remove parent/dependant link\"",
  ],
  "src/app/(admin)/admin/membership/members/[id]/merge/page.tsx": [
    "raw: data.error || \"Failed to build the merge preview.\"",
    "raw: data.error || \"The merge could not be completed.\"",
  ],
  "src/app/(admin)/admin/membership/members/_components/member-bulk-dialog.tsx": [
    "raw: data.error || \"Bulk update failed\"",
  ],
  "src/app/(admin)/admin/membership/members/_components/member-bulk-membership-dialog.tsx": [
    "raw: data.error || \"Preview failed\"",
    "raw: data.error || \"Bulk membership change failed\"",
  ],
  "src/app/(admin)/admin/membership/members/_components/member-bulk-subscription-category-dialog.tsx": [
    "raw: data.error || \"Preview failed\"",
    "raw: data.error || \"Bulk category change failed\"",
  ],
  "src/app/(admin)/admin/membership/members/_components/member-editor-dialog.tsx": [
    "generic: formatValidationErrorResponse(data)",
  ],
  "src/app/(admin)/admin/membership/members/_components/member-import-dialog.tsx": [
    "raw: data.error || \"Import failed\"",
  ],
  "src/app/(admin)/admin/membership/members/_components/member-password-action-dialog.tsx": [
    "raw: data.error || \"Failed to send password reset\"",
    "raw: data.error || \"Failed to send setup invite\"",
  ],
  "src/app/(admin)/admin/membership/membership-cancellations/page.tsx": [
    "generic: apiRefusalFromResponse(response, \"Could not load cancellation requests.\")",
    "generic: apiRefusalFromResponse(response, \"Could not load archive requests.\")",
    "generic: apiRefusalFromResponse(response, \"Could not review participant.\")",
    "generic: apiRefusalFromResponse(response, \"Could not review archive request.\")",
  ],
  "src/app/(admin)/admin/membership/membership-types/page.tsx": [
    "generic: apiErrorMessageFromBody(body, \"Failed to load membership types\")",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/membership/subscription-categories/_components/use-subscription-categories.ts": [
    "generic: apiErrorMessageFromBody(body, \"Failed to load subscription categories\")",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: response.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/components/admin/committee-photo-display-control.tsx": [
    "raw: new Error(data.error)",
  ],
  "src/components/admin/family-group-editor.tsx": [
    "raw: groupData.error || \"Failed to load family group\"",
    "raw: data.error || \"Failed to save family group\"",
    "raw: data.error || \"Password setup email could not be sent.\"",
    "raw: data.error || \"Failed to save login holder.\"",
    "raw: data.error || \"Failed to delete family group\"",
  ],
  "src/components/admin/family-groups/request-review-section.tsx": [
    "raw: data.error || \"Failed to search member records.\"",
    "raw: data.error || `Failed to ${action} request.`",
  ],
  "src/components/admin/induction-register-table.tsx": [
    "raw: body.error ?? \"Failed to reassign signers\"",
    "raw: body.error ?? \"Failed to create induction\"",
    "raw: body.error ?? \"Failed to complete induction\"",
    "raw: body.error ?? \"Failed to void induction\"",
  ],
  "src/components/admin/induction-settings-panel.tsx": [
    "status: res.status === 403",
    "raw: body.error ?? \"Failed to save settings\"",
  ],
  "src/components/admin/induction-template-manager.tsx": [
    "raw: body.error ?? \"Failed to delete template\"",
    "raw: body.error ?? \"Failed to create template\"",
    "raw: body.error ?? \"Failed to open template\"",
    "raw: body.error ?? \"Failed to save template\"",
  ],
  "src/components/admin/joining-fee-preview.tsx": [
    "raw: (data && data.error) || \"Failed to load default\"",
  ],
  "src/components/admin/subscription-liability-rule-section.tsx": [
    "generic: apiErrorMessageFromResponse(res, PREVIEW_FALLBACK)",
  ],
  "src/components/admin/subscription-lockout-settings-panel.tsx": [
    "status: lockoutRes.status === 403",
    "raw: lockoutBody.error ?? \"Failed to save settings\"",
    "raw: body.error ?? \"Failed to save detection codes\"",
  ],
  // Rules
  "src/app/(admin)/admin/rules/age-tier-settings/page.tsx": [
    "generic: apiRefusalFromResponse(res, fallback)",
    "status: res.status === 403",
    "reason: saveFailure.fail(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/rules/fees/_components/finance-fees-sections.tsx": [
    "status: response.status === 403",
    "generic: apiRefusalFromResponse(response, \"Failed to load Xero chart of accounts\")",
    "generic: apiRefusalFromResponse(response, \"Failed to load Xero items\")",
    "generic: apiRefusalFromResponse(response, \"Failed to save fee configuration\")",
  ],
  "src/app/(admin)/admin/rules/fees/_components/hut-fees-section.tsx": [
    "status: res.status === 403",
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromResponse(res, fallback)",
  ],
  "src/app/(admin)/admin/rules/promo-codes/promo-codes-page-client.tsx": [
    "status: status === 403",
    "status: res.status === 403",
    "reason: raiseError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
    "status: res.status === 403",
    "reason: setError(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/rules/promo-codes/promo-redemptions-panel.tsx": [
    "raw: body.error || \"Failed to load redemptions\"",
    "raw: body.error || \"Failed to export redemptions\"",
  ],
  "src/app/(admin)/admin/rules/seasons/page.tsx": [
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromResponse(res, fallback)",
  ],
  // Finance and Xero
  "src/app/(admin)/admin/finance/gst/_components/club-tax-card.tsx": [
    "status: response.status === 403",
  ],
  "src/app/(admin)/admin/finance/payments/page.tsx": [
    "generic: apiErrorMessageFromResponse(res, ADMIN_LOAD_FAILED_ERROR)",
    "generic: apiErrorMessageFromResponse(res, \"Failed to generate invoice\")",
  ],
  "src/app/(admin)/admin/finance/refund-requests/page.tsx": [
    "raw: data.error || \"Failed to process\"",
    "raw: data.error || \"Failed to review credit adjustment\"",
  ],
  "src/app/(admin)/admin/finance/reports/page.tsx": [
    "generic: apiErrorMessageFromResponse(res, fallback)",
  ],
  "src/app/(admin)/admin/finance/subscriptions/_components/subscription-billing-panel.tsx": [
    "generic: apiErrorMessageFromResponse(response, fallback)",
    "generic: apiErrorMessageFromResponse(response, fallback)",
  ],
  "src/app/(admin)/admin/finance/subscriptions/page.tsx": [
    "generic: apiErrorMessageFromResponse(res, \"Sync failed\")",
    "generic: apiErrorMessageFromResponse(res, \"Manual payment failed.\")",
    "generic: apiErrorMessageFromResponse(res, ADMIN_LOAD_FAILED_ERROR)",
  ],
  "src/app/(admin)/admin/finance/xero/_components/api.ts": [
    "generic: apiErrorMessageFromBody(data, message === \"\" ? fallback : message)",
  ],
  "src/app/(admin)/admin/finance/xero/_components/contact-sync-panel.tsx": [
    "raw: data.error || \"Failed to import Xero contact\"",
  ],
  "src/app/(admin)/admin/finance/xero/_components/stripe-postings-card.tsx": [
    "generic: apiErrorMessageFromBody(payload, SEARCH_FALLBACK)",
    "generic: apiErrorMessageFromBody(payload, PREVIEW_FALLBACK)",
  ],
  "src/app/(admin)/admin/finance/xero/_components/tax-category-mapping-card.tsx": [
    "status: response.status === 403",
  ],
  "src/app/(admin)/admin/finance/xero/_components/xero-tax-override-pause-card.tsx": [
    "status: response.status === 403",
  ],
  "src/app/(admin)/admin/finance/xero/member-grouping/page.tsx": [
    "raw: json.error ?? \"Request failed\"",
  ],
  "src/app/(admin)/admin/finance/xero/setup/use-xero-wizard-context.ts": [
    "status: orgRes.status === 403",
  ],
  "src/app/(admin)/admin/finance/xero/setup/xero-completion-steps.tsx": [
    "raw: data?.error || \"Failed to save the webhook key.\"",
  ],
  "src/app/(admin)/admin/finance/xero/setup/xero-wizard-steps.tsx": [
    "raw: data?.error || `Failed to save ${key}.`",
  ],
  "src/app/(admin)/admin/finance/xero/unallocated-payments/page.tsx": [
    "generic: apiErrorMessageFromBody(body, \"Could not load unallocated payments.\")",
    "generic: apiErrorMessageFromBody(body, unverifiedCashCreditRefresh)",
    "generic: apiErrorMessageFromBody(body, \"Could not send the conversion for approval.\")",
  ],
  "src/components/admin/bank-refund-voids-to-answer-panel.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : \"Could not record that.\"",
  ],
  "src/components/admin/card-refunds-paid-twice-list.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : \"Could not mark it resolved.\"",
  ],
  "src/components/admin/dead-card-refund-row-actions.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : failure",
  ],
  "src/components/admin/dead-card-refunds-panel.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : \"Could not close the card refund.\"",
  ],
  "src/components/admin/finance-report-mappings-panel.tsx": [
    "status: response.status === 403",
    "status: response.status === 403",
    "generic: apiErrorMessageFromBody(body, \"Failed to save finance mappings\")",
    "generic: apiErrorMessageFromBody(body, \"Finance backfill failed\")",
  ],
  "src/components/admin/internet-banking/internet-banking-settings-panel.tsx": [
    "raw: responseBody?.error ?? \"Failed to load Internet Banking settings\"",
    "status: response.status === 403",
    "raw: responseBody?.error ?? \"Failed to save Internet Banking settings\"",
  ],
  "src/components/admin/manual-refund-task-dismiss-reasons.tsx": [
    "raw: data?.error ?? \"Could not record this refund.\"",
  ],
  "src/components/admin/manual-refund-task-dispute-reduction.tsx": [
    "raw: data?.error ?? DISPUTED_HAND_BACK_REDUCTION_FAILED",
  ],
  "src/components/admin/manual-refund-task-imported-credit.tsx": [
    "raw: data?.error ?? \"Could not give this refund as account credit.\"",
  ],
  "src/components/admin/manual-refund-task-queue.tsx": [
    "raw: data?.error ?? \"Could not close this refund task.\"",
  ],
  "src/components/admin/manual-refund-task-reopen-card.tsx": [
    "raw: data?.error ?? \"Could not put this item back on the queue.\"",
  ],
  "src/components/admin/opening-credit-batches-card.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"The batch could not be reversed\")",
  ],
  "src/components/admin/opening-credit-import-dialog.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"The file could not be previewed\")",
    "generic: apiErrorMessageFromResponse(response, \"The batch could not be posted\")",
  ],
  "src/components/admin/school-contact-editor.tsx": [
    "generic: apiErrorMessageFromBody(body, fallback)",
  ],
  "src/components/admin/xero-record-activity-panel.tsx": [
    "generic: apiRefusalFromResponse(res, LOAD_FALLBACK)",
  ],
  // Website and content
  "src/app/(admin)/admin/website/image-manager/image-manager-client.tsx": [
    "status: res.status === 403",
    "generic: apiErrorMessageFromBody(data, \"Upload failed\")",
    "status: res.status === 403",
    "generic: apiRefusalFromResponse(res, fallback)",
    "status: res.status === 403",
    "generic: apiRefusalFromResponse(res, fallback)",
    "status: res.status === 403",
    "generic: apiRefusalFromResponse(res, fallback)",
    "status: res.status === 403",
    "generic: apiRefusalFromResponse(res, fallback)",
  ],
  "src/app/(admin)/admin/website/mountain-conditions/_components/mountain-conditions-panel.tsx": [
    "generic: apiRefusalFromResponse(response, LOAD_FALLBACK)",
    "status: response.status === 403",
    "generic: apiRefusalFromResponse(response, SAVE_FALLBACK)",
    "status: response.status === 403",
    "generic: apiRefusalFromResponse(response, REFRESH_FALLBACK)",
    "status: response.status === 403",
    "generic: apiRefusalFromResponse(response, VISIBILITY_FALLBACK)",
    "generic: apiRefusalFromResponse(response, EXPORT_FALLBACK)",
    "status: response.status === 403",
    "generic: apiRefusalFromResponse(response, CONFIG_FALLBACK)",
    "status: response.status === 403",
    "generic: apiRefusalFromResponse(response, PREVIEW_FALLBACK)",
  ],
  "src/app/(admin)/admin/website/site-style/site-style-wizard.tsx": [
    "status: response.status === 403",
    "generic: apiErrorMessageFromBody(body, \"Failed to save site style\")",
    "generic: apiErrorMessageFromBody(payload, \"Logo could not be uploaded.\")",
  ],
  "src/components/admin/analytics-integration-card.tsx": [
    "raw: String((payload as { error: unknown; }).error)",
  ],
  "src/components/admin/club-contact-panel.tsx": [
    "status: response.status === 403",
  ],
  "src/components/admin/club-format-panel.tsx": [
    "status: response.status === 403",
  ],
  "src/components/admin/club-posts/club-posts-admin.tsx": [
    "raw: payload?.error ?? \"That change could not be saved.\"",
  ],
  "src/components/admin/club-time-zone-panel.tsx": [
    "raw: payload?.error ?? \"Could not save the club time zone.\"",
  ],
  "src/components/admin/notice-audience-picker.tsx": [
    "status: lodgesRes.status === 403",
  ],
  "src/components/admin/notice-editor.tsx": [
    "status: res.status === 403",
    "raw: data?.error ?? \"Failed to save the notice. Please try again.\"",
  ],
  "src/components/admin/page-content-panel.tsx": [
    "raw: body?.error ?? \"Failed to upload image\"",
    "raw: body?.error ?? \"Failed to delete image\"",
    "raw: body?.error ?? \"Failed to load editable pages\"",
    "status: response.status === 403",
    "raw: body?.error ?? \"Failed to update page visibility\"",
    "status: response.status === 403",
    "raw: body?.error ?? \"Failed to delete page\"",
    "status: response.status === 403",
    "raw: body?.error ?? \"Failed to save page content\"",
    "status: response.status === 403",
    "raw: body?.error ?? \"Failed to create page\"",
  ],
  "src/components/admin/public-content-settings-panel.tsx": [
    "raw: typeof body?.error === \"string\" ? body.error : \"Could not update public content visibility.\"",
  ],
  "src/components/admin/site-banners-panel.tsx": [
    "status: res.status === 403",
    "raw: body?.error ?? \"Failed to save banner\"",
    "status: res.status === 403",
    "raw: body?.error ?? \"Failed to update banner\"",
    "status: res.status === 403",
    "raw: body?.error ?? \"Failed to delete banner\"",
  ],
  "src/components/admin/site-content-panel.tsx": [
    "status: res.status === 403",
    "raw: body?.error ?? `Failed to save ${title}`",
  ],
  // Messages
  "src/app/(admin)/admin/messages/communications/page.tsx": [
    "generic: apiErrorMessageFromResponse(res, \"Failed to send. Please try again.\")",
  ],
  "src/app/(admin)/admin/messages/notifications/notifications-settings.tsx": [
    "status: response.status === 403",
    "reason: response.status === 403 ? ADMIN_FORBIDDEN_SAVE_REASON : (data?.error ?? DEFAULT_SAVE_ERROR)",
  ],
  "src/components/admin/booking-messages/booking-messages-panel.tsx": [
    "raw: responseBody?.error ?? \"Failed to load booking messages\"",
    "status: response.status === 403",
    "raw: responseBody?.issues?.join(\" \") ?? responseBody?.error",
    "status: response.status === 403",
    "raw: responseBody?.error ?? \"Failed to restore default\"",
    "raw: responseBody?.issues?.join(\" \") ?? responseBody?.error",
  ],
  "src/components/admin/email-settings/notification-delivery-policy-settings.tsx": [
    "raw: body?.error ?? \"Failed to update delivery policy\"",
  ],
  // System and modules
  "src/app/(admin)/admin/settings/access-roles/_components/access-role-manager.tsx": [
    "raw: data.error || \"Failed to save access role\"",
    "raw: data.error || \"Failed to delete access role\"",
  ],
  "src/app/(admin)/admin/settings/alpine-server/setup/alpine-server-setup.tsx": [
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromBody(data, fallback)",
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromBody(body, fallback)",
  ],
  "src/app/(admin)/admin/settings/alpine-server/setup/server-connect-step.tsx": [
    "generic: apiRefusalFromResponse(res, LODGE_DOWNLOAD_FAILED)",
    "generic: apiRefusalFromResponse(res, LINKS_SAVE_FAILED)",
  ],
  "src/app/(admin)/admin/settings/config-transfer/page.tsx": [
    "raw: data?.error ?? \"Export failed.\"",
    "raw: data?.error ?? \"Could not read the bundle.\"",
    "raw: data?.error ?? \"Reseal failed.\"",
    "raw: data?.error ?? \"Apply failed.\"",
  ],
  "src/app/(admin)/admin/settings/google/setup/google-wizard-steps.tsx": [
    "raw: data?.error || `Failed to save ${key}.`",
    "raw: data?.error || \"Could not start verification. Try again.\"",
  ],
  "src/app/(admin)/admin/settings/modules/page.tsx": [
    "generic: apiErrorMessageFromBody(body, \"Failed to load modules\")",
    "status: response.status === 403",
    "reason: new ApiRefusalError(ADMIN_FORBIDDEN_SAVE_REASON)",
  ],
  "src/app/(admin)/admin/settings/setup/setup-page-client.tsx": [
    "generic: apiErrorMessageFromBody(body, \"Failed to load setup readiness\")",
    "generic: apiErrorMessageFromBody(body, \"Failed to update setup progress\")",
    "generic: apiErrorMessageFromBody(body, \"Failed to finish setup\")",
    "generic: apiErrorMessageFromBody(body, \"Provider test failed\")",
  ],
  "src/app/(admin)/admin/settings/stripe/setup/stripe-wizard-steps.tsx": [
    "raw: data?.error || `Failed to save ${key}.`",
  ],
  "src/app/(admin)/admin/system/ai-assistant/ai-assistant-client.tsx": [
    "generic: apiErrorMessageFromResponse(res, \"Could not load the spend cap.\")",
    "generic: apiErrorMessageFromResponse(res, \"Could not save the spend cap.\")",
    "generic: apiErrorMessageFromResponse(res, \"Could not load AI usage.\")",
  ],
  "src/app/(admin)/admin/system/ai-diagnostics/_components/diagnostics-budget-card.tsx": [
    "status: response.status === 403",
    "status: response.status === 403",
  ],
  "src/app/(admin)/admin/system/audit-log/page.tsx": [
    "raw: json.error || \"Failed to load audit log\"",
  ],
  "src/app/(admin)/admin/system/backups/setup/backup-wizard-steps.tsx": [
    "generic: apiErrorMessageFromResponse(res, `Could not save ${key}.`)",
    "generic: apiErrorMessageFromResponse(res, \"Could not save the configuration.\")",
    "generic: apiErrorMessageFromResponse(res, \"Could not start a verification backup.\")",
  ],
  "src/app/(admin)/admin/system/email-deliverability/mail-feedback-card.tsx": [
    "generic: apiErrorMessageFromResponse(res, fallback)",
    "generic: apiErrorMessageFromResponse(res, `Could not store the ${guide.secretLabel.toLowerCase()}.`)",
  ],
  "src/app/(admin)/admin/system/health/_components/email-deliverability-section.tsx": [
    "raw: data.error || \"Failed to hand the email back to the retry job\"",
    "raw: data.error || \"Failed to reissue token email\"",
  ],
  "src/app/(admin)/admin/system/issue-reports/page.tsx": [
    "generic: apiRefusalFromResponse(response, \"Failed to load report\")",
    "generic: apiRefusalFromResponse(response, \"Failed to update report\")",
  ],
  "src/components/admin/ai-spend-currency-card.tsx": [
    "status: response.status === 403",
  ],
  "src/components/admin/anthropic-api-key-card.tsx": [
    "generic: apiErrorMessageFromResponse(res, \"Could not store the API key.\")",
  ],
  "src/components/admin/environment-safety-panel.tsx": [
    "raw: payload?.error ?? \"Could not save the change.\"",
  ],
  "src/components/admin/use-admin-preview-control.ts": [
    "raw: typeof body?.error === \"string\" ? body.error : FAILED",
  ],
  // Booking desk and requests
  "src/app/(admin)/admin/booking-desk/bed-allocation/page.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"Failed to load bed allocation\")",
    "generic: apiErrorMessageFromResponse(response, \"Request failed\")",
    "generic: apiErrorMessageFromResponse(response, \"Failed to allocate bed\")",
    "generic: apiErrorMessageFromResponse(response, \"Failed to allocate bed\")",
  ],
  "src/app/(admin)/admin/booking-desk/book/page.tsx": [
    "generic: apiRefusalFromResponse(res, fallback)",
    "raw: data.error || \"Failed to create booking\"",
    "raw: data.error || \"Failed to save draft\"",
  ],
  "src/app/(admin)/admin/booking-desk/waitlist/page.tsx": [
    "generic: apiErrorMessageFromBody(data, \"Failed to load waitlist\")",
    "generic: apiErrorMessageFromBody(data, \"Failed to force-confirm booking\")",
  ],
  "src/components/admin/admin-capacity-hold-controls.tsx": [
    "raw: data.error || \"Failed to hold capacity\"",
    "raw: data.error || \"Failed to release the capacity hold\"",
  ],
  "src/components/admin/admin-exclusive-hold-controls.tsx": [
    "raw: data.error || (hold ? \"Failed to set the exclusive hold\" : \"Failed to clear the exclusive hold\")",
  ],
  "src/components/admin/admin-return-to-waitlist-controls.tsx": [
    "raw: typeof data.error === \"string\" && data.error ? data.error : \"Failed to return the booking to the waitlist\"",
  ],
  "src/components/admin/bed-allocation-move-dialog.tsx": [
    "raw: body.error ?? \"Failed to preview allocation move\"",
    "raw: body.error ?? \"No allocations were moved\"",
  ],
  "src/components/admin/bed-allocation-removal-dialog.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"Removal preview failed\")",
    "generic: apiErrorMessageFromResponse(response, \"Removal failed\")",
  ],
  "src/components/admin/bed-range-assign-dialog.tsx": [
    "raw: body?.error ?? \"Failed to assign the range\"",
  ],
  "src/components/admin/booking-bed-allocation-panel.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"Failed to load bed allocation\")",
    "generic: apiErrorMessageFromResponse(response, \"Failed to confirm beds\")",
  ],
  "src/components/admin/booking-fresh-email-copies-panel.tsx": [
    "raw: data.error || \"The fresh copy could not be sent.\"",
  ],
  "src/components/admin/booking-import/booking-import-batch-detail.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"The import batch could not be loaded\")",
    "generic: apiErrorMessageFromResponse(response, \"The reversal stopped. Reverse again to carry on.\")",
  ],
  "src/components/admin/booking-import/booking-import-dialog.tsx": [
    "generic: apiErrorMessageFromResponse(response, \"The file could not be previewed\")",
    "generic: apiErrorMessageFromResponse(response, \"The import stopped. Confirm again to carry on.\")",
  ],
  "src/components/admin/booking-no-emails-controls.tsx": [
    "raw: typeof data.error === \"string\" ? data.error : \"Failed to update the No emails setting\"",
  ],
  "src/components/admin/booking-manual-payment-controls.tsx": [
    "raw: data?.error ?? \"Could not record this payment.\"",
  ],
  "src/components/admin/booking-requests/booking-approvals-panel.tsx": [
    "generic: apiRefusalFromResponse(response, LOAD_FALLBACK)",
    "raw: data.error || \"Failed to record decision\"",
  ],
  "src/components/admin/booking-requests/booking-change-request-finished-stay.tsx": [
    "raw: data.error || \"Could not work out the figures for this change\"",
  ],
  "src/components/admin/booking-requests/booking-change-requests-panel.tsx": [
    "generic: apiRefusalFromResponse(response, LOAD_FALLBACK)",
    "raw: data.error || \"Failed to review request\"",
  ],
  "src/components/admin/booking-requests/booking-request-correction-editor.tsx": [
    "raw: data.error || \"Could not correct this request\"",
  ],
  "src/components/admin/booking-requests/policy-exception-requests-panel.tsx": [
    "generic: apiRefusalFromResponse(response, LOAD_FALLBACK)",
    "raw: data.error || \"The decision could not be recorded\"",
  ],
  "src/components/admin/booking-requests/public-booking-requests-panel.tsx": [
    "generic: apiRefusalFromResponse(response, LOAD_FALLBACK)",
    "raw: data.error || \"Failed to create quote\"",
    "raw: data.error || \"Failed to send quote\"",
    "raw: data.error || \"Failed to re-send the attendee link\"",
    "raw: data.error || \"Failed to hold slots\"",
    "raw: data.error || \"Failed to release hold\"",
    "raw: data.error || \"Failed to search members\"",
    "raw: data.error || \"Failed to approve request\"",
    "raw: data.error || \"Failed to decline request\"",
  ],
  "src/components/admin/booking-work-party-controls.tsx": [
    "generic: apiErrorMessageFromBody(data, \"Could not load the work parties for this booking.\")",
    "generic: apiErrorMessageFromBody(data, \"The booking could not be added to the work party.\")",
  ],
  "src/components/admin/booking-work-party-remove-controls.tsx": [
    "generic: apiErrorMessageFromBody(data, \"The booking could not be removed from the work party.\")",
    "generic: apiErrorMessageFromBody(data, \"Could not load this booking's work party.\")",
  ],
  "src/components/admin/confirm-pending-guests-button.tsx": [
    "raw: data.error || \"Failed to confirm pending guests\"",
  ],
  "src/components/admin/resend-additional-payment-button.tsx": [
    "raw: data.error || \"Unable to send the payment request right now.\"",
  ],
  "src/components/admin/withdraw-additional-payment-button.tsx": [
    "raw: data.error || \"Unable to withdraw the payment request right now.\"",
  ],
  // One-off writes
  "src/app/(admin)/admin/settings/video-meetings/setup/video-meetings-setup.tsx": [
    "raw: data?.error ?? \"Could not store that value.\"",
    "raw: data?.error ?? \"Could not clear that value.\"",
  ],
  "src/app/(admin)/admin/system/backups/backups-client.tsx": [
    "generic: apiErrorMessageFromResponse(res, \"Could not start a backup.\")",
    "generic: apiErrorMessageFromResponse(res, \"Could not save the credential.\")",
  ],
  "src/app/(admin)/admin/system/backups/local-backup-card.tsx": [
    "generic: apiErrorMessageFromResponse(res, \"Could not start the backup.\")",
    "generic: apiErrorMessageFromResponse(res, \"The restore failed.\")",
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
  "src/components/admin/membership-cancellation-settings-panel.tsx": [
    "generic: apiErrorMessageFromBody(body, LOAD_FALLBACK)",
    "status: response.status === 403",
    "generic: apiErrorMessageFromBody(body, \"Failed to save membership cancellation settings\")",
  ],
};
