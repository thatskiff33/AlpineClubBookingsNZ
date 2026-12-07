"use client"

import { useEffect, useState } from "react"

import { useConfirm } from "@/components/confirm-dialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  AdminForbiddenSaveNotice,
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action"
import {
  ADMIN_FULL_ADMIN_ONLY_ACTION_REASON,
  useFullAdminEditAccess,
} from "@/hooks/use-admin-area-edit-access"
import { isCalendarDate } from "@/lib/club-time"
import { GST_ACCOUNTING_BASIS_LABELS, GST_RETURN_FREQUENCY_LABELS } from "@/lib/gst-return-record"
import { formatBasisPoints, usableXeroTaxRates, type XeroTaxRateOption } from "@/lib/xero-tax-rate-options"

import {
  ClubTaxCardHeader,
  ClubTaxCardLoading,
  ClubTaxChangeAcknowledgement,
  ClubTaxEffectiveDateField,
  ClubTaxReturnRecordFields,
  ClubTaxTreatmentFields,
} from "./club-tax-card-fields"

/**
 * The club's GST registration history on the Finance GST page (#4632, ALP-757;
 * `INV-CONFIG-007`), served by `/api/admin/club-tax`. Shown whether or not the
 * Xero module is on: the member-money journal and the app's own invoice read it
 * too.
 *
 * EVERY FINANCE VIEWER SEES IT; ONLY A FULL ADMIN CHANGES IT (the #3596
 * precedent, the `ClubFormatPanel` shape): `canEdit` comes from
 * `useFullAdminEditAccess`, one `AdminViewOnlySectionBanner` sits at the top,
 * and every edit affordance is a `ViewOnlyActionButton` with
 * `describeReason={false}`. The server is the enforcement; this only decides
 * what the screen offers.
 *
 * ANY PERIOD CAN BE ADDED, EDITED OR DELETED (the first only edited), and the
 * server's one writer decides whether it may: a change to today's treatment
 * starts tomorrow at the earliest, and a past change is refused, with the
 * count, while any booking or subscription was made in the dates it changes.
 * The staged edit (Add or Edit -> choose -> acknowledge -> Save) shows that
 * refusal as the server words it. The acknowledgement is not decoration: the
 * API refuses an unconfirmed save.
 *
 * THE DIRTY GATE compares the choice with the period being edited, or for a
 * new period the one it would follow; the writer refuses the same "unchanged"
 * save, so a caller that skips this card gets the same answer.
 */

type ClubTaxPeriodView = {
  gstRegistered: boolean
  taxRateBasisPoints: number
  xeroTaxType: string | null
  effectiveFrom: string
  returnFrequency: keyof typeof GST_RETURN_FREQUENCY_LABELS | null
  accountingBasis: keyof typeof GST_ACCOUNTING_BASIS_LABELS | null
  status: "past" | "current" | "scheduled"
  recorded: boolean
}

type ClubTaxStateView = {
  periods: ClubTaxPeriodView[]
  earliestChangeDate: string
  xeroIntegration: boolean
  xeroRevenueRates: XeroTaxRateOption[] | null
}

type PeriodValues = Pick<
  ClubTaxPeriodView,
  "gstRegistered" | "taxRateBasisPoints" | "xeroTaxType" | "effectiveFrom" | "returnFrequency" | "accountingBasis"
>

const API_PATH = "/api/admin/club-tax"

const STATUS_LABEL: Record<ClubTaxPeriodView["status"], string> = {
  past: "Ended",
  current: "In force",
  scheduled: "Scheduled",
}

function describeTreatment(period: Pick<ClubTaxPeriodView, "gstRegistered" | "taxRateBasisPoints" | "xeroTaxType">, showCode: boolean): string {
  if (!period.gstRegistered) return "Not GST-registered"
  const code = showCode ? `, Xero code ${period.xeroTaxType ?? "(none)"}` : ""
  return `GST-registered at ${formatBasisPoints(period.taxRateBasisPoints)}, prices include GST${code}`
}

function describeReturnRecord(period: PeriodValues): string {
  if (!period.gstRegistered) return "—"
  if (!period.returnFrequency || !period.accountingBasis) return "Not recorded"
  return `${GST_RETURN_FREQUENCY_LABELS[period.returnFrequency]}, ${GST_ACCOUNTING_BASIS_LABELS[period.accountingBasis].toLowerCase()}`
}

