"use client"

/**
 * The refunds an officer compares with the bank, and the one question about
 * them (ALP-1230, `INV-PAY-195`): on a refund on hold, and on a refund task that
 * carries the check. The words are `refunds-on-record-words.ts`.
 */
import { useClubTime } from "@/components/club-time-provider"
import type { ClubFormat } from "@/lib/club-format"
import { beforeSecondRefundQuestion, LEAVE_IT_ON_HOLD, NO_REFUNDS_ON_RECORD, refundOnRecordPhrase, REFUNDS_ON_RECORD_TITLE, SECOND_REFUND_QUESTION, type RefundOnRecord } from "@/lib/refunds-on-record-words"
import { formatCents } from "@/lib/utils"

export function RefundsOnRecord({ refunds, format }: { refunds: readonly RefundOnRecord[]; format: ClubFormat }) {
  const clubTime = useClubTime()
  const phrase = (refund: RefundOnRecord) =>
    refundOnRecordPhrase(refund, { amount: (cents) => formatCents(cents, format), day: (iso) => clubTime.instantDate(new Date(iso)) })
  return (
    <div className="space-y-2 text-sm">
      {refunds.length === 0 ? <p>{NO_REFUNDS_ON_RECORD}</p> : (
        <>
          <p>{REFUNDS_ON_RECORD_TITLE}:</p>
          <ul className="list-disc space-y-1 pl-5">
            {refunds.map((refund, index) => <li key={index}>{phrase(refund)}</li>)}
          </ul>
        </>
      )}
      {beforeSecondRefundQuestion(refunds).map((line) => <p key={line}>{line}</p>)}
      <p className="font-medium">{SECOND_REFUND_QUESTION}</p>
      <p>{LEAVE_IT_ON_HOLD}</p>
    </div>
  )
}
