"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { FocusedActionError } from "@/components/focused-action-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { RefundListCard, useShownOnceItHadRows } from "@/components/admin/card-refund-list-card";
import { PAID_NONE_OPTION } from "@/components/admin/dashboard-refund-answer-copy";
import { useConfirmedAction } from "@/components/admin/dead-card-refund-row-actions";
import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { adminHref } from "@/lib/admin-hubs";
import {
  DASHBOARD_REFUND_BEING_SENT,
  DASHBOARD_REFUND_MATCH_DAYS,
  DASHBOARD_REFUND_MATCHES_TITLE,
  dashboardRefundUndoRefused,
  equalCardRefundWarning,
  ALSO_PAID_TWICE_NOTE,
} from "@/lib/dashboard-refund-match-note";
import type { DashboardRefundMatch } from "@/lib/dashboard-refund-matches";
import { DEAD_CARD_REFUNDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";
import { formatCents } from "@/lib/utils";

/** Ends the notice after an Undo: its figures are the match's as this page last loaded it, and the row's are what the Undo left. */
const CHECK_ITS_ROW = "Check its row before you pay anyone.";

/** What an officer does about the money once the match is undone: which card refund is owed, if any, and how it is settled. */
function whatIsOwedNext(target: DashboardRefundMatch): string {
  if (target.alsoPaidBy && target.owedElsewhereCents > 0) {
    return `Stripe refund ${target.alsoPaidBy}, for the same amount on the same card payment, looks to have paid this card refund too, so nothing is owed on it. The app had counted that refund on another card refund on this booking, so that other one is owed instead. Once this one is listed under ${DEAD_CARD_REFUNDS_TITLE}, close it there with Nothing left owed. ${target.notClosable ? "A refund that Stripe failed later is on this payment, so the other row will offer neither Try the card again nor Paid another way: tell whoever looks after the site before you pay that debt." : "If the other one is listed there too, use Try the card again or Paid another way on its row. If it is not listed, the app is still trying it, so do not pay it as well."}`;
  }
  if (target.alsoPaidBy) {
    return `Stripe refund ${target.alsoPaidBy}, for the same amount on the same card payment, looks to have paid this card refund too. Check in Stripe that it was for this debt. If it was, nobody needs paying: once the row is listed under ${DEAD_CARD_REFUNDS_TITLE}, close it there with Nothing left owed. If it was for something else, tell whoever looks after the site: the member may still be owed this money.${target.alsoPaidLate ? ` ${ALSO_PAID_TWICE_NOTE} In that case, pay it to them another way, not in Stripe, and record it in your accounts, because the app will not record it.` : ""}`;
  }
  if (!target.closed) {
    return `Its card refund stays open, and the app sends nothing for it for now. Once it is listed under ${DEAD_CARD_REFUNDS_TITLE}, open Record the Stripe refund on its row. If no Stripe refund paid this debt, choose ${PAID_NONE_OPTION}: the app says there whether it then sends this card refund. ${target.notClosable ? "A refund that Stripe failed later is on this payment, so if it is not sent, the row will offer neither Try the card again nor Paid another way: tell whoever looks after the site before you pay this debt." : "If it does not, use Try the card again or Paid another way."}`;
  }
  return `The debt will be listed under ${DEAD_CARD_REFUNDS_TITLE}. The app will not send it to the card. First check Stripe for another refund that paid it, and if there is one, record it there with Record the Stripe refund, then close the row with Nothing left owed. Otherwise pay the member another way, such as by bank transfer, not with a new refund in Stripe. Then close it there with Paid another way.`;
}

/**
 * #5535 (owner decision, 24 Dec 2026: "Email, plus a list with Undo"; `INV-PAY-176`): the dashboard refunds the app
 * matched to a card refund by itself (`listDashboardRefundMatches`), each with an Undo that still works once that card
 * refund has closed. The Undo is the one the "Record the Stripe refund" dialog posts: `finance:edit`, the recent
 * sign-in check, and nothing sent. The section's banner states the view-only reason once (`describeReason={false}`).
 *
 * A match the app would refuse to undo says why instead of offering the button, and so does one whose card refund is
 * being sent. A 409 shows in the dialog and refreshes the list; if the refresh drops the row the dialog closes and
 * says so. After any of these focus moves to the list's status line, as on the other card refund lists.
 */
export function DashboardRefundMatchesPanel({ rows }: { rows: DashboardRefundMatch[] }) {
  const canEdit = useAdminAreaEditAccess("finance");
  const format = useClubFormat();
  const clubTime = useClubTime();
  const errorId = useId();
  const action = useConfirmedAction("Could not undo the match.");
  const [targetId, setTargetId] = useState<string | null>(null);
  const [listNotice, setListNotice] = useState("");
  const listNoticeRef = useRef<HTMLParagraphElement>(null);
  const shown = useShownOnceItHadRows(rows.length);

  const target = targetId === null ? null : (rows.find((row) => row.answerId === targetId) ?? null);
  if (targetId !== null && target === null && !action.busy) {
    setTargetId(null);
    setListNotice(`That match is no longer on this list, so its dialog was closed. Someone may have undone it already: check ${DEAD_CARD_REFUNDS_TITLE} before you pay anyone. The list is up to date.`);
  }

  function open(row: DashboardRefundMatch) {
    setTargetId(row.answerId);
    setListNotice("");
    action.reset();
  }

  async function undo() {
    if (!target) return;
    const ok = await action.post(`/api/admin/payments/card-refunds/${target.operationId}/dashboard-answer`, {
      stripeRefundId: target.stripeRefundId,
      answer: "undo",
      answerId: target.answerId,
    });
    if (!ok) return;
    const done = `The match of Stripe refund ${target.stripeRefundId} was undone. ${target.alsoPaidBy ? `Stripe refund ${target.alsoPaidBy} looks to have paid that card refund, ${target.owedElsewhereCents > 0 ? `but ${target.memberName} is now owed ${formatCents(target.owedElsewhereCents, format)} on another card refund on booking ${target.bookingReference}. ${CHECK_ITS_ROW}` : "so check that before you pay anyone."}` : `${target.memberName} is owed ${formatCents(target.amountCents, format)} again on booking ${target.bookingReference}.${target.holdsLess ? " Refunds owed shows only what this payment still holds." : ""} ${CHECK_ITS_ROW}`}`;
    toast.success(done);
    setListNotice(done);
    setTargetId(null);
  }

  if (!shown) return null;
  return (
    <RefundListCard title={DASHBOARD_REFUND_MATCHES_TITLE}>
      <div className="space-y-3">
        <AdminViewOnlySectionBanner canEdit={canEdit} />
        <p className="text-sm text-muted-foreground">
          The app decided by itself that these refunds, made in the Stripe dashboard, paid back a card refund a member
          was owed. If one is wrong, undo it: the dialog says what the member is then owed. Undo never sends money. Showing
          the last {DASHBOARD_REFUND_MATCH_DAYS} days, newest first. After that a match drops off, and if its card
          refund has closed it can no longer be undone.
        </p>
        <p
          ref={listNoticeRef}
          role="status"
          tabIndex={-1}
          className="text-sm text-muted-foreground outline-none empty:hidden"
        >
          {listNotice}
        </p>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No automatic matches are left on this list.</p>
        ) : null}
        <ul className="space-y-2" aria-label={DASHBOARD_REFUND_MATCHES_TITLE}>
          {rows.map((row) => {
            const blocked = row.undoRefusal !== null ? `Can't be undone: ${dashboardRefundUndoRefused({ refusal: row.undoRefusal, stripeRefundId: row.stripeRefundId, equalDebtAmount: row.equalDebt ? formatCents(row.amountCents, format) : null, stillOpen: !row.closed })}` : row.sending ? DASHBOARD_REFUND_BEING_SENT : null;
            return (
              <li
                key={row.answerId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted p-2"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
                    <span>
                      <Link href={`${adminHref("bookings")}/${row.bookingId}`} className="underline">
                        Booking {row.bookingReference}
                      </Link>
                      {" - "}
                      {row.memberName}
                      {" - "}
                      {formatCents(row.amountCents, format)}
                    </span>
                    <Badge variant="outline">{row.closed ? "Card refund closed" : "Card refund still open"}</Badge>
                  </div>
                  <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    Stripe refund {row.stripeRefundId}
                    {row.refundMadeAt ? `, made ${clubTime.instantDate(new Date(row.refundMadeAt))}` : null}. Matched{" "}
                    {clubTime.instantDateTime(new Date(row.matchedAt))}.
                  </div>
                  {blocked ? <div className="text-xs text-muted-foreground">{blocked}</div> : null}
                </div>
                {blocked ? null : (
                  <ViewOnlyActionButton
                    canEdit={canEdit}
                    describeReason={false}
                    variant="outline"
                    size="sm"
                    aria-label={`Undo match of Stripe refund ${row.stripeRefundId} on booking ${row.bookingReference}`}
                    onClick={() => open(row)}
                  >
                    Undo match
                  </ViewOnlyActionButton>
                )}
              </li>
            );
          })}
        </ul>

        <Dialog open={target !== null} onOpenChange={(next) => !action.busy && !next && setTargetId(null)}>
          <DialogContent
            onCloseAutoFocus={(event) => {
              if (listNotice === "") return;
              event.preventDefault();
              listNoticeRef.current?.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>Undo this match?</DialogTitle>
              <DialogDescription>
                {target
                  ? `Stripe refund ${target.stripeRefundId} (${formatCents(target.amountCents, format)}) will no longer count as paying the card refund ${target.memberName} was owed on booking ${target.bookingReference}.${target.alsoPaidBy ? "" : ` They are then owed ${formatCents(target.amountCents, format)} again.`}${target.owedElsewhereCents > 0 ? ` They are then owed ${formatCents(target.owedElsewhereCents, format)} on another card refund on the booking.` : ""}`
                  : null}
              </DialogDescription>
            </DialogHeader>
            {target?.equalDebt ? (
              <p className="text-sm font-medium">{equalCardRefundWarning(formatCents(target.amountCents, format))}</p>
            ) : null}
            <p className="text-sm text-muted-foreground">
              {target ? whatIsOwedNext(target) : null}{" "}
              {target?.holdsLess
                ? target.notClosable
                  ? "This payment no longer holds that much, so Refunds owed will show only what it still holds. Tell whoever looks after the site that the member may be owed more than the row shows. "
                  : "This payment no longer holds that much, so Refunds owed will show only what it still holds. Settle the amount shown on its row. If the member is owed more than that, pay the rest another way and record it in your accounts: the app will not record the rest. "
                : null}
              Undoing sends nothing to the member or the card. You may be asked to confirm it&apos;s you.
            </p>
            <p className="text-sm text-muted-foreground">
              You can&apos;t put the match back on this list.
              {target?.alsoPaidBy
                ? target.owedElsewhereCents > 0
                  ? ` If you undo the wrong one, open Record the Stripe refund on the other card refund's row under ${DEAD_CARD_REFUNDS_TITLE}, before any of it is paid back, and record that this refund paid it.`
                  : null
                : ` If you undo the wrong one, open Record the Stripe refund on its row under ${DEAD_CARD_REFUNDS_TITLE}, before any of it is paid back, and record that this refund paid it, then close the row with Nothing left owed.${target?.closed === false ? " Its row is listed there only once the app has stopped retrying this card refund." : ""}`}
            </p>
            <FocusedActionError id={errorId} error={action.error} attentionKey={action.attention} />
            <DialogFooter className="flex-col gap-2 sm:flex-row sm:items-center sm:gap-2">
              <Button variant="outline" disabled={action.busy} onClick={() => setTargetId(null)}>
                Keep the match
              </Button>
              <Button disabled={action.busy} onClick={() => void undo()}>
                {action.busy ? "Undoing..." : "Undo match"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </RefundListCard>
  );
}
