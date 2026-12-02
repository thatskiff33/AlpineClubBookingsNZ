"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { startAuthentication } from "@simplewebauthn/browser";
import { Copy, Fingerprint, KeyRound, Loader2, Mail, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useActionFocusReturn } from "@/hooks/use-scroll-to-feedback";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { FocusedActionError } from "@/components/focused-action-error";
import { OptionCard, OptionCardGroup } from "@/components/ui/option-card";
import { useQrDataUrl } from "@/hooks/use-qr-data-url";
import { apiErrorMessageFromResponse } from "@/lib/api-error-message";
import { RetiredRecoveryCodesNotice } from "@/components/retired-recovery-codes-notice";
import { PROFILE_SECURITY_HREF } from "@/lib/second-factor-enrolment";

type EnrollMethod = "TOTP" | "EMAIL";
type VerifyMethod = "TOTP" | "EMAIL" | "RECOVERY";

type TotpSetup = {
  secret: string;
  otpauthUrl: string;
  issuer: string;
  label: string;
};

// Start a fresh document at the destination already resolved by the server.
// Both successful exits share this policy; keep private invite paths out of DOM attributes.
function completeTwoFactorSignIn(callbackUrl: string) {
  window.location.replace(callbackUrl);
}

function RecoveryCodes({
  callbackUrl,
  codes,
}: {
  callbackUrl: string;
  codes: string[];
}) {
  const [copied, setCopied] = useState(false);

  async function copyCodes() {
    await navigator.clipboard.writeText(codes.join("\n"));
    setCopied(true);
  }

  return (
    <Card className="w-full max-w-md">
      <CardHeader className="space-y-1">
        <h1 className="sr-only">Save your recovery codes</h1>
        {/* The sr-only h1 above is already this panel's one heading — an
            identical-text CardTitle would double it in the heading list, and
            e2e/two-factor-email.spec.ts and two-factor-navigation.spec.ts
            assert a single "Save your recovery codes" heading. */}
        <CardTitle headingLevel="none">Save your recovery codes</CardTitle>
        <CardDescription>
          Each code works once if your usual two-factor method is unavailable.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-2 rounded-md border bg-muted p-3 font-mono text-sm">
          {codes.map((code) => (
            <div key={code}>{code}</div>
          ))}
        </div>
      </CardContent>
      <CardFooter className="flex flex-col gap-3 sm:flex-row">
        <Button type="button" variant="outline" onClick={() => void copyCodes()}>
          <Copy className="h-4 w-4" />
          {copied ? "Copied" : "Copy"}
        </Button>
        <Button type="button" onClick={() => completeTwoFactorSignIn(callbackUrl)}>
          Continue
        </Button>
      </CardFooter>
    </Card>
  );
}

/**
 * `appOnly` hides the emailed-code option for a required officer sent here by
 * the officer gate: an emailed code never satisfies that rule (#4618).
 */
