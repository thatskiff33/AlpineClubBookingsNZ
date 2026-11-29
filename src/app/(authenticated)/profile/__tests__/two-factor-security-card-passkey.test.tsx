// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ startRegistration: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@simplewebauthn/browser", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@simplewebauthn/browser")),
  startRegistration: mocks.startRegistration,
}));

import { WebAuthnError } from "@simplewebauthn/browser";

import { TwoFactorSecurityCard } from "@/app/(authenticated)/profile/two-factor-security-card";
import { ConfirmItsYouHost } from "@/components/confirm-its-you";
import { recentAuthRefusalBody } from "@/lib/recent-auth";
import { NON_DISCOVERABLE_PASSKEY_ERROR } from "@/lib/second-factor-enrolment";

// The open confirm request is module state, so a dialog one test leaves open
// would greet the next. Close it while its Cancel button is still mounted.
afterEach(() => {
  const cancel = screen.queryByRole("button", { name: "Cancel" });
  if (cancel) fireEvent.click(cancel);
});

describe("profile passkey card: a key that cannot store a passkey (#4620)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
  });

  it("says so in the club's words when the browser refuses the key", async () => {
    mocks.startRegistration.mockRejectedValue(
      new WebAuthnError({
        message:
          "Discoverable credentials were required but no available authenticator supported it",
        code: "ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT",
        cause: new Error("ConstraintError"),
      }),
    );
    render(<TwoFactorSecurityCard enabled={false} method={null} moduleEnabled passkeys={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Add passkey" }));

    expect(await screen.findByText(NON_DISCOVERABLE_PASSKEY_ERROR)).toBeInTheDocument();
    expect(screen.getByRole("alert")).not.toHaveTextContent("Discoverable credentials");
  });

  it("keeps the browser's own message for any other refusal", async () => {
    mocks.startRegistration.mockRejectedValue(new Error("The request was cancelled."));
    render(<TwoFactorSecurityCard enabled={false} method={null} moduleEnabled passkeys={[]} />);

    fireEvent.click(screen.getByRole("button", { name: "Add passkey" }));

    expect(await screen.findByText("The request was cancelled.")).toBeInTheDocument();
  });
});

describe("profile passkey card: adding a passkey needs a recent proof (INV-AUTH-008)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks the member to confirm it's them when the server refuses a stale session", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes("/webauthn/register/options")
          ? new Response(JSON.stringify(recentAuthRefusalBody()), { status: 403 })
          : new Response(JSON.stringify({ factors: ["PASSWORD"] }), { status: 200 }),
      ),
    );
    render(
      <>
        <TwoFactorSecurityCard enabled={false} method={null} moduleEnabled passkeys={[]} />
        <ConfirmItsYouHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add passkey" }));

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(mocks.startRegistration).not.toHaveBeenCalled();
  });
});

/**
 * A refused remove or regenerate opens "Confirm it's you" and, once the member
 * confirms, sends the same request once more (INV-AUTH-008, #5585 review).
 */
describe("profile security card: confirm, then resend (INV-AUTH-008)", () => {
  const calls: Array<{ url: string; method: string }> = [];
  let refusalsLeft = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    refusalsLeft = 1;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ url, method });
        if (url.includes("/api/auth/reauth")) {
          return new Response(
            JSON.stringify(method === "POST" ? { ok: true } : { factors: ["PASSWORD"] }),
            { status: 200 },
          );
        }
        if (refusalsLeft > 0) {
          refusalsLeft -= 1;
          return new Response(JSON.stringify(recentAuthRefusalBody()), { status: 403 });
        }
        return new Response(JSON.stringify({ ok: true, recoveryCodes: ["NEW1-CODE"] }), {
          status: 200,
        });
      }),
    );
  });

  async function confirmWithPassword() {
    const password = await screen.findByLabelText("Password");
    fireEvent.change(password, { target: { value: "lodge-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  }

  function sentTo(fragment: string) {
    return calls.filter((call) => call.url.includes(fragment));
  }

  it("resends a passkey removal after the member confirms", async () => {
    render(
      <>
        <TwoFactorSecurityCard
          enabled
          method="TOTP"
          moduleEnabled
          passkeys={[{ id: "pk-1", name: "Laptop", createdAtLabel: "1 July 2026" }]}
        />
        <ConfirmItsYouHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await confirmWithPassword();

    await waitFor(() => expect(sentTo("/api/auth/2fa/webauthn/pk-1")).toHaveLength(2));
    expect(sentTo("/api/auth/2fa/webauthn/pk-1").map((call) => call.method)).toEqual([
      "DELETE",
      "DELETE",
    ]);
    expect(screen.queryByText("That passkey is no longer saved.")).toBeNull();
  });

  it("resends a recovery-code regeneration after the member confirms", async () => {
    render(
      <>
        <TwoFactorSecurityCard enabled method="TOTP" moduleEnabled passkeys={[]} />
        <ConfirmItsYouHost />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Regenerate codes" }));
    await confirmWithPassword();

    expect(await screen.findByText("NEW1-CODE")).toBeInTheDocument();
    expect(sentTo("/api/auth/2fa/recovery/regenerate")).toHaveLength(2);
  });
});
