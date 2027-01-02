"use client";
import { fetchWithRecentAuth } from "@/components/confirm-its-you";

import { adminHref } from "@/lib/admin-hubs";
import {
  BANK_REFUND_VOID_NOTES_ENDED,
  BANK_REFUND_VOIDS_TITLE,
  bankRefundVoidAnswerCopy,
  bankRefundVoidNoteEnded,
  bankRefundVoidNoteKind,
  RETIRED_NOTE_NO_NEW_NOTE,
} from "@/lib/bank-refund-void-follow-up-copy";
import { useId, useState } from "react";
import Link from "next/link";
import { Landmark } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { FocusedActionError } from "@/components/focused-action-error";
import { UndoRetiredRefundNoteDialog } from "@/components/admin/undo-retired-refund-note-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action";
import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { sendWrite } from "@/hooks/refused-write";
import { BANK_REFUND_VOID_WRITES } from "@/components/admin/bank-refund-void-refusals";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { formatCents } from "@/lib/utils";
import type { AdminPageAnchor } from "@/lib/admin-hubs";

/**
 * The panel's element id: the Stuck States page's registry anchor, which its
 * stuck-state row links to with `adminAnchorHref` (C7 #4804).
 */
export const BANK_REFUND_VOIDS_ANCHOR: AdminPageAnchor<"stuck-states"> = "bank-refund-voids";

/** One voided note a person looks at, as `listBankRefundVoidsToAnswerRows` returns it (serialised). */
export interface BankRefundVoidToAnswerRow {
  linkId: string;
  /** False while this kind of note is report-only (`mayWriteBankRefundVoid`): the payment's own, until the club switches the follow-up on. */
  mayAct: boolean;
  bookingId: string;
  bookingReference: string;
  creditNoteNumber: string | null;
  amountCents: number | null;
  /** What is left of it to pick: less than the amount once some refunds are picked; null when the amount cannot be read. */
  remainingCents: number | null;
  /** When the app found the note voided - not Xero's own void time. */
  foundVoidedAt: string;
  /** #5233: an operator retired the note because Xero does not hold it; Xero never voided it. */
  retiredNotFoundInXero?: boolean;
  /** Why it is here: unmatched (a reason), `deferred` too long, or `asked` about on Money to settle already. */
  reason: string;
  /** The payment's live bank refunds a person may pick as one the note recorded; `matchesNote` when it is exactly what is left. */
  pickableLines: ReadonlyArray<{ lineId: string; amountCents: number; matchesNote: boolean; recordedAt: string | null }>;
  /** Bank refunds not offered because their own live notes in Xero still record part of them. */
  partlyCoveredLines: ReadonlyArray<{ lineId: string; amountCents: number; coveredCents: number; recordedAt: string | null }>;
}

const CARD_REFUND_STAYS = "It recorded a card refund made through Stripe, which stays recorded: there is no bank refund to take back.";

/**
 * Final review (security low 3): why an unmatched note has no bank refund to
 * pick, in one line. A card refund's record has its own fuller line below,
 * which tells the officer to raise its note again: for a retired note
 * (#5233, `INV-PAY-172`) that is replaced by `retiredCardRefundReason`.
 */
const NOTHING_TO_PICK_REASONS: Record<string, string> = {
  "no-line": "No bank refund on this payment is left that this note could have recorded.",
  ambiguous: "No bank refund on this payment is left that this note could have recorded.",
  "partly-picked": "The rest of its amount matches no bank refund left on this payment.",
  "detail-short": "The payment's records no longer hold a refund it could have recorded, so there is nothing to take back.",
  "coverage-unknown": "A credit note resolved by hand in Xero has no amount the app can read, so the app cannot tell what Xero still records.",
  "linked-twice":
    "The app holds this one credit note both as the payment's own and as a refund request's, so it cannot tell which refund to take back.",
  "resolved-by-hand": "An officer marked this refund request's credit note as fixed in Xero, so another note there may already stand for the refund.",
  "amount-unknown": "Its amount cannot be read, and no bank refund on this payment is left to pick.",
  "card-refund":
    `${CARD_REFUND_STAYS} The app never raises its credit note again, not even after a later refund of the same payment, so raise one by hand in Xero if that refund should still show there. If Stripe failed that refund later and the app sent it again, this note may also have stood for the refund sent in its place: check whether that refund has a credit note of its own in Xero for its full amount, and if not, raise one by hand for what is missing.`,
};

