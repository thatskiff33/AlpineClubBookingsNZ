"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { FileX2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { BankRefundVoidAnswerChoice } from "@/components/admin/bank-refund-void-answer-choice";
import { BANK_REFUND_VOID_WRITES } from "@/components/admin/bank-refund-void-refusals";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { FocusedActionError } from "@/components/focused-action-error";
import { UndoRetiredRefundNoteDialog } from "@/components/admin/undo-retired-refund-note-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { sendWrite } from "@/hooks/refused-write";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { focusAndKeepInView } from "@/hooks/use-scroll-to-feedback";
import { adminHref, type AdminPageAnchor } from "@/lib/admin-hubs";
import {
  BANK_REFUND_VOID_NOTES_ENDED,
  bankRefundVoidNoteEnded,
  bankRefundVoidNoteKind,
  CARD_REFUND_VOID_AMOUNT_MOVED,
  CARD_REFUND_VOIDS_TITLE,
  cardRefundVoidAnswerCopy,
  cardRefundVoidAnsweredMessage,
  cardRefundVoidAnswersFor,
  cardRefundVoidAskedAgainMessage,
  cardRefundVoidDialogClosedMessage,
  cardRefundVoidQuestion,
  cardRefundVoidQuestionContext,
  offeredHandMadeNoteNumber,
  RETIRED_NOTE_NO_NEW_NOTE,
  type CardRefundVoidAnswer,
} from "@/lib/bank-refund-void-follow-up-copy";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { formatCents } from "@/lib/utils";

/** The panel's element id: the Stuck States page's registry anchor, which its stuck-state row links to. */
export const CARD_REFUND_VOIDS_ANCHOR: AdminPageAnchor<"stuck-states"> = "card-refund-voids";

/** One note an officer is asked about, as `listCardRefundVoidsToAnswer` (`card-refund-void-scan.ts`) returns it. */
export interface CardRefundVoidPanelRow {
  linkId: string;
  bookingId: string;
  bookingReference: string;
  creditNoteNumber: string | null;
  heldCents: number;
  noteAmountCents: number | null;
  foundVoidedAt: string;
  retiredNotFoundInXero: boolean;
  /** The refund went back by bank, not by card. */
  paidByBank: boolean;
  /** An officer said the refund was handed back in cash. */
  paidInCash: boolean;
  /** Set where an officer already answered, and money has come back to this note since. */
  answeredBefore: { answer: CardRefundVoidAnswer; reason: string | null } | null;
}

/** "voided" or "retired" for the row's note, as every per-row phrase names it. */
const kindOf = (row: CardRefundVoidPanelRow) => bankRefundVoidNoteKind(row.retiredNotFoundInXero);

/**
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): card refunds whose
 * Xero credit note was voided or retired. The app raises nothing in its place
 * until an officer answers: make a new credit note, I've already made one, or
 * none is needed. None of them sends money, so nobody is asked whether the
 * member was paid. A retired note is never offered a new one. `finance:view` to
 * see, `finance:edit` to answer; the banner states the view-only reason once.
 */
