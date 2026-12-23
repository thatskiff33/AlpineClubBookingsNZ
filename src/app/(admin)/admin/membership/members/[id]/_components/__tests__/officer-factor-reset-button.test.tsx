// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bareForbiddenReply } from "@/lib/__tests__/support/failed-write-cases";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";

const refresh = vi.hoisted(() => vi.fn());
const release = vi.hoisted(() => ({ on: false }));
const viewer = vi.hoisted(() => ({ moduleOn: false }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
// The slot reads the club-wide module from the viewer's session claim.
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { twoFactorRequired: viewer.moduleOn } } }),
}));
vi.mock("@/lib/officer-sign-in-switch", () => ({
  get OFFICER_SIGN_IN_ENFORCED() {
    return release.on;
  },
}));

import {
  OfficerFactorResetButton,
  OfficerFactorResetSlot,
} from "../officer-factor-reset-button";

const MEMBER = { id: "member-2", role: "USER", accessRoles: [], canLogin: true };

function slot(overrides: Partial<Parameters<typeof OfficerFactorResetSlot>[0]> = {}) {
  return render(
    <OfficerFactorResetSlot
      member={MEMBER}
      isSelf={false}
      actorIsFullAdmin
      {...overrides}
    />,
  );
}

// Owner decision, 30 Nov 2026 (#4620): the button follows the route's rule.
describe("where the factor reset button is offered (ALP-810)", () => {
  beforeEach(() => {
    release.on = false;
    viewer.moduleOn = false;
  });

  it("is absent with the club-wide module off and officer sign-in off", () => {
    slot();
    expect(screen.queryByRole("button", { name: "Reset two-factor" })).toBeNull();
  });

  it("is offered under the club-wide module while officer sign-in is off", () => {
    viewer.moduleOn = true;
    slot();
    expect(screen.getByRole("button", { name: "Reset two-factor" })).toBeInTheDocument();
  });

  it("is offered once officer sign-in is on, module on or off", () => {
    release.on = true;
    slot();
    expect(screen.getByRole("button", { name: "Reset two-factor" })).toBeInTheDocument();
  });

  it("is never offered to a non-Full-Admin or on your own account", () => {
    viewer.moduleOn = true;
    slot({ actorIsFullAdmin: false });
    slot({ isSelf: true });
    expect(screen.queryByRole("button", { name: "Reset two-factor" })).toBeNull();
  });
});

function stubReset(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

describe("officer factor reset button (#4618, #4620)", () => {
  beforeEach(() => {
    refresh.mockReset();
  });

  it("announces a refused reset as an alert, not as a status", async () => {
    stubReset(409, { error: "You cannot reset your own factors." });
    render(<OfficerFactorResetButton memberId="member-2" />);
    // Both regions are mounted before anything happens, and take no room.
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    expect(screen.getByRole("alert")).toHaveClass("sr-only");
    fireEvent.click(screen.getByRole("button", { name: "Reset two-factor" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "You cannot reset your own factors.",
      );
    });
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("announces a completed reset politely and refreshes the page", async () => {
    stubReset(200, { ok: true });
    render(<OfficerFactorResetButton memberId="member-2" />);
    fireEvent.click(screen.getByRole("button", { name: "Reset two-factor" }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        "Their authenticator and passkeys were reset",
      );
    });
    expect(screen.getByRole("status")).not.toHaveClass("sr-only");
    expect(screen.getByRole("alert")).toHaveTextContent("");
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

// #5347: a refused reset reads the one way every admin write does.
describe("a refused officer factor reset (#5347)", () => {
  async function pressReset(answer: () => Response | Promise<Response>) {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<OfficerFactorResetButton memberId="member-2" />);
    fireEvent.click(screen.getByRole("button", { name: "Reset two-factor" }));
  }

  beforeEach(() => {
    refresh.mockReset();
  });

  it("keeps a worded 403's own sentence", async () => {
    await pressReset(() => Response.json({ error: "Resets are paused tonight." }, { status: 403 }));

    expect(await screen.findByText("Resets are paused tonight.")).toBeInTheDocument();
  });

  // Both bare 403s the route gives (no support edit access, or not a Full
  // Admin) are about who may reset, never "can view but cannot make changes".
  it("says only a Full Admin can reset for a bare 403, never the raw word", async () => {
    await pressReset(bareForbiddenReply);

    expect(await screen.findByText("Only a Full Admin can reset two-factor sign-in.")).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
  });

  it("keeps the confirm-it's-you sentence for the re-authentication refusal", async () => {
    stubReset(403, { error: "Confirm it's you before continuing.", code: "REAUTH_REQUIRED" });
    // No confirm dialog is mounted, so the replay is never offered.
    render(<OfficerFactorResetButton memberId="member-2" />);
    fireEvent.click(screen.getByRole("button", { name: "Reset two-factor" }));

    expect(await screen.findByText("The reset needs you to confirm it's you first.")).toBeInTheDocument();
  });

  it("shows the button's own sentence for a 500, never the server's text", async () => {
    await pressReset(() => Response.json({ error: "db exploded" }, { status: 500 }));

    expect(await screen.findByText("The reset did not run.")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});
