"use client"

import Link from "next/link"
import { useEffect, useId, useRef, useState, type RefObject } from "react"

import { PolicyFeedback } from "@/components/admin/booking-policies/policy-feedback"
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action"
import { useClubFormat } from "@/components/club-format-provider"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access"
import { loadRefusalFromBody, loadRefusalFromResponse, saveRefusalFromBody, useSectionEditState } from "@/hooks/use-section-edit-state"
import { adminHref } from "@/lib/admin-hubs"
import { xeroMappingHref } from "@/lib/admin-hubs/xero-setup"
import { ApiRefusalError, apiErrorMessageFromBody, readApiErrorBody } from "@/lib/api-error-message"
import type { ClubFormat } from "@/lib/club-format"
import { STRIPE_FEE_INPUT_GST_ADVISER_NOTE, STRIPE_FEE_TAX_TREATMENT_SUMMARY, isStripeFeeTaxTreatment, type StripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment"
import { STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE } from "@/lib/stripe-xero-posting-release"
import type {
  StripeXeroContactView,
  StripeXeroPostingPreview,
  StripeXeroPostingSettingsView,
  StripeXeroPreviewGroup,
} from "@/lib/stripe-xero-posting-settings"
import { formatCents } from "@/lib/utils"

import { financeViewForbidden } from "../../_lib/finance-refusals"

/**
 * The "Stripe fees and payouts" card on the Xero page (#4997 PR 2b;
 * `INV-INT-053`), served by `/api/admin/xero/stripe-postings`.
 *
 * Two settings, staged behind Edit: the start date, which is the switch, and
 * the Stripe supplier contact each fee names. A start date that is new or
 * changed is saved only with the preview for that date and contact on screen,
 * nothing in it refusing the save, and the confirmation ticked; the server
 * recomputes the preview and refuses one that has moved. Changing either
 * setting drops the preview and the tick. Clearing the date needs none of it.
 *
 * WHILE POSTING IS NOT RELEASED (`stripe-xero-posting-release.ts`) the start
 * date is disabled and the card says why. The contact still saves and the
 * preview still runs, from a date typed beside it.
 *
 * THE PREVIEW IS A READ, open to every finance viewer and outside Edit. Only
 * Edit and Save are gated on finance edit access, through the one banner. The
 * card shows the fee GST treatment in force and links to the GST page; it has
 * no tax control of its own.
 */

const API_PATH = "/api/admin/xero/stripe-postings"
const LOAD_FALLBACK = "Could not load the Stripe fee and payout posting settings."
const SAVE_FALLBACK = "Could not save the Stripe fee and payout posting settings."
const PREVIEW_FALLBACK = "Could not work out what would post. Try again."
const VIEW_FORBIDDEN = "You need finance access to see the Stripe fee and payout posting settings."
const SEARCH_FALLBACK = "Could not search Xero contacts."
// A bare 403 on the two reads below (#5347): both routes are Finance view.
const SEARCH_VIEW_FORBIDDEN = financeViewForbidden("Xero contacts")
const PREVIEW_VIEW_FORBIDDEN = financeViewForbidden("what would post")

type Draft = {
  loaded: boolean
  released: boolean
  /** The start date as the date input holds it; empty is off. */
  postFrom: string
  contact: StripeXeroContactView | null
  checks: StripeXeroPostingSettingsView["checks"]
  feeTaxTreatment: StripeFeeTaxTreatment
  /** The confirmation tick, for the preview on screen. */
  confirmed: boolean
}

const EMPTY: Draft = { loaded: false, released: false, postFrom: "", contact: null, checks: [], feeTaxTreatment: "STRIPE_FEES", confirmed: false }

function draftOf(settings: StripeXeroPostingSettingsView): Draft {
  return {
    loaded: true,
    released: settings.released,
    postFrom: settings.postFrom ?? "",
    contact: settings.stripeContact,
    checks: settings.checks,
    feeTaxTreatment: settings.feeTaxTreatment,
    confirmed: false,
  }
}

function settingsFrom(payload: unknown): StripeXeroPostingSettingsView | null {
  const settings = (payload as { settings?: Partial<StripeXeroPostingSettingsView> } | null)?.settings
  if (!settings || typeof settings.released !== "boolean" || !Array.isArray(settings.checks)) return null
  if (typeof settings.feeTaxTreatment !== "string" || !isStripeFeeTaxTreatment(settings.feeTaxTreatment)) return null
  return settings as StripeXeroPostingSettingsView
}

async function readSettings(signal?: AbortSignal): Promise<Draft> {
  const response = await fetch(API_PATH, { signal })
  if (!response.ok) throw await loadRefusalFromResponse(response, LOAD_FALLBACK, VIEW_FORBIDDEN)
  const settings = settingsFrom(await response.json())
  if (!settings) throw new Error(LOAD_FALLBACK)
  return draftOf(settings)
}

/** The preview is for one start date and one contact; a change to either makes it another preview. */
function previewKey(postFrom: string, contactId: string | null): string {
  return `${postFrom}|${contactId ?? ""}`
}

const CONTACT_PROBLEM: Record<Exclude<StripeXeroContactView["state"], "active">, string> = {
  inactive: "This contact is not active in Xero. Choose an active contact.",
  missing: "This contact is not in the connected Xero organisation. Choose another.",
  unreadable: "This contact could not be read from Xero just now.",
}

function ContactLine({ contact }: { contact: StripeXeroContactView | null }) {
  if (!contact) return <span className="text-muted-foreground">Not chosen</span>
  return (
    <>
      <span>{contact.name ?? "A contact chosen earlier"}</span>
      {contact.state !== "active" ? <span className="block text-danger">{CONTACT_PROBLEM[contact.state]}</span> : null}
    </>
  )
}

function statusOf(draft: Draft): string {
  if (draft.postFrom === "") return "Off (no start date)"
  if (!draft.released) return `Off: a start date of ${draft.postFrom} is stored, but nothing posts in this release`
  // "On" alone would claim more than the list below it does when something posting needs has since gone.
  if (draft.checks.some((check) => !check.met) || draft.contact?.state === "inactive" || draft.contact?.state === "missing") {
    return `On from ${draft.postFrom}, but something posting needs is missing: see below`
  }
  return `On: fees and payouts dated ${draft.postFrom} or later post to Xero`
}

/** `searchRef` is the search box: choosing a contact unmounts the button pressed, so focus goes back there. */
function ContactPicker({ disabled, searchRef, onChoose }: { disabled: boolean; searchRef: RefObject<HTMLInputElement | null>; onChoose: (contact: StripeXeroContactView) => void }) {
  const id = useId()
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<Array<{ contactId: string; name: string }> | null>(null)
  const [problem, setProblem] = useState("")

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) {
      setResults(null)
      setProblem("")
      return
    }
    let cancelled = false
    // Each search is a live Xero call counted against the officer's budget, so it waits for a pause in typing.
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/admin/xero/search-contacts?q=${encodeURIComponent(q)}`)
        const payload = (await readApiErrorBody(response)) as { contacts?: Array<{ contactId?: unknown; name?: unknown }> } | null
        if (cancelled) return
        if (!response.ok) {
          setResults(null)
          setProblem(loadRefusalFromBody(response.status, payload, SEARCH_FALLBACK, SEARCH_VIEW_FORBIDDEN).message)
          return
        }
        setProblem("")
        setResults((payload?.contacts ?? []).flatMap((contact) =>
          typeof contact.contactId === "string" && typeof contact.name === "string" ? [{ contactId: contact.contactId, name: contact.name }] : []))
      } catch {
        if (!cancelled) {
          setResults(null)
          setProblem(SEARCH_FALLBACK)
        }
      }
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [query])

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Search Xero contacts</Label>
      <Input id={id} ref={searchRef} type="search" value={query} disabled={disabled} placeholder="Type at least two letters" onChange={(event) => setQuery(event.target.value)} />
      <div role="status">
        {problem ? <p className="text-sm text-danger">{problem}</p> : null}
        {results?.length === 0 ? <p className="text-sm text-muted-foreground">No active Xero contact matches.</p> : null}
        {results && results.length > 0 ? <p className="sr-only">{`${results.length} matching ${results.length === 1 ? "contact" : "contacts"}, listed below.`}</p> : null}
      </div>
      {results && results.length > 0 ? (
        <ul className="space-y-1" aria-label="Matching Xero contacts">
          {results.map((contact) => (
            <li key={contact.contactId}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                aria-label={`Choose ${contact.name}`}
                onClick={() => {
                  onChoose({ id: contact.contactId, name: contact.name, state: "active" })
                  setQuery("")
                  searchRef.current?.focus()
                }}
              >
                {contact.name}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function groupLine(group: StripeXeroPreviewGroup, one: string, many: string, format: ClubFormat): string {
  if (group.count === 0) return `No ${many}.`
  const dated = group.earliest === group.latest ? `dated ${group.earliest}` : `dated ${group.earliest} to ${group.latest}`
  return `${group.count} ${group.count === 1 ? one : many}, ${formatCents(group.totalCents, format)} in total, ${dated}.`
}

function lockLine(lock: StripeXeroPostingPreview["lock"]): string {
  if (lock.state === "unreadable") return "Xero's lock date could not be read."
  return lock.day ? `Xero's lock date now: ${lock.day}.` : "Xero has no lock date now."
}