export function TwoFactorEnrollPanel({
  callbackUrl,
  appOnly = false,
}: {
  callbackUrl: string;
  appOnly?: boolean;
}) {
  const [method, setMethod] = useState<EnrollMethod>("TOTP");
  const [totpSetup, setTotpSetup] = useState<TotpSetup | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [emailSent, setEmailSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const focusReturn = useActionFocusReturn();
  const [error, setError] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const setupQrDataUrl = useQrDataUrl(totpSetup?.otpauthUrl ?? null, 192);
  const canEnroll = !loading && (method !== "TOTP" || totpSetup !== null);

  useEffect(() => {
    if (method !== "TOTP" || totpSetup) return;

    let cancelled = false;
    async function loadSetup() {
      setError("");
      const response = await fetchWithRecentAuth("/api/auth/2fa/totp/setup", {
        credentials: "same-origin",
      });
      if (!response.ok) {
        if (!cancelled) {
          setError(await apiErrorMessageFromResponse(response, "Failed to prepare authenticator setup"));
        }
        return;
      }
      const body = (await response.json()) as TotpSetup;
      if (!cancelled) setTotpSetup(body);
    }

    void loadSetup();
    return () => {
      cancelled = true;
    };
  }, [method, totpSetup]);

  async function sendEmailCode() {
    focusReturn.capture();
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/auth/2fa/email/send", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw new Error(await apiErrorMessageFromResponse(response, "Failed to send code"));
      }
      setEmailSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send code");
    } finally {
      setLoading(false);
      focusReturn.release();
    }
  }

  async function enrollTotp() {
    if (!totpSetup) return;
    focusReturn.capture();
    setLoading(true);
    setError("");
    try {
      const response = await fetchWithRecentAuth("/api/auth/2fa/enroll/totp", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: totpSetup.secret, code: totpCode }),
      });
      if (!response.ok) {
        throw new Error(await apiErrorMessageFromResponse(response, "Invalid code"));
      }
      const body = (await response.json()) as { recoveryCodes: string[] };
      setRecoveryCodes(body.recoveryCodes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Enrollment failed");
    } finally {
      setLoading(false);
      focusReturn.release();
    }
  }

  async function enrollEmail() {
    focusReturn.capture();
    setLoading(true);
    setError("");
    try {
      const response = await fetchWithRecentAuth("/api/auth/2fa/enroll/email", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: emailCode }),
      });
      if (!response.ok) {
        throw new Error(await apiErrorMessageFromResponse(response, "Invalid code"));
      }
      const body = (await response.json()) as { recoveryCodes: string[] };
      setRecoveryCodes(body.recoveryCodes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Enrollment failed");
    } finally {
      setLoading(false);
      focusReturn.release();
    }
  }

  // A real form, so Enter in a code field enrols (#4952). preventDefault keeps
  // the code out of the URL; the guard stops Enter doing what the disabled
  // button would not.
  function submitEnroll(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canEnroll) return;
    void (method === "TOTP" ? enrollTotp() : enrollEmail());
  }

  if (recoveryCodes) {
    return <RecoveryCodes callbackUrl={callbackUrl} codes={recoveryCodes} />;
  }

  return (
    <Card className="w-full max-w-md">
      <CardHeader className="space-y-1">
        <h1 className="sr-only">Set up two-factor authentication</h1>
        {/* Same reasoning as RecoveryCodes above: the sr-only h1 is already
            this panel's one heading with identical text. */}
        <CardTitle headingLevel="none">Set up two-factor authentication</CardTitle>
        <CardDescription>
          Choose how you want to verify future sign-ins.
        </CardDescription>
      </CardHeader>
      <form noValidate onSubmit={submitEnroll}>
        <CardContent className="space-y-5">
          <FocusedActionError id="two-factor-enroll-error" error={error} />

          <OptionCardGroup label="Verification method">
            <OptionCard
              icon={KeyRound}
              title="App"
              selected={method === "TOTP"}
              onSelect={() => setMethod("TOTP")}
            />
            {appOnly ? null : (
              <OptionCard
                icon={Mail}
                title="Email"
                selected={method === "EMAIL"}
                onSelect={() => setMethod("EMAIL")}
              />
            )}
          </OptionCardGroup>
          {appOnly ? (
            // An officer can satisfy the rule with a passkey instead, which is
            // added from the profile security card (#4620 lock-out walk).
            <p className="text-sm text-muted-foreground">
              No authenticator app?{" "}
              <Link href={PROFILE_SECURITY_HREF} className="underline underline-offset-4">
                Add a passkey from your profile
              </Link>{" "}
              instead.
            </p>
          ) : null}

          {method === "TOTP" ? (
            <div className="space-y-4">
              {setupQrDataUrl ? (
                <div className="flex flex-col items-center gap-2">
                  {/* eslint-disable-next-line @next/next/no-img-element -- a QR bitmap
                      drawn in the browser as a data URL; next/image cannot optimise
                      one. */}
                  <img
                    src={setupQrDataUrl}
                    alt="QR code to scan with your authenticator app"
                    className="h-48 w-48 rounded-md border"
                  />
                  <p className="text-center text-sm text-muted-foreground">
                    Scan this QR code with your authenticator app.
                  </p>
                </div>
              ) : null}
              <div className="space-y-2">
                <Label htmlFor="totp-setup-key">Or type this setup key</Label>
                {/* aria-live="off": <output> is an implicit polite live region, and
                    the secret should not be read aloud unasked when it loads. */}
                <output
                  aria-live="off"
                  id="totp-setup-key"
                  className="block break-all rounded-md border bg-muted p-3 font-mono text-sm"
                >
                  {totpSetup?.secret ?? "Preparing setup key..."}
                </output>
                {totpSetup ? (
                  <a
                    className="text-sm font-medium underline underline-offset-4"
                    href={totpSetup.otpauthUrl}
                  >
                    Open authenticator app
                  </a>
                ) : null}
              </div>
              <div className="space-y-2">
                <Label htmlFor="totp-code">Authenticator code</Label>
                <Input
                  autoComplete="one-time-code"
                  id="totp-code"
                  inputMode="numeric"
                  maxLength={6}
                  value={totpCode}
                  onChange={(event) => setTotpCode(event.target.value)}
                />
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => void sendEmailCode()}
                disabled={loading}
              >
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
                {emailSent ? "Send another code" : "Send email code"}
              </Button>
              <div className="space-y-2">
                <Label htmlFor="email-code">Email code</Label>
                <Input
                  autoComplete="one-time-code"
                  id="email-code"
                  inputMode="numeric"
                  maxLength={6}
                  value={emailCode}
                  onChange={(event) => setEmailCode(event.target.value)}
                />
              </div>
            </div>
          )}
        </CardContent>
        <CardFooter>
          <Button className="w-full" type="submit" disabled={!canEnroll}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
            Enroll
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

