// @vitest-environment jsdom

/**
 * A refused admin notification preference save reads the one way every admin
 * save does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the
 * shared reason, never the raw word "Forbidden"; a 4xx shows the route's
 * sentence; a 5xx or an unreadable reply shows the panel's own message. The
 * toast names the admin card in front of the sentence, so these read it whole.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import {
  adminNotificationKeysForMember,
  resolveEffectiveAdminNotificationPreferences,
} from "@/lib/admin-notification-preferences";
import {
  bareForbiddenReply,
  htmlErrorPage,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only",
  useAdminAreaEditAccess: () => true,
}));

import { AdminNotificationSettings } from "@/app/(admin)/admin/messages/notifications/notifications-settings";

const fullAdmin = { accessRoles: [{ role: "ADMIN" }], canLogin: true };

const card = {
  id: "admin-a",
  name: "Ada Admin",
  email: "ada@club.test",
  roleLabels: ["Full Admin"],
  availableKeys: adminNotificationKeysForMember(fullAdmin),
  preferences: resolveEffectiveAdminNotificationPreferences(fullAdmin, null),
};

const FALLBACK = "Failed to update notification preferences";

async function save(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<AdminNotificationSettings initialAdmins={[card]} />);
  fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
  fireEvent.click(screen.getByLabelText("Booking change requests"));
  fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("a refused notification preference save", () => {
  it("keeps a worded 403's own sentence", async () => {
    await save(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));

    expect(await screen.findByText("Ada Admin: Confirm it's you before continuing.")).toBeInTheDocument();
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    await save(bareForbiddenReply);

    expect(await screen.findByText(`Ada Admin: ${ADMIN_FORBIDDEN_SAVE_REASON}`)).toBeInTheDocument();
    expect(screen.queryByText(/Forbidden/)).not.toBeInTheDocument();
  });

  it("shows the route's own sentence for a 4xx", async () => {
    await save(() => Response.json({ error: "Stale page: reload and try again." }, { status: 400 }));

    expect(await screen.findByText("Ada Admin: Stale page: reload and try again.")).toBeInTheDocument();
  });

  it.each([
    ["a 500 carrying a sentence", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 })],
    ["an HTML 502", () => htmlErrorPage(502)],
  ])("shows the panel's own message for %s", async (_name, answer) => {
    await save(answer);

    expect(await screen.findByText(`Ada Admin: ${FALLBACK}`)).toBeInTheDocument();
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});
