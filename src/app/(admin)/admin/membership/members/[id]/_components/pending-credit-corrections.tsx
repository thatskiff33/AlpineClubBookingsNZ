"use client"

import Link from "next/link"
import { ViewOnlyActionButton } from "@/components/admin/view-only-action"
import { useClubFormat } from "@/components/club-format-provider"
import { adminHref } from "@/lib/admin-hubs"
import { formatCents, formatSignedCents } from "@/lib/utils"
import type { PendingCreditDeductionCorrectionItem } from "../_types"

/**
 * #5241: approved deductions whose Xero correction is still running. The cents are
 * held off the balance; Cancel restores them only while Xero holds nothing of the correction.
 * #5551: once some of its credit notes are corrected, Cancel restores the other notes' part only.
 */
export function PendingCreditCorrections({
  corrections,
  cancellingCorrectionId,
  canEdit,
  onCancel,
}: {
  corrections: PendingCreditDeductionCorrectionItem[]
  cancellingCorrectionId: string | null
  canEdit: boolean | undefined
  onCancel: (correctionId: string) => void
}) {
  const format = useClubFormat()
  if (corrections.length === 0) return null
  return (
    <div className="mb-4 rounded-md border border-warning-6 bg-warning-3 p-4">
      <p className="text-sm font-medium text-warning-11">Waiting for Xero correction</p>
      <p className="mb-3 text-xs text-warning-11">
        These approved deductions are reserved and cannot be spent. Cancel restores only credit that Xero has not already corrected.
      </p>
      <ul className="space-y-3">
        {corrections.map((correction) => {
          const partCorrected = correction.correctedCents > 0
          const notelessCents = -correction.amountCents - correction.correctedCents - correction.unfinishedCents
          return (
            <li key={correction.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="min-w-0 flex-1 basis-60">
                <p>{formatSignedCents(correction.amountCents, format)}: {correction.description}</p>
                {partCorrected && (
                  <p className="text-xs text-warning-11">
                    {formatCents(correction.correctedCents, format)} corrected in Xero
                    {correction.unfinishedCents > 0 && `, ${formatCents(correction.unfinishedCents, format)} not corrected yet`}.
                    {notelessCents > 0 && ` ${formatCents(notelessCents, format)} needs no correction and stays deducted.`}
                    {correction.unfinishedCents > 0
                      ? ` If a retry cannot finish it, cancel the unfinished part to give back ${formatCents(correction.unfinishedCents, format)}.`
                      : " Retry it to finish."}
                  </p>
                )}
              </div>
              {(!partCorrected || correction.unfinishedCents > 0) && (
                <ViewOnlyActionButton
                  canEdit={canEdit}
                  size="sm"
                  variant="outline"
                  disabled={cancellingCorrectionId !== null}
                  onClick={() => onCancel(correction.id)}
                >
                  {cancellingCorrectionId === correction.id ? "Checking Xero..." : partCorrected ? "Cancel the unfinished part" : "Cancel correction"}
                </ViewOnlyActionButton>
              )}
            </li>
          )
        })}
      </ul>
      <Link href={`${adminHref("xero")}?section=operations`} className="mt-3 inline-block text-sm underline">
        Retry in Xero operations
      </Link>
    </div>
  )
}
