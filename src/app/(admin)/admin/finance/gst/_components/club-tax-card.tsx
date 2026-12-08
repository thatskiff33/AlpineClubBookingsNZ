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
import { GST_ACCOUNTING_BASIS_LABELS, GST_RETURN_FREQUENCY_LABELS } from "@/lib/gst-return-record"
import { formatBasisPoints } from "@/lib/xero-tax-rate-options"

import {
  ClubTaxCardHeader,
  ClubTaxCardLoading,
  ClubTaxChangeAcknowledgement,
  ClubTaxEffectiveDateField,
  ClubTaxReturnRecordFields,
  ClubTaxTreatmentFields,
} from "./club-tax-card-fields"
import {
  CLUB_TAX_API_PATH as API_PATH,
  useClubTaxPeriodDraft,
  type ClubTaxEditing,
  type ClubTaxPeriodView,
  type ClubTaxStateView,
  type PeriodValues,
} from "./club-tax-period-draft"

/**
 * The club's GST registration history on the Finance GST page (#4632, ALP-757;
 * `INV-CONFIG-007`), served by `/api/admin/club-tax`. Shown whether or not the
 * Xero module is on: the member-money journal and the app's own invoice read it
 * too.
 *
 * EVERY FINANCE VIEWER SEES IT; ONLY A FULL ADMIN CHANGES IT (the #3596
 * precedent, the `ClubFormatPanel` shape): `canEdit` comes from
 * `useFullAdminEditAccess`, one `AdminViewOnlySectionBanner` sits at the top,
 * and every edit affordance is a `ViewOnlyActionButton`. The GST page renders
 * that banner once and vouches for this card, which then hides its own. The
 * server is the enforcement; this only decides
 * what the screen offers.
 *
 * ANY PERIOD CAN BE ADDED, EDITED OR DELETED (the first only edited), and the
 * server's one writer decides whether it may: a change to today's treatment
 * starts tomorrow at the earliest, and a past change is refused, with the
 * count, while anything was charged in the dates it changes.
 * The staged edit (Add or Edit -> choose -> acknowledge -> Save) shows that
 * refusal as the server words it. The acknowledgement is not decoration: the
 * API refuses an unconfirmed save.
 *
 * THE DIRTY GATE compares the choice with the period being edited, or for a
 * new period the one it would follow; the writer refuses the same "unchanged"
 * save, so a caller that skips this card gets the same answer.
 */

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

export function ClubTaxCard({
  renderViewOnlyBanner = true,
  ancestorRendersViewOnlyBanner = false,
}: { renderViewOnlyBanner?: boolean; ancestorRendersViewOnlyBanner?: boolean } = {}) {
  const [state, setState] = useState<ClubTaxStateView | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [editing, setEditing] = useState<ClubTaxEditing>(null)
  const draft = useClubTaxPeriodDraft(state, editing)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [forbiddenSave, setForbiddenSave] = useState(false)
  const { confirm, confirmDialog } = useConfirm()

  // Tri-state: `undefined` while the session resolves keeps the buttons disabled.
  const canEdit = useFullAdminEditAccess()

  // Hoisted and rendered first in every branch, as in `ClubFormatPanel`, so the live region exists from first paint.
  // The GST page passes false and shows one banner for this card and the Stripe fee choice together.
  const viewOnlyBanner = renderViewOnlyBanner ? (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
      Every finance admin can see the club&apos;s GST history, but changing it needs Full Admin —
      it decides the GST recorded on every new booking, invoice and journal entry. Ask a Full Admin
      if it looks wrong.
    </AdminViewOnlySectionBanner>
  ) : null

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

  const showCode = draft.showCode

  function startEditing(replacing: ClubTaxPeriodView | null) {
    draft.start(replacing)
    setError(null)
    setForbiddenSave(false)
    setEditing({ replacing })
  }

  function stopEditing() {
    setEditing(null)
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
    if (canEdit !== true || !draft.readyToSave || !editing) return
    const replacing = editing.replacing?.effectiveFrom ?? null
    if (await send("PUT", { ...draft.chosen, replacing })) stopEditing()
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
                            describeReason={!ancestorRendersViewOnlyBanner}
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
                              describeReason={!ancestorRendersViewOnlyBanner}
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

          {/* One feedback region, mounted in every state (docs/ARCHITECTURE.md admin layer), so a
              refusal such as a 409 with counts is announced whether or not the editor is open. */}
          <p
            role="alert"
            aria-atomic="true"
            className={error ? "text-sm text-danger" : "sr-only"}
            data-testid="club-tax-error"
          >
            {error ?? ""}
          </p>

          {!editing ? (
            <>
              {forbiddenNotice}
              <ViewOnlyActionButton
                canEdit={canEdit}
                describeReason={!ancestorRendersViewOnlyBanner}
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
              <ClubTaxTreatmentFields {...draft.treatment} />
              {draft.treatment.registered ? <ClubTaxReturnRecordFields {...draft.returnRecord} /> : null}
              <ClubTaxEffectiveDateField earliestChangeDate={state.earliestChangeDate} {...draft.date} />
              <ClubTaxChangeAcknowledgement
                chosenTreatment={describeTreatment(draft.chosen, showCode)}
                keepingCount={draft.keepingCount}
                {...draft.acknowledgement}
              />

              {draft.unchanged ? (
                <p className="text-sm text-muted-foreground">
                  {editing.replacing
                    ? "Nothing has changed yet. Change something to save it."
                    : "That is already the club's GST treatment and return record on that date. Choose something different to save a period."}
                </p>
              ) : null}
              {forbiddenNotice}

              <div className="flex gap-2">
                <ViewOnlyActionButton
                  canEdit={canEdit}
                  describeReason={!ancestorRendersViewOnlyBanner}
                  readOnlyReason={ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
                  onClick={() => void save()}
                  disabled={!draft.readyToSave || saving}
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