function PreviewResult({ preview }: { preview: StripeXeroPostingPreview }) {
  const format = useClubFormat()
  const redatedId = useId()
  const heldId = useId()
  return (
    <div className="space-y-3 rounded-md border p-3 text-sm" data-testid="stripe-postings-preview">
      <p className="font-medium">{`From ${preview.postFrom}, this would post:`}</p>
      <ul className="list-disc space-y-1 pl-5">
        <li>{groupLine(preview.fees, "fee", "fees", format)}</li>
        <li>{groupLine(preview.payouts, "payout", "payouts", format)}</li>
        <li>{groupLine(preview.payoutReturns, "payout return", "payout returns", format)}</li>
      </ul>
      {preview.truncated ? (
        <p>
          There is more waiting than one preview reads, so every count here is a minimum and the lists below may not be
          complete. {STRIPE_XERO_FULL_LISTS_NOTE}
        </p>
      ) : null}
      <p className="text-muted-foreground">{lockLine(preview.lock)}</p>
      <p className="text-muted-foreground">{`GST on the fees: ${STRIPE_FEE_TAX_TREATMENT_SUMMARY[preview.feeTaxTreatment]}`}</p>
      {preview.redatedFeeCount > 0 ? (
        <div className="space-y-1">
          <p id={redatedId} className="font-medium">{`Fees to be re-dated (${preview.redatedFeeCount}): check each for a hand-typed twin`}</p>
          <p className="text-muted-foreground">
            Each is dated on or before Xero&apos;s lock, so it posts on the first open day after it. If the fee was already
            typed into Xero by hand for the locked period, the two would count it twice.
          </p>
          <Table aria-labelledby={redatedId}>
            <TableHeader>
              <TableRow>
                <TableHead>Stripe id</TableHead>
                <TableHead>Stripe date</TableHead>
                <TableHead>Sent dated</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.redatedFees.map((fee) => (
                <TableRow key={fee.stripeId}>
                  <TableCell className="font-mono text-xs">{fee.stripeId}</TableCell>
                  <TableCell>{fee.stripeDate}</TableCell>
                  <TableCell>{fee.documentDate}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCents(fee.amountCents, format)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {preview.redatedFeeCount > preview.redatedFees.length ? <p className="text-muted-foreground">{`Showing the first ${preview.redatedFees.length}. ${STRIPE_XERO_FULL_LISTS_NOTE}`}</p> : null}
        </div>
      ) : null}
      {preview.heldTransferCount > 0 ? (
        <div className="space-y-1">
          <p id={heldId} className="font-medium">{`Payouts to be held as "period locked" (${preview.heldTransferCount})`}</p>
          <p className="text-muted-foreground">
            A payout is never re-dated. Each of these waits in Xero Operations until the period is unlocked in Xero, or you
            record it by hand and resolve it there.
          </p>
          <Table aria-labelledby={heldId}>
            <TableHeader>
              <TableRow>
                <TableHead>Stripe id</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Stripe date</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.heldTransfers.map((transfer) => (
                <TableRow key={transfer.stripeId}>
                  <TableCell className="font-mono text-xs">{transfer.stripeId}</TableCell>
                  <TableCell>{transfer.kind}</TableCell>
                  <TableCell>{transfer.stripeDate}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCents(transfer.amountCents, format)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {preview.heldTransferCount > preview.heldTransfers.length ? <p className="text-muted-foreground">{`Showing the first ${preview.heldTransfers.length}. ${STRIPE_XERO_FULL_LISTS_NOTE}`}</p> : null}
        </div>
      ) : null}
      {preview.blockers.length > 0 ? (
        <div className="space-y-1">
          <p className="font-medium">A start date cannot be saved until these are put right:</p>
          <ul className="list-disc space-y-1 pl-5 text-danger">
            {preview.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/** Where every re-dated fee and held payout is listed once posted, when the preview shows only some. */
const STRIPE_XERO_FULL_LISTS_NOTE =
  "Once they post, every re-dated fee and every held payout is listed in the Stripe clearing report's Xero sections, and each held payout waits under Xero Operations."

/**
 * What saving does to postings already queued but not yet sent, or null when it does nothing to them. Clearing the
 * start date cancels every one; moving it later cancels the fees and payouts dated before the new date (a returned
 * payout's return still posts). Either way the cancelled ones are never sent again (`stripeXeroCancelReason`).
 */
function queuedCancelNote(savedPostFrom: string, draftPostFrom: string): string | null {
  if (savedPostFrom === "") return null
  if (draftPostFrom === "") {
    return "Saving switches posting off. Anything queued but not yet sent to Xero is cancelled and is not sent if posting is switched on again, so enter it in Xero by hand."
  }
  if (draftPostFrom > savedPostFrom) {
    return "Saving moves the start date later. Any fee or payout dated before the new date that is queued but not yet sent to Xero is cancelled and is not sent later, so enter it in Xero by hand."
  }
  return null
}

function PostingNeeds({ checks }: { checks: Draft["checks"] }) {
  const headingId = useId()
  return (
    <div className="space-y-2">
      <p className="font-medium" id={headingId}>What posting needs</p>
      <ul className="space-y-1" aria-labelledby={headingId}>
        {checks.map((check) => (
          <li key={check.name} className="flex gap-2">
            <span aria-hidden="true" className={check.met ? "text-success" : "text-danger"}>{check.met ? "✓" : "✗"}</span>
            <span>
              <span className="sr-only">{check.met ? "Done: " : "Missing: "}</span>
              {check.name}
            </span>
          </li>
        ))}
      </ul>
      <p>
        <Link href={xeroMappingHref()} className="font-medium underline">Open Xero Setup</Link>
        {" "}to map the accounts. The tax categories are mapped on this page.
      </p>
    </div>
  )
}

export function StripePostingsCard() {
  // Tri-state: `undefined` while the session resolves keeps Edit and Save disabled and the banner empty.
  const canEdit = useAdminAreaEditAccess("finance")
  const fieldId = useId()
  const [preview, setPreview] = useState<{ key: string; data: StripeXeroPostingPreview } | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState("")
  /** The date the preview runs from wherever the start date itself cannot be typed. */
  const [previewFrom, setPreviewFrom] = useState("")
  // "Clear the start date" and "Remove the contact" unmount themselves when pressed: focus moves to the field each
  // one emptied, or to the contact search while the start date is locked, never to nowhere.
  const startRef = useRef<HTMLInputElement>(null)
  const contactSearchRef = useRef<HTMLInputElement>(null)

  const section = useSectionEditState<Draft>({
    initial: EMPTY,
    load: readSettings,
    save: async (draft, saved) => {
      const startChanged = draft.postFrom !== "" && draft.postFrom !== saved?.postFrom
      const response = await fetch(API_PATH, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          postFrom: draft.postFrom === "" ? null : draft.postFrom,
          stripeContactId: draft.contact?.id ?? null,
          // What this card read: the server refuses a save over settings someone else has changed since.
          loaded: { postFrom: saved?.postFrom || null, stripeContactId: saved?.contact?.id ?? null },
          ...(startChanged ? { confirmed: draft.confirmed, previewDigest: preview?.data.digest ?? null } : {}),
        }),
      })
      const payload = (await readApiErrorBody(response)) as { postFrom?: unknown; stripeContactId?: unknown } | null
      if (!response.ok) {
        // A refused start date is refused against a preview that no longer holds: the next save needs a fresh one.
        setPreview(null)
        // A 503 here is the route's own "try again" (a Xero read failed, or another save was in flight), in words
        // written for the officer. Any other 5xx stays the card's fallback.
        const message = apiErrorMessageFromBody(payload, "")
        if (response.status === 503 && message !== "") throw new ApiRefusalError(message)
        throw saveRefusalFromBody(response.status, payload, SAVE_FALLBACK)
      }
      if (!payload || (payload.postFrom !== null && typeof payload.postFrom !== "string")) throw new Error(SAVE_FALLBACK)
      setPreview(null)
      // The checklist and the contact's standing are the server's to say, so the card re-reads them. If that read
      // fails the save still stands, and the card shows what the write itself answered.
      try {
        return await readSettings()
      } catch {
        return { ...draft, postFrom: payload.postFrom ?? "", contact: payload.stripeContactId === null ? null : draft.contact, confirmed: false }
      }
    },
    isDirty: (draft, saved) => draft.loaded && saved.loaded && (draft.postFrom !== saved.postFrom || (draft.contact?.id ?? null) !== (saved.contact?.id ?? null)),
    successMessage: "Stripe fee and payout posting settings saved.",
    loadErrorFallback: LOAD_FALLBACK,
    saveErrorFallback: SAVE_FALLBACK,
  })

  const draft = section.draft
  const loaded = draft?.loaded === true
  const contactId = draft?.contact?.id ?? null
  // In the editor of a released card the preview is for the start date being saved; anywhere else the start date
  // cannot be typed, so the preview takes a date of its own.
  const previewsStartDate = section.editing && draft?.released === true
  const previewDate = previewsStartDate ? draft.postFrom : previewFrom
  const shown = preview && preview.key === previewKey(previewDate, contactId) ? preview.data : null
  const startChanged = loaded && draft.postFrom !== "" && draft.postFrom !== section.saved?.postFrom
  const startReady = !startChanged || (shown !== null && shown.blockers.length === 0 && draft.confirmed)
  const cancelsQueued = loaded && section.editing ? queuedCancelNote(section.saved?.postFrom ?? "", draft.postFrom) : null

  async function showPreview() {
    if (previewDate === "") return
    const key = previewKey(previewDate, contactId)
    setPreviewBusy(true)
    setPreviewError("")
    setPreview(null)
    // A new preview is a new thing to read: the tick never carries over from the last one.
    section.setDraft({ confirmed: false })
    try {
      const query = new URLSearchParams({ postFrom: previewDate, ...(contactId ? { stripeContactId: contactId } : {}) })
      const response = await fetch(`${API_PATH}?${query.toString()}`)
      const payload = (await readApiErrorBody(response)) as { preview?: StripeXeroPostingPreview } | null
      if (!response.ok) {
        setPreviewError(loadRefusalFromBody(response.status, payload, PREVIEW_FALLBACK, PREVIEW_VIEW_FORBIDDEN).message)
        return
      }
      if (!payload?.preview || typeof payload.preview.digest !== "string") {
        setPreviewError(PREVIEW_FALLBACK)
        return
      }
      setPreview({ key, data: payload.preview })
    } catch {
      setPreviewError(PREVIEW_FALLBACK)
    } finally {
      setPreviewBusy(false)
    }
  }

  function cancel() {
    setPreview(null)
    setPreviewError("")
    section.cancelEditing()
  }

  return (
    <div className="mb-6">
      <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
        Your admin role can see these settings and run the preview, but cannot change them. Finance edit access is
        required.
      </AdminViewOnlySectionBanner>
      <PolicyFeedback
        error={section.error}
        success={section.success}
        onClearError={() => section.setError("")}
        onClearSuccess={() => section.setSuccess("")}
      />
      <Card data-testid="stripe-postings-card" {...section.sectionRegionProps}>
        <CardHeader>
          <CardTitle headingLevel={2} {...section.titleProps}>Stripe fees and payouts</CardTitle>
          <CardDescription>
            Posts each Stripe fee and each payout to Xero, so the Stripe account in Xero follows Stripe&apos;s own balance.
            The start date is the switch: fees and payouts dated on or after it post, and nothing posts while it is empty.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {section.loading ? (
            <p role="status">Loading the Stripe fee and payout posting settings.</p>
          ) : !loaded ? (
            <Button type="button" variant="outline" onClick={() => void section.reload()}>Try loading again</Button>
          ) : (
            <>
              {!draft.released ? (
                <p id={`${fieldId}-locked`} className="rounded-md border border-warning/20 bg-warning-muted p-3 text-warning">
                  {STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE} You can choose the contact and run the preview now.
                </p>
              ) : null}

              {!section.editing ? (
                <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[12rem_1fr]">
                  <dt className="text-muted-foreground">Status</dt>
                  <dd>{statusOf(draft)}</dd>
                  <dt className="text-muted-foreground">Start date</dt>
                  <dd>{draft.postFrom === "" ? "None" : draft.postFrom}</dd>
                  <dt className="text-muted-foreground">Stripe supplier contact</dt>
                  <dd><ContactLine contact={draft.contact} /></dd>
                </dl>
              ) : (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor={`${fieldId}-start`}>Start date</Label>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        id={`${fieldId}-start`}
                        ref={startRef}
                        type="date"
                        className="w-auto"
                        value={draft.postFrom}
                        disabled={!draft.released || section.saving}
                        aria-describedby={draft.released ? `${fieldId}-start-hint` : `${fieldId}-locked`}
                        onChange={(event) => section.setDraft({ postFrom: event.target.value, confirmed: false })}
                      />
                      {draft.postFrom !== "" ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={section.saving}
                          onClick={() => {
                            section.setDraft({ postFrom: "", confirmed: false })
                            const next = draft.released ? startRef : contactSearchRef
                            next.current?.focus()
                          }}
                        >
                          Clear the start date
                        </Button>
                      ) : null}
                    </div>
                    {draft.released ? (
                      <p id={`${fieldId}-start-hint`} className="text-muted-foreground">
                        Fees and payouts Stripe dated on or after this day post. Clear it to switch posting off.
                      </p>
                    ) : null}
                  </div>
                  <div className="space-y-2">
                    <p className="font-medium">Stripe supplier contact</p>
                    <p><ContactLine contact={draft.contact} /></p>
                    <ContactPicker disabled={section.saving} searchRef={contactSearchRef} onChoose={(contact) => section.setDraft({ contact, confirmed: false })} />
                    {draft.contact ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={section.saving}
                        onClick={() => {
                          section.setDraft({ contact: null, confirmed: false })
                          contactSearchRef.current?.focus()
                        }}
                      >
                        Remove the contact
                      </Button>
                    ) : null}
                  </div>
                </div>
              )}

              <PostingNeeds checks={draft.checks} />

              <div className="space-y-1">
                <p className="font-medium">GST on Stripe fees</p>
                <p>
                  {STRIPE_FEE_TAX_TREATMENT_SUMMARY[draft.feeTaxTreatment]}{" "}
                  {draft.feeTaxTreatment === "STRIPE_FEES" ? `${STRIPE_FEE_INPUT_GST_ADVISER_NOTE} ` : null}
                  <Link href={adminHref("gst")} className="font-medium underline">Change it on the GST page</Link>
                </p>
              </div>

              <div className="space-y-2">
                <p className="font-medium">Preview: what would post</p>
                <div className="flex flex-wrap items-end gap-2">
                  {!previewsStartDate ? (
                    <div className="space-y-1">
                      <Label htmlFor={`${fieldId}-preview-from`}>Preview from</Label>
                      <Input id={`${fieldId}-preview-from`} type="date" className="w-auto" value={previewFrom} onChange={(event) => setPreviewFrom(event.target.value)} />
                    </div>
                  ) : null}
                  <Button type="button" variant="outline" aria-busy={previewBusy} disabled={previewDate === "" || previewBusy || section.saving} onClick={() => void showPreview()}>
                    {previewBusy ? "Working it out…" : "Show what would post"}
                  </Button>
                </div>
                {previewsStartDate && draft.postFrom === "" ? (
                  <p className="text-muted-foreground">Choose a start date to preview it.</p>
                ) : null}
                {/* The announcement is one line; the preview itself is ordinary content, not read out whole each time. */}
                <div role="status">
                  {previewError ? <p className="text-danger">{previewError}</p> : null}
                  {previewBusy ? <p className="sr-only">Working out what would post.</p> : null}
                  {shown ? <p className="sr-only">{`The preview from ${shown.postFrom} is ready, below.`}</p> : null}
                </div>
                {shown ? <PreviewResult preview={shown} /> : null}
                {section.editing && startChanged && !shown ? (
                  <p className="text-muted-foreground">A new start date is saved only against its preview. Show what would post, then confirm it.</p>
                ) : null}
                {section.editing && startChanged && shown && shown.blockers.length === 0 ? (
                  <div className="flex gap-2 pt-1">
                    <Checkbox
                      id={`${fieldId}-confirm`}
                      className="mt-0.5"
                      checked={draft.confirmed}
                      disabled={section.saving}
                      onCheckedChange={(checked) => section.setDraft({ confirmed: checked === true })}
                    />
                    <Label htmlFor={`${fieldId}-confirm`}>
                      I have read the preview. Until #4621 is built, record each Stripe payment the app did not create
                      (Payment Links, Checkout pages, dashboard charges) in Xero at its gross amount: the app posts its fee.
                    </Label>
                  </div>
                ) : null}
              </div>
            </>
          )}

          {!section.editing ? (
            <ViewOnlyActionButton
              type="button"
              canEdit={canEdit}
              describeReason={false}
              variant="outline"
              disabled={!loaded}
              onClick={section.startEditing}
              {...section.editTriggerProps}
            >
              Edit
            </ViewOnlyActionButton>
          ) : (
            <div className="space-y-2">
              {cancelsQueued ? <p id={`${fieldId}-cancels`} className="text-warning">{cancelsQueued}</p> : null}
              <div className="flex gap-2">
                <ViewOnlyActionButton
                  type="button"
                  canEdit={canEdit}
                  describeReason={false}
                  aria-describedby={cancelsQueued ? `${fieldId}-cancels` : undefined}
                  disabled={!section.dirty || !startReady || section.saving}
                  onClick={() => void section.save()}
                >
                  Save
                </ViewOnlyActionButton>
                <Button type="button" variant="outline" disabled={section.saving} onClick={cancel}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
