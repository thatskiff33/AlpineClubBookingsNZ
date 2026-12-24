// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  replay: undefined as undefined | { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> },
  replayIntegration: vi.fn(), addIntegration: vi.fn(),
  ready: Promise.resolve("https://example.invalid") as Promise<string | null>,
}));
vi.mock("@sentry/nextjs", () => ({
  getReplay: () => sentry.replay,
  replayIntegration: sentry.replayIntegration,
  addIntegration: sentry.addIntegration,
  addEventProcessor: vi.fn(),
}));
vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname }));
vi.mock("@/lib/observability/browser-sentry-client", () => ({
  get browserSentryReady() { return sentry.ready; },
}));
import { SentryReplayPolicy } from "@/components/sentry-replay-policy";
import { SENTRY_REPLAY_POLICY_CHANGED, SENTRY_REPLAY_POLICY_PATH } from "@/lib/privacy-retention-replay";

beforeEach(() => {
  sentry.replay = undefined;
  sentry.replayIntegration.mockReset().mockImplementation(() => ({ _recordingOptions: {} }));
  sentry.addIntegration.mockReset().mockImplementation((replay: object) => {
    sentry.replay = Object.assign(replay, { start: vi.fn(), stop: vi.fn() });
  });
  sentry.ready = Promise.resolve("https://example.invalid");
});
afterEach(() => { cleanup(); window.history.replaceState(null, "", "/"); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("club opt-in for Sentry Replay", () => {
  it("creates no recorder when off, including on an error-capable client", () => {
    render(<SentryReplayPolicy enabled={false} />);
    expect(sentry.replayIntegration).not.toHaveBeenCalled();
    expect(sentry.addIntegration).not.toHaveBeenCalled();
  });
  it("starts only after opt-in, masks content, and stops when disabled", async () => {
    const view = render(<SentryReplayPolicy enabled />);
    await waitFor(() => expect(sentry.replayIntegration).toHaveBeenCalledWith(expect.objectContaining({ maskAllText: true, blockAllMedia: true })));
    expect(sentry.replay?.start).toHaveBeenCalledOnce();
    const replay = sentry.replay;
    view.rerender(<SentryReplayPolicy enabled={false} />);
    expect(replay?.stop).toHaveBeenCalledWith({ flush: true });
  });
  it.each(["/login/magic?token=t", "/verify-email?token=t", "/confirm-email-change?token=t", "/booking-requests/verify/t", "/verify-email?token=t&x=[1]", "/booking-requests/verify/t#{}", "/login?callbackUrl=%2Fprofile%3FreturnTo%3D%252Fnominations%252Ft"])(
    "never records while the address holds a token: %s", async (address) => {
      window.history.replaceState(null, "", address);
      const view = render(<SentryReplayPolicy enabled />);
      await act(async () => {});
      expect(sentry.addIntegration).not.toHaveBeenCalled();
      window.history.replaceState(null, "", "/dashboard");
      await act(async () => { view.rerender(<SentryReplayPolicy enabled />); });
      expect(sentry.replay?.start).toHaveBeenCalledOnce();
    });
  it.each(["/bookings/cmf3k2x9a0001l208h3v7q2zz", "/admin/bookings?from=2026-07-01&status=PAID", "/login?callbackUrl=%2Fdashboard", "/dashboard?x=[1]"])(
    "still records at an ordinary address: %s", async (address) => {
      window.history.replaceState(null, "", address);
      render(<SentryReplayPolicy enabled />);
      await waitFor(() => expect(sentry.replay?.start).toHaveBeenCalledOnce());
    });
  it("drops the unsent recording when Back returns to an address with a token", async () => {
    window.history.replaceState(null, "", "/dashboard");
    const view = render(<SentryReplayPolicy enabled />);
    await waitFor(() => expect(sentry.replay?.start).toHaveBeenCalledOnce());
    window.history.replaceState(null, "", "/verify-email?token=t");
    await act(async () => { view.rerender(<SentryReplayPolicy enabled />); });
    expect(sentry.replay?.stop).toHaveBeenCalled();
    expect(sentry.replay?.stop).not.toHaveBeenCalledWith({ flush: true });
  });
  it("stops an existing recorder without a runtime Sentry destination", async () => {
    sentry.ready = Promise.resolve(null);
    sentry.replay = { start: vi.fn(), stop: vi.fn() };
    await act(async () => { render(<SentryReplayPolicy enabled />); });
    expect(sentry.replay.stop).toHaveBeenCalled();
    expect(sentry.replay.start).not.toHaveBeenCalled();
    expect(sentry.addIntegration).not.toHaveBeenCalled();
  });

  it("waits for Sentry initialization even when the club already opted in", async () => {
    let resolve!: (dsn: string | null) => void;
    sentry.ready = new Promise(r => { resolve = r; });
    render(<SentryReplayPolicy enabled />);
    expect(sentry.addIntegration).not.toHaveBeenCalled();
    await act(async () => { resolve("https://example.invalid"); });
    expect(sentry.replay?.start).toHaveBeenCalledOnce();
  });

  it("does not start a recorder after unmount while configuration is pending", async () => {
    let resolve!: (dsn: string | null) => void;
    sentry.ready = new Promise(r => { resolve = r; });
    const view = render(<SentryReplayPolicy enabled />);
    view.unmount();
    await act(async () => { resolve("https://example.invalid"); });
    expect(sentry.addIntegration).not.toHaveBeenCalled();
  });

  it("refreshes the production policy after a settings save and stops recording", async () => {
    const fetchPolicy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ enabled: true })));
    vi.stubGlobal("fetch", fetchPolicy);
    render(<SentryReplayPolicy />);
    await waitFor(() => expect(sentry.replay?.start).toHaveBeenCalledOnce());
    expect(fetchPolicy).toHaveBeenCalledWith(SENTRY_REPLAY_POLICY_PATH, { cache: "no-store" });
    const replay = sentry.replay;
    fetchPolicy.mockResolvedValue(new Response(JSON.stringify({ enabled: false })));
    window.dispatchEvent(new Event(SENTRY_REPLAY_POLICY_CHANGED));
    await waitFor(() => expect(replay?.stop).toHaveBeenCalled());
  });

  it("fails closed when refocusing a tab cannot read the current policy", async () => {
    const fetchPolicy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ enabled: true })));
    vi.stubGlobal("fetch", fetchPolicy);
    render(<SentryReplayPolicy />);
    await waitFor(() => expect(sentry.replay?.start).toHaveBeenCalledOnce());
    const replay = sentry.replay;
    fetchPolicy.mockRejectedValue(new Error("Unavailable"));
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(replay?.stop).toHaveBeenCalled());
  });

  it("polls already-open tabs and removes the timer on unmount", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const fetchPolicy = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ enabled: true })))
      .mockResolvedValue(new Response(JSON.stringify({ enabled: false })));
    vi.stubGlobal("fetch", fetchPolicy);
    let view: ReturnType<typeof render>;
    await act(async () => { view = render(<SentryReplayPolicy />); });
    expect(sentry.replay?.start).toHaveBeenCalledOnce();
    const replay = sentry.replay;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(fetchPolicy).toHaveBeenCalledTimes(2);
    expect(replay?.stop).toHaveBeenCalled();
    view!.unmount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchPolicy).toHaveBeenCalledTimes(2);
  });

  it("ignores an older enabled response arriving after the disabled policy", async () => {
    let respond: (response: Response) => void = () => {};
    const fetchPolicy = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { respond = resolve; }))
      .mockResolvedValue(new Response(JSON.stringify({ enabled: false })));
    vi.stubGlobal("fetch", fetchPolicy);
    render(<SentryReplayPolicy />);
    await act(async () => { window.dispatchEvent(new Event(SENTRY_REPLAY_POLICY_CHANGED)); });
    await act(async () => { respond(new Response(JSON.stringify({ enabled: true }))); });
    expect(sentry.addIntegration).not.toHaveBeenCalled();
  });
});
