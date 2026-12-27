"use client";

import { useEffect, useState } from "react";

import { PolicyFeedback } from "@/components/admin/booking-policies/policy-feedback";
import { useClubTime } from "@/components/club-time-provider";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Radio } from "@/components/ui/radio";
import { SecretInput } from "@/components/ui/secret-input";
import {
  BOUNCE_MAILBOX_LIMITS,
  type BounceMailboxDraft,
  type BounceMailboxStatus,
} from "@/lib/email/bounce-mailbox-settings-shared";
import {
  BOUNCE_MAILBOX_GOOGLE_ACCESS,
  BOUNCE_MAILBOX_NO_REDIRECT_URI_ERROR,
  BOUNCE_MAILBOX_OAUTH_LIMITS,
  BOUNCE_MAILBOX_PROVIDER_LABEL,
  BOUNCE_MAILBOX_SIGN_IN_ERRORS,
  BOUNCE_MAILBOX_SIGN_IN_QUERY,
  UNSAVED_GOOGLE_ACCESS,
  isBounceMailboxGoogleAccess,
  isBounceMailboxOAuthProvider,
  isBounceMailboxSignInError,
  leavesGoogleAccess,
  mayNeedRemovalAtGoogle,
  staysUntilDismissed,
  type BounceMailboxGoogleAccess,
  type BounceMailboxOAuthProvider,
  type BounceMailboxSignInMethod,
} from "@/lib/email/bounce-mailbox-oauth-shared";

/**
 * #5518: the bounce mailbox card's parts for a Google Workspace or Gmail, or
 * Microsoft 365 or Outlook, mailbox, and the last-check line every mailbox
 * shows: the form's draft, the sign-in method chooser, the club's app fields,
 * the connected summary, and the sign-in callback's result. The card itself,
 * its loading and saving, is `bounce-mailbox-section.tsx`.
 */
/**
 * The form: the stored fields, a password or client secret typed this edit
 * (never loaded), and for a Google or Microsoft mailbox (#5518) the club's app.
 */