export function CardRefundVoidsPanel({ rows }: { rows: readonly CardRefundVoidPanelRow[] }) {
  const format = useClubFormat();
  const clubTime = useClubTime();
  const canEdit = useAdminAreaEditAccess("finance");
  const router = useRouter();
  const reasonId = useId();
  const errorId = useId();
  const [undoing, setUndoing] = useState<CardRefundVoidPanelRow | null>(null);
  const [target, setTarget] = useState<CardRefundVoidPanelRow | null>(null);
  const [answer, setAnswer] = useState<CardRefundVoidAnswer | null>(null);
  const [creditNoteNumber, setCreditNoteNumber] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorAttention, setErrorAttention] = useState(0);
  const [listNotice, setListNotice] = useState("");
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  // The dialog has no trigger for Radix to go back to. Its handler runs once the dialog is gone, so the notice is read off the page.
  function restoreFocus(event: Event) {
    if (focusAndKeepInView(noticeRef.current?.textContent ? noticeRef.current : openerRef.current)) event.preventDefault();
  }

  // The row as the list has it now. An answer is about the amount the officer chose it for: when a refresh moves
  // that, the choice is cleared and made again.
  const asked = target === null ? null : (rows.find((row) => row.linkId === target.linkId) ?? null);
  if (target !== null && asked !== null && asked.heldCents !== target.heldCents && !busy) {
    setTarget(asked);
    setAnswer(null);
    if (error === "") setError(CARD_REFUND_VOID_AMOUNT_MOVED);
  }
  if (target !== null && asked === null && !busy) {
    setTarget(null);
    setListNotice(cardRefundVoidDialogClosedMessage(target));
  }
  if (rows.length === 0 && listNotice === "") return null;

  const shown = target;
  const amount = shown ? formatCents(shown.heldCents, format) : "";
  const complete =
    answer === "fresh-note" ||
    (answer === "recorded-in-xero" && offeredHandMadeNoteNumber(creditNoteNumber) !== undefined) ||
    (answer === "none-needed" && reason.trim() !== "");

  function open(row: CardRefundVoidPanelRow, opener: HTMLElement) {
    openerRef.current = opener;
    setTarget(row);
    setAnswer(null);
    setCreditNoteNumber("");
    setReason("");
    setError("");
    setListNotice("");
  }

  async function submit() {
    if (!shown || !answer) return;
    setBusy(true);
    setError("");
    try {
      const reply = await sendWrite(() => fetchWithRecentAuth(`/api/admin/payments/card-refund-voids/${shown.linkId}/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          answer,
          expectedHeldCents: shown.heldCents,
          ...(answer === "recorded-in-xero" ? { creditNoteNumber } : {}),
          ...(answer === "none-needed" ? { reason } : {}),
        }),
      }), BANK_REFUND_VOID_WRITES.cardAnswer);
      if (!reply.ok) {
        setError(reply.message);
        setErrorAttention((count) => count + 1);
        if (reply.status === 409 || reply.status === 404) router.refresh();
        return;
      }
      toast.success(cardRefundVoidAnsweredMessage({ answer, amount, creditNoteNumber }));
      setListNotice(`The ${kindOf(shown)} refund note on booking ${shown.bookingReference} was answered.`);
      setTarget(null);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card id={CARD_REFUND_VOIDS_ANCHOR}>
      <CardHeader>
        <CardTitle headingLevel={2} className="flex items-center gap-2 text-lg">
          <FileX2 className="h-5 w-5 text-muted-foreground" />
          {CARD_REFUND_VOIDS_TITLE}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <AdminViewOnlySectionBanner canEdit={canEdit} />
        {rows.length > 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="card-refund-voids-intro">
            Each of these card payments had a refund credit note that {BANK_REFUND_VOID_NOTES_ENDED}. The amount is the
            refund money waiting for an answer: it now has no credit note. That may include a refund made after the note, so
            check the payment&apos;s refunds before you answer. The refunds stay recorded, because the money went back.
            The app makes no new credit note by itself.
          </p>
        ) : null}
        <p ref={noticeRef} role="status" tabIndex={-1} className="text-sm text-muted-foreground outline-none empty:hidden">
          {listNotice}
        </p>
        <ul hidden={rows.length === 0} className="space-y-2" aria-label={CARD_REFUND_VOIDS_TITLE}>
          {rows.map((row) => (
            <li key={row.linkId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted p-2">
              <div className="min-w-0 flex-1 basis-64">
                <div className="text-sm font-medium">
                  <Link href={`${adminHref("bookings")}/${row.bookingId}`} className="underline">
                    Booking {row.bookingReference}
                  </Link>
                  {": "}
                  {formatCents(row.heldCents, format)}
                </div>
                <div className="text-xs text-muted-foreground">
                  Xero credit note {row.creditNoteNumber ?? "(no number)"}{" "}
                  {bankRefundVoidNoteEnded(row.retiredNotFoundInXero, clubTime.instantDate(new Date(row.foundVoidedAt)))}.
                  {row.retiredNotFoundInXero ? ` ${RETIRED_NOTE_NO_NEW_NOTE}` : ""}
                </div>
                {row.noteAmountCents === null ? (
                  <div className="text-xs text-muted-foreground">
                    The app cannot read the note&apos;s own amount. {formatCents(row.heldCents, format)} of this payment&apos;s refunds now has
                    no credit note.
                  </div>
                ) : row.noteAmountCents !== row.heldCents ? (
                  <div className="text-xs text-muted-foreground">
                    The note was for {formatCents(row.noteAmountCents, format)}. {formatCents(row.heldCents, format)} of this payment&apos;s refunds
                    now has no credit note.
                  </div>
                ) : null}
                {row.answeredBefore ? (
                  <div className="break-words text-xs text-muted-foreground">{cardRefundVoidAskedAgainMessage(row.answeredBefore)}</div>
                ) : null}
              </div>
              {row.retiredNotFoundInXero === true && <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm"
                  aria-label={`Undo the retirement of card refund note ${row.creditNoteNumber ?? "with no number"} on booking ${row.bookingReference}`}
                  onClick={() => setUndoing(row)}>Undo retirement</ViewOnlyActionButton>}
              <ViewOnlyActionButton
                canEdit={canEdit}
                describeReason={false}
                variant="outline"
                size="sm"
                aria-label={`Answer the ${kindOf(row)} card refund note ${row.creditNoteNumber ?? "with no number"} on booking ${row.bookingReference}`}
                onClick={(event) => open(row, event.currentTarget)}
              >
                Answer
              </ViewOnlyActionButton>
            </li>
          ))}
        </ul>

        {undoing && <UndoRetiredRefundNoteDialog key={undoing.linkId} target={{ linkId: undoing.linkId }} number={undoing.creditNoteNumber} amountCents={undoing.noteAmountCents}
          onClose={() => setUndoing(null)} onUndone={(message) => {
            setUndoing(null); setListNotice(message); toast.success(message); router.refresh();
          }} />}
        <Dialog open={target !== null} onOpenChange={(next) => !busy && !next && setTarget(null)}>
          <DialogContent onCloseAutoFocus={restoreFocus}>
            <DialogHeader>
              <DialogTitle>{shown ? cardRefundVoidQuestion({ amount, ...shown }) : null}</DialogTitle>
              <DialogDescription>{shown ? cardRefundVoidQuestionContext(shown) : null}</DialogDescription>
            </DialogHeader>
            {shown ? (
              <BankRefundVoidAnswerChoice
                name="card-refund-void-answer"
                answers={cardRefundVoidAnswersFor(shown.retiredNotFoundInXero)}
                copy={cardRefundVoidAnswerCopy({ amount, ...shown })}
                answer={answer}
                creditNoteNumber={creditNoteNumber}
                disabled={busy}
                onAnswer={setAnswer}
                onCreditNoteNumber={setCreditNoteNumber}
              />
            ) : null}
            {answer === "none-needed" ? (
              <div className="space-y-1">
                <Label htmlFor={reasonId}>Why is no credit note needed? (required)</Label>
                <Textarea
                  id={reasonId}
                  value={reason}
                  required
                  aria-required="true"
                  maxLength={MANUAL_PAYMENT_NOTE_MAX}
                  disabled={busy}
                  placeholder="For example: the invoice was voided in Xero as well"
                  onChange={(event) => setReason(event.target.value)}
                />
              </div>
            ) : null}
            <FocusedActionError id={errorId} error={error} attentionKey={errorAttention} />
            <DialogFooter className="gap-2 sm:gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setTarget(null)}>
                Cancel
              </Button>
              <Button disabled={busy || !complete} onClick={() => void submit()}>
                {busy ? "Recording..." : "Record the answer"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
