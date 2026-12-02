// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ConfirmItsYouHost,
  fetchWithRecentAuth,
} from "@/components/confirm-its-you";
import { expectRecoveryAlertToHoldFocus } from "@/lib/__tests__/helpers/focus";
import { LOST_FACTOR_HELP, recentAuthRefusalBody } from "@/lib/recent-auth";

const RESTORE_BODY = JSON.stringify({ filename: "nightly.sql", confirm: "RESTORE" });

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function Harness() {
  const [status, setStatus] = useState("idle");
  return (
    <>
      <ConfirmItsYouHost />
      <button
        type="button"
        onClick={() => {
          void fetchWithRecentAuth("/api/admin/restore", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: RESTORE_BODY,
          }).then((response) => setStatus(String(response.status)));
        }}
      >
        Restore
      </button>
      <p data-testid="status">{status}</p>
    </>
  );
}

function protectedCalls(calls: Array<{ url: string; init?: RequestInit }>) {
  return calls.filter((call) => !call.url.includes("/api/auth/reauth"));
}

describe("confirm it's you dialog (#4616)", () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        calls.push({ url, init });
        if (url.includes("/api/auth/reauth") && init?.method !== "POST") {
          return jsonResponse({ factors: ["PASSWORD"] });
        }
        if (url.includes("/api/auth/reauth")) {
          return jsonResponse({ ok: true });
        }
        return jsonResponse(recentAuthRefusalBody(), 403);
      }),
    );
  });

  // The open request is module state, so a dialog a test leaves open would
  // greet the next test. Close it while its Cancel button is still mounted.
  afterEach(() => {
    const cancel = screen.queryByRole("button", { name: "Cancel" });
    if (cancel) fireEvent.click(cancel);
  });

  it("replays the original request once, with the same body", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    const password = await screen.findByLabelText("Password");
    fireEvent.change(password, { target: { value: "lodge-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() => {
      expect(screen.getByTestId("status").textContent).toBe("403");
    });

    const restored = protectedCalls(calls);
    expect(restored).toHaveLength(2);
    expect(restored[0]?.init?.body).toBe(RESTORE_BODY);
    expect(restored[1]?.init?.body).toBe(RESTORE_BODY);
    expect(restored[0]?.init?.method).toBe("POST");
    expect(calls.filter((call) => call.url.includes("/api/auth/reauth"))).toHaveLength(2);
  });

  it("does not replay when the person cancels", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await screen.findByLabelText("Password");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(screen.getByTestId("status").textContent).toBe("403");
    });
    expect(protectedCalls(calls)).toHaveLength(1);
    expect(
      calls.filter((call) => call.init?.method === "POST" && call.url.includes("/api/auth/reauth")),
    ).toHaveLength(0);
  });

  it("says it is loading, then focuses the field, and ties a refusal to it", async () => {
    let releaseFactors: () => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/auth/reauth") && init?.method !== "POST") {
          await new Promise<void>((resolve) => {
            releaseFactors = resolve;
          });
          return jsonResponse({ factors: ["TOTP"] });
        }
        if (url.includes("/api/auth/reauth")) {
          return jsonResponse({ error: "That code didn't match." }, 400);
        }
        return jsonResponse(recentAuthRefusalBody(), 403);
      }),
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Checking how you can confirm",
    );
    // The alert region is mounted, empty, before any failure.
    expect(screen.getByRole("alert")).toHaveTextContent("");
    releaseFactors();

    const code = await screen.findByLabelText("Authenticator code");
    await waitFor(() => expect(code).toHaveFocus());
    expect(code).not.toHaveAttribute("aria-invalid");

    fireEvent.change(code, { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("That code didn't match.");
    });
    expect(code).toHaveAttribute("aria-invalid", "true");
    expect(code).toHaveAttribute("aria-describedby", "reauth-error");
    expect(screen.getByRole("alert")).toHaveAttribute("id", "reauth-error");
  });

  it("moves to the refusal each time, even when the same message comes back", async () => {
    let releaseProof: () => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/auth/reauth") && init?.method !== "POST") {
          return jsonResponse({ factors: ["PASSWORD"] });
        }
        if (url.includes("/api/auth/reauth")) {
          await new Promise<void>((resolve) => {
            releaseProof = resolve;
          });
          return jsonResponse({ error: "That password didn't match." }, 400);
        }
        return jsonResponse(recentAuthRefusalBody(), 403);
      }),
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    const password = await screen.findByLabelText("Password");
    // Nothing to report yet: the progress line is mounted but out of the layout.
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(screen.getByRole("status")).toHaveClass("sr-only");

    for (const attempt of ["first-guess", "second-guess"]) {
      fireEvent.change(password, { target: { value: attempt } });
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      await waitFor(() => {
        expect(screen.getByRole("status")).toHaveTextContent("Checking…");
      });
      expect(screen.getByRole("status")).not.toHaveClass("sr-only");
      releaseProof();
      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent("That password didn't match.");
      });
      await expectRecoveryAlertToHoldFocus(screen.getByRole("alert"));
      expect(screen.getByRole("status")).toHaveTextContent("");
      password.focus();
      expect(password).toHaveFocus();
    }
  });

  // #5585 re-review: an officer who lost their app and signed in with a
  // recovery code is asked for the app or a passkey; the dialog names the
  // factor reset, which is their way back.
  it.each([
    [["TOTP"], true],
    [["PASSKEY"], true],
    [["TOTP", "PASSKEY"], true],
    [["PASSWORD"], false],
  ])("names the factor reset when it offers %j: %s", async (factors, shown) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/auth/reauth") && init?.method !== "POST") {
          return jsonResponse({ factors });
        }
        return jsonResponse(recentAuthRefusalBody(), 403);
      }),
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await screen.findByRole("button", { name: "Cancel" });
    await waitFor(() => {
      expect(screen.getByRole("status")).not.toHaveTextContent("Checking how you can confirm");
    });
    if (shown) {
      expect(screen.getByText(LOST_FACTOR_HELP)).toBeInTheDocument();
      expect(LOST_FACTOR_HELP).toMatch(/reset your factors/);
    } else {
      expect(screen.queryByText(LOST_FACTOR_HELP)).not.toBeInTheDocument();
    }
  });

  it("leaves the code field unmarked when it is the passkey that failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/auth/reauth") && init?.method !== "POST") {
          // No passkey options, so the passkey attempt fails before any request.
          return jsonResponse({ factors: ["TOTP", "PASSKEY"] });
        }
        return jsonResponse(recentAuthRefusalBody(), 403);
      }),
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    const code = await screen.findByLabelText("Authenticator code");

    fireEvent.click(screen.getByRole("button", { name: "Use your passkey" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("That didn't match. Try again.");
    });
    expect(code).not.toHaveAttribute("aria-invalid");
    expect(code).not.toHaveAttribute("aria-describedby");
  });

  it("sends a FormData body on the original attempt and the one replay", async () => {
    render(<ConfirmItsYouHost />);
    const body = new FormData();
    body.append("bundle", "zip-bytes");
    body.append("expectedFingerprint", "abc");
    const pending = fetchWithRecentAuth("/api/admin/config-transfer/apply", {
      method: "POST",
      body,
    });

    const password = await screen.findByLabelText("Password");
    fireEvent.change(password, { target: { value: "lodge-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await pending;

    const sent = protectedCalls(calls);
    expect(sent).toHaveLength(2);
    for (const call of sent) {
      expect(call.init?.body).toBeInstanceOf(FormData);
      const form = call.init?.body as FormData;
      expect(form.get("bundle")).toBe("zip-bytes");
      expect(form.get("expectedFingerprint")).toBe("abc");
    }
  });
});