/**
 * #4391: what an officer must know before they pick for these, where a refund is there to pick: picking and then asking
 * for a fresh note would leave two notes in Xero for one refund.
 */
const CHECK_BEFORE_PICKING: Record<string, string> = {
  "linked-twice": `${NOTHING_TO_PICK_REASONS["linked-twice"]} Check the payment in Xero before you pick one.`,
  "resolved-by-hand": `${NOTHING_TO_PICK_REASONS["resolved-by-hand"]} Check the payment in Xero first. If one does, pick the refund, then on Money to settle answer "${bankRefundVoidAnswerCopy(true)["recorded-in-xero"].label}" with that note's number, and do not ask for a fresh one.`,
};

/** A retired row's card-refund line: the record stays, and no second note is raised; Finance can Undo its retirement (#5678). */
const retiredCardRefundReason = `${CARD_REFUND_STAYS} ${RETIRED_NOTE_NO_NEW_NOTE}`;

/** Why the row has nothing to pick, for its kind of note (#5233): a retired row is never told to raise a note again. */
function nothingToPickReason(row: BankRefundVoidToAnswerRow): string {
  if (row.reason === "card-refund" && row.retiredNotFoundInXero === true) return retiredCardRefundReason;
  return NOTHING_TO_PICK_REASONS[row.reason] ?? "No bank refund on this payment is left to pick for it.";
}

/** "voided" or "retired" for the row's note (`bankRefundVoidNoteKind`), as every per-row phrase names it. */
const kindOf = (row: BankRefundVoidToAnswerRow) => bankRefundVoidNoteKind(row.retiredNotFoundInXero === true);

type Target = { row: BankRefundVoidToAnswerRow; mode: "pick" | "answer" };

/**
 * #4162 (owner decisions 17 and 18 Oct 2026, `INV-ADDPAY-042`): voided
 * bank-transfer refund notes the nightly follow-up could not match to one
 * refund. A person picks the bank refund the note recorded, and the app runs
 * the same undo as for a matched note: the refund comes out of the payment's
 * records and "Refund to re-confirm" goes on Money to settle. A note that
 * recorded a card refund's record has nothing to pick: its note is re-raised
 * from the Xero repair tool, then the answer is recorded here. Voids deferred
 * for more than a week are listed too, so they cannot hide.
 *
 * `finance:view` to see, `finance:edit` to act; the banner states the
 * view-only reason once. Each row says whether it may be acted on (#4391): a refund
 * request's note always may, and the payment's own only once the club switches
 * the follow-up on; until then it is shown read-only, and says so.
 */
