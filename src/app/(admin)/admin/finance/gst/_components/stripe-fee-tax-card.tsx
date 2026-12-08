"use client"

import { useId } from "react"

import { PolicyFeedback } from "@/components/admin/booking-policies/policy-feedback"
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Radio } from "@/components/ui/radio"
import { ADMIN_FULL_ADMIN_ONLY_ACTION_REASON, useFullAdminEditAccess } from "@/hooks/use-admin-area-edit-access"
import { loadRefusalFromResponse, saveRefusalFromBody, useSectionEditState } from "@/hooks/use-section-edit-state"
import { ApiRefusalError, apiErrorMessageFromBody, readApiErrorBody } from "@/lib/api-error-message"
import {
  DEFAULT_STRIPE_FEE_TAX_TREATMENT,
  isStripeFeeTaxTreatment,
  STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE,
  type StripeFeeTaxTreatment,
} from "@/lib/stripe-fee-tax-treatment"

/**
 * Where the GST Stripe charges on its fee is recorded (#4520). Read-only until
 * Edit. Saving asks the officer to confirm they checked with the club's
 * adviser, and the server refuses a save that is not confirmed or that changes
 * nothing. When fee recording is already on, saving input GST also asks the
 * officer to confirm the previous version of the application has finished.
 * `loaded` starts false so a failed load cannot save the default over
 * a choice the club has already made. The card keeps its own view-only banner.
 */

const API_PATH = "/api/admin/stripe-fee-tax"
const LOAD_FALLBACK = "Could not load the Stripe fee GST choice."
const SAVE_FALLBACK = "Could not save the Stripe fee GST choice."
const VIEW_FORBIDDEN = "You need finance access to see where the GST on Stripe's fee is recorded."

type Draft = {
  treatment: StripeFeeTaxTreatment
  acknowledged: boolean
  /** Required only when recording is already on and the draft is input GST. */
  previousColourDrained: boolean
  loaded: boolean
  /** Whether the separate job that records Stripe fees in the journal is on. */
  recordingEnabled: boolean
  /** Set when a save warns that today's period is not GST-registered. */
  warning?: string
}

const CHOICES: readonly { value: StripeFeeTaxTreatment; title: string; detail: string }[] = [
  {
    value: "STRIPE_FEES",
    title: "Keep the tax in Stripe fees",
    detail: "The GST Stripe adds to its fee stays part of the Stripe fees expense.",
  },
  {
    value: "INPUT_GST",
    title: "Post the tax as input GST",
    detail: "That GST is recorded on its own. The fee itself stays on the Stripe fees expense. A club not registered for GST cannot record input GST here.",
  },
]

const CURRENT: Record<StripeFeeTaxTreatment, string> = {
  STRIPE_FEES: "Stripe's GST on its fee stays inside the Stripe fees expense.",
  INPUT_GST: "Stripe's GST on its fee is recorded as input GST, separate from the fee.",
}

