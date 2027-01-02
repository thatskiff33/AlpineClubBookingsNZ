"use client"

import { useId } from "react"

import { PolicyFeedback } from "@/components/admin/booking-policies/policy-feedback"
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access"
import { loadRefusalFromResponse, saveRefusalFromBody, useSectionEditState } from "@/hooks/use-section-edit-state"
import { readApiErrorBody } from "@/lib/api-error-message"
import { CLUB_GST_NUMBER_MAX_LENGTH, CLUB_GST_NUMBER_RULE, parseClubGstNumber } from "@/lib/club-gst-number"

/**
 * The club's GST number (#5291), printed on the tax invoices the app makes
 * while Xero is off. Read-only until Edit; finance edit saves it, unlike the
 * Full Admin cards beside it. `loaded` starts false so a failed load cannot
 * save a blank over a number the club has already set.
 */

const API_PATH = "/api/admin/club-gst-number"
const LOAD_FALLBACK = "Could not load the club's GST number."
const SAVE_FALLBACK = "Could not save the club's GST number."
const VIEW_FORBIDDEN = "You need finance access to see the club's GST number."

type Draft = { gstNumber: string; loaded: boolean }

function draftOf(payload: unknown, fallback: string): Draft {
  const gstNumber = (payload as { gstNumber?: unknown } | null)?.gstNumber
  if (gstNumber !== null && typeof gstNumber !== "string") throw new Error(fallback)
  return { gstNumber: gstNumber ?? "", loaded: true }
}

/** What a draft would save, or undefined when the rule refuses it. */
function parsedNumber(draft: Draft): string | null | undefined {
  const parsed = parseClubGstNumber(draft.gstNumber)
  return parsed.ok ? parsed.gstNumber : undefined
}

export function GstNumberCard() {
  const canEdit = useAdminAreaEditAccess("finance")
  const inputId = useId()
  const hintId = `${inputId}-hint`
  const section = useSectionEditState<Draft>({
    initial: { gstNumber: "", loaded: false },
    load: async (signal) => {
      const response = await fetch(API_PATH, { signal })
      if (!response.ok) throw await loadRefusalFromResponse(response, LOAD_FALLBACK, VIEW_FORBIDDEN)
      return draftOf(await response.json(), LOAD_FALLBACK)
    },
    save: async (draft) => {
      const response = await fetch(API_PATH, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gstNumber: draft.gstNumber }),
      })
      const payload = await readApiErrorBody(response)
      if (!response.ok) throw saveRefusalFromBody(response.status, payload, SAVE_FALLBACK)
      return draftOf(payload, SAVE_FALLBACK)
    },
    isDirty: (draft, saved) => draft.loaded && saved.loaded && parsedNumber(draft) !== parsedNumber(saved),
    isValid: (draft) => parsedNumber(draft) !== undefined,
    successMessage: (saved) => (saved.gstNumber ? "GST number saved." : "GST number cleared."),
    loadErrorFallback: LOAD_FALLBACK,
    saveErrorFallback: SAVE_FALLBACK,
  })

  const draft = section.draft
  const invalid = draft !== null && parsedNumber(draft) === undefined
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
      Every finance admin can see the club&apos;s GST number, but changing it needs finance edit access.
    </AdminViewOnlySectionBanner>
  )

  return (
    <div className="space-y-4">
      {viewOnlyBanner}
      <PolicyFeedback
        error={section.error}
        success={section.success}
        onClearError={() => section.setError("")}
        onClearSuccess={() => section.setSuccess("")}
      />
      <Card {...section.sectionRegionProps}>
        <CardHeader>
          <CardTitle headingLevel={2} {...section.titleProps}>GST number</CardTitle>
          <CardDescription>Printed on the tax invoices this app makes while Xero is off.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {section.loading || !draft?.loaded ? (
            <p>{section.loading ? "Loading the GST number." : null}</p>
          ) : !section.editing ? (
            <p>{draft.gstNumber || "Not set"}</p>
          ) : (
            <div className="max-w-sm space-y-2">
              <Label htmlFor={inputId}>Club GST number</Label>
              <Input
                id={inputId}
                value={draft.gstNumber}
                maxLength={CLUB_GST_NUMBER_MAX_LENGTH}
                disabled={section.saving}
                autoComplete="off"
                aria-invalid={invalid}
                aria-describedby={hintId}
                onChange={(event) => section.setDraft({ gstNumber: event.target.value })}
              />
              <p id={hintId} className={invalid ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                {CLUB_GST_NUMBER_RULE}
              </p>
            </div>
          )}
          {!section.editing ? (
            <ViewOnlyActionButton
              type="button"
              canEdit={canEdit}
              describeReason={false}
              variant="outline"
              disabled={!draft?.loaded}
              onClick={section.startEditing}
              {...section.editTriggerProps}
            >
              Edit
            </ViewOnlyActionButton>
          ) : (
            <div className="flex gap-2">
              <ViewOnlyActionButton
                type="button"
                canEdit={canEdit}
                describeReason={false}
                disabled={!section.dirty || !section.valid || section.saving}
                onClick={() => void section.save()}
              >
                Save
              </ViewOnlyActionButton>
              <Button type="button" variant="outline" disabled={section.saving} onClick={section.cancelEditing}>
                Cancel
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
