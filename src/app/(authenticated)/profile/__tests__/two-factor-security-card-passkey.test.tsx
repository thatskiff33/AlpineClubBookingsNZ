// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
