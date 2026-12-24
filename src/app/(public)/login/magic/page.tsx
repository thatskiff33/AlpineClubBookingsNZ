"use client";

import { Suspense, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { getProviders, signIn } from "next-auth/react";
import Link from "next/link";
import { EMAIL_LINK_RETRY_MESSAGE } from "@/components/email-link-action-card";
import { NoReferrerMeta } from "@/components/no-referrer-meta";
import { ADDRESS_THROTTLED_CODE, ADDRESS_THROTTLED_MESSAGE } from "@/lib/login-throttle-policy";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

// Fallback post-login destination for a magic-link sign-in. A magic link never
// carries a callbackUrl, so there is never an explicit deep link; the landing
// is resolved post-auth from the member's preference / admin role default
// (#2090), falling back to this default only if resolution fails.
const POST_LOGIN_PATH = "/dashboard";

// Post-auth landing (#2090). A magic-link sign-in has no explicit callbackUrl,
// so the resolver returns the member's preference / admin role default. Any
// failure falls back to the default authenticated home.
async function resolvePostAuthLanding(): Promise<string> {
  // A hung resolver must never strand the user on the "Signing you in…" spinner:
  // abort after a short timeout and fall back to the default authenticated home
  // (the same fallback the catch below uses for any network failure).
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch("/api/auth/post-login-landing", {
      credentials: "same-origin",
      signal: controller.signal,
    });
    if (!response.ok) return POST_LOGIN_PATH;
    const body = (await response.json()) as { path?: string };
    return typeof body.path === "string" && body.path
      ? body.path
      : POST_LOGIN_PATH;
  } catch {
    return POST_LOGIN_PATH;
  } finally {
    clearTimeout(timeout);
  }
}

// Mirror the password login's post-login navigation so a 2FA-enabled member is
// still challenged after a magic-link sign-in. Returns the 2FA / change-password
// detour path, or null when no challenge is open (navigate to the resolved
// landing instead). Determinism (#2090): a magic link never carries an explicit
// deep link, so the detour carries NO callbackUrl — the default landing is
// re-resolved server-side at /login/enroll and /login/verify from the
// fully-authed session, never a raced post-signIn resolver fetch.
// No answer also means null: the link is spent by now, so there is nothing to
// retry, and the server sends an open challenge to its page either way.
async function resolveTwoFactorPath(): Promise<string | null> {
  const twoFactorStatus = await fetch("/api/auth/2fa/status", {
    credentials: "same-origin",
  })
    .then(async (response) =>
      response.ok
        ? ((await response.json()) as {
            required?: boolean;
            verified?: boolean;
            enrolled?: boolean;
            forcePasswordChange?: boolean;
          })
        : null,
    )
    .catch(() => null);
  if (!twoFactorStatus) return null;

  if (twoFactorStatus.forcePasswordChange) {
    return "/change-password";
  }

  if (!twoFactorStatus.required || twoFactorStatus.verified) {
    return null;
  }

  return twoFactorStatus.enrolled ? "/login/verify" : "/login/enroll";
}

// This page's address without its token.
const MAGIC_LINK_PATH = "/login/magic";

type Status = "ready" | "verifying" | "error" | "password-change" | "throttled" | "retry";

// The Auth.js errors that answer for the link or its account. Any other error
// is the site failing, which says nothing about the link.
const LINK_REFUSED = new Set(["CredentialsSignin", "AccessDenied"]);

/**
 * `signIn`, or null when no usable answer came back. `signIn` leaves this page
 * for the Auth.js error page when the site does not answer its first request,
 * which would lose the token held in memory, so that request is tried first.
 * With no answer the address keeps the token, so a reload or Back still works.
 */
async function trySignIn(token: string) {
  try {
    if (!(await getProviders())) return null;
    // Auth.js keeps `redirectTo` in a cookie, and it defaults to this page's
    // address, token included.
    const result = await signIn("magic-link", {
      token,
      redirect: false,
      redirectTo: MAGIC_LINK_PATH,
    });
    if (!result) return null;
    // Remove the token from the visible URL / history so the single-use secret
    // does not linger in the address bar or the back/forward stack.
    window.history.replaceState(null, "", MAGIC_LINK_PATH);
    return result;
  } catch {
    return null;
  }
}

