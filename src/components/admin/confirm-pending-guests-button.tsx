"use client";
import { fetchWithRecentAuth } from "@/components/confirm-its-you";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { NotifyChoiceDialog } from "@/components/admin/notify-choice-dialog";
import { useConfirm } from "@/components/confirm-dialog";
import { BookingNoEmailsNotice } from "@/components/booking-no-emails-notice";
import {
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { formatCents } from "@/lib/utils";
import { FocusedActionError } from "@/components/focused-action-error";
import {
  isPaymentReceivedFinalisationPending,
  isSupersededChargeNotSettled,
  SUPERSEDED_CHARGE_NOT_SETTLED_MESSAGE,
} from "@/lib/payment-recovery-contract";
import { UncoveredNightsQuestion } from "@/components/uncovered-nights-question";
import { uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";
import { useClubFormat } from "@/components/club-format-provider";
import {
  confirmPendingGuestsRefusalSentence,
  confirmPendingGuestsUnconfirmed,
} from "@/components/admin/bed-desk-refusals";

const CAPTURED_CARD_RECOVERY_MESSAGE =
  "The saved card was charged, but the booking could not be finalised yet. Do not charge again. Reload the booking and check its payment status before taking another payment action.";
const CANCELLED_REFUND_RECOVERY_MESSAGE =
  "The booking was cancelled because lodge capacity was no longer available. The saved-card charge was captured, but its refund could not be confirmed and automatic refund recovery is pending. Do not charge again. Reload the booking and check the refund status; contact the lodge administrator if it is not confirmed.";
// #5470: after "Confirm without emailing", when the charge it settled was one the click did not start.
const NOTIFY_CHOICE_NOT_HELD_MESSAGE =
  "Pending guests confirmed. This payment was not started by your click, so the member gets their usual confirmation.";
const NOTIFY_CHOICE_HELD_MESSAGE = "Pending guests confirmed. The member was not emailed.";
// #5681: the other answers after "Confirm without emailing", by what the route read (`notifyChoiceHeld`).
const SETTLED_BY_ANOTHER_NOT_HELD_MESSAGE =
  "Pending guests confirmed. Another payment had already paid this booking, so your choice did not apply and the member gets that payment's usual confirmation.";
const SETTLED_BY_ANOTHER_UNKNOWN_MESSAGE =
  "Pending guests confirmed. Another payment had already paid this booking, so your choice did not apply; that payment's own rules decided whether the member was emailed.";
const PROCESSING_NOT_HELD_SENTENCE =
  "This payment was not started by your click, so the member gets their usual confirmation when it completes.";
const PROCESSING_HELD_SENTENCE =
  "The member will not be emailed when it completes, unless it is handed to the member to pay or an officer confirms it again with emailing on.";
const AWAITING_MEMBER_NOT_HELD_SENTENCE = "The member gets their usual confirmation once they complete it.";
const FINALISATION_HELD_SENTENCE = "The member will not be emailed when the booking is finalised.";
const FINALISATION_NOT_HELD_SENTENCE =
  "This payment was not started by your click, so the member gets their usual confirmation when the booking is finalised.";

/** The route's answers after "Confirm without emailing" that say what happens to the member's email. */
type NotifyChoiceAnswer = "settled" | "settled-by-another" | "processing" | "awaiting-member" | "finalisation-pending";

/**
 * #5470 / #5681: the one place that words whether the member is, or will be,
 * emailed after "Confirm without emailing", from the route's `notifyChoiceHeld`
 * (absent when the route could not tell). Undefined: nothing to add.
 */
function notifyChoiceSentence(answer: NotifyChoiceAnswer, held: boolean | undefined): string | undefined {
  switch (answer) {
    case "settled":
      return held === false ? NOTIFY_CHOICE_NOT_HELD_MESSAGE : NOTIFY_CHOICE_HELD_MESSAGE;
    case "settled-by-another":
      return held === undefined ? SETTLED_BY_ANOTHER_UNKNOWN_MESSAGE : held ? NOTIFY_CHOICE_HELD_MESSAGE : SETTLED_BY_ANOTHER_NOT_HELD_MESSAGE;
    case "processing":
      return held === undefined ? undefined : held ? PROCESSING_HELD_SENTENCE : PROCESSING_NOT_HELD_SENTENCE;
    case "awaiting-member":
      return held === false ? AWAITING_MEMBER_NOT_HELD_SENTENCE : undefined;
    case "finalisation-pending":
      return held === undefined ? undefined : held ? FINALISATION_HELD_SENTENCE : FINALISATION_NOT_HELD_SENTENCE;
  }
}

/** A message with the sentence after it, when there is one. */
function withSentence(message: string, sentence: string | undefined): string {
  return sentence ? `${message} ${sentence}` : message;
}

/** The uncaptured answers (`paymentStatus`) whose charge can still confirm the booking. */
function uncapturedAnswer(paymentStatus: unknown): NotifyChoiceAnswer | null {
  if (paymentStatus === "processing") return "processing";
  if (paymentStatus === "requires_action") return "awaiting-member";
  return null;
}

/** The route's success answer, as far as the toast reads it. */
type ConfirmedAnswer = { notifyChoiceHeld?: boolean; duplicateChargeRefunded?: boolean; message?: string };

/**
 * The toast for a success answer. #5470: "Confirm without emailing" governs
 * only a charge this click started; the route says when it did not
 * (`notifyChoiceHeld: false`). #5681: another payment settled the booking first
 * (`duplicateChargeRefunded` is set), so that payment decided, and the route's
 * `message` says what became of this charge; one not refunded (kept, or its
 * refund failed) is for an admin to check, so it is a warning.
 */
function showConfirmedToast(
  ok: ConfirmedAnswer,
  { noEmails, choiceSentence }: { noEmails: boolean; choiceSentence: (answer: NotifyChoiceAnswer, held: unknown) => string | undefined },
): void {
  const settledByAnother = typeof ok.duplicateChargeRefunded === "boolean";
  const confirmed = noEmails
    ? "Pending guests confirmed. Emails are off for this booking, so nothing was sent."
    : choiceSentence(settledByAnother ? "settled-by-another" : "settled", ok.notifyChoiceHeld) ?? "Pending guests confirmed.";
  const shown = settledByAnother && ok.message ? `${confirmed} ${ok.message}` : confirmed;
  if (ok.duplicateChargeRefunded === false) toast.warning(shown);
  else toast.success(shown);
}

type PaymentRecoveryKind = "finalisation-pending" | "refund-pending" | "charge-returning";

function isCancelledRefundRecovery(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.status === "CANCELLED" &&
    candidate.refunded === false &&
    candidate.refundRecoveryPending === true &&
    candidate.paymentReceived === true
  );
}

interface ConfirmPendingGuestsButtonProps {
  bookingId: string;
  hasSavedPaymentMethod: boolean;
  /**
   * What the route charges the saved card: the booking's worth,
   * `savedCardChargeCents` (#4357, `INV-PAY-119`) - its price plus a change fee
   * recorded on its payment - so the dialog quotes the figure the card is
   * charged, and "no charge" means the route will charge nothing.
   */
  savedCardChargeCents: number;
  /**
   * #2259 honesty rule: the booking's "No emails" switch. With it on, the
   * confirmation email is withheld by the mailer whatever is chosen here, so
   * asking "email the member?" would invite a false belief that they were told.
   * The dialog states the position and confirms down the send-nothing path.
   */
  noEmails?: boolean;
}

/*
  #2160: the view-only explanation lives here, once, at the top of the section —
  announced on arrival and ahead of the controls it explains — instead of on
  each disabled button below. The `role="status"` wrapper is permanently
  mounted so the live region is registered in the accessibility tree before its
  content appears; a region injected already-populated is silently dropped by
  some screen-reader/browser pairings. It sits OUTSIDE the card so the empty
  wrapper an edit-capable admin gets costs no layout.
*/
function ViewOnlyBanner({ canEdit }: { canEdit: ReturnType<typeof useAdminAreaEditAccess> }) {
  return (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
      Your admin role can view this booking but cannot confirm its pending
      guests. Bookings edit access is required.
    </AdminViewOnlySectionBanner>
  );
}

export function ConfirmPendingGuestsButton({
  bookingId,
  hasSavedPaymentMethod,
  savedCardChargeCents,
  noEmails = false,
}: ConfirmPendingGuestsButtonProps) {
  const format = useClubFormat();
  const router = useRouter();
  // Writes /api/admin/bookings/[id]/confirm-pending-guests (bookings area). A
  // view-only bookings admin sees the action disabled (#1997); the notify
  // dialog is unreachable behind it.
  const canEdit = useAdminAreaEditAccess("bookings");
  const { confirm, confirmDialog } = useConfirm();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [errorAttentionVersion, setErrorAttentionVersion] = useState(0);
  const [paymentRecoveryKind, setPaymentRecoveryKind] =
    useState<PaymentRecoveryKind | null>(null);
  // #1769b: the admin's explicit email-choice dialog, shown only when this
  // confirmation would actually send the member a confirmation email.
  const [notifyDialogOpen, setNotifyDialogOpen] = useState(false);

  // `INV-HOST-058`: the nights with no adult the route asked about, and why they are alright.
  const [uncovered, setUncovered] = useState<UncoveredChildNights[] | null>(null);
  const [reason, setReason] = useState("");

  // Mirror the server's branch order: a zero-dollar booking is confirmed at no
  // charge regardless of a card on file; otherwise a saved card is charged, and
  // without one the booking moves to payment-owed.
  const isZeroDollar = savedCardChargeCents === 0;
  const willCharge = !isZeroDollar && hasSavedPaymentMethod;
  // #1769b honesty rule: the confirmation email sends when the booking becomes
  // PAID — the zero-dollar (paid_zero) and charged-card (paid_charged) paths.
  // The priced-without-card path moves to payment-owed and emails no one, so it
  // skips the notify dialog and confirms directly.
  const willEmail = isZeroDollar || hasSavedPaymentMethod;
  const consequence = isZeroDollar
    ? "This will confirm the booking at no charge."
    : hasSavedPaymentMethod
      ? `The member's saved card will be charged ${formatCents(savedCardChargeCents, format)}.`
      : "This will move the booking to payment-owed (no card on file).";

  function showActionError(message: string) {
    setError(message);
    setErrorAttentionVersion((version) => version + 1);
  }

  async function handleConfirm() {
    const confirmed = await confirm({
      title: "Confirm pending guests?",
      description: `${consequence} This locks the non-member guests in and clears the hold so the booking won't be bumped.`,
      confirmLabel: willCharge ? "Charge and confirm" : "Confirm",
    });
    if (!confirmed) return;

    // When a confirmation email would be sent, ask the admin whether to send
    // it; otherwise confirm directly (today's behaviour on the no-email path).
    if (willEmail) {
      setNotifyDialogOpen(true);
      return;
    }
    void performConfirm();
  }

  async function performConfirm(notifyMember?: boolean) {
    setConfirming(true);
    setError("");

    try {
      const res = await fetchWithRecentAuth(
        `/api/admin/bookings/${bookingId}/confirm-pending-guests`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(notifyMember !== undefined ? { notifyMember } : {}),
            ...(uncovered ? { adultSupervisionReason: reason.trim(), adultSupervisionShown: uncovered } : {}),
          }),
        }
      );

      // #5470 / #5681: only "Confirm without emailing" gets a sentence on whether the member is emailed.
      const choiceSentence = (answer: NotifyChoiceAnswer, held: unknown) =>
        notifyMember === false ? notifyChoiceSentence(answer, typeof held === "boolean" ? held : undefined) : undefined;

      if (res.ok) {
        showConfirmedToast(await res.json().catch(() => ({})), { noEmails, choiceSentence });
        router.refresh();
        return;
      }

      const data = await res.json().catch(() => ({}));
      const childNights = uncoveredChildrenAsked(res.status, data);
      if (childNights) {
        // Asked again: the nights changed after the reason was given.
        if (uncovered) showActionError(confirmPendingGuestsRefusalSentence(res.status, data, willCharge));
        setUncovered(childNights);
        setConfirming(false);
        return;
      }
      // #5681: read before the guards below narrow `data` to their own shapes.
      const held: unknown = data.notifyChoiceHeld;
      if (isCancelledRefundRecovery(data)) {
        setPaymentRecoveryKind("refund-pending");
        showActionError(CANCELLED_REFUND_RECOVERY_MESSAGE);
        toast.error(CANCELLED_REFUND_RECOVERY_MESSAGE);
        setConfirming(false);
        // The cancellation is canonical and the refund recovery is durable.
        // Keep that local proof visible if the parent refresh cannot replace
        // this card, and never offer the charge action again from this mount.
        router.refresh();
        return;
      }
      // #4300 (`INV-PAY-138`): before the finalisation check - this charge is
      // going back and the booking still owes, never "charged, do not charge again".
      if (isSupersededChargeNotSettled(data)) {
        setPaymentRecoveryKind("charge-returning");
        showActionError(SUPERSEDED_CHARGE_NOT_SETTLED_MESSAGE);
        toast.error(SUPERSEDED_CHARGE_NOT_SETTLED_MESSAGE);
        setConfirming(false);
        router.refresh();
        return;
      }
      if (isPaymentReceivedFinalisationPending(data)) {
        setPaymentRecoveryKind("finalisation-pending");
        const recoveryMessage = withSentence(CAPTURED_CARD_RECOVERY_MESSAGE, choiceSentence("finalisation-pending", held));
        showActionError(recoveryMessage);
        toast.error(recoveryMessage);
        setConfirming(false);
        // The parent server component removes this card once the canonical
        // booking has advanced. If that refresh cannot complete, the local
        // recovery state deliberately remains visible and blocks another
        // charge.
        router.refresh();
        return;
      }
      const uncaptured = uncapturedAnswer(data.paymentStatus);
      const message =
        data.error === "CAPACITY_EXCEEDED"
          ? "Not enough beds remain for these dates. Use Force confirm to overbook if intended."
          : withSentence(
              confirmPendingGuestsRefusalSentence(res.status, data, willCharge),
              uncaptured ? choiceSentence(uncaptured, held) : undefined,
            );
      showActionError(message);
      toast.error(message);
      setConfirming(false);
    } catch {
      // The request may have reached the server, and a saved card may have been
      // charged: say the outcome is unconfirmed and send the officer to check.
      const message = confirmPendingGuestsUnconfirmed(willCharge);
      showActionError(message);
      toast.error(message);
      setConfirming(false);
    }
  }

  return (
    <div>
      <ViewOnlyBanner canEdit={canEdit} />
      <Card>
      {confirmDialog}
      <CardHeader>
        <CardTitle headingLevel={2}>Confirm pending guests now</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          This booking still has non-member guests on hold. Confirming now locks
          the guests in and clears the hold so the booking won&apos;t be bumped.
          {isZeroDollar
            ? " There is no charge for this booking."
            : hasSavedPaymentMethod
              ? ` The member's saved card will be charged ${formatCents(savedCardChargeCents, format)}.`
              : " There is no saved card, so the booking will move to payment-owed for payment to be arranged separately."}
        </p>
        <FocusedActionError
          id={`confirm-pending-guests-error-${bookingId}`}
          error={error}
          attentionKey={errorAttentionVersion}
          heading={
            paymentRecoveryKind === "refund-pending"
              ? "Booking cancelled - refund recovery pending"
              : paymentRecoveryKind === "finalisation-pending"
                ? "Saved card charged - finalisation unconfirmed"
                : paymentRecoveryKind === "charge-returning"
                  ? "Charge being returned - booking still owes"
                  : undefined
          }
          action={
            paymentRecoveryKind ? (
              <Button type="button" variant="outline" size="sm" onClick={() => router.refresh()}>
                {paymentRecoveryKind === "refund-pending"
                  ? "Reload booking and refund status"
                  : "Reload booking status"}
              </Button>
            ) : undefined
          }
        />
        {uncovered && !paymentRecoveryKind ? (
          <UncoveredNightsQuestion
            id={`confirm-pending-guests-${bookingId}`}
            childNights={uncovered}
            explanation="You can still confirm this booking. Say why it is alright, then confirm again. Your reason and your name are recorded against the booking, and the member can read this reason."
            reasonLabel="Reason"
            reason={reason}
            onReasonChange={setReason}
            disabled={confirming}
          />
        ) : null}
        {!paymentRecoveryKind ? (
          <ViewOnlyActionButton
            canEdit={canEdit}
            describeReason={false}
            onClick={handleConfirm}
            disabled={confirming || (uncovered !== null && !reason.trim())}
          >
            {confirming ? "Confirming..." : uncovered ? "Record the reason and confirm" : "Confirm pending guests"}
          </ViewOnlyActionButton>
        ) : null}
      </CardContent>

      {/* #1769b (#1705 pattern): the admin chooses, per confirmation, whether
          the member is emailed. Both choices confirm the booking identically;
          the choice itself is recorded in the audit log. Shown only when a
          confirmation email would actually be sent.

          #2259: with the booking's "No emails" switch on there is no choice to
          make — the mailer withholds the confirmation either way — so the
          dialog states that and offers only the send-nothing action. */}
      <NotifyChoiceDialog
        open={notifyDialogOpen}
        onOpenChange={setNotifyDialogOpen}
        title={
          noEmails
            ? "Confirm pending guests?"
            : "Email the member about this confirmation?"
        }
        description={
          noEmails ? (
            <>
              The pending guests will be confirmed
              {willCharge ? ", and the saved card charged" : ""}.
            </>
          ) : (
            <>
              The booking will be confirmed either way
              {willCharge ? ", and the saved card is charged regardless" : ""}
              . Choose whether the member receives the standard booking
              confirmation email — your choice is recorded in the audit log.
            </>
          )
        }
        notice={noEmails ? <BookingNoEmailsNotice /> : null}
        actions={
          noEmails
            ? {
                kind: "single",
                action: {
                  label: "Confirm pending guests",
                  variant: "outline",
                  onSelect: () => {
                    setNotifyDialogOpen(false);
                    // #2259 H1: with the switch on, send NO choice at all
                    // rather than notifyMember:false. `false` makes the route
                    // skip the send outright, so the mailer's gate never runs
                    // and no withheld row is recorded — the banner would then
                    // omit the very confirmation the admin just suppressed.
                    // Omitting the flag lets the send be attempted and
                    // WITHHELD, which both produces the audit row and records
                    // honestly that the admin made no choice, because none was
                    // offered.
                    void performConfirm(undefined);
                  },
                },
              }
            : {
                kind: "choice",
                withoutEmail: {
                  label: "Confirm without emailing",
                  variant: "outline",
                  onSelect: () => {
                    setNotifyDialogOpen(false);
                    void performConfirm(false);
                  },
                },
                withEmail: {
                  label: "Confirm and email member",
                  onSelect: () => {
                    setNotifyDialogOpen(false);
                    void performConfirm(true);
                  },
                },
              }
        }
      />
      </Card>
    </div>
  );
}
