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
  signIn: vi.fn(),
  getProviders: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useSearchParams: () => mocks.searchParams }));
vi.mock("next-auth/react", () => ({
  signIn: mocks.signIn,
  getProviders: mocks.getProviders,
}));

import ConfirmEmailChangePage from "../(public)/confirm-email-change/page";
import MagicLinkPage from "../(public)/login/magic/page";
import VerifyEmailPage from "../(public)/verify-email/page";
import { BookingRequestVerifyClient } from "../(website-dynamic)/booking-requests/verify/[token]/booking-request-verify-client";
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
  vi.restoreAllMocks();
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

const referrerPolicy = () =>
  document.head.querySelector('meta[name="referrer"]')?.getAttribute("content");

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

  it("keeps the token out of the Referer header", async () => {
    await openLink(page);
    expect(referrerPolicy()).toBe("no-referrer");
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

  it("is usable again when Back restores the page as it was left", async () => {
    mocks.fetch.mockImplementation(async () => answer(200, { redirectTo: done }));
    await openLink(page);
    const press = button(label);
    fireEvent.click(press);
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledTimes(1));
    expect(press).toBeDisabled();
    fireEvent(window, Object.assign(new Event("pageshow"), { persisted: true }));
    expect(press).toBeEnabled();
    fireEvent.click(press);
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledTimes(2));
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
    ["500", () => Promise.resolve(answer(500, { error: "Internal server error" }))],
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

describe("/booking-requests/verify/[token]", () => {
  const page = <BookingRequestVerifyClient token={TOKEN} clubLodgeName="Test Lodge" />;
  const label = "Confirm my email";
  const confirmed = { outcome: "verified", guestCount: 2 };

  it("does nothing on load", async () => {
    await openLink(page);
    expect(button(label)).toBeEnabled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("keeps the token out of the Referer header", async () => {
    await openLink(page);
    expect(referrerPolicy()).toBe("no-referrer");
  });

  it("a double press confirms once and announces the outcome", async () => {
    mocks.fetch.mockResolvedValue(answer(200, confirmed));
    await openLink(page);
    const status = screen.getByRole("status");
    expect(status).toBeEmptyDOMElement();
    const press = button(label);
    act(() => {
      press.click();
      press.click();
    });
    await waitFor(() => expect(status).toHaveTextContent("Your email address is confirmed."));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(`/api/booking-requests/verify/${TOKEN}`, {
      method: "POST",
    });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    [200, { outcome: "already_verified" }, "Your email address is confirmed."],
    [404, { outcome: "invalid" }, "This confirmation link is not valid."],
    [410, { outcome: "expired" }, "This confirmation link has expired."],
  ])("%i %j is final", async (status, body, message) => {
    mocks.fetch.mockResolvedValue(answer(status, body));
    await openLink(page);
    fireEvent.click(button(label));
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["405 from an older server", () => Promise.resolve(new Response("", { status: 405 }))],
    ["429", () => Promise.resolve(answer(429, { error: "Too many requests" }))],
    ["500", () => Promise.resolve(new Response("", { status: 500 }))],
    ["network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["an answer it does not know", () => Promise.resolve(answer(200, null))],
  ])("%s keeps the button and never calls the link invalid", async (_case, outcome) => {
    mocks.fetch.mockImplementationOnce(outcome);
    await openLink(page);
    fireEvent.click(button(label));
    const alert = await screen.findByText(EMAIL_LINK_RETRY_MESSAGE);
    await expectRecoveryAlertToHoldFocus(alert);
    expect(screen.queryByText(/not valid/)).toBeNull();

    mocks.fetch.mockResolvedValueOnce(answer(200, confirmed));
    fireEvent.click(button(label));
    expect(await screen.findByText("Your email address is confirmed.")).toBeVisible();
  });
});

describe("/login/magic", () => {
  const label = "Sign me in";
  // Without `redirectTo`, Auth.js keeps this page's address, token and all, in a cookie.
  const SIGN_IN = { token: TOKEN, redirect: false, redirectTo: "/login/magic" };
  let replaceState: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    replaceState = vi.spyOn(window.history, "replaceState");
    mocks.getProviders.mockResolvedValue({ "magic-link": {} });
  });

  /** Answers the two reads the page makes once `signIn` has succeeded. */
  function signedInWith(twoFactor: Record<string, unknown>) {
    mocks.signIn.mockResolvedValue({ error: undefined });
    mocks.fetch.mockImplementation(async (url: string) =>
      answer(200, url === "/api/auth/2fa/status" ? twoFactor : { path: "/admin" }),
    );
  }

  it("does nothing on load", async () => {
    await openLink(<MagicLinkPage />);
    expect(button(label)).toBeEnabled();
    expect(mocks.getProviders).not.toHaveBeenCalled();
    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("keeps the token out of the Referer header", async () => {
    await openLink(<MagicLinkPage />);
    expect(referrerPolicy()).toBe("no-referrer");
  });

  it("a double press scrubs the address, signs in once and goes to the landing page", async () => {
    signedInWith({ required: false });
    await openLink(<MagicLinkPage />);
    const press = button(label);
    act(() => {
      press.click();
      press.click();
    });
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/admin"));
    expect(mocks.signIn).toHaveBeenCalledTimes(1);
    expect(mocks.signIn).toHaveBeenCalledWith("magic-link", SIGN_IN);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/login/magic");
    expect(replaceState.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.assign.mock.invocationCallOrder[0]!,
    );
  });

  it("a member with two-factor sign-in is still challenged after the press", async () => {
    signedInWith({ required: true, verified: false, enrolled: true });
    await openLink(<MagicLinkPage />);
    fireEvent.click(button(label));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/login/verify"));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the request fails", 0, () => Promise.reject(new TypeError("Failed to fetch"))],
    ["there is no result", 0, () => Promise.resolve(undefined)],
    ["the server fails", 1, () => Promise.resolve({ error: "Configuration" })],
  ])("when %s, it keeps the link and offers another press", async (_case, scrubs, outcome) => {
    mocks.signIn.mockImplementationOnce(outcome);
    await openLink(<MagicLinkPage />);
    fireEvent.click(button(label));
    expect(await screen.findByText(EMAIL_LINK_RETRY_MESSAGE)).toBeVisible();
    // The session may have arrived with the answer lost, so no claim either way.
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("We couldn't confirm your sign-in");
    expect(screen.queryByText(/didn't work|already been used/)).toBeNull();
    // With no answer the address keeps the link, so a reload or Back works too.
    expect(replaceState).toHaveBeenCalledTimes(scrubs);

    signedInWith({ required: false });
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/admin"));
    expect(mocks.signIn).toHaveBeenLastCalledWith("magic-link", SIGN_IN);
  });

  // `signIn` itself leaves for the Auth.js error page when the site is not
  // answering, which would take the token in memory with it.
  it("does not start signing in while the site is not answering", async () => {
    mocks.getProviders.mockResolvedValueOnce(null);
    await openLink(<MagicLinkPage />);
    fireEvent.click(button(label));
    expect(await screen.findByText(EMAIL_LINK_RETRY_MESSAGE)).toBeVisible();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("We couldn't confirm your sign-in");
    expect(mocks.signIn).not.toHaveBeenCalled();
    // The link still works after a reload.
    expect(replaceState).not.toHaveBeenCalled();

    signedInWith({ required: false });
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/admin"));
  });

  it.each(["CredentialsSignin", "AccessDenied"])("%s is final", async (error) => {
    mocks.signIn.mockResolvedValue({ error });
    await openLink(<MagicLinkPage />);
    fireEvent.click(button(label));
    expect(await screen.findByText("This sign-in link didn't work")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["is lost", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["is cut short", async () => new Response("{")],
  ])("goes on when the two-factor answer %s, and never offers the spent link again", async (_case, reply) => {
    signedInWith({});
    mocks.fetch.mockImplementationOnce(reply);
    await openLink(<MagicLinkPage />);
    fireEvent.click(button(label));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("/admin"));
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("announces what replaces the button", async () => {
    mocks.signIn.mockResolvedValue({ error: "CredentialsSignin" });
    await openLink(<MagicLinkPage />);
    const status = screen.getByRole("status");
    fireEvent.click(button(label));
    await waitFor(() => expect(status).toHaveTextContent("This sign-in link didn't work"));
    expect(status).toBeInTheDocument();
  });

  it("a link with no token says so at once, with nothing to press", async () => {
    mocks.searchParams = new URLSearchParams();
    await openLink(<MagicLinkPage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "This sign-in link didn't work",
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(mocks.signIn).not.toHaveBeenCalled();
  });
});