export function TwoFactorVerifyPanel({
  callbackUrl,
  enrolledMethod,
  hasPasskey = false,
  emailAccepted = true,
  recoveryCodesRetired = false,
}: {
  callbackUrl: string;
  enrolledMethod: "TOTP" | "EMAIL" | null;
  /** A passkey is saved. It sits beside the app or email code. */
  hasPasskey?: boolean;
  /**
   * False for an officer's challenge (ALP-810): an emailed code is not
   * offered, leaving the passkey and a recovery code.
   */
  emailAccepted?: boolean;
  /** The member's saved recovery codes were retired by a key change (#4456). */
  recoveryCodesRetired?: boolean;
}) {
  // The code the member may type besides a recovery code, if any.
  const codeMethod = enrolledMethod === "EMAIL" && !emailAccepted ? null : enrolledMethod;
  const [method, setMethod] = useState<VerifyMethod>(codeMethod ?? "RECOVERY");
  const [code, setCode] = useState("");
  const [emailSent, setEmailSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const focusReturn = useActionFocusReturn();
  const [error, setError] = useState("");

  async function sendEmailCode() {
    focusReturn.capture();
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/auth/2fa/email/send", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw new Error(await apiErrorMessageFromResponse(response, "Failed to send code"));
      }
      setEmailSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send code");
    } finally {
      setLoading(false);
      focusReturn.release();
    }
  }

  async function verify() {
    focusReturn.capture();
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/auth/2fa/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, code }),
      });
      if (!response.ok) {
        throw new Error(await apiErrorMessageFromResponse(response, "Invalid code"));
      }
      // `loading` stays true while the page unloads, as in login-form.tsx, so
      // the accepted code cannot be submitted again: an authenticator code is
      // accepted once, and a second submit would be counted as a failure (#5610).
      completeTwoFactorSignIn(callbackUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed");
      setLoading(false);
      focusReturn.release();
    }
  }

  // A real form, so Enter in the code field verifies (#4952); see submitEnroll.
  function submitVerify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!enrolledMethod || loading) return;
    void verify();
  }

  async function signInWithPasskey() {
    focusReturn.capture();
    setLoading(true);
    setError("");
    try {
      const optionsResponse = await fetch("/api/auth/2fa/webauthn/authenticate/options", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!optionsResponse.ok) {
        throw new Error(
          await apiErrorMessageFromResponse(optionsResponse, "That passkey didn't work. Try again."),
        );
      }
      const optionsJSON: unknown = await optionsResponse.json();
      const assertion = await startAuthentication({
        optionsJSON: optionsJSON as Parameters<typeof startAuthentication>[0]["optionsJSON"],
      });
      const verifyResponse = await fetch("/api/auth/2fa/webauthn/authenticate/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response: assertion }),
      });
      if (!verifyResponse.ok) {
        throw new Error(
          await apiErrorMessageFromResponse(verifyResponse, "That passkey didn't work. Try again."),
        );
      }
      completeTwoFactorSignIn(callbackUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "That passkey didn't work. Try again.");
    } finally {
      setLoading(false);
      focusReturn.release();
    }
  }

  return (
    <Card className="w-full max-w-md">
      <CardHeader className="space-y-1">
        {/* /login/verify/page.tsx renders only this panel, with no h1
            anywhere in the tree — this card is the page's whole content. */}
        <CardTitle headingLevel={1}>Verify your sign-in</CardTitle>
        <CardDescription>
          {codeMethod
            ? "Enter a two-factor code to continue."
            : enrolledMethod
              ? "Use your passkey or a recovery code to continue."
              : "Use your passkey to continue."}
        </CardDescription>
      </CardHeader>
      <form noValidate onSubmit={submitVerify}>
        <CardContent className="space-y-5">
          <FocusedActionError id="two-factor-verify-error" error={error} />

          {recoveryCodesRetired ? (
            <RetiredRecoveryCodesNotice>
              {codeMethod
                ? `Sign in with your ${codeMethod === "EMAIL" ? "email" : "app"} code, then`
                : "Sign in with your passkey, then"}{" "}
              generate new recovery codes from your profile.
            </RetiredRecoveryCodesNotice>
          ) : null}

          {enrolledMethod ? (
            <OptionCardGroup label="Verification method">
              {codeMethod ? (
                <OptionCard
                  icon={codeMethod === "EMAIL" ? Mail : KeyRound}
                  title={codeMethod === "EMAIL" ? "Email" : "App"}
                  selected={method === codeMethod}
                  onSelect={() => setMethod(codeMethod)}
                />
              ) : null}
              <OptionCard
                icon={ShieldCheck}
                title="Recovery"
                selected={method === "RECOVERY"}
                onSelect={() => setMethod("RECOVERY")}
              />
            </OptionCardGroup>
          ) : null}

          {hasPasskey ? (
            <Button
              type="button"
              variant="outline"
              disabled={loading}
              onClick={() => void signInWithPasskey()}
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Fingerprint className="h-4 w-4" />}
              Use your passkey
            </Button>
          ) : null}

          {codeMethod === "EMAIL" && method === "EMAIL" ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => void sendEmailCode()}
              disabled={loading}
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
              {emailSent ? "Send another code" : "Send email code"}
            </Button>
          ) : null}

          {enrolledMethod ? (
            <div className="space-y-2">
              <Label htmlFor="two-factor-code">
                {method === "RECOVERY" ? "Recovery code" : "Two-factor code"}
              </Label>
              <Input
                autoComplete={method === "RECOVERY" ? "off" : "one-time-code"}
                id="two-factor-code"
                inputMode={method === "RECOVERY" ? "text" : "numeric"}
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
            </div>
          ) : null}
        </CardContent>
        {enrolledMethod ? (
          <CardFooter>
            <Button className="w-full" type="submit" disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
              Verify
            </Button>
          </CardFooter>
        ) : null}
      </form>
    </Card>
  );
}
