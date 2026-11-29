"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession } from "next-auth/react";

import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { AdminViewOnlyNotice } from "@/components/admin/view-only-action";
import { useClubTime } from "@/components/club-time-provider";
import { FocusedActionError } from "@/components/focused-action-error";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useActionFailure } from "@/hooks/use-action-failure";
import { isFullAdmin } from "@/lib/access-roles";
import { apiErrorMessageFromResponse } from "@/lib/api-error-message";
import { requireInstant } from "@/lib/club-time";
import type { MailFeedbackSecretState } from "@/lib/email/mail-feedback/credentials";
import type { MailFeedbackSetup } from "@/lib/email/mail-feedback/setup";
import type { RelayMailService } from "@/lib/email/provider-message-id";

const CREDENTIALS_URL = "/api/admin/integrations/credentials";

/**
 * #5520: what to switch on in each service and what to enter here, from each
 * service's own documentation (`docs/guides/email-deliverability.md` has the
 * full steps). `password` services do not sign their reports, so the club
 * makes a password that goes in the webhook address.
 */
const SERVICE_SETUP: Readonly<
  Record<RelayMailService, { secretLabel: string; password: boolean; steps: string }>
> = {
  smtp2go: {
    secretLabel: "Webhook password",
    password: true,
    steps:
      "In SMTP2GO, add a webhook with the address below, choose JSON output, and select the bounce and spam events.",
  },
  postmark: {
    secretLabel: "Webhook password",
    password: true,
    steps:
      "In Postmark, open the transactional message stream's webhooks, add the address below, and select Bounce and Spam Complaint.",
  },
  mailgun: {
    secretLabel: "HTTP webhook signing key",
    password: false,
    steps:
      "In Mailgun, add the address below as the webhook for Permanent Failure, Temporary Failure and Spam Complaints, then copy the HTTP webhook signing key from Settings, API Security.",
  },
  sendgrid: {
    secretLabel: "Verification key",
    password: false,
    steps:
      "In SendGrid, open Settings, Mail Settings, Event Webhook: add the address below, select Bounced, Blocked and Spam Reports, switch on Signed Event Webhook, save, and copy the verification key it shows.",
  },
  resend: {
    secretLabel: "Signing secret",
    password: false,
    steps:
      "In Resend, add a webhook with the address below for email.bounced and email.complained, then copy its signing secret (it starts with whsec_).",
  },
};

const STATE_LABEL: Record<MailFeedbackSecretState, string> = {
  set: "Connected",
  not_set: "Not connected",
  needs_reentry: "Re-enter required",
};

const STATE_TONE: Record<MailFeedbackSecretState, string> = {
  set: "bg-success-muted text-success",
  not_set: "bg-muted text-muted-foreground",
  needs_reentry: "bg-danger-muted text-danger",
};

/** 32 random bytes as URL-safe base64: 43 characters that need no escaping in the webhook address. */
function generatePassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The Email Deliverability page's "Bounce and complaint reports" card: for a
 * relay service the club declares (`EMAIL_RELAY_SERVICE`), whether its webhook
 * is connected, the address to give the service, and a write-only field for
 * the secret (Full Admin). Nothing for SES (reports come through SNS) or for a
 * capture mailbox.
 */
export function MailFeedbackCard({ setup }: { setup: MailFeedbackSetup }) {
  if (setup.kind === "relay-undeclared") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Bounce and complaint reports</CardTitle>
          <CardDescription>
            Email goes out through an SMTP relay that does not say which mail service it is, so bounces
            and spam complaints are not read. If it is SMTP2GO, Mailgun, Postmark, SendGrid or Resend,
            set EMAIL_RELAY_SERVICE to its name in the deployment settings, then connect it here.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }
  if (setup.kind !== "relay") return null;
  return <RelayServiceCard setup={setup} />;
}

