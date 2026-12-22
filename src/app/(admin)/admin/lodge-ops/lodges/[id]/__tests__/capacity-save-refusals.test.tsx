// @vitest-environment jsdom

/**
 * A refused capacity save on the lodge configuration screen reads the one way
 * every admin save does (#5347): a worded 403 keeps its own sentence, a bare
 * 403 shows the shared reason, a 4xx shows the route's sentence, and a 5xx or
 * an unreadable reply shows the screen's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "u1",
        adminPermissionMatrix: {
          overview: "view",
          bookings: "view",
          membership: "view",
          finance: "view",
          lodge: "edit",
          content: "view",
          support: "view",
        },
      },
    },
    status: "authenticated",
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useParams: () => ({ id: "lodge-1" }),
  useSearchParams: () => new URLSearchParams(),
}));

import LodgeConfigurationHubPage from "../page";

type Answer = () => Response | Promise<Response>;

const LODGE = { id: "lodge-1", name: "Lodge 1", slug: "lodge-1", active: true, doorCode: null, travelNote: null };

async function refuseCapacitySave(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/admin/lodge-settings") && init?.method === "PUT") return answer();
      if (url.startsWith("/api/admin/lodges")) return Response.json({ lodges: [LODGE] });
      if (url.startsWith("/api/admin/modules")) return Response.json({ settings: { bedAllocation: true } });
      if (url.startsWith("/api/admin/bed-allocation/rooms")) {
        return Response.json({
          rooms: [],
          capacity: { capacity: 24, source: "configured_beds", activeBedCount: 24, activeDoubleBedCount: 0, partnerSharedHeadroom: 0 },
        });
      }
      if (url.startsWith("/api/admin/lodge-settings")) return Response.json({ capacity: null });
      if (url.startsWith("/api/admin/lockers")) return Response.json({ lockers: [] });
      if (url.startsWith("/api/admin/seasons") || url.startsWith("/api/admin/chores")) return Response.json([]);
      throw new Error(`Unstubbed fetch in test: ${url}`);
    }),
  );
  render(<LodgeConfigurationHubPage />);
  const field = (await screen.findByLabelText(/Capacity for this lodge/i)) as HTMLInputElement;
  fireEvent.change(field, { target: { value: "30" } });
  await waitFor(() => expect(field.value).toBe("30"));
  const save = screen
    .getAllByRole("button", { name: /^Save$/ })
    .find((button) => field.parentElement?.contains(button));
  fireEvent.click(save as HTMLElement);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lodge configuration: a refused capacity save", () => {
  itWordsA403Save({ submit: refuseCapacitySave });

  it("shows the route's own sentence for a 4xx", async () => {
    await refuseCapacitySave(() => Response.json({ error: "Capacity is too high." }, { status: 400 }));
    expect(await screen.findByText("Capacity is too high.")).toBeInTheDocument();
  });

  it("shows the screen's own sentence for an HTML 502", async () => {
    await refuseCapacitySave(() => htmlErrorPage(502));
    expect(await screen.findByText("Failed to save capacity")).toBeInTheDocument();
  });
});
