"use client"

import { useEffect, useState } from "react"

import { isCalendarDate } from "@/lib/club-time"
import type { GST_ACCOUNTING_BASIS_LABELS, GST_RETURN_FREQUENCY_LABELS } from "@/lib/gst-return-record"
import { usableXeroTaxRates, type XeroTaxRateOption } from "@/lib/xero-tax-rate-options"

/**
 * The staged edit of one GST period (ALP-757), split out of `ClubTaxCard` so
 * its one component stays within the function size budget (#4927): the form's
 * values, what they would save, and the dirty gate. Nothing here decides
 * permission or saves anything.
 */

/** A period as `GET /api/admin/club-tax` sends it (`ClubTaxAdminPeriod`). */
export type ClubTaxPeriodView = {
  gstRegistered: boolean
  taxRateBasisPoints: number
  xeroTaxType: string | null
  effectiveFrom: string
  returnFrequency: keyof typeof GST_RETURN_FREQUENCY_LABELS | null
  accountingBasis: keyof typeof GST_ACCOUNTING_BASIS_LABELS | null
  status: "past" | "current" | "scheduled"
  recorded: boolean
}

/** The schedule as `GET /api/admin/club-tax` sends it (`ClubTaxAdminState`). */
export type ClubTaxStateView = {
  periods: ClubTaxPeriodView[]
  earliestChangeDate: string
  xeroIntegration: boolean
  xeroRevenueRates: XeroTaxRateOption[] | null
}

/** What a save sends, less `replacing`. */
export type PeriodValues = Pick<
  ClubTaxPeriodView,
  "gstRegistered" | "taxRateBasisPoints" | "xeroTaxType" | "effectiveFrom" | "returnFrequency" | "accountingBasis"
>

/** Null while not editing; `replacing` is the edited period, null when adding one. */
export type ClubTaxEditing = { replacing: ClubTaxPeriodView | null } | null

export const CLUB_TAX_API_PATH = "/api/admin/club-tax"

/** The period a new one starting on `date` would follow. Calendar dates compare as strings. */
export function periodBefore(periods: readonly ClubTaxPeriodView[], date: string): ClubTaxPeriodView | null {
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

/**
 * How many bookings already made have a night on or after a future start
 * date, read outside any transaction; null while unknown, or for a past date,
 * which the server judges instead.
 */
function useKeepingCount(editing: ClubTaxEditing, state: ClubTaxStateView | null, effectiveFrom: string): number | null {
  const [keepingCount, setKeepingCount] = useState<number | null>(null)
  // A real calendar day, not just its shape (ALP-580).
  const futureStart = isCalendarDate(effectiveFrom) && state !== null && effectiveFrom >= state.earliestChangeDate
  useEffect(() => {
    if (!editing || !futureStart) {
      setKeepingCount(null)
      return
    }
    let cancelled = false
    void fetch(`${CLUB_TAX_API_PATH}?from=${encodeURIComponent(effectiveFrom)}`)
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
  return keepingCount
}

export function useClubTaxPeriodDraft(state: ClubTaxStateView | null, editing: ClubTaxEditing) {
  const [registered, setRegistered] = useState(true)
  const [rateText, setRateText] = useState("")
  const [taxType, setTaxType] = useState("")
  const [returnFrequency, setReturnFrequency] = useState("")
  const [accountingBasis, setAccountingBasis] = useState("")
  const [effectiveFrom, setEffectiveFrom] = useState("")
  const [acknowledged, setAcknowledged] = useState(false)
  const keepingCount = useKeepingCount(editing, state, effectiveFrom)

  /** The form's values set from one period, or emptied. */
  function fill(from: ClubTaxPeriodView | null) {
    setRegistered(from?.gstRegistered ?? true)
    setRateText(String(from?.taxRateBasisPoints ?? ""))
    setTaxType(from?.xeroTaxType ?? "")
    setReturnFrequency(from?.returnFrequency ?? "")
    setAccountingBasis(from?.accountingBasis ?? "")
  }

  /** Start from the edited period, or the treatment a change from tomorrow would follow. */
  function start(replacing: ClubTaxPeriodView | null) {
    fill(replacing ?? (state ? periodBefore(state.periods, state.earliestChangeDate) : null))
    setEffectiveFrom(replacing?.effectiveFrom ?? state?.earliestChangeDate ?? "")
    setAcknowledged(false)
  }

  const showCode = state?.xeroIntegration === true
  const validDate = isCalendarDate(effectiveFrom)
  const rateBasisPoints = registered ? Number(rateText) : 0
  const rateValid = !registered || (rateText.trim() !== "" && Number.isInteger(rateBasisPoints) && rateBasisPoints >= 0)
  const codeOptions = state?.xeroRevenueRates && rateValid ? usableXeroTaxRates(state.xeroRevenueRates, rateBasisPoints) : []
  const chosen: PeriodValues = {
    gstRegistered: registered,
    taxRateBasisPoints: rateBasisPoints,
    // With Xero off the server keeps or derives the code, and ignores what is sent.
    xeroTaxType: registered && showCode ? taxType || null : null,
    effectiveFrom,
    returnFrequency: registered ? ((returnFrequency || null) as PeriodValues["returnFrequency"]) : null,
    accountingBasis: registered ? ((accountingBasis || null) as PeriodValues["accountingBasis"]) : null,
  }
  const replacing = editing?.replacing ?? null
  const compareWith = replacing ?? (validDate && state ? periodBefore(state.periods, effectiveFrom) : null)
  const unchanged = compareWith !== null && sameValues(compareWith, chosen, { date: replacing !== null, code: showCode })
  /**
   * A new period whose values still repeat the period its old date followed
   * takes the values of the period its new date follows, so moving it into the
   * past changes nothing unless the admin changes it. Values typed in stay.
   */
  function changeEffectiveFrom(next: string) {
    setEffectiveFrom(next)
    const follows = state && isCalendarDate(next) ? periodBefore(state.periods, next) : null
    if (replacing === null && unchanged && follows) fill(follows)
  }
  const complete = validDate && rateValid
    && (!registered || ((!showCode || taxType !== "") && returnFrequency !== "" && accountingBasis !== ""))

  return {
    start,
    showCode,
    chosen,
    unchanged,
    readyToSave: complete && acknowledged && !unchanged,
    keepingCount,
    treatment: {
      registered,
      onRegisteredChange: setRegistered,
      rateText,
      onRateTextChange: setRateText,
      rateValid,
      rateBasisPoints,
      showXeroCode: showCode,
      taxType,
      onTaxTypeChange: setTaxType,
      codeOptions,
    },
    returnRecord: {
      returnFrequency,
      onReturnFrequencyChange: setReturnFrequency,
      accountingBasis,
      onAccountingBasisChange: setAccountingBasis,
    },
    date: { effectiveFrom, onEffectiveFromChange: changeEffectiveFrom },
    acknowledgement: { acknowledged, onAcknowledgedChange: setAcknowledged },
  }
}