function MagicSignIn() {
  const searchParams = useSearchParams();
  // Read once: an answered press scrubs the URL, and the search params follow
  // it. The copy in memory is what a refused attempt retries with.
  const [token] = useState(() => searchParams.get("token") ?? "");
  const [status, setStatus] = useState<Status>(token ? "ready" : "error");
  // A second press can arrive before the button is gone.
  const inFlightRef = useRef(false);

  // Only a button calls this. Mail scanners open the emailed link and run the
  // page's scripts, so signing in on load would spend the link before the
  // member sees it (`INV-AUTH-017`).
  async function signInWithLink() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;

    setStatus("verifying");

    const result = await trySignIn(token);

    if (!result || result.error) {
      if (result?.code === ADDRESS_THROTTLED_CODE) {
        // Refused before the link was looked at, so it can be retried.
        inFlightRef.current = false;
        setStatus("throttled");
      } else if (
        result?.code === "PASSWORD_CHANGE_REQUIRED" ||
        result?.error === "PASSWORD_CHANGE_REQUIRED"
      ) {
        setStatus("password-change");
      } else if (result?.error && LINK_REFUSED.has(result.error)) {
        // Invalid / expired / already-used / unverified / sign-in links turned
        // off all collapse to the same generic message — nothing about which
        // case applies leaks.
        setStatus("error");
      } else {
        // The link is probably unspent, but an answer can also be lost after it
        // was spent. Pressing again finds out.
        inFlightRef.current = false;
        setStatus("retry");
      }
      return;
    }

    // Signed in. Check the 2FA gate FIRST (#2090): when a challenge is open
    // the detour (/login/enroll or /login/verify) re-resolves the default
    // landing server-side, so we skip the client landing resolver on that
    // path. Only a directly-authenticated member (no challenge) resolves the
    // landing here. Full document navigation (never router.push) sends the
    // fresh session cookie and avoids the logged-out RSC cache bounce (#1669).
    const twoFactorPath = await resolveTwoFactorPath();
    window.location.assign(
      twoFactorPath ?? (await resolvePostAuthLanding()),
    );
  }

  // Pressing the button replaces the card it sits in, so the wrapper stays
  // mounted and announces whichever card comes next.
  return (
    <div role="status" className="w-full max-w-md">
      <SignInCard status={status} onPress={() => void signInWithLink()} />
    </div>
  );
}

function SignInCard({ status, onPress }: { status: Status; onPress: () => void }) {
  if (status === "ready") {
    return (
      <Card>
        <CardHeader className="space-y-1">
          <CardTitle headingLevel={1} className="text-center text-2xl font-bold">
            Sign in with your email link
          </CardTitle>
          <CardDescription className="text-center">
            Press the button to finish signing in. This link works once.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button className="w-full" onClick={onPress}>
            Sign me in
          </Button>
        </CardFooter>
      </Card>
    );
  }

  if (status === "verifying") {
    return (
      <Card>
        <CardHeader className="space-y-1">
          <CardTitle headingLevel={1} className="text-center text-2xl font-bold">
            Signing you in…
          </CardTitle>
          <CardDescription className="text-center">
            Please wait while we verify your sign-in link.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (status === "throttled") {
    return (
      <Card>
        <CardHeader className="space-y-1">
          <CardTitle headingLevel={1} className="text-center text-2xl font-bold">
            Sign-in temporarily paused
          </CardTitle>
          <CardDescription className="text-center">
            {ADDRESS_THROTTLED_MESSAGE}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-center text-sm text-muted-foreground">
            This attempt has not used your link. Wait, then try again.
          </p>
        </CardContent>
        <CardFooter>
          <Button className="w-full" onClick={onPress}>
            Try again
          </Button>
        </CardFooter>
      </Card>
    );
  }

  if (status === "retry") {
    return (
      <Card>
        <CardHeader className="space-y-1">
          <CardTitle headingLevel={1} className="text-center text-2xl font-bold">
            We couldn&apos;t confirm your sign-in
          </CardTitle>
          <CardDescription className="text-center">
            {EMAIL_LINK_RETRY_MESSAGE}
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button className="w-full" onClick={onPress}>
            Try again
          </Button>
        </CardFooter>
      </Card>
    );
  }

  if (status === "password-change") {
    return (
      <Card>
        <CardHeader className="space-y-1">
          <CardTitle headingLevel={1} className="text-center text-2xl font-bold">
            Set a new password to continue
          </CardTitle>
          <CardDescription className="text-center">
            Your account needs a password change before you can sign in. Use
            Forgot password to set a new one, then sign in.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button asChild className="w-full">
            <Link href="/forgot-password">Forgot password</Link>
          </Button>
        </CardFooter>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="space-y-1">
        <CardTitle headingLevel={1} className="text-center text-2xl font-bold">
          This sign-in link didn&apos;t work
        </CardTitle>
        <CardDescription className="text-center">
          It may have expired, already been used, or be invalid. Request a fresh
          link, or sign in with your password.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Button asChild className="w-full">
          <Link href="/login">Back to sign in</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

export default function MagicLinkPage() {
  return (
    <>
      <NoReferrerMeta />
      <Suspense
        fallback={
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle headingLevel={1} className="text-center">Loading…</CardTitle>
            </CardHeader>
          </Card>
        }
      >
        <MagicSignIn />
      </Suspense>
    </>
  );
}
