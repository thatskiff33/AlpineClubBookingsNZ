"use client";

import { useEffectiveIsFullAdmin } from "@/hooks/use-effective-is-full-admin";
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
import { saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state";
import { requireInstant } from "@/lib/club-time";
import type { MailFeedbackSecretState } from "@/lib/email/mail-feedback/credentials";
import type { MailFeedbackSetup, UnusedMailFeedbackSecret } from "@/lib/email/mail-feedback/setup";
import type { RelayMailService } from "@/lib/email/provider-message-id";

const CREDENTIALS_URL = "/api/admin/integrations/credentials";
const REMOVE_URL = "/api/admin/integrations/mail-feedback/credentials";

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
      "In SendGrid, open Settings, Mail Settings, Event Webhook: add the address below, select Bounced and Spam Reports, switch on Signed Event Webhook, save, and copy the verification key it shows.",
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
 * Remove one stored webhook secret (Full Admin, recently signed in). It names
 * the version the page was shown, so a secret someone has since replaced is
 * left alone. Null when removed, or why not.
 */
async function removeStoredSecret(credentialKey: string, version: string): Promise<string | null> {
  const fallback = "Could not remove the stored secret.";
  try {
    const query = new URLSearchParams({ key: credentialKey, version });
    const res = await fetchWithRecentAuth(`${REMOVE_URL}?${query}`, { method: "DELETE" });
    return res.ok ? null : saveErrorMessage(await saveRefusalFromResponse(res, fallback), fallback);
  } catch {
    return fallback;
  }
}

/**
 * The Email Deliverability page's "Bounce and complaint reports" cards.
 *
 * - For a relay service the club declares (`EMAIL_RELAY_SERVICE`): whether its
 *   webhook is connected, the address to give the service, a write-only field
 *   for the secret, and a way to remove it (Full Admin).
 * - Whatever the delivery mode: every stored secret for a service that is not
 *   the declared one, each with a way to remove it. Such a secret lets nothing
 *   in, but it is never left stored unseen.
 *
 * Otherwise nothing for SES (reports come through SNS) or a capture mailbox.
 */
export function MailFeedbackCard({ setup }: { setup: MailFeedbackSetup }) {
  return (
    <>
      {setup.kind === "relay-undeclared" ? (
        <Card>
          <CardHeader>
            <CardTitle headingLevel={2}>Bounce and complaint reports</CardTitle>
            <CardDescription>
              Email goes out through an SMTP relay that does not say which mail service it is, so bounces
              and spam complaints are not read. If it is SMTP2GO, Mailgun, Postmark, SendGrid or Resend,
              set EMAIL_RELAY_SERVICE to its name in the deployment settings, then connect it here.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : null}
      {setup.kind === "relay" ? <RelayServiceCard setup={setup} /> : null}
      {setup.unusedSecrets.length > 0 ? <UnusedSecretsCard secrets={setup.unusedSecrets} /> : null}
    </>
  );
}

function UnusedSecretsCard({ secrets }: { secrets: UnusedMailFeedbackSecret[] }) {
  const clubTime = useClubTime();
  const { data: session } = useSession();
  const canWrite = useEffectiveIsFullAdmin();
  const [remaining, setRemaining] = useState(secrets);
  const [removing, setRemoving] = useState<string | null>(null);
  const [success, setSuccess] = useState("");
  const removeFailure = useActionFailure();
  const { fail: failRemove, clear: clearRemoveFailure } = removeFailure;

  const onRemove = useCallback(
    async (secret: UnusedMailFeedbackSecret) => {
      clearRemoveFailure();
      setSuccess("");
      setRemoving(secret.credentialKey);
      const error = await removeStoredSecret(secret.credentialKey, secret.version);
      setRemoving(null);
      if (error) {
        failRemove(error);
        return;
      }
      setRemaining((current) => current.filter((other) => other.credentialKey !== secret.credentialKey));
      setSuccess(`Removed the stored secret for ${secret.serviceLabel}.`);
    },
    [clearRemoveFailure, failRemove],
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Stored secrets for mail services not in use</CardTitle>
        <CardDescription>
          A webhook secret is stored for a mail service the club&apos;s email does not go through. Reports
          from that service are refused, whatever is stored. Remove a secret the club no longer needs.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {session?.user && !canWrite ? (
          <AdminViewOnlyNotice canEdit={false}>Only a Full Admin can remove a stored secret.</AdminViewOnlyNotice>
        ) : null}
        {remaining.length > 0 ? (
          <ul className="space-y-2">
            {remaining.map((secret) => (
              <li key={secret.credentialKey} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  <span className="font-medium text-foreground">{secret.serviceLabel}</span>{" "}
                  <span className="text-muted-foreground">
                    {secret.state === "needs_reentry" ? "can no longer be read, " : ""}
                    last set {clubTime.instantDateTime(requireInstant(secret.setAt))}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canWrite || removing !== null}
                  onClick={() => void onRemove(secret)}
                >
                  {removing === secret.credentialKey ? "Removing…" : `Remove ${secret.serviceLabel} secret`}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        <FocusedActionError id="mail-feedback-unused-error" error={removeFailure.error} attentionKey={removeFailure.attentionKey} />
        {success ? (
          <p role="status" className="text-sm text-success">
            {success}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function RelayServiceCard({ setup }: { setup: Extract<MailFeedbackSetup, { kind: "relay" }> }) {
  const clubTime = useClubTime();
  const { data: session } = useSession();
  const canWrite = useEffectiveIsFullAdmin();
  const guide = SERVICE_SETUP[setup.service];

  const [state, setState] = useState<MailFeedbackSecretState>(setup.secretState);
  const [setAt, setSetAt] = useState<string | null>(setup.secretSetAt);
  const [version, setVersion] = useState<string | null>(setup.secretVersion);
  const [value, setValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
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
        const storeFallback = `Could not store the ${guide.secretLabel.toLowerCase()}.`;
        failSave(saveErrorMessage(await saveRefusalFromResponse(res, storeFallback), storeFallback));
        return;
      }
      const saved: { setAt?: string; version?: string } | null = await res.json().catch(() => null);
      setValue("");
      setRevealed(false);
      setState("set");
      setSetAt(saved?.setAt ?? new Date().toISOString());
      setVersion(saved?.version ?? null);
      setSuccess("Saved. It is write-only and never shown again.");
    } catch {
      failSave(`Could not store the ${guide.secretLabel.toLowerCase()}.`);
    } finally {
      setSaving(false);
    }
  }, [clearSaveFailure, failSave, guide.secretLabel, setup.credentialKey, value]);

  const onRemove = useCallback(async () => {
    if (!version) return;
    clearSaveFailure();
    setSuccess("");
    setRemoving(true);
    const error = await removeStoredSecret(setup.credentialKey, version);
    setRemoving(false);
    if (error) {
      failSave(error);
      return;
    }
    setState("not_set");
    setSetAt(null);
    setVersion(null);
    setSuccess(`Removed. Reports from ${setup.serviceLabel} are refused until a new one is saved.`);
  }, [clearSaveFailure, failSave, setup.credentialKey, setup.serviceLabel, version]);

  const fieldId = `mail-feedback-${setup.service}-secret`;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle headingLevel={2}>Bounce and complaint reports from {setup.serviceLabel}</CardTitle>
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
            Only a Full Admin can set or remove the {guide.secretLabel.toLowerCase()}.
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

        <div className="flex flex-wrap gap-2">
          <Button onClick={onSave} disabled={!canWrite || saving || removing}>
            {saving ? "Saving…" : `Save ${guide.secretLabel.toLowerCase()}`}
          </Button>
          {version ? (
            <Button type="button" variant="outline" onClick={onRemove} disabled={!canWrite || saving || removing}>
              {removing ? "Removing…" : `Remove stored ${guide.secretLabel.toLowerCase()}`}
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