export function BankRefundVoidsToAnswerPanel({
  rows,
}: {
  rows: readonly BankRefundVoidToAnswerRow[];
}) {
  const canEdit = useAdminAreaEditAccess("finance");
  const format = useClubFormat();
  const clubTime = useClubTime();
  const router = useRouter();
  const noteId = useId();
  const errorId = useId();
  const choiceName = useId();
  const [undoing, setUndoing] = useState<BankRefundVoidToAnswerRow | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [pickedLineId, setPickedLineId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorAttention, setErrorAttention] = useState(0);
  const [listNotice, setListNotice] = useState("");

  const current = target === null ? null : (rows.find((row) => row.linkId === target.row.linkId) ?? null);
  if (target !== null && current === null && !busy) {
    setTarget(null);
    setListNotice(`That ${kindOf(target.row)} refund note no longer needs anything here, so its dialog was closed. The list is up to date.`);
  }
  if (rows.length === 0 && listNotice === "") return null;

  const amountOf = (cents: number | null) => (cents === null ? "an amount the app cannot read" : formatCents(cents, format));
  const foundOn = (row: BankRefundVoidToAnswerRow) => clubTime.instantDate(new Date(row.foundVoidedAt));

  function open(row: BankRefundVoidToAnswerRow, mode: Target["mode"]) {
    setTarget({ row, mode });
    setPickedLineId(null);
    setNote("");
    setError("");
    setListNotice("");
  }

  async function submit() {
    if (!target) return;
    setBusy(true);
    setError("");
    try {
      const pick = target.mode === "pick";
      const url = `/api/admin/payments/bank-refund-voids/${target.row.linkId}/${pick ? "pick" : "answered"}`;
      const reply = await sendWrite(() => fetchWithRecentAuth(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pick ? { lineId: pickedLineId, confirmed: true } : { note, confirmed: true }),
      }), BANK_REFUND_VOID_WRITES[target.mode]);
      if (!reply.ok) {
        setError(reply.message);
        setErrorAttention((count) => count + 1);
        if (reply.status === 409) router.refresh();
        return;
      }
      toast.success(
        pick
          ? "Done. The refund was taken back out of the payment's records and is on Money to settle to re-confirm."
          : "Answer recorded. Nothing in the club's records moved.",
      );
      setListNotice(`The ${kindOf(target.row)} refund note on booking ${target.row.bookingReference} was dealt with.`);
      setTarget(null);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const canSubmit = target !== null && !busy && (target.mode === "pick" ? pickedLineId !== null : note.trim() !== "");

  return (
    <Card id={BANK_REFUND_VOIDS_ANCHOR}>
      <CardHeader>
        <CardTitle headingLevel={2} className="flex items-center gap-2 text-lg">
          <Landmark className="h-5 w-5 text-muted-foreground" />
          {BANK_REFUND_VOIDS_TITLE}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <AdminViewOnlySectionBanner canEdit={canEdit} />
        <p className="text-sm text-muted-foreground" data-testid="bank-refund-voids-intro">
          The credit note that recorded each of these bank refunds {BANK_REFUND_VOID_NOTES_ENDED}, and the app could
          not tell which refund it was for. Pick the refund the note recorded: the app takes it back out of the payment&apos;s records and puts
          it on Money to settle, where you answer whether the money went to the member.
        </p>
        <p role="status" className="text-sm text-muted-foreground empty:hidden">
          {listNotice}
        </p>
        <ul className="space-y-2" aria-label={BANK_REFUND_VOIDS_TITLE}>
          {rows.map((row) => {
            const deferred = row.reason === "deferred";
            const asked = row.reason === "asked";
            const pickable = row.pickableLines.length > 0;
            return (
              <li key={row.linkId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted p-2">
                <div>
                  <div className="text-sm font-medium">
                    <Link href={`${adminHref("bookings")}/${row.bookingId}`} className="underline">
                      Booking {row.bookingReference}
                    </Link>
                    {" - "}
                    {amountOf(row.amountCents)}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Credit note {row.creditNoteNumber ?? "(no number)"} {bankRefundVoidNoteEnded(row.retiredNotFoundInXero === true, foundOn(row))}
                  </div>
                  {deferred ? (
                    <div className="text-xs text-muted-foreground">
                      Waiting for another credit note on this payment to finish in Xero for over a week. Check the
                      payment&apos;s Xero operations.
                    </div>
                  ) : asked ? (
                    <div className="text-xs text-muted-foreground">
                      Its refund is already on Money to settle, so answer the question there. If Xero holds this note after
                      all, undo its retirement instead.
                    </div>
                  ) : row.reason === "paid-another-way" ? (
                    <div className="text-xs text-muted-foreground">
                      {row.retiredNotFoundInXero === true
                        ? `It recorded a card refund the club paid back another way. That refund stays recorded. ${RETIRED_NOTE_NO_NEW_NOTE}`
                        : "It recorded a card refund the club paid back another way. That refund stays recorded: raise its credit note again from the Xero repair tool, then record the answer here."}
                    </div>
                  ) : !pickable ? (
                    <div className="text-xs text-muted-foreground">
                      {nothingToPickReason(row)} Check
                      the payment in Xero, then record what you found.
                    </div>
                  ) : row.amountCents === null ? (
                    <div className="text-xs text-muted-foreground">
                      Its amount cannot be read, so you can pick one refund for it.
                    </div>
                  ) : row.remainingCents !== null && row.remainingCents < row.amountCents ? (
                    <div className="text-xs text-muted-foreground">
                      Some of the refunds it recorded are picked; {formatCents(row.remainingCents, format)} is still to pick.
                    </div>
                  ) : null}
                  {pickable && CHECK_BEFORE_PICKING[row.reason] ? (
                    <div className="text-xs font-medium text-warning-11">{CHECK_BEFORE_PICKING[row.reason]}</div>
                  ) : null}
                  {row.mayAct ? null : (
                    <div className="text-xs font-medium text-warning-11" data-testid="bank-refund-voids-report-only">
                      Shown for information only. Actions on this kind of note turn on when the club switches the
                      voided-refund follow-up on; until then nothing is changed.
                    </div>
                  )}
                  {row.partlyCoveredLines.map((line) => (
                    <div key={line.lineId} className="text-xs text-muted-foreground">
                      {formatCents(line.coveredCents, format)} of the {formatCents(line.amountCents, format)} refund
                      {line.recordedAt ? ` marked paid back ${clubTime.instantDate(new Date(line.recordedAt))}` : ""} still has a
                      live note in Xero, so it is not offered here.{" "}
                      {row.retiredNotFoundInXero === true
                        ? "If the retired note recorded the rest of it, record the answer."
                        : "If the voided note recorded the rest of it, check Xero and record the answer."}
                    </div>
                  ))}
                </div>
                {row.retiredNotFoundInXero === true && <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" size="sm"
                  aria-label={`Undo the retirement of the refund note on booking ${row.bookingReference}`}
                  onClick={() => setUndoing(row)}>Undo retirement</ViewOnlyActionButton>}
                {deferred || asked || !row.mayAct ? null : (
                  <ViewOnlyActionButton
                    canEdit={canEdit}
                    describeReason={false}
                    variant="outline"
                    size="sm"
                    aria-label={`${pickable ? "Pick the refund for" : "Answer"} the ${kindOf(row)} refund note on booking ${row.bookingReference}`}
                    onClick={() => open(row, pickable ? "pick" : "answer")}
                  >
                    {pickable ? "Pick the refund" : "Record the answer"}
                  </ViewOnlyActionButton>
                )}
              </li>
            );
          })}
        </ul>

        {undoing && <UndoRetiredRefundNoteDialog key={undoing.linkId} target={{ linkId: undoing.linkId }} number={undoing.creditNoteNumber} amountCents={undoing.amountCents}
          onClose={() => setUndoing(null)} onUndone={(message) => {
            setUndoing(null); setListNotice(message); toast.success(message); router.refresh();
          }} />}
        <Dialog open={target !== null} onOpenChange={(next) => !busy && !next && setTarget(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {target?.mode === "pick" ? "Which bank refund did this note record?" : "What did you do about this note?"}
              </DialogTitle>
              <DialogDescription>
                {target
                  ? `Booking ${target.row.bookingReference}: Xero credit note ${target.row.creditNoteNumber ?? "(no number)"} for ${amountOf(target.row.amountCents)} ${bankRefundVoidNoteEnded(target.row.retiredNotFoundInXero === true, foundOn(target.row))}.`
                  : null}
              </DialogDescription>
            </DialogHeader>
            {target?.mode === "pick" ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">The payment&apos;s bank refunds</legend>
                {target.row.pickableLines.map((line) => (
                  <label key={line.lineId} className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name={choiceName}
                      className="size-4"
                      checked={pickedLineId === line.lineId}
                      onChange={() => setPickedLineId(line.lineId)}
                    />
                    <span>
                      {formatCents(line.amountCents, format)}
                      {line.recordedAt ? `, marked paid back ${clubTime.instantDate(new Date(line.recordedAt))}` : ""}
                      {line.matchesNote ? (
                        <span className="font-medium">
                          {target.row.remainingCents !== target.row.amountCents
                            ? " - matches what is left of the note"
                            : " - matches the note's amount"}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
                <p className="text-xs text-muted-foreground">
                  The refund you pick is taken back out of the payment&apos;s records and goes on Money to settle to
                  re-confirm. Nothing is sent to the member or raised in Xero.{" "}
                  {target.row.amountCents === null
                    ? "The note's amount cannot be read, so it takes one pick only."
                    : "If the note recorded more than one refund, pick them one at a time; it stays on this list until the picks add up to its amount."}
                </p>
              </fieldset>
            ) : (
              <div className="space-y-1">
                <Label htmlFor={noteId}>What did you find, and what did you do? (required)</Label>
                <Textarea
                  id={noteId}
                  value={note}
                  required
                  aria-required="true"
                  maxLength={MANUAL_PAYMENT_NOTE_MAX}
                  placeholder={
                    target?.row.reason === "paid-another-way" && target.row.retiredNotFoundInXero !== true
                      ? "For example: re-raised the card refund's credit note from the Xero repair tool"
                      : "For example: what you checked in Xero, and what you found"
                  }
                  onChange={(event) => setNote(event.target.value)}
                />
              </div>
            )}
            <FocusedActionError id={errorId} error={error} attentionKey={errorAttention} />
            <DialogFooter className="gap-2 sm:gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setTarget(null)}>
                Cancel
              </Button>
              <Button disabled={!canSubmit} onClick={() => void submit()}>
                {busy ? "Recording..." : target?.mode === "pick" ? "Take this refund back" : "Record the answer"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
