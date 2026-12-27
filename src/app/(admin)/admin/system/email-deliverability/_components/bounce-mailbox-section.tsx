"use client";

import { useEffectiveIsFullAdmin } from "@/hooks/use-effective-is-full-admin";
import { useState } from "react";

import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { FocusedActionError } from "@/components/focused-action-error";
import { PolicyFeedback } from "@/components/admin/booking-policies/policy-feedback";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Radio } from "@/components/ui/radio";
import { SecretInput } from "@/components/ui/secret-input";
import { useActionFailure } from "@/hooks/use-action-failure";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import {
  loadRefusalFromResponse,
  saveErrorMessage,
  saveRefusalFromResponse,
  useSectionEditState,
} from "@/hooks/use-section-edit-state";
import { ApiRefusalError } from "@/lib/api-error-message";
import {
  BOUNCE_MAILBOX_DEFAULTS,
  BOUNCE_MAILBOX_LIMITS,
  BOUNCE_MAILBOX_NOT_READ,
  BOUNCE_MAILBOX_STANDARD_PORT,
  BOUNCE_MAILBOX_TLS_LABEL,
  type BounceMailboxStatus,
  type BounceMailboxTlsMode,
} from "@/lib/email/bounce-mailbox-settings-shared";
import {
  BOUNCE_MAILBOX_PROVIDER_LABEL,
  BOUNCE_MAILBOX_SIGN_IN_PATH,
  isBounceMailboxOAuthProvider,
  isSameBounceMailboxApp,
} from "@/lib/email/bounce-mailbox-oauth-shared";

import {
  BounceMailboxLastCheck,
  BounceMailboxMethodChooser,
  BounceMailboxOAuthFields,
  BounceMailboxSignedIn,
  SignInResultFeedback,
  markSignInStarted,
  useSignInResult,
  type Draft,
  type DraftFieldsProps,
} from "./bounce-mailbox-sign-in-fields";

const ENDPOINT = "/api/admin/email-bounce-mailbox";
const LOAD_FALLBACK = "Failed to load the bounce mailbox settings";
const SAVE_FALLBACK = "Failed to save the bounce mailbox";
const SAVED_NOT_READ = "The bounce mailbox was saved, but this card could not be read again. Follow any Google instruction shown here, then reload the page.";
const TURN_OFF_FALLBACK = "Failed to turn off bounce reading";
/** A lost reply also loses what Google answered, and a retry has nothing left to say of it (ALP-1172). */
const CHANGE_UNANSWERED =
  "The site could not confirm whether this change was made. If it removed a Google sign-in, the audit log says which account and whether Google confirmed that its access is cancelled. With no entry saying so, treat it as not confirmed. Follow any Google instruction shown here, then reload the page and check what this card shows before you try again.";
const SIGN_IN_ENDPOINT = BOUNCE_MAILBOX_SIGN_IN_PATH;
const SIGN_IN_FALLBACK = "Failed to start the sign-in";
// A bare 403 on the load: a sentence about viewing, not the raw word (#5347).
export const BOUNCE_MAILBOX_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view the bounce mailbox settings. Support view access is required. Refresh the page to see the latest permissions.";

/** Thrown when it is not known whether a change was made. */
class UnansweredChangeError extends ApiRefusalError {}

/**
 * Send a save or a turn-off, and return what became of any Google access it
 * removed. A dropped connection, a reply cut short and a server or proxy error
 * can each follow a change that was made, so none is reported as a failure.
 */
async function sendChange(init: RequestInit, refused: string): Promise<unknown> {
  const res = await fetchWithRecentAuth(ENDPOINT, init).catch(() => null);
  if (res === null || res.status >= 500) throw new UnansweredChangeError(CHANGE_UNANSWERED);
  if (!res.ok) throw await saveRefusalFromResponse(res, refused);
  const answer = (await res.json().catch(() => null)) as { googleAccess?: unknown } | null;
  if (answer === null) throw new UnansweredChangeError(CHANGE_UNANSWERED);
  return answer.googleAccess;
}

/**
 * Send a save or a turn-off and show Google's answer in place of the last one.
 * With no answer the last one goes too, or it would read as this one's.
 */
