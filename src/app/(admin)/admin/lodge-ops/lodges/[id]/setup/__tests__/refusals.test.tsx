// @vitest-environment jsdom

/**
 * A refused save in the lodge setup wizard reads the one way every admin save
 * does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the
 * shared reason, a 4xx shows the route's sentence, and a 5xx or an unreadable
 * reply shows the step's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useParams: () => ({ id: "lodge-2" }),
  usePathname: () => "/admin/lodges/lodge-2/setup",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import LodgeSetupWizardPage from "../page";

type Answer = () => Response | Promise<Response>;

const LODGE = { id: "lodge-2", name: "River Lodge", slug: "river-lodge", active: true, doorCode: null, travelNote: null };

function stubWizard(isWrite: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (isWrite(url, method)) return answer();
      if (url === "/api/admin/lodges") return Response.json({ lodges: [LODGE] });
      if (url === "/api/admin/modules") {
        return Response.json({ settings: { bedAllocation: true, lockers: true, chores: false } });
      }
      return Response.json({});
    }),
  );
}

const skip = () => fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));

async function refuseIdentity(answer: Answer) {
  stubWizard((url, method) => url.startsWith("/api/admin/lodges/") && method === "PATCH", answer);
  render(<LodgeSetupWizardPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Save and continue" }));
}

async function refuseRooms(answer: Answer) {
  stubWizard((url) => url === "/api/admin/bed-allocation/rooms/bulk", answer);
  render(<LodgeSetupWizardPage />);
  await screen.findByRole("button", { name: "Save and continue" });
  skip();
  fireEvent.click(await screen.findByRole("button", { name: "Create rooms" }));
}

async function refuseLockers(answer: Answer) {
  stubWizard((url) => url === "/api/admin/lockers/bulk", answer);
  render(<LodgeSetupWizardPage />);
  await screen.findByRole("button", { name: "Save and continue" });
  skip();
  await screen.findByRole("button", { name: "Create rooms" });
  skip();
  fireEvent.click(await screen.findByRole("button", { name: "Create lockers" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lodge setup wizard: the identity save is refused", () => {
  itWordsA403Save({ submit: refuseIdentity });

  it("shows the step's own sentence for an HTML 502", async () => {
    await refuseIdentity(() => htmlErrorPage(502));
    expect(await screen.findAllByText("Failed to save lodge")).not.toHaveLength(0);
  });
});

describe("lodge setup wizard: creating rooms is refused", () => {
  itWordsA403Save({ submit: refuseRooms });

  it("shows the route's own sentence for a 4xx", async () => {
    await refuseRooms(() => Response.json({ error: "Too many rooms." }, { status: 400 }));
    expect(await screen.findAllByText("Too many rooms.")).not.toHaveLength(0);
  });
});

describe("lodge setup wizard: creating lockers is refused", () => {
  itWordsA403Save({ submit: refuseLockers });

  it("shows the step's own sentence for an HTML 502", async () => {
    await refuseLockers(() => htmlErrorPage(502));
    expect(await screen.findAllByText("Failed to create lockers")).not.toHaveLength(0);
  });
});
