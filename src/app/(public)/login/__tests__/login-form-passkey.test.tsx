// @vitest-environment jsdom

import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockSignIn, mockStartAuthentication } = vi.hoisted(() => ({
  mockSignIn: vi.fn(),
  mockStartAuthentication: vi.fn(),
}));

vi.mock("next-auth/react", () => ({ signIn: mockSignIn }));
vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: mockStartAuthentication,
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ name: "Test Club" }),
}));

import { LoginForm } from "@/app/(public)/login/login-form";

const assignMock = vi.fn();
const originalLocation = window.location;

function renderForm() {
  return render(
    <LoginForm verified={false} emailChanged={false} redirectTo="/dashboard" />,
  );
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSignIn.mockResolvedValue({});
  mockStartAuthentication.mockResolvedValue({ id: "cred-1", response: {} });
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { assign: assignMock },
  });
});

afterEach(() => {
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: originalLocation,
  });
  vi.unstubAllGlobals();
});

describe("LoginForm passkey button (#4614)", () => {
  it("always shows the button", () => {
    renderForm();
    expect(
      screen.getByRole("button", { name: "Sign in with a passkey" }),
    ).toHaveAttribute("type", "button");
  });

  it("shows the same sentence when the ceremony is cancelled", async () => {
    mockStartAuthentication.mockRejectedValue(new Error("The operation either timed out or was not allowed."));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ challenge: "c" }))),
    );
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    expect(
      await screen.findByText(
        "Couldn't sign in with a passkey. Try again, or use your password.",
      ),
    ).toBeInTheDocument();
    expect(mockSignIn).not.toHaveBeenCalled();
  });

  it("shows inbox guidance without a resend, and a password-reset link, only for those codes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/auth/passkey/verify")) {
          return Promise.resolve(jsonResponse({ code: "EMAIL_NOT_VERIFIED" }, 400));
        }
        return Promise.resolve(jsonResponse({ challenge: "c" }));
      }),
    );
    const { unmount } = renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    expect(await screen.findByText("Please verify your email")).toBeInTheDocument();
    expect(screen.getByText(/Check your inbox for a verification email/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /resend verification/i })).not.toBeInTheDocument();
    unmount();

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/auth/passkey/verify")) {
          return Promise.resolve(jsonResponse({ code: "PASSWORD_CHANGE_REQUIRED" }, 400));
        }
        return Promise.resolve(jsonResponse({ challenge: "c" }));
      }),
    );
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    expect(await screen.findByRole("link", { name: "Forgot password" })).toHaveAttribute(
      "href",
      "/forgot-password",
    );
  });

  it("disables both buttons while a passkey sign-in is in progress", async () => {
    let release: (value: unknown) => void = () => undefined;
    mockStartAuthentication.mockImplementation(
      () => new Promise((resolve) => {
        release = resolve;
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ challenge: "c" }))),
    );
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    await waitFor(() => expect(mockStartAuthentication).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Sign in with a passkey" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Signing in..." })).toBeDisabled();
    await act(async () => {
      release({ id: "cred-1", response: {} });
    });
  });

  it("lands without visiting the second-step page", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/passkey/verify")) {
        return Promise.resolve(jsonResponse({ ticket: "a".repeat(64) }));
      }
      if (url.includes("/api/auth/post-login-landing")) {
        return Promise.resolve(jsonResponse({ path: "/dashboard" }));
      }
      return Promise.resolve(jsonResponse({ challenge: "c" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    await waitFor(() => expect(assignMock).toHaveBeenCalledWith("/dashboard"));
    expect(mockSignIn).toHaveBeenCalledWith("passkey", {
      ticket: "a".repeat(64),
      redirect: false,
    });
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("/login/verify"))).toBe(false);
    expect(urls.some((url) => url.includes("/api/auth/2fa/status"))).toBe(false);
  });

  it("shows the wait sentence when the address limit is reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ error: "Too many" }, 429))),
    );
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    expect(
      await screen.findByText(
        "Too many sign-in attempts. Please wait a few minutes and try again.",
      ),
    ).toBeInTheDocument();
  });
});
