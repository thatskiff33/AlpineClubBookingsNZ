// @vitest-environment jsdom

/**
 * A refused lodge save or active toggle reads the one way every admin save
 * does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the
 * shared reason, and a 4xx shows the server's sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  htmlErrorPage,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/admin/lodges",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import AdminLodgesPage from "../page";

type Answer = () => Response | Promise<Response>;

const LODGE = {
  id: "lodge-1",
  name: "Lodge One",
  slug: "lodge-one",
  active: true,
  isDefault: false,
};

function stubFetch(isWrite: (method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (isWrite(method)) return answer();
      if (url === "/api/admin/modules") return Response.json({ settings: { bedAllocation: true } });
      return Response.json({ lodges: [LODGE] });
    }),
  );
}

async function editSave(answer: Answer) {
  stubFetch((method) => method === "PATCH", answer);
  render(<AdminLodgesPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
}

async function toggleActive(answer: Answer) {
  stubFetch((method) => method === "PATCH", answer);
  render(<AdminLodgesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Deactivate" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lodges: a refused lodge save", () => {
  itWordsA403Save({ submit: editSave });

  it("shows the screen's own sentence, not a parse error, for an HTML 502", async () => {
    await editSave(() => htmlErrorPage(502));
    expect(await screen.findAllByText("Failed to save lodge")).not.toHaveLength(0);
  });

  it("shows the route's own sentence for a 4xx", async () => {
    await editSave(() => Response.json({ error: "That slug is taken." }, { status: 409 }));
    expect(await screen.findAllByText("That slug is taken.")).not.toHaveLength(0);
  });
});

describe("lodges: a refused active toggle", () => {
  itWordsA403Save({ submit: toggleActive });

  it("explains the pause and original order before deactivating a lodge with a waitlist", async () => {
    const confirm = vi.fn<(message: string) => boolean>().mockReturnValue(false);
    vi.stubGlobal("confirm", confirm);
    await toggleActive(() => Response.json({
      code: "LODGE_HAS_DEPENDENCIES",
      dependencies: { futureBookings: 0, waitlistEntries: 2, hutLeaderAssignments: 0, kioskBindings: 0 },
    }, { status: 409 }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    const message = confirm.mock.calls[0][0];
    expect(message).toContain("2 waitlist entries");
    expect(message).toContain("stops new bookings and new waitlist offers");
    expect(message).toContain("can still get offers at other open lodges they chose");
    expect(message).toContain("original order");
  });

  it("shows the screen's own sentence, not a parse error, for an HTML 502", async () => {
    await toggleActive(() => htmlErrorPage(502));
    expect(await screen.findAllByText("Failed to update lodge")).not.toHaveLength(0);
  });

  it("shows a 403 that carries the dependencies code as a refusal, not a confirm", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    await toggleActive(() =>
      Response.json(
        {
          error: "Your role may not deactivate lodges.",
          code: "LODGE_HAS_DEPENDENCIES",
          dependencies: { futureBookings: 2, waitlistEntries: 0, hutLeaderAssignments: 0, kioskBindings: 0 },
        },
        { status: 403 },
      ),
    );
    expect(await screen.findAllByText("Your role may not deactivate lodges.")).not.toHaveLength(0);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows the route's own sentence for a 4xx", async () => {
    await toggleActive(() =>
      Response.json({ error: "At least one lodge must stay active." }, { status: 409 }),
    );
    expect(await screen.findAllByText("At least one lodge must stay active.")).not.toHaveLength(0);
  });
});
