"use client";

import { useEffect, useState } from "react";
import { useSession } from "next-auth/react";

import { useClubTime } from "@/components/club-time-provider";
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
import { saveRefusalFromResponse, useSectionEditState } from "@/hooks/use-section-edit-state";
import { isFullAdmin } from "@/lib/access-roles";
import { apiRefusalFromResponse, refusalMessageOr } from "@/lib/api-error-message";
import {
  BOUNCE_MAILBOX_DEFAULTS,
  BOUNCE_MAILBOX_LIMITS,
  BOUNCE_MAILBOX_STANDARD_PORT,
  BOUNCE_MAILBOX_TLS_LABEL,
  type BounceMailboxDraft,
  type BounceMailboxStatus,
  type BounceMailboxTlsMode,
} from "@/lib/email/bounce-mailbox-settings-shared";
import {
  BOUNCE_MAILBOX_OAUTH_LIMITS,
  BOUNCE_MAILBOX_PROVIDER_LABEL,
  BOUNCE_MAILBOX_SIGN_IN_ERRORS,
  BOUNCE_MAILBOX_SIGN_IN_QUERY,
  isBounceMailboxOAuthProvider,
  isBounceMailboxSignInError,
  type BounceMailboxSignInMethod,
} from "@/lib/email/bounce-mailbox-oauth-shared";

const ENDPOINT = "/api/admin/email-bounce-mailbox";
const LOAD_FALLBACK = "Failed to load the bounce mailbox settings";
const SAVE_FALLBACK = "Failed to save the bounce mailbox";
const TURN_OFF_FALLBACK = "Failed to turn off bounce reading";
const SIGN_IN_ENDPOINT = "/api/admin/email-bounce-mailbox/sign-in";
const SIGN_IN_FALLBACK = "Failed to start the sign-in";

/**
 * The form: the stored fields, a password or client secret typed this edit
 * (never loaded), and for a Google or Microsoft mailbox (#5518) the club's app.
 */
type Draft = BounceMailboxDraft & {
  password: string;
  configured: boolean;
  method: BounceMailboxSignInMethod;
  clientId: string;
  clientSecret: string;
  tenant: string;
};

/** How each method reads in the chooser. */
const METHOD_LABEL: Record<BounceMailboxSignInMethod, string> = {
  PASSWORD: "Any mail server, with a password",
  GOOGLE: BOUNCE_MAILBOX_PROVIDER_LABEL.GOOGLE,
  MICROSOFT: BOUNCE_MAILBOX_PROVIDER_LABEL.MICROSOFT,
};

/**
 * One line per outcome the server can record, in the words of the way the
 * mailbox signs in; a new outcome fails to compile until it has one.
 */