export type Draft = BounceMailboxDraft & {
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

/** Set in this tab just before it goes to the provider, so only a sign-in it started shows a result. */
const SIGN_IN_STARTED_KEY = "bounce-mailbox-sign-in-started";

/** Note that this tab is about to start a sign-in at the provider. */
export function markSignInStarted(): void {
  window.sessionStorage.setItem(SIGN_IN_STARTED_KEY, "1");
}

type SignInResult = {
  success: string;
  error: string;
  /** Google gave this sign-in access and it was not saved, so someone may have to remove it (ALP-1172). */
  unsavedGoogleAccess: boolean;
  /** What became of the Google access that sign-ins, saves and turn-offs removed (ALP-1172). */
  googleAccess: readonly BounceMailboxGoogleAccess[];
};

const NO_SIGN_IN_RESULT: SignInResult = { success: "", error: "", unsavedGoogleAccess: false, googleAccess: [] };

/**
 * What is on show once `answer` arrives. An instruction to remove access by
 * hand stays until it is dismissed: the next change's answer is about another
 * access, or none. Confirmation gives way to the new answer, and is not shown
 * beside an alert that says access may be left.
 */
function withGoogleAnswer(shown: SignInResult["googleAccess"], answer: unknown): SignInResult["googleAccess"] {
  const standing = shown.filter(staysUntilDismissed);
  if (!isBounceMailboxGoogleAccess(answer) || standing.includes(answer)) return standing;
  return standing.some(mayNeedRemovalAtGoogle) && !staysUntilDismissed(answer) ? standing : [...standing, answer];
}

/**
 * The result the sign-in callback put in the address (#5518), read once and
 * then taken out of it, so a reload does not show it again. It is shown only
 * when this tab started a sign-in, and only for the fixed codes, each in this
 * page's own words: anyone can write a link, and a crafted one must not say a
 * mailbox was connected. A load with no result in the address forgets a
 * sign-in this tab started and never came back from, so a crafted link opened
 * later in the tab is not taken for its result.
 */
export function useSignInResult(): SignInResult & {
  /** Drop the sign-in's own message; never an instruction about Google access. */
  clear: () => void;
  clearUnsavedGoogleAccess: () => void;
  clearGoogleAccess: (access: BounceMailboxGoogleAccess) => void;
  /**
   * Show a save's or turn-off's answer in place of the sign-in's result. The
   * instruction for a sign-in that was not saved stays, as no audit entry
   * records which account gave that access.
   */
  showGoogleAccess: (answer: unknown) => void;
} {
  const [result, setResult] = useState<SignInResult>(NO_SIGN_IN_RESULT);
  useEffect(() => {
    const url = new URL(window.location.href);
    const connected = url.searchParams.get(BOUNCE_MAILBOX_SIGN_IN_QUERY.connected);
    const error = url.searchParams.get(BOUNCE_MAILBOX_SIGN_IN_QUERY.error);
    if (connected === null && error === null) {
      window.sessionStorage.removeItem(SIGN_IN_STARTED_KEY);
      return;
    }
    const googleAccess = url.searchParams.get(BOUNCE_MAILBOX_SIGN_IN_QUERY.googleAccess);
    for (const name of Object.values(BOUNCE_MAILBOX_SIGN_IN_QUERY)) url.searchParams.delete(name);
    window.history.replaceState(window.history.state, "", url.toString());
    const startedHere = window.sessionStorage.getItem(SIGN_IN_STARTED_KEY) !== null;
    window.sessionStorage.removeItem(SIGN_IN_STARTED_KEY);
    if (!startedHere) return;
    setResult({
      success: isBounceMailboxOAuthProvider(connected)
        ? `Signed in with ${BOUNCE_MAILBOX_PROVIDER_LABEL[connected]}.`
        : "",
      error: isBounceMailboxSignInError(error) ? BOUNCE_MAILBOX_SIGN_IN_ERRORS[error] : "",
      unsavedGoogleAccess: isBounceMailboxSignInError(error) && leavesGoogleAccess(error),
      googleAccess: withGoogleAnswer([], googleAccess),
    });
  }, []);
  return {
    ...result,
    clear: () => setResult((current) => ({ ...current, success: "", error: "" })),
    clearUnsavedGoogleAccess: () => setResult((current) => ({ ...current, unsavedGoogleAccess: false })),
    clearGoogleAccess: (access) =>
      setResult((current) => ({ ...current, googleAccess: current.googleAccess.filter((shown) => shown !== access) })),
    showGoogleAccess: (answer) =>
      setResult((current) => ({ ...current, success: "", error: "", googleAccess: withGoogleAnswer(current.googleAccess, answer) })),
  };
}

/**
 * The sign-in's own message, then what it and later changes left at Google.
 * Each has its own dismissal, and is an alert when someone may have to remove
 * access by hand. One live region per answer, always there, so that each is
 * announced when it arrives.
 */
export function SignInResultFeedback({ result }: { result: ReturnType<typeof useSignInResult> }) {
  return (
    <>
      <PolicyFeedback error={result.error} success={result.success} onClearError={result.clear} onClearSuccess={result.clear} />
      <PolicyFeedback
        error={result.unsavedGoogleAccess ? UNSAVED_GOOGLE_ACCESS : ""}
        success=""
        onClearError={result.clearUnsavedGoogleAccess}
        onClearSuccess={result.clearUnsavedGoogleAccess}
      />
      {(Object.keys(BOUNCE_MAILBOX_GOOGLE_ACCESS) as BounceMailboxGoogleAccess[]).map((access) => {
        const message = result.googleAccess.includes(access) ? BOUNCE_MAILBOX_GOOGLE_ACCESS[access] : "";
        const isAlert = mayNeedRemovalAtGoogle(access);
        const dismiss = () => result.clearGoogleAccess(access);
        return (
          <PolicyFeedback
            key={access}
            error={isAlert ? message : ""}
            success={isAlert ? "" : message}
            onClearError={dismiss}
            onClearSuccess={dismiss}
          />
        );
      })}
    </>
  );
}

/**
 * What the last check of a saved mailbox found, and how many messages in it
 * were not bounce reports: a count is all the site keeps of that mail.
 */
export function BounceMailboxLastCheck({ status }: { status: BounceMailboxStatus | null }) {
  const method = status?.signIn ?? "PASSWORD";
  const clubTime = useClubTime();
  const lastCheck =
    status?.lastCheckedAt && status.lastCheckOutcome
      ? `Last checked ${clubTime.instantDateTime(new Date(status.lastCheckedAt))}: ${checkOutcomeText(status.lastCheckOutcome, method)}` +
        (status.lastCheckOutcome === "OK" && status.lastBouncesApplied !== null
          ? `, ${status.lastBouncesApplied} ${status.lastBouncesApplied === 1 ? "bounce" : "bounces"} applied.`
          : ".")
      : status?.notReadBecause
        ? "Not checked yet."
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

/** #5518: a connected Google or Microsoft mailbox, as the card shows it outside editing. Never a secret. */
export function BounceMailboxSignedIn({
  provider,
  draft,
  status,
}: {
  provider: BounceMailboxOAuthProvider;
  draft: Draft;
  status: BounceMailboxStatus | null;
}) {
  return (
    <>
      <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[12rem_1fr]">
        <dt className="font-medium">Signed in with</dt>
        <dd>{BOUNCE_MAILBOX_PROVIDER_LABEL[provider]}</dd>
        <dt className="font-medium">Mailbox</dt>
        <dd>{draft.username}</dd>
        <dt className="font-medium">Folder</dt>
        <dd>{draft.folder}</dd>
        <dt className="font-medium">App client id</dt>
        <dd className="break-all">{status?.oauth?.clientId ?? "Not saved"}</dd>
        {provider === "MICROSOFT" ? (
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
  );
}

export type DraftFieldsProps = {
  draft: Draft;
  setDraft: (patch: Partial<Draft>) => void;
  status: BounceMailboxStatus | null;
};

/** #5518: which way the site signs in to the mailbox, while editing. */
export function BounceMailboxMethodChooser({ draft, setDraft }: Pick<DraftFieldsProps, "draft" | "setDraft">) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">How the site signs in to the mailbox</legend>
      {(Object.keys(METHOD_LABEL) as BounceMailboxSignInMethod[]).map((method) => (
        <label key={method} className="flex items-center gap-2 text-sm">
          <Radio
            name="bounce-mailbox-method"
            checked={draft.method === method}
            onChange={() => setDraft({ method })}
          />
          {METHOD_LABEL[method]}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * #5518: the club's Google or Microsoft app, while editing: the redirect URI
 * to register, its client id and secret, and for Microsoft its directory. The
 * secret is typed, never shown back, and may be left out for the app already
 * connected.
 */
export function BounceMailboxOAuthFields({
  provider,
  draft,
  setDraft,
  status,
  sameAppConnected,
}: DraftFieldsProps & { provider: BounceMailboxOAuthProvider; sameAppConnected: boolean }) {
  return (
    <div className="space-y-4">
      {status?.oauthRedirectUri ? (
        <>
          <p className="text-sm text-muted-foreground">
            Register an app with {BOUNCE_MAILBOX_PROVIDER_LABEL[provider]} for your club, as the email
            deliverability guide describes, and enter its details here. Its redirect URI must be exactly:
          </p>
          <p className="break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-xs">
            {status.oauthRedirectUri}
          </p>
        </>
      ) : (
        <p className="rounded-md border border-warning-6 bg-warning-3 px-3 py-2 text-sm text-warning-11">
          {BOUNCE_MAILBOX_NO_REDIRECT_URI_ERROR}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="bounce-mailbox-client-id">Client id</Label>
          <Input
            id="bounce-mailbox-client-id"
            value={draft.clientId}
            maxLength={BOUNCE_MAILBOX_OAUTH_LIMITS.clientIdMaxLength}
            autoComplete="off"
            onChange={(e) => setDraft({ clientId: e.target.value })}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="bounce-mailbox-client-secret">Client secret</Label>
          <SecretInput
            id="bounce-mailbox-client-secret"
            revealable
            secretNoun="client secret"
            autoComplete="new-password"
            onValueChange={(clientSecret) => setDraft({ clientSecret })}
          />
          <p className="text-xs text-muted-foreground">
            {sameAppConnected && status?.oauth?.access !== "needs-reentry"
              ? "A client secret is saved. Leave this empty to keep it."
              : "Needed to sign in. It is saved and never shown again."}
          </p>
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {provider === "MICROSOFT" ? (
          <div className="space-y-2">
            <Label htmlFor="bounce-mailbox-tenant">Directory (tenant) id or domain</Label>
            <Input
              id="bounce-mailbox-tenant"
              value={draft.tenant}
              maxLength={BOUNCE_MAILBOX_OAUTH_LIMITS.tenantMaxLength}
              autoComplete="off"
              placeholder="Leave empty for any account"
              onChange={(e) => setDraft({ tenant: e.target.value })}
            />
          </div>
        ) : null}
        <div className="space-y-2">
          <Label htmlFor="bounce-mailbox-oauth-folder">Folder</Label>
          <Input
            id="bounce-mailbox-oauth-folder"
            value={draft.folder}
            maxLength={BOUNCE_MAILBOX_LIMITS.folderMaxLength}
            onChange={(e) => setDraft({ folder: e.target.value })}
          />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        Sign in as the mailbox bounces come back to. The site reads that mailbox and nothing else of the
        account; it never sends mail through it.
      </p>
    </div>
  );
}
