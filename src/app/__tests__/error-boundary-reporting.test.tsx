// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The root error boundary's Sentry report (OBS-02), with one exception
 * (Sekreton ALP-935): an error carrying Next's `DYNAMIC_SERVER_USAGE` digest is
 * not reported from the browser. A failed theme read on the ISR catch-all
 * reaches this boundary on every page view with JavaScript, and the server
 * already reports it, throttled (docs/SECURITY-ATTACK-SURFACE.md, Pre-Setup
 * Gate). Every other error is still reported.
 */

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException }));

import ErrorBoundary from "@/app/error";

function renderBoundary(digest?: string) {
  const error = Object.assign(new Error("An error occurred"), { digest });
  render(<ErrorBoundary error={error} reset={() => undefined} />);
  return error;
}

describe("root error boundary reporting", () => {
  beforeEach(() => {
    captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not report a dynamic-server-usage error from the browser", () => {
    renderBoundary("DYNAMIC_SERVER_USAGE");
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([["1234567890"], [undefined]])(
    "reports every other error (digest %s)",
    (digest) => {
      const error = renderBoundary(digest);
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalledWith(error, {
        tags: { digest },
      });
    },
  );
});
