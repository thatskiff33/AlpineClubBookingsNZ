// @vitest-environment jsdom
import { createRequire } from "node:module";
import type * as SentryNextjs from "@sentry/nextjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Runs the INSTALLED Sentry browser SDK and reads what it would send, so an
 * upgrade that stores an address somewhere new, or moves a hook, fails here.
 * Nothing leaves the process: the transport only collects.
 */

// Under Node `@sentry/nextjs` is its server build. Its client build re-exports
// `@sentry/react`, found here as the browser bundle finds it.
const sdk = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("@sentry/nextjs", async () => {
  // Sentry runs Replay in a browser, or in Electron's page process under Node.
  (process as { type?: string }).type = "renderer";
  const appRequire = createRequire(import.meta.url);
  sdk.current = createRequire(appRequire.resolve("@sentry/nextjs"))("@sentry/react");
  return sdk.current as typeof SentryNextjs;
});

import * as Sentry from "@sentry/nextjs";
import { SENTRY_PRIVACY_INIT_OPTIONS } from "@/lib/sentry-privacy-options";
import { redactAddressesDeep, startRedactedReplay } from "@/lib/sentry-replay-redaction";

const TOKEN = "a1B2c3D4".repeat(8);
const TOKEN_PAGE = `/family-invite/${TOKEN}`;
const REDACTED_PAGE = `${window.location.origin}/family-invite/[REDACTED]`;

type RecordingEvent = { type: number; data: { href?: string; tag?: string; payload?: unknown } };
type ReplayEvent = {
  urls: string[];
  segment_names: string[];
  request: { url: string; headers: Record<string, string> };
};
const META = 4;
const CUSTOM = 5;

const envelopes: [unknown, [{ type: string }, unknown][]][] = [];

/** Ends the recording, sending what is left, and returns everything sent. */
async function finish() {
  // Sentry never sends a recording shorter than five seconds.
  vi.setSystemTime(Date.now() + 10_000);
  await Sentry.getReplay()?.stop({ flush: true });
  const items = envelopes.flatMap(([, sent]) => sent);
  const summaries = items.flatMap(([header, body]) => (header.type === "replay_event" ? [body as ReplayEvent] : []));
  const recording = items.flatMap(([header, body]) => {
    if (header.type !== "replay_recording") return [];
    const text = typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array);
    return JSON.parse(text.slice(text.indexOf("\n") + 1)) as RecordingEvent[];
  });
  expect(summaries.length).toBeGreaterThan(0);
  return { summaries, recording, everything: JSON.stringify([envelopes, recording]) };
}

/** Next's router moves the address first and lets React catch up later. */
const moveTo = (address: string) => window.history.pushState(null, "", address);

beforeAll(() => {
  Sentry.init({
    ...SENTRY_PRIVACY_INIT_OPTIONS,
    dsn: "https://key@sentry.example.test/1",
    tracesSampleRate: 1,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    transport: () => ({
      send: async (envelope: unknown) => {
        envelopes.push(envelope as (typeof envelopes)[number]);
        return {};
      },
      flush: async () => true,
    }),
  });
});

beforeEach(() => {
  envelopes.length = 0;
  document.body.innerHTML = "";
  moveTo("/dashboard");
});

afterEach(async () => {
  await Sentry.getReplay()?.stop({ flush: false });
});

afterAll(async () => {
  await Sentry.close();
  delete (process as { type?: string }).type;
});

