// @vitest-environment jsdom

/**
 * `INV-AUTH-017`, page half: opening an emailed link does nothing until its
 * button is pressed. Mail scanners and link previews open links and run the
 * page's scripts, so a request made on load spends the link before its owner
 * sees it (#5954).
 *
 * Every page is mounted under StrictMode, which runs effects twice: a page that
 * goes back to acting on load fails here. The server half is
 * `src/lib/__tests__/email-link-token-spend.test.ts`.
 */
import "@testing-library/jest-dom/vitest";
import { StrictMode, type ReactElement } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@/lib/__tests__/support/club-time-render";
import { expectRecoveryAlertToHoldFocus } from "@/lib/__tests__/helpers/focus";

const mocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  fetch: vi.fn(),
  assign: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useSearchParams: () => mocks.searchParams }));

import ConfirmEmailChangePage from "../(public)/confirm-email-change/page";
import VerifyEmailPage from "../(public)/verify-email/page";
import { EMAIL_LINK_RETRY_MESSAGE } from "@/components/email-link-action-card";

const TOKEN = "a".repeat(64);
const originalLocation = window.location;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.searchParams = new URLSearchParams({ token: TOKEN });
  vi.stubGlobal("fetch", mocks.fetch);
  // jsdom's window.location.assign is non-configurable: replace the object.
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { href: "http://localhost/", search: "", assign: mocks.assign },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: originalLocation,
  });
});

/** Mounts the page and gives anything it does on load time to happen. */
async function openLink(page: ReactElement) {
  render(<StrictMode>{page}</StrictMode>);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const button = (name: string) => screen.getByRole("button", { name });

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

describe.each([
  {
    route: "/verify-email",
    page: <VerifyEmailPage />,
    label: "Verify my email",
    done: "/login?verified=true",
  },
  {
    route: "/confirm-email-change",
    page: <ConfirmEmailChangePage />,
    label: "Confirm my new email",
    done: "/profile?emailChanged=true",
  },
])("$route", ({ route, page, label, done }) => {
  it("does nothing on load", async () => {
    await openLink(page);
    expect(button(label)).toBeEnabled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(window.location.href).toBe("http://localhost/");
  });

  it("a double press sends the token once and follows the answer", async () => {
    mocks.fetch.mockResolvedValue(answer(200, { redirectTo: done }));
    await openLink(page);
    const press = button(label);
    // Both presses land before React paints the disabled button.
    act(() => {
      press.click();
      press.click();
    });
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith(done));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(`/api/auth${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    });
  });

  it("follows a refusal to the page that explains it", async () => {
    mocks.fetch.mockResolvedValue(answer(400, { redirectTo: "/login?verifyError=expired" }));
    await openLink(page);
    fireEvent.click(button(label));
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledWith("/login?verifyError=expired"),
    );
  });

  it.each([
    ["405 from an older server", () => Promise.resolve(new Response("", { status: 405 }))],
    ["429", () => Promise.resolve(answer(429, { error: "Too many requests" }))],
    ["network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["address on another site", () => Promise.resolve(answer(200, { redirectTo: "//evil.test" }))],
  ])("%s keeps the button and says to try again", async (_case, outcome) => {
    mocks.fetch.mockImplementationOnce(outcome);
    await openLink(page);
    fireEvent.click(button(label));
    const alert = await screen.findByText(EMAIL_LINK_RETRY_MESSAGE);
    await expectRecoveryAlertToHoldFocus(alert);
    expect(mocks.assign).not.toHaveBeenCalled();

    mocks.fetch.mockResolvedValueOnce(answer(200, { redirectTo: done }));
    fireEvent.click(button(label));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith(done));
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });
});
