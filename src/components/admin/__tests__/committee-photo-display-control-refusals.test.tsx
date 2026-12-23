// @vitest-environment jsdom

/**
 * A refused committee photo display save reads the one way every admin screen
 * does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the shared
 * reason (the route needs Content edit access), never the raw word "Forbidden",
 * a 4xx shows the route's sentence and a 5xx the control's own message. The
 * sentence shows in a toast.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

const mocks = vi.hoisted(() => ({ toastSuccess: vi.fn(), toastError: vi.fn() }));

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: () => true,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only reason",
}));

vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));

import { CommitteePhotoDisplayControl } from "@/components/admin/committee-photo-display-control";

const FALLBACK = "Could not update committee photo display.";
const WORDED = "Confirm it's you before continuing.";
const SETTINGS = { committeePhotoDisplay: "NONE" };

type Answer = () => Response | Promise<Response>;

async function save(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "PUT" ? answer() : Response.json({ settings: SETTINGS }),
    ),
  );
  render(<CommitteePhotoDisplayControl />);
  await screen.findByLabelText("Committee photo display");
  fireEvent.click(screen.getByRole("button", { name: /save photo display/i }));
}

async function toasted(message: string) {
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(message));
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Committee photo display: a refused save", () => {
  it("keeps a worded 403's own sentence", async () => {
    await save(() => Response.json({ error: WORDED }, { status: 403 }));
    await toasted(WORDED);
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    await save(bareForbiddenReply);
    await toasted(ADMIN_FORBIDDEN_SAVE_REASON);
    expect(mocks.toastError).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the route's sentence for a 4xx", async () => {
    await save(() => Response.json({ error: "That record no longer exists." }, { status: 404 }));
    await toasted("That record no longer exists.");
  });

  it("shows the control's own message for a 5xx that carries a sentence", async () => {
    await save(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));
    await toasted(FALLBACK);
  });

  it("shows the control's own message for an HTML error page", async () => {
    await save(() => htmlErrorPage(502));
    await toasted(FALLBACK);
  });

  it("shows the control's own message when the request never gets an answer", async () => {
    await save(() => Promise.reject(new TypeError("Failed to fetch")));
    await toasted(FALLBACK);
  });
});
