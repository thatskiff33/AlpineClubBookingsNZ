// @vitest-environment jsdom

/**
 * A refused read or save of the membership cancellation settings reads the one
 * way every admin screen does (#5347): a worded 403 keeps its own sentence, a
 * bare 403 shows the screen's view-forbidden sentence on the read and the shared
 * reason on a save (never the raw word "Forbidden"), a 4xx shows the route's
 * sentence, and a 5xx shows the screen's own sentence. A refused save also
 * leaves a standing notice carrying the same sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { bareForbiddenReply } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "admin-1", adminPermissionMatrix: { membership: "edit" } } },
  }),
}));

import { MembershipCancellationSettingsPanel } from "@/components/admin/membership-cancellation-settings-panel";

type Answer = () => Response | Promise<Response>;

const WORDED = "Two-factor verification required";
const VIEW_FORBIDDEN =
  "Your admin role cannot view the membership cancellation settings. Membership view access is required. Refresh the page to see the latest permissions.";

const SETTINGS = {
  settings: {
    warningText: "Warn",
    rejoinProcessText: "Rejoin",
    xeroArchiveContactsOnCancellation: false,
    xeroContactGroups: [],
  },
};

function stubFetch(method: "GET" | "PUT", answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      (init?.method ?? "GET") === method ? answer() : Response.json(SETTINGS),
    ),
  );
}

async function load(answer: Answer) {
  stubFetch("GET", answer);
  render(<MembershipCancellationSettingsPanel />);
}

async function save(answer: Answer) {
  stubFetch("PUT", answer);
  render(<MembershipCancellationSettingsPanel />);
  fireEvent.click(await screen.findByRole("button", { name: /Save Cancellation Settings/i }));
}

beforeEach(() => vi.mocked(toast.error).mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("membership cancellation settings: a refused read", () => {
  it("keeps a worded 403's own sentence", async () => {
    await load(() => Response.json({ error: WORDED }, { status: 403 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
  });

  it("shows the view-forbidden sentence for a bare 403, never the raw word", async () => {
    await load(bareForbiddenReply);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(VIEW_FORBIDDEN));
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await load(() => Response.json({ error: "private database detail" }, { status: 500 }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to load membership cancellation settings"),
    );
    expect(toast.error).not.toHaveBeenCalledWith("private database detail");
  });
});

describe("membership cancellation settings: a refused save", () => {
  it("keeps a worded 403's own sentence, in the toast and the standing notice", async () => {
    await save(() => Response.json({ error: WORDED }, { status: 403 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
    expect(await screen.findByRole("alert")).toHaveTextContent(WORDED);
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    await save(bareForbiddenReply);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADMIN_FORBIDDEN_SAVE_REASON));
    expect(await screen.findByRole("alert")).toHaveTextContent(ADMIN_FORBIDDEN_SAVE_REASON);
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the route's sentence for a 4xx, with no standing notice", async () => {
    await save(() => Response.json({ error: "That value is not allowed." }, { status: 422 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That value is not allowed."));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await save(() => Response.json({ error: "private database detail" }, { status: 500 }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to save membership cancellation settings"),
    );
    expect(toast.error).not.toHaveBeenCalledWith("private database detail");
  });
});