export function StripeFeeTaxCard() {
  const canEdit = useFullAdminEditAccess()
  const choiceName = useId()
  const section = useSectionEditState<Draft>({
    initial: { treatment: DEFAULT_STRIPE_FEE_TAX_TREATMENT, acknowledged: false, previousColourDrained: false, loaded: false, recordingEnabled: false },
    load: async (signal) => {
      const response = await fetch(API_PATH, { signal })
      if (!response.ok) throw await loadRefusalFromResponse(response, LOAD_FALLBACK, VIEW_FORBIDDEN)
      const payload = (await response.json()) as { treatment?: unknown; recordingEnabled?: unknown }
      if (typeof payload.treatment !== "string" || !isStripeFeeTaxTreatment(payload.treatment)) throw new Error(LOAD_FALLBACK)
      if (typeof payload.recordingEnabled !== "boolean") throw new Error(LOAD_FALLBACK)
      return { treatment: payload.treatment, acknowledged: false, previousColourDrained: false, loaded: true, recordingEnabled: payload.recordingEnabled }
    },
    save: async (draft) => {
      const needsDrain = draft.recordingEnabled && draft.treatment === "INPUT_GST"
      const response = await fetch(API_PATH, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          treatment: draft.treatment,
          confirmed: true,
          ...(needsDrain ? { previousColourDrained: true } : {}),
        }),
      })
      const payload = (await readApiErrorBody(response)) as { treatment?: unknown; warning?: unknown } | null
      if (!response.ok) {
        // This route's unreadable-history answer is 503 with an officer
        // sentence. Every other 5xx stays the card's own fallback, so a proxy
        // or a database fault does not put its text on the page.
        const message = apiErrorMessageFromBody(payload, "")
        if (response.status === 503 && message === STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE) {
          throw new ApiRefusalError(message)
        }
        throw saveRefusalFromBody(response.status, payload, SAVE_FALLBACK)
      }
      if (!payload || typeof payload.treatment !== "string" || !isStripeFeeTaxTreatment(payload.treatment)) throw new Error(SAVE_FALLBACK)
      const warning = typeof payload.warning === "string" ? payload.warning : undefined
      return {
        treatment: payload.treatment,
        acknowledged: false,
        previousColourDrained: false,
        loaded: true,
        recordingEnabled: draft.recordingEnabled,
        warning,
      }
    },
    isDirty: (draft, saved) => draft.loaded && saved.loaded && draft.treatment !== saved.treatment,
    isValid: (draft) => draft.acknowledged && (!draft.recordingEnabled || draft.treatment !== "INPUT_GST" || draft.previousColourDrained),
    successMessage: (saved) => saved.warning ? `Stripe fee GST choice saved. ${saved.warning}` : "Stripe fee GST choice saved.",
    loadErrorFallback: LOAD_FALLBACK,
    saveErrorFallback: SAVE_FALLBACK,
  })

  const draft = section.draft
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
      Every finance admin can see where the GST on Stripe&apos;s fee is recorded, but changing it needs Full Admin.
      Ask a Full Admin if it looks wrong.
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
          <CardTitle headingLevel={2} {...section.titleProps}>GST on Stripe fees</CardTitle>
          <CardDescription>
            Where the GST Stripe charges on its fee is recorded. Check the choice with the club&apos;s adviser. Fees
            already in the journal stay as they were posted.
            {draft?.loaded
              ? draft.recordingEnabled
                ? " Recording those fees is turned on."
                : " Recording those fees is still turned off."
              : null}{" "}
            The Xero account, when you post the tax separately, is &quot;GST on Stripe fees&quot; on the Xero account
            mappings screen.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {section.loading || !draft?.loaded ? (
            <p>{section.loading ? "Loading the Stripe fee GST choice." : null}</p>
          ) : !section.editing ? (
            <p>{CURRENT[draft.treatment]}</p>
          ) : (
            <fieldset className="space-y-3">
              <legend className="sr-only">Where the GST on Stripe&apos;s fee is recorded</legend>
              {CHOICES.map((choice) => {
                const id = `${choiceName}-${choice.value}`
                const detailId = `${id}-detail`
                return (
                  <div key={choice.value} className="flex gap-2">
                    <Radio
                      id={id}
                      name={choiceName}
                      className="mt-0.5"
                      checked={draft.treatment === choice.value}
                      disabled={section.saving}
                      aria-describedby={detailId}
                      onChange={() => section.setDraft({ treatment: choice.value, acknowledged: false, previousColourDrained: false })}
                    />
                    <div>
                      <Label htmlFor={id}>{choice.title}</Label>
                      <p id={detailId} className="text-sm text-muted-foreground">{choice.detail}</p>
                    </div>
                  </div>
                )
              })}
              <div className="flex gap-2 pt-1">
                <Checkbox
                  id={`${choiceName}-ack`}
                  className="mt-0.5"
                  checked={draft.acknowledged}
                  disabled={section.saving}
                  onCheckedChange={(checked) => section.setDraft({ acknowledged: checked })}
                />
                <Label htmlFor={`${choiceName}-ack`}>I have checked this choice with the club&apos;s adviser.</Label>
              </div>
              {draft.recordingEnabled && draft.treatment === "INPUT_GST" ? (
                <div className="flex gap-2">
                  <Checkbox
                    id={`${choiceName}-drain`}
                    className="mt-0.5"
                    checked={draft.previousColourDrained}
                    disabled={section.saving}
                    onCheckedChange={(checked) => section.setDraft({ previousColourDrained: checked === true })}
                  />
                  <Label htmlFor={`${choiceName}-drain`}>
                    The previous version of this application has finished. It cannot read a journal line that records this tax on its own.
                  </Label>
                </div>
              ) : null}
            </fieldset>
          )}
          {!section.editing ? (
            <ViewOnlyActionButton
              type="button"
              canEdit={canEdit}
              describeReason={false}
              readOnlyReason={ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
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
                readOnlyReason={ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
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