async function changeMailbox(init: RequestInit, refused: string, showGoogleAccess: (answer: unknown) => void): Promise<void> {
  try {
    showGoogleAccess(await sendChange(init, refused));
  } catch (err) {
    if (err instanceof UnansweredChangeError) showGoogleAccess(null);
    throw err;
  }
}

/** The save's request; an empty password is left out, which keeps the saved one. */
function passwordMailboxRequest(draft: Draft): RequestInit {
  return {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      host: draft.host,
      port: draft.port,
      tls: draft.tls,
      username: draft.username,
      folder: draft.folder,
      ...(draft.password ? { password: draft.password } : {}),
    }),
  };
}

const EMPTY_DRAFT: Draft = {
  host: "",
  username: "",
  ...BOUNCE_MAILBOX_DEFAULTS,
  password: "",
  configured: false,
  method: "PASSWORD",
  clientId: "",
  clientSecret: "",
  tenant: "",
};

function toDraft(payload: BounceMailboxStatus): Draft {
  return payload.settings
    ? {
        ...EMPTY_DRAFT,
        ...payload.settings,
        configured: true,
        method: payload.signIn,
        clientId: payload.oauth?.clientId ?? "",
        tenant: payload.oauth?.tenant ?? "",
      }
    : EMPTY_DRAFT;
}

/** The password mailbox's own fields (#5517): its server, encryption, user name, folder and password. */
function BounceMailboxPasswordFields({ draft, setDraft, status, editing }: DraftFieldsProps & { editing: boolean }) {
  const fieldClass = editing ? "" : "bg-muted text-muted-foreground";
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
        <div className="space-y-2">
          <Label htmlFor="bounce-mailbox-host">Mail server (IMAP)</Label>
          <Input
            id="bounce-mailbox-host"
            value={draft.host}
            maxLength={BOUNCE_MAILBOX_LIMITS.hostMaxLength}
            placeholder="mail.example.org"
            onChange={(e) => setDraft({ host: e.target.value })}
            disabled={!editing}
            className={fieldClass}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="bounce-mailbox-port">Port</Label>
          <Input
            id="bounce-mailbox-port"
            type="number"
            min={1}
            max={65535}
            value={draft.port}
            onChange={(e) => {
              const port = parseInt(e.target.value, 10);
              setDraft({ port: Number.isNaN(port) ? 0 : port });
            }}
            disabled={!editing}
            className={fieldClass}
          />
        </div>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Encryption</legend>
        {(Object.keys(BOUNCE_MAILBOX_TLS_LABEL) as BounceMailboxTlsMode[]).map((mode) => (
          <label key={mode} className="flex items-center gap-2 text-sm">
            <Radio
              name="bounce-mailbox-tls"
              checked={draft.tls === mode}
              onChange={() => setDraft({ tls: mode, port: BOUNCE_MAILBOX_STANDARD_PORT[mode] })}
              disabled={!editing}
            />
            {BOUNCE_MAILBOX_TLS_LABEL[mode]}
          </label>
        ))}
        <p className="text-xs text-muted-foreground">
          The connection is always encrypted; a server that offers neither is refused.
        </p>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="bounce-mailbox-username">User name</Label>
          <Input
            id="bounce-mailbox-username"
            value={draft.username}
            maxLength={BOUNCE_MAILBOX_LIMITS.usernameMaxLength}
            autoComplete="off"
            placeholder="bounces@example.org"
            onChange={(e) => setDraft({ username: e.target.value })}
            disabled={!editing}
            className={fieldClass}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="bounce-mailbox-folder">Folder</Label>
          <Input
            id="bounce-mailbox-folder"
            value={draft.folder}
            maxLength={BOUNCE_MAILBOX_LIMITS.folderMaxLength}
            onChange={(e) => setDraft({ folder: e.target.value })}
            disabled={!editing}
            className={fieldClass}
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="bounce-mailbox-password">Password</Label>
        {editing ? (
          <>
            <SecretInput
              id="bounce-mailbox-password"
              revealable
              secretNoun="password"
              autoComplete="new-password"
              onValueChange={(password) => setDraft({ password })}
            />
            <p className="text-xs text-muted-foreground">
              {status?.password === "set"
                ? "A password is saved. Leave this empty to keep it; it is needed again if you change the server or user name."
                : "Needed to save."}
            </p>
          </>
        ) : (
          <p id="bounce-mailbox-password" className="text-sm text-muted-foreground">
            {status?.password === "set"
              ? "Saved"
              : status?.password === "needs-reentry"
                ? "Saved, but it can no longer be read: enter it again"
                : "Not saved"}
          </p>
        )}
      </div>
    </>
  );
}