/** The period a new one starting on `date` would follow. Calendar dates compare as strings. */
function periodBefore(periods: readonly ClubTaxPeriodView[], date: string): ClubTaxPeriodView | null {
  return periods.filter((period) => period.effectiveFrom < date).at(-1) ?? null
}

/** With Xero off the form names no code (the server keeps or derives it), so the code is not compared. */
function sameValues(a: PeriodValues, b: PeriodValues, compare: { date: boolean; code: boolean }): boolean {
  return a.gstRegistered === b.gstRegistered
    && a.taxRateBasisPoints === b.taxRateBasisPoints
    && (!compare.code || a.xeroTaxType === b.xeroTaxType)
    && a.returnFrequency === b.returnFrequency
    && a.accountingBasis === b.accountingBasis
    && (!compare.date || a.effectiveFrom === b.effectiveFrom)
}

export function ClubTaxCard() {
  const [state, setState] = useState<ClubTaxStateView | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  // Null while not editing; `replacing` is the edited period's start, null when adding one.
  const [editing, setEditing] = useState<{ replacing: ClubTaxPeriodView | null } | null>(null)
  const [registered, setRegistered] = useState(true)
  const [rateText, setRateText] = useState("")
  const [taxType, setTaxType] = useState("")
  const [returnFrequency, setReturnFrequency] = useState("")
  const [accountingBasis, setAccountingBasis] = useState("")
  const [effectiveFrom, setEffectiveFrom] = useState("")
  const [acknowledged, setAcknowledged] = useState(false)
  const [keepingCount, setKeepingCount] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [forbiddenSave, setForbiddenSave] = useState(false)
  const { confirm, confirmDialog } = useConfirm()

  // Tri-state: `undefined` while the session resolves keeps the buttons disabled.
  const canEdit = useFullAdminEditAccess()

  // Hoisted and rendered first in every branch, as in `ClubFormatPanel`, so the live region exists from first paint.
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
      Every finance admin can see the club&apos;s GST history, but changing it needs Full Admin —
      it decides the GST recorded on every new booking, invoice and journal entry. Ask a Full Admin
      if it looks wrong.
    </AdminViewOnlySectionBanner>
  )

  function load() {
    setLoadFailed(false)
    void fetch(API_PATH)
      .then(async (response) => {
        if (!response.ok) throw new Error("load failed")
        const payload = (await response.json()) as { state: ClubTaxStateView }
        setState(payload.state)
      })
      .catch(() => setLoadFailed(true))
  }

  useEffect(() => {
    load()
  }, [])

  // A real calendar day, not just its shape (ALP-580).
  const validDate = isCalendarDate(effectiveFrom)
  // Only a future start leaves bookings already made on the old treatment; a past one is judged by the server.
  const futureStart = validDate && state !== null && effectiveFrom >= state.earliestChangeDate
  useEffect(() => {
    if (!editing || !futureStart) {
      setKeepingCount(null)
      return
    }
    let cancelled = false
    void fetch(`${API_PATH}?from=${encodeURIComponent(effectiveFrom)}`)
      .then(async (response) => {
        if (!response.ok) throw new Error("count failed")
        const payload = (await response.json()) as { keepingOldTreatment: number | null }
        if (!cancelled) setKeepingCount(payload.keepingOldTreatment)
      })
      .catch(() => {
        if (!cancelled) setKeepingCount(null)
      })
    return () => {
      cancelled = true
    }
  }, [editing, futureStart, effectiveFrom])

  if (loadFailed || !state) {
    return (
      <ClubTaxCardLoading
        viewOnlyBanner={viewOnlyBanner}
        confirmDialog={confirmDialog}
        loadFailed={loadFailed}
        onRetry={load}
      />
    )
  }

  const showCode = state.xeroIntegration
  const rateBasisPoints = registered ? Number(rateText) : 0
  const rateValid = !registered || (rateText.trim() !== "" && Number.isInteger(rateBasisPoints) && rateBasisPoints >= 0)
  const codeOptions = state.xeroRevenueRates && rateValid ? usableXeroTaxRates(state.xeroRevenueRates, rateBasisPoints) : []
  const chosen: PeriodValues = {
    gstRegistered: registered,
    taxRateBasisPoints: rateBasisPoints,
    // With Xero off the server keeps or derives the code, and ignores what is sent.
    xeroTaxType: registered && showCode ? taxType || null : null,
    effectiveFrom,
    returnFrequency: registered ? ((returnFrequency || null) as PeriodValues["returnFrequency"]) : null,
    accountingBasis: registered ? ((accountingBasis || null) as PeriodValues["accountingBasis"]) : null,
  }
  const compareWith = editing?.replacing ?? (validDate ? periodBefore(state.periods, effectiveFrom) : null)
  const unchanged = compareWith !== null && sameValues(compareWith, chosen, { date: editing?.replacing != null, code: showCode })
  const complete = validDate && rateValid
    && (!registered || ((!showCode || taxType !== "") && returnFrequency !== "" && accountingBasis !== ""))
  const readyToSave = complete && acknowledged && !unchanged

  function startEditing(replacing: ClubTaxPeriodView | null) {
    // Start from the edited period, or the treatment a change from tomorrow would follow.
    const from = replacing ?? (state ? periodBefore(state.periods, state.earliestChangeDate) : null)
    setRegistered(from?.gstRegistered ?? true)
    setRateText(String(from?.taxRateBasisPoints ?? ""))
    setTaxType(from?.xeroTaxType ?? "")
    setReturnFrequency(from?.returnFrequency ?? "")
    setAccountingBasis(from?.accountingBasis ?? "")
    setEffectiveFrom(replacing?.effectiveFrom ?? state?.earliestChangeDate ?? "")
    setAcknowledged(false)
    setError(null)
    setForbiddenSave(false)
    setEditing({ replacing })
  }

  function stopEditing() {
    setEditing(null)
    setAcknowledged(false)
    setError(null)
    setForbiddenSave(false)
  }

  async function send(method: "PUT" | "DELETE", body: object): Promise<boolean> {
    setSaving(true)
    setError(null)
    setForbiddenSave(false)
    try {
      const response = await fetch(API_PATH, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, confirmed: true }),
      })
      const payload = (await response.json().catch(() => null)) as { state?: ClubTaxStateView; error?: string } | null
      if (response.status === 403) {
        setForbiddenSave(true)
        return false
      }
      if (!response.ok || !payload?.state) {
        setError(payload?.error ?? "Could not save the club's GST history.")
        return false
      }
      setState(payload.state)
      return true
    } catch {
      setError("Could not save the club's GST history.")
      return false
    } finally {
      setSaving(false)
    }
  }

  async function save() {
    if (canEdit !== true || !readyToSave || !editing) return
    const replacing = editing.replacing?.effectiveFrom ?? null
    if (await send("PUT", { ...chosen, replacing })) stopEditing()
  }

  async function deletePeriod(period: ClubTaxPeriodView) {
    if (canEdit !== true) return
    const ok = await confirm({
      title: "Delete this GST period?",
      description: `The period from ${period.effectiveFrom} (${describeTreatment(period, showCode)}) is removed, and the period before it runs on in its place.`,
      confirmLabel: "Delete the period",
      cancelLabel: "Keep it",
      destructive: true,
    })
    if (ok) await send("DELETE", { effectiveFrom: period.effectiveFrom })
  }

  const forbiddenNotice = forbiddenSave ? (
    <AdminForbiddenSaveNotice>
      {`Nothing was saved. ${ADMIN_FULL_ADMIN_ONLY_ACTION_REASON} Refresh the page to see the latest permissions.`}
    </AdminForbiddenSaveNotice>
  ) : null

  return (
    <div>
      {viewOnlyBanner}
      <Card className="mb-6" id="club-tax-treatment" data-testid="club-tax-card">
        <ClubTaxCardHeader />
        <CardContent className="space-y-6">
          <div className="overflow-x-auto">
            <Table aria-label="GST periods">
              <TableHeader>
                <TableRow>
                  <TableHead>From</TableHead>
                  <TableHead>Until</TableHead>
                  <TableHead>Treatment</TableHead>
                  <TableHead>GST returns</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.periods.map((period, index) => (
                  <TableRow key={period.effectiveFrom} data-testid={`club-tax-period-${period.status}`}>
                    <TableCell>{period.effectiveFrom}</TableCell>
                    <TableCell>{state.periods[index + 1]?.effectiveFrom ?? "—"}</TableCell>
                    <TableCell>
                      {describeTreatment(period, showCode)}
                      {period.recorded ? null : (
                        <span className="block text-xs text-muted-foreground">The app&apos;s default: not recorded by the club</span>
                      )}
                    </TableCell>
                    <TableCell>{describeReturnRecord(period)}</TableCell>
                    <TableCell>{STATUS_LABEL[period.status]}</TableCell>
                    <TableCell>
                      {editing ? null : (
                        <div className="flex gap-2">
                          <ViewOnlyActionButton
                            canEdit={canEdit}
                            describeReason={false}
                            readOnlyReason={ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
                            variant="outline"
                            size="sm"
                            aria-label={`Edit the period from ${period.effectiveFrom}`}
                            onClick={() => startEditing(period)}
                            disabled={saving}
                          >
                            Edit
                          </ViewOnlyActionButton>
                          {index === 0 ? null : (
                            <ViewOnlyActionButton
                              canEdit={canEdit}
                              describeReason={false}
                              readOnlyReason={ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
                              variant="outline"
                              size="sm"
                              aria-label={`Delete the period from ${period.effectiveFrom}`}
                              onClick={() => void deletePeriod(period)}
                              disabled={saving}
                            >
                              Delete
                            </ViewOnlyActionButton>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          {showCode && state.xeroRevenueRates === null ? (
            <p className="text-sm text-muted-foreground">
              Xero&apos;s tax rates could not be read, so a change to a registered period&apos;s rate or
              code cannot be checked or saved until the Xero connection is working.
            </p>
          ) : null}

          {!editing ? (
            <>
              {error ? <p className="text-sm text-danger">{error}</p> : null}
              {forbiddenNotice}
              <ViewOnlyActionButton
                canEdit={canEdit}
                describeReason={false}
                readOnlyReason={ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
                onClick={() => startEditing(null)}
              >
                Add a period
              </ViewOnlyActionButton>
            </>
          ) : (
            <div className="space-y-4 border-t pt-4">
              <p className="text-sm font-semibold">
                {editing.replacing ? `Edit the period from ${editing.replacing.effectiveFrom}` : "Add a period"}
              </p>
              <ClubTaxTreatmentFields
                registered={registered}
                onRegisteredChange={setRegistered}
                rateText={rateText}
                onRateTextChange={setRateText}
                rateValid={rateValid}
                rateBasisPoints={rateBasisPoints}
                showXeroCode={showCode}
                taxType={taxType}
                onTaxTypeChange={setTaxType}
                codeOptions={codeOptions}
              />
              {registered ? (
                <ClubTaxReturnRecordFields
                  returnFrequency={returnFrequency}
                  onReturnFrequencyChange={setReturnFrequency}
                  accountingBasis={accountingBasis}
                  onAccountingBasisChange={setAccountingBasis}
                />
              ) : null}

              <ClubTaxEffectiveDateField
                earliestChangeDate={state.earliestChangeDate}
                effectiveFrom={effectiveFrom}
                onEffectiveFromChange={setEffectiveFrom}
              />

              <ClubTaxChangeAcknowledgement
                chosenTreatment={describeTreatment(chosen, showCode)}
                keepingCount={keepingCount}
                acknowledged={acknowledged}
                onAcknowledgedChange={setAcknowledged}
              />

              {unchanged ? (
                <p className="text-sm text-muted-foreground">
                  {editing.replacing
                    ? "Nothing has changed yet. Change something to save it."
                    : "That is already the club's GST treatment and return record on that date. Choose something different to save a period."}
                </p>
              ) : null}
              {error ? <p className="text-sm text-danger" role="alert">{error}</p> : null}
              {forbiddenNotice}

              <div className="flex gap-2">
                <ViewOnlyActionButton
                  canEdit={canEdit}
                  describeReason={false}
                  readOnlyReason={ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
                  onClick={() => void save()}
                  disabled={!readyToSave || saving}
                >
                  {saving ? "Saving…" : "Save period"}
                </ViewOnlyActionButton>
                <Button variant="outline" onClick={stopEditing} disabled={saving}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
      {confirmDialog}
    </div>
  )
}