describe("a Sentry Replay payload holds no token address (INV-AUTH-017)", () => {
  it("redacts a move to a token page that is sent before React stops the recording", async () => {
    startRedactedReplay();
    moveTo(TOKEN_PAGE);
    // The router's own trace of the move is named after the address.
    Sentry.startSpan({ name: TOKEN_PAGE }, () => {});
    moveTo("/dashboard?tab=1");
    const { summaries, recording, everything } = await finish();
    expect(everything).not.toContain(TOKEN);
    expect(summaries[0].urls).toContain(REDACTED_PAGE);
    expect(summaries[0].segment_names).toContain("/family-invite/[REDACTED]");
    const navigations = recording.filter(
      (event) => event.type === CUSTOM && JSON.stringify(event).includes("navigation.push"),
    );
    expect(JSON.stringify(navigations)).toContain("/family-invite/[REDACTED]");
    expect(JSON.stringify(navigations)).toContain("/dashboard?tab=1");
  });

  it("redacts the page's own address in the snapshot, the summary and its request", async () => {
    moveTo(TOKEN_PAGE);
    startRedactedReplay();
    const { summaries, recording, everything } = await finish();
    expect(everything).not.toContain(TOKEN);
    expect(recording.filter((event) => event.type === META).map((event) => event.data.href)).toEqual([REDACTED_PAGE]);
    expect(summaries[0].request.url).toBe(REDACTED_PAGE);
  });

  it("redacts every link in the page, in the first snapshot and in later changes", async () => {
    document.body.innerHTML = `<a id="first" href="/pay/${TOKEN}">Pay</a><a href="/bookings/20260701">Booking</a>`;
    startRedactedReplay();
    const link = document.createElement("a");
    link.href = `/login?callbackUrl=${encodeURIComponent(TOKEN_PAGE)}`;
    // What the menu's link on a token page becomes after signing in again.
    const nested = document.createElement("a");
    nested.href = `/login?callbackUrl=${encodeURIComponent(`/profile?returnTo=${encodeURIComponent(TOKEN_PAGE)}`)}`;
    document.body.append(link, nested);
    document.querySelector("#first")?.setAttribute("href", `/verify-email?token=${TOKEN}`);
    // The recorder's MutationObserver reports on a microtask.
    await Promise.resolve();
    const { everything } = await finish();
    expect(everything).not.toContain(TOKEN);
    for (const kept of [
      "/pay/[REDACTED]",
      "/login?callbackUrl=%2Ffamily-invite%2F[REDACTED]",
      "/login?callbackUrl=%2Fprofile%3FreturnTo%3D%252Ffamily-invite%252F[REDACTED]",
      "/verify-email?token=[REDACTED]",
      // An ordinary link is recorded as it is, digits and all.
      "/bookings/20260701",
    ]) {
      expect(everything).toContain(kept);
    }
    expect(document.querySelector("a")?.getAttribute("href")).toContain(TOKEN);
  });

  it("redacts a display preview's grant in the frame's source and in its request", async () => {
    const grant = `${TOKEN}.${TOKEN}`;
    const preview = `/display?previewGrant=${grant}`;
    const frame = (src: string) => {
      const element = document.createElement("iframe");
      element.setAttribute("src", src);
      // The preview frame is sandboxed, so the page cannot read into it, and only
      // then does the recorder keep the frame's source.
      Object.defineProperty(element, "contentDocument", { value: null });
      return element;
    };
    document.body.append(frame(preview));
    startRedactedReplay();
    document.body.append(frame(`/login?callbackUrl=${encodeURIComponent(preview)}`));
    const url = `/api/display/state?previewGrant=${grant}`;
    // What the SDK reports for a request the page makes, with the call's arguments.
    Sentry.addBreadcrumb({ category: "fetch", type: "http", data: { method: "GET", url } }, { input: [url] });
    // Replay reads the request asynchronously before it stores it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { recording, everything } = await finish();
    expect(everything).not.toContain(TOKEN);
    expect(everything).toContain('"rr_src":"');
    expect(everything).toContain("/display?previewGrant=[REDACTED]");
    expect(everything).toContain("/login?callbackUrl=%2Fdisplay%3FpreviewGrant%3D[REDACTED]");
    const requests = recording.filter((event) => JSON.stringify(event).includes("resource.fetch"));
    expect(JSON.stringify(requests)).toContain("/api/display/state?previewGrant=[REDACTED]");
  });

  it("does not start when the recorder's hook is gone", async () => {
    startRedactedReplay();
    const replay = Sentry.getReplay();
    await replay?.stop({ flush: false });
    const start = vi.spyOn(replay!, "start");
    const options = (replay as unknown as { _recordingOptions: { plugins?: unknown[] } })._recordingOptions;
    const { plugins } = options;
    delete options.plugins;
    startRedactedReplay();
    expect(start).not.toHaveBeenCalled();
    options.plugins = plugins;
    startRedactedReplay();
    expect(start).toHaveBeenCalledOnce();
  });
});

describe("redactAddressesDeep", () => {
  it("copies only what it changes, and never writes to its input", () => {
    const kept = { tagName: "p", attributes: { class: "a" } };
    const event = Object.freeze({ nodes: Object.freeze([kept, Object.freeze({ href: `/pay/${TOKEN}` })]), n: 1 });
    const redacted = redactAddressesDeep(event);
    expect(redacted).toEqual({ nodes: [kept, { href: "/pay/[REDACTED]" }], n: 1 });
    expect(redacted.nodes[0]).toBe(kept);
    expect(redactAddressesDeep(kept)).toBe(kept);
  });
});