/**
 * Admin → Help & system → Email deliverability: the club's bounce mailbox (#5517,
 * INV-INT-048). A club whose mail server sends "delivery failed" messages back
 * to a mailbox names it here, and the bounce job reads it every 30 minutes.
 *
 * The canonical settings section (`docs/ARCHITECTURE.md` → "Admin/member
 * layer"): read-only on mount, Edit → Save/Cancel, dirty-gated Save. Editing is
 * Full Admin only, as the route enforces: the server named here is where the
 * password is sent. The password is write-only: it is typed, never shown back.
 * Save and Turn off need a recent sign-in, so both go through
 * `fetchWithRecentAuth`, which asks the person to confirm and sends again.
 */
export function BounceMailboxSection() {
  const canEditSupport = useAdminAreaEditAccess("support");
  const effectiveFullAdmin = useEffectiveIsFullAdmin();
  const canEdit =
    canEditSupport === undefined ? undefined : canEditSupport && effectiveFullAdmin;
  const [status, setStatus] = useState<BounceMailboxStatus | null>(null);
  const [confirmingTurnOff, setConfirmingTurnOff] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const turnOffFailure = useActionFailure();
  const [startingSignIn, setStartingSignIn] = useState(false);
  const signInFailure = useActionFailure();
  const signInResult = useSignInResult();

  async function loadStatus(signal?: AbortSignal): Promise<Draft> {
    const res = await fetch(ENDPOINT, { signal });
    if (!res.ok) {
      throw await loadRefusalFromResponse(res, LOAD_FALLBACK, BOUNCE_MAILBOX_VIEW_FORBIDDEN_REASON);
    }
    const payload = (await res.json()) as BounceMailboxStatus;
    setStatus(payload);
    return toDraft(payload);
  }

  const section = useSectionEditState<Draft>({
    initial: EMPTY_DRAFT,
    load: loadStatus,
    save: async (draft) => {
      // Google's answer is shown before the status is read again: a read that fails must not lose it.
      await changeMailbox(passwordMailboxRequest(draft), SAVE_FALLBACK, signInResult.showGoogleAccess);
      return loadStatus().catch(() => {
        throw new ApiRefusalError(SAVED_NOT_READ);
      });
    },
    successMessage: "Bounce mailbox saved.",
    loadErrorFallback: LOAD_FALLBACK,
    saveErrorFallback: SAVE_FALLBACK,
    isDirty: (draft, saved) =>
      Boolean(draft.password) ||
      draft.method !== saved.method ||
      draft.host !== saved.host ||
      draft.port !== saved.port ||
      draft.tls !== saved.tls ||
      draft.username !== saved.username ||
      draft.folder !== saved.folder,
  });

  /**
   * Turn reading off, or with no mailbox named, cancel a sign-in that was
   * started and never finished (#5518 review): the same request removes every
   * stored secret, including the client secret that sign-in holds.
   */
  async function turnOff(cancelSignInOnly: boolean) {
    turnOffFailure.clear();
    setTurningOff(true);
    try {
      await changeMailbox({ method: "DELETE" }, TURN_OFF_FALLBACK, signInResult.showGoogleAccess);
      setConfirmingTurnOff(false);
      await section.reload();
      section.setSuccess(
        cancelSignInOnly
          ? "The unfinished sign-in was cancelled and the client secret saved for it removed."
          : "Bounce reading turned off and the saved password or sign-in removed.",
      );
    } catch (err) {
      if (err instanceof UnansweredChangeError) {
        setConfirmingTurnOff(false);
        await section.reload();
      }
      turnOffFailure.fail(saveErrorMessage(err, TURN_OFF_FALLBACK));
    } finally {
      setTurningOff(false);
    }
  }

  /**
   * #5518: send the club's app to the server, which keeps it as a pending
   * sign-in, then go to the provider's sign-in page. The provider sends the
   * browser back to the callback, which returns here with the result.
   */
  async function startSignIn(current: Draft) {
    if (!isBounceMailboxOAuthProvider(current.method)) return;
    signInFailure.clear();
    signInResult.clear();
    setStartingSignIn(true);
    try {
      const res = await fetchWithRecentAuth(SIGN_IN_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: current.method,
          clientId: current.clientId,
          tenant: current.method === "MICROSOFT" && current.tenant.trim() ? current.tenant : null,
          folder: current.folder,
          ...(current.clientSecret ? { clientSecret: current.clientSecret } : {}),
        }),
      });
      if (!res.ok) throw await saveRefusalFromResponse(res, SIGN_IN_FALLBACK);
      const { authorizationUrl } = (await res.json()) as { authorizationUrl: string };
      if (new URL(authorizationUrl).protocol !== "https:") throw new Error(SIGN_IN_FALLBACK);
      // Only now: a refused start, or a cancelled identity check, must not lose what to do about the last one's access.
      signInResult.clearUnsavedGoogleAccess();
      markSignInStarted();
      window.location.assign(authorizationUrl);
    } catch (err) {
      signInFailure.fail(saveErrorMessage(err, SIGN_IN_FALLBACK));
      setStartingSignIn(false);
    }
  }

  const { draft, editing, saving, dirty, error, success } = section;
  /** No mailbox is named, but a sign-in left unfinished still holds a client secret. */
  const unfinishedSignInOnly = draft !== null && !draft.configured && status?.pendingSignIn === true;
  const oauthProvider = isBounceMailboxOAuthProvider(draft?.method) ? draft.method : null;
  /** The app being signed in with is the one already connected, so its saved secret can be kept. */
  const sameAppConnected =
    oauthProvider !== null &&
    draft !== null &&
    isSameBounceMailboxApp(
      { signIn: status?.signIn, clientId: status?.oauth?.clientId, tenant: status?.oauth?.tenant },
      { provider: oauthProvider, clientId: draft.clientId, tenant: draft.tenant },
    );

  const frame = (
    <>
      <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
        You can see the bounce mailbox but not change it. Only a Full Admin can, because the password is sent to the
        server named here.
      </AdminViewOnlySectionBanner>
      <PolicyFeedback
        error={error}
        success={success}
        onClearError={() => section.setError("")}
        onClearSuccess={() => section.setSuccess("")}
      />
      <SignInResultFeedback result={signInResult} />
      <FocusedActionError
        id="bounce-mailbox-turn-off-error"
        error={turnOffFailure.error}
        attentionKey={turnOffFailure.attentionKey}
      />
      <FocusedActionError
        id="bounce-mailbox-sign-in-error"
        error={signInFailure.error}
        attentionKey={signInFailure.attentionKey}
      />
    </>
  );

  if (section.loading || !draft) {
    return (
      <div>
        {frame}
        {section.loading ? <div className="py-8 text-center text-sm text-muted-foreground">Loading...</div> : null}
      </div>
    );
  }

  return (
    <div>
      {frame}
      <Card {...section.sectionRegionProps}>
        <CardHeader className="flex flex-row items-start justify-between gap-3">
          <div>
            <CardTitle headingLevel={2} {...section.titleProps}>Bounce mailbox</CardTitle>
            <CardDescription>
              If your mail server sends &ldquo;delivery failed&rdquo; messages back to a mailbox, name it here. Every 30
              minutes the club&rsquo;s live site reads it and stops emailing an address that bounces (at once for a
              permanent failure, from the second for a temporary one). It marks each bounce report it has handled as read and changes
              nothing else: other mail there is left as it was, and only counted. A Google Workspace or Gmail, or
              Microsoft 365 or Outlook, mailbox signs in through your club&rsquo;s own app with that provider instead
              of a password. Clubs sending through Amazon SES get bounces from SES and do not need this. Spam
              complaints are not reported this way.
            </CardDescription>
          </div>
          {!editing && (
            <ViewOnlyActionButton
              canEdit={canEdit}
              describeReason={false}
              variant="outline"
              size="sm"
              onClick={section.startEditing}
              {...section.editTriggerProps}
            >
              {draft.configured ? "Edit" : "Set up"}
            </ViewOnlyActionButton>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Not on an unused card: a club without a bounce mailbox has nothing to be told. */}
          {status?.notReadBecause && (draft.configured || editing) ? (
            <p className="rounded-md border border-warning-6 bg-warning-3 px-3 py-2 text-sm text-warning-11">
              {BOUNCE_MAILBOX_NOT_READ[status.notReadBecause]}
            </p>
          ) : null}
          {!draft.configured && !editing ? (
            <div className="space-y-1 text-sm text-muted-foreground">
              <p>No bounce mailbox is set up, so bounces are not read.</p>
              {unfinishedSignInOnly ? (
                <p>
                  A Google or Microsoft sign-in was started and not finished. The client secret entered for it stays
                  saved until a sign-in finishes or it is cancelled.
                </p>
              ) : null}
            </div>
          ) : !editing && oauthProvider ? (
            <BounceMailboxSignedIn provider={oauthProvider} draft={draft} status={status} />
          ) : (
            <>
              {editing ? <BounceMailboxMethodChooser draft={draft} setDraft={section.setDraft} /> : null}
              {oauthProvider ? (
                <BounceMailboxOAuthFields
                  provider={oauthProvider}
                  draft={draft}
                  setDraft={section.setDraft}
                  status={status}
                  sameAppConnected={sameAppConnected}
                />
              ) : (
                <BounceMailboxPasswordFields draft={draft} setDraft={section.setDraft} status={status} editing={editing} />
              )}
              {draft.configured && !editing ? <BounceMailboxLastCheck status={status} /> : null}
            </>
          )}

          {editing && (
            <div className="flex gap-3">
              {oauthProvider ? (
                <ViewOnlyActionButton
                  canEdit={canEdit}
                  describeReason={false}
                  onClick={() => void startSignIn(draft)}
                  disabled={!draft.clientId.trim() || startingSignIn || !status?.oauthRedirectUri}
                >
                  {startingSignIn ? "Opening the sign-in..." : `Sign in with ${BOUNCE_MAILBOX_PROVIDER_LABEL[oauthProvider]}`}
                </ViewOnlyActionButton>
              ) : (
                <ViewOnlyActionButton
                  canEdit={canEdit}
                  describeReason={false}
                  onClick={() => void section.save()}
                  disabled={!dirty || saving}
                >
                  {saving ? "Saving..." : "Save"}
                </ViewOnlyActionButton>
              )}
              <Button variant="outline" onClick={section.cancelEditing} disabled={saving || startingSignIn}>
                Cancel
              </Button>
            </div>
          )}

          {!editing && (draft.configured || unfinishedSignInOnly) && canEdit ? (
            confirmingTurnOff ? (
              <div className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted px-3 py-2 text-sm">
                <span>
                  {unfinishedSignInOnly
                    ? "Cancel the unfinished sign-in and remove the client secret saved for it?"
                    : oauthProvider
                      ? "Stop reading bounces and remove the saved sign-in?"
                      : "Stop reading bounces and remove the saved password?"}
                </span>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => void turnOff(unfinishedSignInOnly)}
                  disabled={turningOff}
                >
                  {unfinishedSignInOnly
                    ? turningOff
                      ? "Cancelling..."
                      : "Cancel sign-in"
                    : turningOff
                      ? "Turning off..."
                      : "Turn off"}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setConfirmingTurnOff(false)} disabled={turningOff}>
                  Keep it
                </Button>
              </div>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setConfirmingTurnOff(true)}>
                {unfinishedSignInOnly ? "Cancel the unfinished sign-in" : "Turn off bounce reading"}
              </Button>
            )
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
