"use client";

import { useId } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { FocusedActionError } from "@/components/focused-action-error";
import { willSendWords } from "@/components/admin/dashboard-refund-answer-copy";
import { useAnswerWords } from "@/components/admin/dashboard-refund-answer-dialog";
import { useConfirmedAction } from "@/components/admin/dead-card-refund-row-actions";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { adminHref } from "@/lib/admin-hubs";
import type { AnsweredRefundWaiting } from "@/lib/card-refund-answers-waiting";

const TITLE = "Waiting to be sent after an answer";

/**
 * The card refunds an officer's answer released that the app has not asked Stripe for yet (`INV-PAY-190`), with what goes, when, and an Undo
 * of the answer until then. They are on no other list: a card refund waiting its turn is not one Stripe gave up on. The panel it sits in says why a viewer cannot edit (#2168).
 */
export function AnsweredCardRefundsWaitingList({ rows, canEdit, onDone, ancestorRendersViewOnlyBanner = false }: {
  rows: AnsweredRefundWaiting[]; canEdit: boolean | undefined; onDone: (notice: string) => void; ancestorRendersViewOnlyBanner?: boolean;
}) {
  const words = useAnswerWords();
  const errorId = useId();
  const action = useConfirmedAction("Could not undo the answer.");

  async function undo(row: AnsweredRefundWaiting, answer: AnsweredRefundWaiting["answers"][number]) {
    const ok = await action.post(`/api/admin/payments/card-refunds/${row.operationId}/dashboard-answer`, { stripeRefundId: answer.stripeRefundId, answer: "undo", answerId: answer.answerId });
    if (!ok) return;
    const done = `The answer about Stripe refund ${answer.stripeRefundId} on booking ${row.bookingReference} was undone. Its card refund is on hold again, so the app will not send it by itself.`;
    toast.success(done);
    onDone(done);
  }

  if (rows.length === 0 && action.error === "") return null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">{TITLE}</h3>
      <FocusedActionError id={errorId} error={action.error} attentionKey={action.attention} />
      <ul className="space-y-2" aria-label={TITLE}>
        {rows.map((row) => (
          <li key={row.operationId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted p-2">
            <div className="min-w-0">
              <div className="text-sm font-medium">
                <Link href={`${adminHref("bookings")}/${row.bookingId}`} className="underline">
                  Booking {row.bookingReference}
                </Link>
              </div>
              <div className="text-xs text-muted-foreground">
                {willSendWords(row.sendCents, row.sendAt, "at its next run", words)}. To stop it, undo the answer first.
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {row.answers.map((answer) => (
                <ViewOnlyActionButton
                  key={answer.answerId}
                  canEdit={canEdit}
                  describeReason={!ancestorRendersViewOnlyBanner}
                  variant="outline"
                  size="sm"
                  disabled={action.busy}
                  aria-label={`Undo the answer about Stripe refund ${answer.stripeRefundId} on booking ${row.bookingReference}`}
                  onClick={() => void undo(row, answer)}
                >
                  Undo the answer about {answer.stripeRefundId}
                </ViewOnlyActionButton>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