function RelayServiceCard({ setup }: { setup: Extract<MailFeedbackSetup, { kind: "relay" }> }) {
  const clubTime = useClubTime();
  const { data: session } = useSession();
  const canWrite = session?.user ? isFullAdmin(session.user) : false;
  const guide = SERVICE_SETUP[setup.service];

  const [state, setState] = useState<MailFeedbackSecretState>(setup.secretState);
  const [setAt, setSetAt] = useState<string | null>(setup.secretSetAt);
  const [value, setValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState("");
  const [origin, setOrigin] = useState("");
  const saveFailure = useActionFailure();
  const { fail: failSave, clear: clearSaveFailure } = saveFailure;

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const webhookAddress = guide.password
    ? `${origin.replace(/^(https?:\/\/)/, "$1webhook:<password>@")}${setup.webhookPath}`
    : `${origin}${setup.webhookPath}`;

  const onSave = useCallback(async () => {
    clearSaveFailure();
    setSuccess("");
    const trimmed = value.trim();
    if (!trimmed) {
      failSave(`Enter the ${guide.secretLabel.toLowerCase()} to save it.`);
      return;
    }
    setSaving(true);
    try {
      const res = await fetchWithRecentAuth(CREDENTIALS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "mail-feedback", key: setup.credentialKey, value: trimmed }),
      });
      if (!res.ok) {
        failSave(await apiErrorMessageFromResponse(res, `Could not store the ${guide.secretLabel.toLowerCase()}.`));
        return;
      }
      setValue("");
      setRevealed(false);
      setState("set");
      setSetAt(new Date().toISOString());
      setSuccess("Saved. It is write-only and never shown again.");
    } catch {
      failSave(`Could not store the ${guide.secretLabel.toLowerCase()}.`);
    } finally {
      setSaving(false);
    }
  }, [clearSaveFailure, failSave, guide.secretLabel, setup.credentialKey, value]);

  const fieldId = `mail-feedback-${setup.service}-secret`;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Bounce and complaint reports from {setup.serviceLabel}</CardTitle>
          <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATE_TONE[state]}`}>
            {STATE_LABEL[state]}
          </span>
        </div>
        <CardDescription>
          Once connected, an address that bounces or marks a club email as spam is blocked, the email
          that bounced shows as bounced, and officers are told about a spam complaint.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {state === "needs_reentry" ? (
          <div role="alert" className="rounded-md border border-danger bg-danger-muted px-3 py-2 text-sm text-danger">
            The stored {guide.secretLabel.toLowerCase()} can no longer be read (the app encryption key
            changed), so reports are refused until you enter it again below.
          </div>
        ) : null}
        <p className="text-sm text-muted-foreground">{guide.steps}</p>
        <div className="grid gap-1">
          <span className="text-sm font-medium text-foreground">Webhook address</span>
          <code className="break-all rounded-md bg-muted px-2 py-1 text-xs text-foreground">{webhookAddress}</code>
          {guide.password ? (
            <span className="text-xs text-muted-foreground">
              Replace &lt;password&gt; with the webhook password you save here.
            </span>
          ) : null}
        </div>

        {session?.user && !canWrite ? (
          <AdminViewOnlyNotice canEdit={false}>
            Only a Full Admin can set the {guide.secretLabel.toLowerCase()}.
          </AdminViewOnlyNotice>
        ) : null}

        <div className="grid gap-2">
          <Label htmlFor={fieldId}>
            {guide.secretLabel}{" "}
            {setAt ? (
              <span className="text-xs font-normal text-muted-foreground">
                (last set {clubTime.instantDateTime(requireInstant(setAt))})
              </span>
            ) : null}
          </Label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={fieldId}
              type={revealed ? "text" : "password"}
              autoComplete="new-password"
              className="min-w-0 flex-1"
              value={value}
              disabled={!canWrite || saving}
              onChange={(event) => {
                setValue(event.target.value);
                setRevealed(false);
              }}
            />
            {guide.password ? (
              <Button
                type="button"
                variant="secondary"
                disabled={!canWrite || saving}
                onClick={() => {
                  setValue(generatePassword());
                  setRevealed(true);
                }}
              >
                Generate
              </Button>
            ) : null}
          </div>
          {guide.password && revealed ? (
            <span className="text-xs text-muted-foreground">
              Copy this password into the webhook address in {setup.serviceLabel} before you save: it is
              not shown again.
            </span>
          ) : null}
        </div>

        <FocusedActionError id={`${fieldId}-error`} error={saveFailure.error} attentionKey={saveFailure.attentionKey} />
        {success ? (
          <p role="status" className="text-sm text-success">
            {success}
          </p>
        ) : null}

        <Button onClick={onSave} disabled={!canWrite || saving}>
          {saving ? "Saving…" : `Save ${guide.secretLabel.toLowerCase()}`}
        </Button>
      </CardContent>
    </Card>
  );
}