function checkOutcomeText(outcome: NonNullable<BounceMailboxStatus["lastCheckOutcome"]>, method: BounceMailboxSignInMethod): string {
  const oauth = isBounceMailboxOAuthProvider(method);
  const text: Record<NonNullable<BounceMailboxStatus["lastCheckOutcome"]>, string> = {
    OK: "read the mailbox",
    UNREACHABLE: oauth ? "could not reach the mailbox's provider, and tries again next time" : "could not reach the mail server",
    SIGN_IN_FAILED: oauth
      ? "could not sign in: the access was removed or has expired, so sign in again"
      : "could not sign in: check the user name and password",
    FOLDER_NOT_FOUND: "could not find the folder",
    // Recorded both when the folder could not be opened and when a read stopped part-way.
    FAILED: "could not finish reading the mailbox, and tries again next time",
  };
  return text[outcome];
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

/**
 * The result the sign-in callback put in the address (#5518), read once and
 * then taken out of it, so a reload does not show it again. Only the fixed
 * codes are shown, each in this page's own words: anyone can write a link.
 */
function useSignInResult(): { success: string; error: string; clear: () => void } {
  const [result, setResult] = useState({ success: "", error: "" });
  useEffect(() => {
    const url = new URL(window.location.href);
    const connected = url.searchParams.get(BOUNCE_MAILBOX_SIGN_IN_QUERY.connected);
    const error = url.searchParams.get(BOUNCE_MAILBOX_SIGN_IN_QUERY.error);
    if (connected === null && error === null) return;
    setResult({
      success: isBounceMailboxOAuthProvider(connected)
        ? `Signed in with ${BOUNCE_MAILBOX_PROVIDER_LABEL[connected]}. The mailbox is read within 30 minutes.`
        : "",
      error: isBounceMailboxSignInError(error) ? BOUNCE_MAILBOX_SIGN_IN_ERRORS[error] : "",
    });
    url.searchParams.delete(BOUNCE_MAILBOX_SIGN_IN_QUERY.connected);
    url.searchParams.delete(BOUNCE_MAILBOX_SIGN_IN_QUERY.error);
    window.history.replaceState(window.history.state, "", url.toString());
  }, []);
  return { ...result, clear: () => setResult({ success: "", error: "" }) };
}

/**
 * What the last check of a saved mailbox found, and how many messages in it
 * were not bounce reports: a count is all the site keeps of that mail.
 */
function BounceMailboxLastCheck({ status }: { status: BounceMailboxStatus | null }) {
  const method = status?.signIn ?? "PASSWORD";
  const clubTime = useClubTime();
  const lastCheck =
    status?.lastCheckedAt && status.lastCheckOutcome
      ? `Last checked ${clubTime.instantDateTime(new Date(status.lastCheckedAt))}: ${checkOutcomeText(status.lastCheckOutcome, method)}` +
        (status.lastCheckOutcome === "OK" && status.lastBouncesApplied !== null
          ? `, ${status.lastBouncesApplied} ${status.lastBouncesApplied === 1 ? "bounce" : "bounces"} applied.`
          : ".")
      : "Not checked yet. The first check runs within 30 minutes.";
  const otherMail = status?.nonBounceMessagesSeen ?? 0;
  const otherMailNote =
    otherMail === 1
      ? "1 message in this mailbox was not a bounce report. It was left as it was."
      : otherMail > 1
        ? `${otherMail} messages in this mailbox were not bounce reports. They were left as they were.`
        : null;
  return (
    <>
      <p
        className={
          status?.lastCheckOutcome && status.lastCheckOutcome !== "OK"
            ? "rounded-md border border-warning-6 bg-warning-3 px-3 py-2 text-sm text-warning-11"
            : "text-sm text-muted-foreground"
        }
      >
        {lastCheck}
      </p>
      {otherMailNote ? <p className="text-sm text-muted-foreground">{otherMailNote}</p> : null}
    </>
  );
}

/**
 * Admin → System → Email deliverability: the club's bounce mailbox (#5517,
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
  const { data: session } = useSession();
  const canEdit =
    canEditSupport === undefined ? undefined : canEditSupport && Boolean(session?.user && isFullAdmin(session.user));
  const [status, setStatus] = useState<BounceMailboxStatus | null>(null);
  const [confirmingTurnOff, setConfirmingTurnOff] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const turnOffFailure = useActionFailure();
  const [startingSignIn, setStartingSignIn] = useState(false);
  const signInFailure = useActionFailure();
  const signInResult = useSignInResult();

  const section = useSectionEditState<Draft>({
    initial: EMPTY_DRAFT,
    load: async (signal) => {
      const res = await fetch(ENDPOINT, { signal });
      if (!res.ok) throw await apiRefusalFromResponse(res, LOAD_FALLBACK);
      const payload = (await res.json()) as BounceMailboxStatus;
      setStatus(payload);
      return toDraft(payload);
    },
    save: async (draft) => {
      const res = await fetchWithRecentAuth(ENDPOINT, {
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
      });
      if (!res.ok) throw await saveRefusalFromResponse(res, SAVE_FALLBACK);
      const payload = (await res.json()) as BounceMailboxStatus;
      setStatus(payload);
      return toDraft(payload);
    },
    successMessage: "Bounce mailbox saved. It is read within 30 minutes.",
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

  async function turnOff() {
    turnOffFailure.clear();
    setTurningOff(true);
    try {
      const res = await fetchWithRecentAuth(ENDPOINT, { method: "DELETE" });
      if (!res.ok) throw await apiRefusalFromResponse(res, TURN_OFF_FALLBACK);
      setConfirmingTurnOff(false);
      await section.reload();
      section.setSuccess("Bounce reading turned off and the saved password or sign-in removed.");
    } catch (err) {
      turnOffFailure.fail(refusalMessageOr(err, TURN_OFF_FALLBACK));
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
      if (!res.ok) throw await apiRefusalFromResponse(res, SIGN_IN_FALLBACK);
      const { authorizationUrl } = (await res.json()) as { authorizationUrl: string };
      if (new URL(authorizationUrl).protocol !== "https:") throw new Error(SIGN_IN_FALLBACK);
      window.location.assign(authorizationUrl);
    } catch (err) {
      signInFailure.fail(refusalMessageOr(err, SIGN_IN_FALLBACK));
      setStartingSignIn(false);
    }
  }

  const { draft, editing, saving, dirty, error, success } = section;
  const oauthProvider = isBounceMailboxOAuthProvider(draft?.method) ? draft.method : null;
  /** The app being signed in with is the one already connected, so its saved secret can be kept. */
  const sameAppConnected =
    oauthProvider !== null &&
    status?.signIn === oauthProvider &&
    status.oauth?.clientId === draft?.clientId.trim() &&
    (oauthProvider !== "MICROSOFT" || (status.oauth?.tenant ?? "") === (draft?.tenant.trim().toLowerCase() ?? ""));
  const fieldClass = editing ? "" : "bg-muted text-muted-foreground";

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
      <PolicyFeedback
        error={signInResult.error}
        success={signInResult.success}
        onClearError={signInResult.clear}
        onClearSuccess={signInResult.clear}
      />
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
              minutes the site reads it and stops emailing an address that bounces (at once for a permanent failure,
              from the second for a temporary one). It marks each bounce report it has handled as read and changes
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
          {!draft.configured && !editing ? (
            <p className="text-sm text-muted-foreground">No bounce mailbox is set up, so bounces are not read.</p>
          ) : !editing && oauthProvider ? (
            <>
              <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[12rem_1fr]">
                <dt className="font-medium">Signed in with</dt>
                <dd>{BOUNCE_MAILBOX_PROVIDER_LABEL[oauthProvider]}</dd>
                <dt className="font-medium">Mailbox</dt>
                <dd>{draft.username}</dd>
                <dt className="font-medium">Folder</dt>
                <dd>{draft.folder}</dd>
                <dt className="font-medium">App client id</dt>
                <dd className="break-all">{status?.oauth?.clientId ?? "Not saved"}</dd>
                {oauthProvider === "MICROSOFT" ? (
                  <>
                    <dt className="font-medium">Directory</dt>
                    <dd>{status?.oauth?.tenant ?? "Any account (common)"}</dd>
                  </>
                ) : null}
                <dt className="font-medium">Access</dt>
                <dd id="bounce-mailbox-access">
                  {status?.oauth?.access === "set"
                    ? "Saved"
                    : status?.oauth?.access === "needs-reentry"
                      ? "Saved, but it can no longer be read: sign in again"
                      : "Not finished: sign in again"}
                </dd>
              </dl>
              <BounceMailboxLastCheck status={status} />
            </>
          ) : (
            <>
              {editing ? (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">How the site signs in to the mailbox</legend>
                  {(Object.keys(METHOD_LABEL) as BounceMailboxSignInMethod[]).map((method) => (
                    <label key={method} className="flex items-center gap-2 text-sm">
                      <Radio
                        name="bounce-mailbox-method"
                        checked={draft.method === method}
                        onChange={() => section.setDraft({ method })}
                      />
                      {METHOD_LABEL[method]}
                    </label>
                  ))}
                </fieldset>
              ) : null}
              {oauthProvider ? (
                <div className="space-y-4">
                  <p className="text-sm text-muted-foreground">
                    Register an app with {BOUNCE_MAILBOX_PROVIDER_LABEL[oauthProvider]} for your club, as the email
                    deliverability guide describes, and enter its details here. Its redirect URI must be exactly:
                  </p>
                  <p className="break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-xs">
                    {status?.oauthRedirectUri}
                  </p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="bounce-mailbox-client-id">Client id</Label>
                      <Input
                        id="bounce-mailbox-client-id"
                        value={draft.clientId}
                        maxLength={BOUNCE_MAILBOX_OAUTH_LIMITS.clientIdMaxLength}
                        autoComplete="off"
                        onChange={(e) => section.setDraft({ clientId: e.target.value })}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="bounce-mailbox-client-secret">Client secret</Label>
                      <SecretInput
                        id="bounce-mailbox-client-secret"
                        revealable
                        secretNoun="client secret"
                        autoComplete="new-password"
                        onValueChange={(clientSecret) => section.setDraft({ clientSecret })}
                      />
                      <p className="text-xs text-muted-foreground">
                        {sameAppConnected && status?.oauth?.access !== "needs-reentry"
                          ? "A client secret is saved. Leave this empty to keep it."
                          : "Needed to sign in. It is saved and never shown again."}
                      </p>
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    {oauthProvider === "MICROSOFT" ? (
                      <div className="space-y-2">
                        <Label htmlFor="bounce-mailbox-tenant">Directory (tenant) id or domain</Label>
                        <Input
                          id="bounce-mailbox-tenant"
                          value={draft.tenant}
                          maxLength={BOUNCE_MAILBOX_OAUTH_LIMITS.tenantMaxLength}
                          autoComplete="off"
                          placeholder="Leave empty for any account"
                          onChange={(e) => section.setDraft({ tenant: e.target.value })}
                        />
                      </div>
                    ) : null}
                    <div className="space-y-2">
                      <Label htmlFor="bounce-mailbox-oauth-folder">Folder</Label>
                      <Input
                        id="bounce-mailbox-oauth-folder"
                        value={draft.folder}
                        maxLength={BOUNCE_MAILBOX_LIMITS.folderMaxLength}
                        onChange={(e) => section.setDraft({ folder: e.target.value })}
                      />
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Sign in as the mailbox bounces come back to. The site reads that mailbox and nothing else of the
                    account; it never sends mail through it.
                  </p>
                </div>
              ) : (
                <>
                  <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
                    <div className="space-y-2">
                      <Label htmlFor="bounce-mailbox-host">Mail server (IMAP)</Label>
                      <Input
                        id="bounce-mailbox-host"
                        value={draft.host}
                        maxLength={BOUNCE_MAILBOX_LIMITS.hostMaxLength}
                        placeholder="mail.example.org"
                        onChange={(e) => section.setDraft({ host: e.target.value })}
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
                          section.setDraft({ port: Number.isNaN(port) ? 0 : port });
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
                          onChange={() => section.setDraft({ tls: mode, port: BOUNCE_MAILBOX_STANDARD_PORT[mode] })}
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
                        onChange={(e) => section.setDraft({ username: e.target.value })}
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
                        onChange={(e) => section.setDraft({ folder: e.target.value })}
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
                          onValueChange={(password) => section.setDraft({ password })}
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
                  disabled={!draft.clientId.trim() || startingSignIn}
                >
                  {startingSignIn
                    ? "Opening the sign-in..."
                    : `Sign in with ${oauthProvider === "GOOGLE" ? "Google" : "Microsoft"}`}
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

          {!editing && draft.configured && canEdit ? (
            confirmingTurnOff ? (
              <div className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted px-3 py-2 text-sm">
                <span>
                  {oauthProvider
                    ? "Stop reading bounces and remove the saved sign-in?"
                    : "Stop reading bounces and remove the saved password?"}
                </span>
                <Button variant="destructive" size="sm" onClick={() => void turnOff()} disabled={turningOff}>
                  {turningOff ? "Turning off..." : "Turn off"}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setConfirmingTurnOff(false)} disabled={turningOff}>
                  Keep it
                </Button>
              </div>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setConfirmingTurnOff(true)}>
                Turn off bounce reading
              </Button>
            )
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
