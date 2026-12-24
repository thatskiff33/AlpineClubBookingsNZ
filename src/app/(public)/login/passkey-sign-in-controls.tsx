"use client";

import { useState } from "react";
import { signIn } from "next-auth/react";
import Link from "next/link";
import { startAuthentication } from "@simplewebauthn/browser";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

const PASSKEY_FAILED =
  "Couldn't sign in with a passkey. Try again, or use your password.";
const PASSKEY_WAIT =
  "Too many sign-in attempts. Please wait a few minutes and try again.";

type PasskeyNotice = "failed" | "unverified" | "password" | null;

type PasskeySignInInput = {
  loading: boolean;
  setLoading: (busy: boolean) => void;
  setError: (message: string) => void;
  clearSiblingFailure: () => void;
  resolveLanding: () => Promise<string>;
};

/**
 * The passkey button and its notices. They live outside `LoginForm` because
 * that function is already over the length ceiling and must not grow.
 */
export function usePasskeySignIn({
  loading,
  setLoading,
  setError,
  clearSiblingFailure,
  resolveLanding,
}: PasskeySignInInput) {
  const [notice, setNotice] = useState<PasskeyNotice>(null);

  async function signInWithPasskey() {
    if (loading) return;
    setError("");
    clearSiblingFailure();
    setNotice(null);
    setLoading(true);
    try {
      const optionsResponse = await fetch("/api/auth/passkey/options", {
        method: "POST",
        credentials: "same-origin",
      });
      if (optionsResponse.status === 429) {
        setError(PASSKEY_WAIT);
        setLoading(false);
        return;
      }
      if (!optionsResponse.ok) {
        setNotice("failed");
        setLoading(false);
        return;
      }
      const options: unknown = await optionsResponse.json();
      const assertion = await startAuthentication({
        optionsJSON: options as Parameters<typeof startAuthentication>[0]["optionsJSON"],
      });
      const verifyResponse = await fetch("/api/auth/passkey/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response: assertion }),
      });
      if (verifyResponse.status === 429) {
        setError(PASSKEY_WAIT);
        setLoading(false);
        return;
      }
      const verifyBody = (await verifyResponse.json().catch(() => null)) as {
        ticket?: string;
        error?: string;
        code?: string;
      } | null;
      if (verifyBody?.code === "EMAIL_NOT_VERIFIED") {
        setNotice("unverified");
        setLoading(false);
        return;
      }
      if (verifyBody?.code === "PASSWORD_CHANGE_REQUIRED") {
        setNotice("password");
        setLoading(false);
        return;
      }
      if (!verifyResponse.ok || typeof verifyBody?.ticket !== "string") {
        setNotice("failed");
        setLoading(false);
        return;
      }
      const result = await signIn("passkey", {
        ticket: verifyBody.ticket,
        redirect: false,
      });
      if (result?.code === "EMAIL_NOT_VERIFIED" || result?.error === "EMAIL_NOT_VERIFIED") {
        setNotice("unverified");
        setLoading(false);
        return;
      }
      if (
        result?.code === "PASSWORD_CHANGE_REQUIRED" ||
        result?.error === "PASSWORD_CHANGE_REQUIRED"
      ) {
        setNotice("password");
        setLoading(false);
        return;
      }
      if (result?.error) {
        setNotice("failed");
        setLoading(false);
        return;
      }
      // The passkey is both steps, so this does not ask /login/verify.
      // loading stays true through the navigation.
      window.location.assign(await resolveLanding());
    } catch {
      setNotice("failed");
      setLoading(false);
    }
  }

  return {
    clearNotice: () => setNotice(null),
    notices: (
      <>
        {notice === "failed" && (
          <Alert variant="error">{PASSKEY_FAILED}</Alert>
        )}
        {notice === "unverified" && (
          <Alert variant="warning" title="Please verify your email">
            <p>
              Check your inbox for a verification email. Open the link and press Verify my email.
            </p>
          </Alert>
        )}
        {notice === "password" && (
          <Alert variant="warning" title="Set a new password to continue">
            <p>
              Your account needs a password change before you can sign in. Use{" "}
              <Link
                href="/forgot-password"
                className="font-medium underline-offset-4 hover:underline"
              >
                Forgot password
              </Link>{" "}
              to set a new one, then sign in.
            </p>
          </Alert>
        )}
      </>
    ),
    button: (
      <Button
        type="button"
        variant="outline"
        className="w-full"
        disabled={loading}
        onClick={() => void signInWithPasskey()}
      >
        Sign in with a passkey
      </Button>
    ),
  };
}
