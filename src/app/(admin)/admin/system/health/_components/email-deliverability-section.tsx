"use client";

import { useState } from "react";
import Link from "next/link";
import { Mail, CheckCircle, RotateCcw } from "lucide-react";
import { useConfirm } from "@/components/confirm-dialog";
import { AdminViewOnlyNotice } from "@/components/admin/view-only-action";
import { Button } from "@/components/ui/button";
import {
  ADMIN_VIEW_ONLY_ACTION_REASON,
  useAdminAreaEditAccess,
} from "@/hooks/use-admin-area-edit-access";
import { useClubTime } from "@/components/club-time-provider";
import { adminHref } from "@/lib/admin-hubs";
import {
  saveErrorMessage,
  saveRefusalFromBody,
  saveRefusalFromResponse,
} from "@/hooks/use-section-edit-state";
import { buildBookingDetailPath } from "@/lib/booking-email-contract";
import { checkBeforeSendingAgain, mayOrMayNotHaveBeenDelivered } from "@/lib/email/interrupted-email-wording";
import { StatusBadge, formatDate } from "./shared";
import type { HealthData } from "./types";

const CLEAR_SUPPRESSION_FALLBACK = "Failed to clear suppression";
const ARCHIVE_FALLBACK = "Failed to archive exhausted email failure";
const RETRY_FALLBACK = "Failed to hand the email back to the retry job";
const REISSUE_FALLBACK = "Failed to reissue token email";

type ExhaustedEmailFailure = HealthData["emailFailures"]["failures"][number];

/**
 * Why a row without **Try again** cannot be resent from this screen, and where
 * to act instead. Only rows that still hold a copy of their message can be
 * handed back to the retry job (#4963).
 */
const NO_RESEND_GUIDANCE: Record<
  Exclude<ExhaustedEmailFailure["recovery"], "retry" | "fresh_copy">,
  string
> = {
  address_blocked:
    "This address is blocked after a bounce or complaint, so nothing can be sent to it from here. If the member asks to receive email again, clear its suppression under Active suppressions above; this row then shows whatever can still be done for it, which may be nothing.",
  token_reissue:
    "No copy of this message was kept because it held a single-use link, so it can't be resent from here. Reissue it from Token Email Recovery above.",
  sensitive:
    "No copy of this message was kept because it held a sign-in link, door code or payment link, so it can't be resent from here. Contact the member directly, using the booking or member link where one is shown.",
  retired:
    "This message can't be resent from here: no copy of it was kept, its recipient was hidden in the log, the booking it was about has been deleted, or it was retired for safety (such as an old booking email that names no booking). Follow the failure reason, and contact the member directly if they still need it.",
};

/**
 * #5298 (INV-INT-043): a send the app stopped part-way through: ask `who`
 * `before` a second copy goes, in the words every other screen uses (ALP-1141).
 */
const unconfirmedDeliveryNote = (who: string, before: string) =>
  `May already have been delivered. ${mayOrMayNotHaveBeenDelivered()} ${checkBeforeSendingAgain(who, before)}`;

/** What **Try again** asks; #5298: it warns of a duplicate when the recipient may already have it. */
function tryAgainDescription(to: string, deliveryUnconfirmed: boolean): string {
  const handBack =
    "It is handed back to the email retry job and goes out on its next run, usually within 30 minutes. The job checks the recipient, the suppression list and the booking's No emails setting again before it sends.";
  return deliveryUnconfirmed
    ? `${unconfirmedDeliveryNote(to, "you try again")} ${handBack}`
    : handBack;
}

function EmailFailureLinks({ failure }: { failure: ExhaustedEmailFailure }) {
  if (!failure.bookingId && !failure.bookingRecipientMemberId) return null;

  return (
    <p className="col-span-full flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {failure.bookingId ? (
        failure.bookingExists ? (
          <Link
            href={buildBookingDetailPath(failure.bookingId)}
            className="text-primary hover:underline"
          >
            Open booking
          </Link>
        ) : (
          <span className="text-muted-foreground">Booking no longer exists</span>
        )
      ) : null}
      {failure.bookingRecipientMemberId ? (
        <Link
          href={adminHref("member-detail", { id: failure.bookingRecipientMemberId })}
          className="text-primary hover:underline"
        >
          Open member
        </Link>
      ) : null}
    </p>
  );
}

