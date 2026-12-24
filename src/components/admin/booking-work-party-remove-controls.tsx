"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { BookingNoEmailsNotice, SilentEditPaymentNotice } from "@/components/booking-no-emails-notice";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { useClubFormat } from "@/components/club-format-provider";
import { formatCents } from "@/lib/pricing";
import {
  BOOKING_WORK_PARTY_LOAD_FAILED,
  BOOKING_WORK_PARTY_VIEW_FORBIDDEN,
  WORK_PARTY_PREVIEW_FAILED,
  WORK_PARTY_REMOVE_UNCONFIRMED,
  workPartyRefusalSentence,
} from "@/components/admin/booking-desk-refusals";
import { loadRefusalFromBody, saveErrorMessage, saveRefusalFromBody } from "@/hooks/use-section-edit-state";
import { apiQuestionCodeFromBody, jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";
import {
  WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE,
  WORK_PARTY_FIGURES_CHANGED_CODE,
} from "@/lib/work-party-figures-changed";
import type { WorkPartyCorrectionFigures } from "@/lib/work-party-booking-correction";

/**
 * "Remove from work party" (fork triyder/AlpineClubBookingsNZ#130), beside where Add sits on the admin
 * tools card, for a booking added to the wrong work party or by mistake. The
 * dialog runs the real change as a dry run and shows the new total; the
 * difference is owed on the booking, like any edit that raises the price.
 * Credit already given and refunds already paid are left alone. The figures
 * shown are the figures saved — the route refuses if they moved.
 * Bookings edit; a bookings-view admin sees the button disabled.
 */
export function BookingWorkPartyRemoveControls({
  bookingId,
  workParty,
  noEmails = false,
}: {
  bookingId: string;
  /** The work party the booking is on. */
  workParty: { id: string; name: string };
  /** The booking's "No emails" switch: when on, the member is not emailed. */
  noEmails?: boolean;
}) {
  const canEdit = useAdminAreaEditAccess("bookings");
  const format = useClubFormat();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [figures, setFigures] = useState<WorkPartyCorrectionFigures | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The shared removal rule's refusal, from the GET (`workPartyRemovalEligibility`).
  const [refusal, setRefusal] = useState<string | null>(null);
  const money = (cents: number) => formatCents(cents, format);

  async function send(mode: "preview" | "apply", notify?: boolean) {
    setBusy(true);
    setError("");
    try {
      const res = await fetchWithRecentAuth(`/api/admin/bookings/${bookingId}/work-party`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          mode === "preview"
            ? { mode, action: "remove", workPartyEventId: workParty.id }
            : {
                mode,
                action: "remove",
                workPartyEventId: workParty.id,
                // Silenced: undefined, so the field is dropped and the mailer
                // withholds and records the send (#2259 H1).
                notifyMember: noEmails ? undefined : notify,
                expectedFigures: figures,
              },
        ),
      });
      const body = await readApiErrorBody(res);
      const data = (jsonObjectOrNull(body) ?? {}) as {
        figures?: WorkPartyCorrectionFigures;
        followUpFailed?: boolean;
      };
      if (res.status === 409 && apiQuestionCodeFromBody(res.status, body) === WORK_PARTY_FIGURES_CHANGED_CODE) {
        setFigures(data.figures ?? null);
        setError(saveErrorMessage(saveRefusalFromBody(res.status, body, WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE), WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE));
        return;
      }
      if (!res.ok) {
        setError(workPartyRefusalSentence("remove", mode, res.status, body));
        return;
      }
      if (jsonObjectOrNull(body) === null) {
        // A success reply that cannot be read: a preview has no figures to show, and
        // an apply may have saved.
        setError(mode === "preview" ? WORK_PARTY_PREVIEW_FAILED : WORK_PARTY_REMOVE_UNCONFIRMED);
        return;
      }
      if (mode === "preview") {
        setFigures(data.figures ?? null);
        return;
      }
      setOpen(false);
      toast.success("Booking removed from the work party.");
      if (data.followUpFailed) {
        toast.warning(
          "Saved, but a follow-up step (email or accounting) did not complete. Check the booking.",
        );
      }
      router.refresh();
    } catch {
      // fetch also rejects after a commit, so this cannot say nothing moved.
      setError(mode === "preview" ? `${WORK_PARTY_PREVIEW_FAILED} Check your connection and try again.` : WORK_PARTY_REMOVE_UNCONFIRMED);
    } finally {
      setBusy(false);
    }
  }

  /** Asks the removal rule first, as Add lists its eligibility; previews only when it allows. */
  async function openDialog() {
    setOpen(true);
    setFigures(null);
    setError("");
    setRefusal(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/bookings/${bookingId}/work-party`);
      const body = await readApiErrorBody(res);
      if (!res.ok) {
        // A read: a bare 403 is about viewing, and names the access the route needs.
        setError(loadRefusalFromBody(res.status, body, BOOKING_WORK_PARTY_LOAD_FAILED, BOOKING_WORK_PARTY_VIEW_FORBIDDEN).message);
        return;
      }
      const { removal } = (jsonObjectOrNull(body) ?? {}) as { removal?: { eligible: boolean; reason?: string | null } };
      if (removal && !removal.eligible) {
        setRefusal(removal.reason ?? "This booking can't be removed from its work party.");
        return;
      }
    } catch {
      setError("Could not load this booking's work party. Check your connection and try again.");
      return;
    } finally {
      setBusy(false);
    }
    void send("preview");
  }

  return (
    <div className="space-y-1">
      <ViewOnlyActionButton canEdit={canEdit} variant="outline" size="sm" onClick={openDialog}>
        Remove from work party
      </ViewOnlyActionButton>
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Remove booking from &ldquo;{workParty.name}&rdquo;</DialogTitle>
            <DialogDescription>
              The booking is repriced without the work party&apos;s discount. The
              difference is owed on the booking, like any change that raises the
              price. Credit already given and refunds already paid are not taken
              back.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            {busy && !figures && <p className="text-muted-foreground">Checking the new total…</p>}
            {refusal && (
              <p data-testid="work-party-remove-refusal" className="text-muted-foreground">
                {refusal}
              </p>
            )}
            {figures && (
              <div
                className="space-y-1 rounded-md border p-3"
                data-testid="work-party-remove-figures"
                aria-live="polite"
              >
                <p>
                  New total: <strong>{money(figures.newFinalPriceCents)}</strong>{" "}
                  (was {money(figures.previousFinalPriceCents)})
                </p>
                {figures.billedToOrganiserCents > 0 ? (
                  <p>
                    Invoiced to the group organiser: <strong>{money(figures.billedToOrganiserCents)}</strong>
                  </p>
                ) : (
                  <p>
                    Added to what is owed on the booking:{" "}
                    <strong>{money(figures.priceDiffCents)}</strong>
                  </p>
                )}
                {figures.additionalAmountCents > 0 && (
                  <p>
                    Asked of the member now: <strong>{money(figures.additionalAmountCents)}</strong>
                  </p>
                )}
                {noEmails ? <BookingNoEmailsNotice /> : <SilentEditPaymentNotice />}
              </div>
            )}
            {error && (
              <p role="alert" className="font-medium text-destructive">
                {error}
              </p>
            )}
          </div>
          {/* Three nowrap buttons can outgrow the dialog, so the row wraps
              (gap, not space-x, spaces wrapped rows). */}
          <DialogFooter className="gap-2 sm:flex-wrap sm:space-x-0">
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            {figures ? (
              !noEmails ? (
                <>
                  <Button variant="outline" onClick={() => send("apply", false)} disabled={busy}>
                    Remove without emailing
                  </Button>
                  <Button onClick={() => send("apply", true)} disabled={busy}>
                    {busy ? "Saving…" : "Remove and email member"}
                  </Button>
                </>
              ) : (
                <Button onClick={() => send("apply")} disabled={busy}>
                  {busy ? "Saving…" : "Remove from work party"}
                </Button>
              )
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
