"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import * as Sentry from "@sentry/nextjs";

import { browserSentryReady } from "@/lib/observability/browser-sentry-client";
import { SENTRY_REPLAY_POLICY_CHANGED, SENTRY_REPLAY_POLICY_PATH } from "@/lib/privacy-retention-replay";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";

/**
 * Whether the log redactor would blank out part of this page's address. Brackets
 * go first: text that ends in valid JSON is redacted as JSON, and the redactor
 * leaves whatever comes before it alone.
 */
function addressHoldsSecret() {
  const address = window.location.href.replace(/[[{]/g, "");
  return redactSensitiveText(address) !== address;
}

/** Replay has no integration or buffer until the club explicitly enables it. */
export function SentryReplayPolicy({ enabled: supplied }: { enabled?: boolean }) {
  const [resolved, setResolved] = useState(false);
  const [dsn, setDsn] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void browserSentryReady.then(value => { if (alive) setDsn(value); });
    return () => { alive = false; };
  }, []);
  // Read at runtime, rather than capturing the club setting in a static page.
  useEffect(() => {
    if (supplied !== undefined) return;
    let alive = true;
    let generation = 0;
    const refresh = async () => {
      const requestGeneration = ++generation;
      let enabled = false;
      try {
        const response = await fetch(SENTRY_REPLAY_POLICY_PATH, { cache: "no-store" });
        enabled = response.ok && (await response.json())?.enabled === true;
      } catch { /* Unavailable policy means off, including for existing recorders. */ }
      if (alive && generation === requestGeneration) setResolved(enabled);
    };
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    void refresh();
    // Root layouts survive navigation. Recheck open tabs as well as newly loaded
    // pages, and apply this tab's settings save without waiting for the timer.
    const timer = window.setInterval(() => void refresh(), 30_000);
    window.addEventListener("focus", refresh);
    window.addEventListener(SENTRY_REPLAY_POLICY_CHANGED, refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(SENTRY_REPLAY_POLICY_CHANGED, refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [supplied]);
  // A recording stores the page's address, which masking does not cover. An
  // emailed link waits for its button with the token still in that address
  // (`INV-AUTH-017`), so nothing records there. Off until the address is read.
  const pathname = usePathname();
  const [tokenInAddress, setTokenInAddress] = useState(true);
  useEffect(() => setTokenInAddress(addressHoldsSecret()), [pathname]);
  const enabled = (supplied ?? resolved) && !tokenInAddress;
  useEffect(() => {
    // Moving to such an address (Back to the waiting page) has already put it in
    // the unsent part of the recording, so that part is dropped, not sent.
    const stop = () => { void Sentry.getReplay()?.stop({ flush: !addressHoldsSecret() }); };
    if (!enabled || !dsn) {
      stop();
      return;
    }
    if (!Sentry.getReplay()) {
      Sentry.addIntegration(Sentry.replayIntegration({ maskAllText: true, blockAllMedia: true }));
    }
    Sentry.getReplay()?.start();
    return stop;
  }, [enabled, dsn]);
  return null;
}