export function EmailDeliverabilitySection({
  emailDeliverability,
  emailFailures,
  adminAlertDelivery,
  tokenEmailRecovery,
  onRefresh,
  onError,
}: {
  emailDeliverability: HealthData["emailDeliverability"];
  emailFailures: HealthData["emailFailures"];
  adminAlertDelivery: HealthData["adminAlertDelivery"];
  tokenEmailRecovery: HealthData["tokenEmailRecovery"];
  onRefresh: () => Promise<void> | void;
  onError: (message: string) => void;
}) {
  // Bounce, failure and escalation stamps are real INSTANTS, shown in the
  // club's persisted zone (CT-4, #2870; INV-CONFIG-002).
  const clubTime = useClubTime();
  // Clear-suppression, reissue, retry and archive write support-area email routes; a
  // view-only support admin browses deliverability but cannot act (#1997).
  const canEdit = useAdminAreaEditAccess("support");
  const [clearingSuppressionId, setClearingSuppressionId] = useState<string | null>(null);
  const [reviewingEmailFailureId, setReviewingEmailFailureId] = useState<string | null>(null);
  const [requeueingEmailFailureId, setRequeueingEmailFailureId] = useState<string | null>(null);
  const [reissuingTokenEmailId, setReissuingTokenEmailId] = useState<string | null>(null);
  const { confirm, prompt, confirmDialog } = useConfirm();

  async function clearSuppression(id: string, email: string) {
    if (!canEdit) return;
    if (!(await confirm({ title: `Clear email suppression for ${email}?` }))) {
      return;
    }

    setClearingSuppressionId(id);
    try {
      const res = await fetch(`/api/admin/email-suppressions/${id}/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Reviewed from admin health dashboard" }),
      });
      if (!res.ok) throw await saveRefusalFromResponse(res, CLEAR_SUPPRESSION_FALLBACK);
      await onRefresh();
    } catch (err) {
      onError(saveErrorMessage(err, CLEAR_SUPPRESSION_FALLBACK));
    } finally {
      setClearingSuppressionId(null);
    }
  }

  async function archiveEmailFailure(id: string, to: string) {
    if (!canEdit) return;
    const reason = await prompt({
      title: `Archive exhausted email failure for ${to}?`,
      inputLabel: "Reason",
      defaultValue: "Reviewed from admin health dashboard",
      confirmLabel: "Archive",
    });
    if (reason === null) {
      return;
    }

    setReviewingEmailFailureId(id);
    try {
      const res = await fetch(`/api/admin/email-failures/${id}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      });
      if (!res.ok) throw await saveRefusalFromResponse(res, ARCHIVE_FALLBACK);
      await onRefresh();
    } catch (err) {
      onError(saveErrorMessage(err, ARCHIVE_FALLBACK));
    } finally {
      setReviewingEmailFailureId(null);
    }
  }

  async function requeueEmailFailure(id: string, to: string, deliveryUnconfirmed: boolean) {
    if (!canEdit) return;
    if (
      !(await confirm({
        title: `Try sending the email to ${to} again?`,
        description: tryAgainDescription(to, deliveryUnconfirmed),
        confirmLabel: "Try again",
      }))
    ) {
      return;
    }

    setRequeueingEmailFailureId(id);
    try {
      const res = await fetch(`/api/admin/email-failures/${id}/retry`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw saveRefusalFromBody(res.status, data, RETRY_FALLBACK);
      await onRefresh();
    } catch (err) {
      onError(saveErrorMessage(err, RETRY_FALLBACK));
    } finally {
      setRequeueingEmailFailureId(null);
    }
  }

  async function reissueTokenEmail(id: string, to: string) {
    if (!canEdit) return;
    if (
      !(await confirm({
        title: `Reissue and resend token email for ${to}?`,
        confirmLabel: "Reissue",
      }))
    ) {
      return;
    }

    setReissuingTokenEmailId(id);
    try {
      const res = await fetch(`/api/admin/email-failures/${id}/reissue-token`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw saveRefusalFromBody(res.status, data, REISSUE_FALLBACK);
      if (Array.isArray(data.emailWarnings) && data.emailWarnings.length > 0) {
        onError(data.emailWarnings.join(" "));
      }
      await onRefresh();
    } catch (err) {
      onError(saveErrorMessage(err, REISSUE_FALLBACK));
    } finally {
      setReissuingTokenEmailId(null);
    }
  }

  return (
    <div className="space-y-6">
      {confirmDialog}
      {!canEdit && (
        <AdminViewOnlyNotice canEdit={canEdit}>
          Your admin role can view email deliverability but cannot clear
          suppressions, reissue, retry, or archive failed emails.
        </AdminViewOnlyNotice>
      )}
      {/* Email Deliverability */}
      <div>
        <h2 className="text-lg font-semibold text-foreground mb-3 flex items-center gap-2">
          <Mail className="h-5 w-5" />
          Email Deliverability
        </h2>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-4">
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Active suppressions</p>
            <p className="text-2xl font-bold text-foreground">
              {emailDeliverability.summary.activeCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Bounces</p>
            <p className="text-2xl font-bold text-danger-11">
              {emailDeliverability.summary.bounceCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Complaints</p>
            <p className="text-2xl font-bold text-danger-11">
              {emailDeliverability.summary.complaintCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Events 24h</p>
            <p className="text-2xl font-bold text-foreground">
              {emailDeliverability.summary.eventsLast24h}
            </p>
          </div>
        </div>

        {emailDeliverability.suppressions.length === 0 ? (
          <div className="bg-card border rounded-lg p-4 text-muted-foreground">
            No active recipient suppressions.
          </div>
        ) : (
          <div className="bg-card border rounded-lg overflow-x-auto">
            <div className="min-w-[760px]">
              <div className="grid grid-cols-[minmax(0,1.7fr)_100px_90px_140px_88px] gap-3 px-4 py-2 text-xs font-medium text-muted-foreground bg-muted border-b">
                <span>Recipient</span>
                <span>Reason</span>
                <span>Events</span>
                <span>Last event</span>
                <span className="text-right">Action</span>
              </div>
              <div className="divide-y">
                {emailDeliverability.suppressions.map((suppression) => (
                  <div
                    key={suppression.id}
                    className="grid grid-cols-[minmax(0,1.7fr)_100px_90px_140px_88px] gap-3 px-4 py-3 text-sm items-center"
                  >
                    <span className="font-medium text-foreground truncate">
                      {suppression.email}
                    </span>
                    <StatusBadge status={suppression.reason} />
                    <span className="text-muted-foreground">{suppression.eventCount}</span>
                    <span className="text-muted-foreground">
                      {formatDate(clubTime, suppression.lastEventAt)}
                    </span>
                    <button
                      onClick={() =>
                        clearSuppression(suppression.id, suppression.email)
                      }
                      disabled={
                        clearingSuppressionId === suppression.id || !canEdit
                      }
                      title={canEdit === false ? ADMIN_VIEW_ONLY_ACTION_REASON : undefined}
                      className="inline-flex justify-self-end items-center gap-1.5 px-2.5 py-1.5 text-xs bg-muted hover:bg-accent rounded-md transition-colors disabled:opacity-50"
                    >
                      <CheckCircle className="h-3.5 w-3.5" />
                      Clear
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Token Email Recovery */}
      <div>
        <h2 className="text-lg font-semibold text-foreground mb-3 flex items-center gap-2">
          <Mail className="h-5 w-5" />
          Token Email Recovery
        </h2>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-4">
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Active failures</p>
            <p className="text-2xl font-bold text-danger-11">
              {tokenEmailRecovery.summary.activeCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Reissued</p>
            <p className="text-2xl font-bold text-foreground">
              {tokenEmailRecovery.summary.reissuedCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Scanned</p>
            <p className="text-2xl font-bold text-foreground">
              {tokenEmailRecovery.summary.scannedCount}
            </p>
          </div>
        </div>

        {tokenEmailRecovery.failures.length === 0 ? (
          <div className="bg-card border rounded-lg p-4 text-muted-foreground">
            No active failed token-bearing lifecycle emails.
          </div>
        ) : (
          <div className="bg-card border rounded-lg overflow-x-auto">
            <div className="min-w-[980px]">
              <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_140px_100px_140px_88px] gap-3 px-4 py-2 text-xs font-medium text-muted-foreground bg-muted border-b">
                <span>Recipient</span>
                <span>Subject</span>
                <span>Template</span>
                <span>Status</span>
                <span>Last attempt</span>
                <span className="text-right">Action</span>
              </div>
              <div className="divide-y">
                {tokenEmailRecovery.failures.map((failure) => (
                  <div
                    key={failure.id}
                    className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_140px_100px_140px_88px] gap-3 px-4 py-3 text-sm items-center"
                  >
                    <span className="font-medium text-foreground truncate">
                      {failure.to}
                    </span>
                    <span className="text-muted-foreground truncate" title={failure.subject}>
                      {failure.subject}
                    </span>
                    <span className="text-muted-foreground truncate">
                      {failure.templateName}
                    </span>
                    <StatusBadge status={failure.status} />
                    <span className="text-muted-foreground">
                      {formatDate(clubTime, failure.lastAttemptAt)}
                    </span>
                    <button
                      onClick={() => reissueTokenEmail(failure.id, failure.to)}
                      disabled={reissuingTokenEmailId === failure.id || !canEdit}
                      title={canEdit === false ? ADMIN_VIEW_ONLY_ACTION_REASON : undefined}
                      className="inline-flex justify-self-end items-center gap-1.5 px-2.5 py-1.5 text-xs bg-muted hover:bg-accent rounded-md transition-colors disabled:opacity-50"
                    >
                      <Mail className="h-3.5 w-3.5" />
                      Reissue
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Exhausted Email Failures */}
      <div>
        <h2 className="text-lg font-semibold text-foreground mb-3 flex items-center gap-2">
          <Mail className="h-5 w-5" />
          Exhausted Email Failures
        </h2>
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 mb-4">
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Total exhausted</p>
            <p className="text-2xl font-bold text-foreground">
              {emailFailures.summary.totalExhaustedCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Active failures</p>
            <p className="text-2xl font-bold text-danger-11">
              {emailFailures.summary.activeCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Archived</p>
            <p className="text-2xl font-bold text-foreground">
              {emailFailures.summary.reviewedCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Retry limit</p>
            <p className="text-2xl font-bold text-foreground">
              {emailFailures.summary.maxAttempts}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Scanned</p>
            <p className="text-2xl font-bold text-foreground">
              {emailFailures.summary.scannedCount}
            </p>
          </div>
        </div>
        {emailFailures.summary.scanCapped ? (
          <p role="note" className="mb-4 text-sm text-muted-foreground">
            This list shows only the newest {emailFailures.summary.scanLimit} of{" "}
            {emailFailures.summary.totalExhaustedCount} exhausted failures. Older
            failures are not included in the active and archived counts.
          </p>
        ) : null}

        {emailFailures.failures.length === 0 ? (
          <div className="bg-card border rounded-lg p-4 text-muted-foreground">
            No active exhausted email failures.
          </div>
        ) : (
          <div className="bg-card border rounded-lg overflow-x-auto">
            <div className="min-w-[1000px]">
              <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.5fr)_140px_90px_140px_184px] gap-3 px-4 py-2 text-xs font-medium text-muted-foreground bg-muted border-b">
                <span>Recipient</span>
                <span>Subject</span>
                <span>Template</span>
                <span>Attempts</span>
                <span>Last attempt</span>
                <span className="text-right">Action</span>
              </div>
              <div className="divide-y">
                {emailFailures.failures.map((failure) => (
                  <div
                    key={failure.id}
                    role="group"
                    aria-label={`Email failure for ${failure.to}`}
                    className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.5fr)_140px_90px_140px_184px] gap-3 px-4 py-3 text-sm items-center"
                  >
                    <span className="font-medium text-foreground truncate">
                      {failure.to}
                    </span>
                    <span className="text-muted-foreground truncate" title={failure.subject}>
                      {failure.subject}
                    </span>
                    <span className="text-muted-foreground truncate">
                      {failure.templateName}
                    </span>
                    <span className="text-muted-foreground">{failure.attempts}</span>
                    <span className="text-muted-foreground">
                      {formatDate(clubTime, failure.lastAttemptAt)}
                    </span>
                    <div className="flex justify-self-end items-center gap-2">
                      {failure.recovery === "retry" ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => requeueEmailFailure(failure.id, failure.to, failure.deliveryUnconfirmed)}
                          disabled={requeueingEmailFailureId === failure.id || !canEdit}
                          title={canEdit === false ? ADMIN_VIEW_ONLY_ACTION_REASON : undefined}
                          className="h-7 gap-1.5 px-2.5"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Try again
                        </Button>
                      ) : null}
                      <button
                        onClick={() => archiveEmailFailure(failure.id, failure.to)}
                        disabled={reviewingEmailFailureId === failure.id || !canEdit}
                        title={canEdit === false ? ADMIN_VIEW_ONLY_ACTION_REASON : undefined}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs bg-muted hover:bg-accent rounded-md transition-colors disabled:opacity-50"
                      >
                        <CheckCircle className="h-3.5 w-3.5" />
                        Archive
                      </button>
                    </div>
                    <EmailFailureRowNotes failure={failure} />
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Admin Alert Delivery Escalations */}
      <div>
        <h2 className="text-lg font-semibold text-foreground mb-3 flex items-center gap-2">
          <Mail className="h-5 w-5" />
          Admin Alert Delivery
        </h2>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-4">
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Undelivered alerts</p>
            <p className="text-2xl font-bold text-danger-11">
              {adminAlertDelivery.summary.recentCount}
            </p>
          </div>
          <div className="bg-card border rounded-lg p-4">
            <p className="text-sm text-muted-foreground">Lookback</p>
            <p className="text-2xl font-bold text-foreground">
              {adminAlertDelivery.summary.lookbackDays}d
            </p>
          </div>
        </div>

        {adminAlertDelivery.escalations.length === 0 ? (
          <div className="bg-card border rounded-lg p-4 text-muted-foreground">
            No recent admin alerts failed for every recipient.
          </div>
        ) : (
          <div className="bg-card border rounded-lg overflow-x-auto">
            <div className="min-w-[780px]">
              <div className="grid grid-cols-[minmax(0,1.4fr)_120px_120px_120px_150px] gap-3 px-4 py-2 text-xs font-medium text-muted-foreground bg-muted border-b">
                <span>Template</span>
                <span>Attempted</span>
                <span>Suppressed</span>
                <span>Failed</span>
                <span>Recorded</span>
              </div>
              <div className="divide-y">
                {adminAlertDelivery.escalations.map((escalation) => (
                  <div
                    key={escalation.id}
                    className="grid grid-cols-[minmax(0,1.4fr)_120px_120px_120px_150px] gap-3 px-4 py-3 text-sm items-center"
                  >
                    <span className="font-medium text-foreground truncate">
                      {escalation.templateName}
                    </span>
                    <span className="text-muted-foreground">
                      {escalation.attemptedRecipientCount}
                    </span>
                    <span className="text-muted-foreground">
                      {escalation.suppressedRecipientCount}
                    </span>
                    <span className="text-muted-foreground">
                      {escalation.failedRecipientCount}
                    </span>
                    <span className="text-muted-foreground">
                      {formatDate(clubTime, escalation.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/*
  The full-width notes under one exhausted-failure row: its booking and member
  links, what to do instead when Try again is not offered (a fresh copy from
  the booking for a token-bearing booking email, otherwise the guidance for its
  recovery kind), and the provider's failure reason.
*/
function EmailFailureRowNotes({ failure }: { failure: ExhaustedEmailFailure }) {
  return (
    <>
      <EmailFailureLinks failure={failure} />
      {failure.deliveryUnconfirmed ? (
        <p className="col-span-full text-xs font-medium text-warning-11">
          {unconfirmedDeliveryNote("them", failure.recovery === "retry" ? "you try again" : "you send it another way")}
        </p>
      ) : null}
      {failure.recovery === "fresh_copy" && failure.freshCopyHref ? (
        <p className="col-span-full text-xs text-muted-foreground">
          This email carries a door code or payment link, so it cannot be retried.{" "}
          <a
            href={failure.freshCopyHref}
            className="font-medium text-primary underline-offset-2 hover:underline"
          >
            Send a fresh copy from the booking
          </a>
        </p>
      ) : failure.recovery !== "retry" && failure.recovery !== "fresh_copy" ? (
        <p className="col-span-full text-xs text-muted-foreground">
          {NO_RESEND_GUIDANCE[failure.recovery]}
        </p>
      ) : null}
      {failure.errorMessage ? (
        <p className="col-span-full text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Failure reason:</span>{" "}
          <span className="whitespace-pre-wrap break-words">{failure.errorMessage}</span>
        </p>
      ) : null}
    </>
  );
}
