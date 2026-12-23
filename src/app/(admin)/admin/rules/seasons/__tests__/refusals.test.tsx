// @vitest-environment jsdom

/**
 * A refused season window save, toggle or delete reads the one way every admin
 * screen does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the
 * shared reason (the routes need Bookings edit access), never the raw word
 * "Forbidden", a 4xx shows the route's sentence and a 5xx the screen's own
 * message.
 */

import "@testing-library/jest-dom/vitest";
import { useEffect } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ClubFormatTestProvider } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

vi.mock("@/components/lodge-select", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/lodge-select");
  return {
    ...actual,
    initialLodgeIdFromLocation: () => null,
    useLodgeOptions: () => ({
      lodges: [{ id: "lodge-a", name: "Lodge A" }],
      loading: false,
      failed: false,
      forbidden: false,
      reload: vi.fn(),
    }),
    LodgeSelect: ({
      lodges,
      value,
      onChange,
    }: {
      lodges: ReadonlyArray<{ id: string; name: string }>;
      value: string | null;
      onChange: (value: string | null) => void;
    }) => {
      useEffect(() => {
        if (!value && lodges[0]) onChange(lodges[0].id);
      }, [lodges, onChange, value]);
      return <div data-testid="lodge-select" />;
    },
  };
});

import { ClubTimeProvider } from "@/components/club-time-provider";
import SeasonsPage from "../page";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

const WINTER = {
  id: "season-winter",
  name: "Winter 2026",
  type: "WINTER",
  startDate: "2026-06-01T00:00:00.000Z",
  endDate: "2026-09-30T00:00:00.000Z",
  active: true,
};

type Answer = () => Response | Promise<Response>;

function stubWrite(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PUT" || init?.method === "DELETE" ? answer() : Response.json([WINTER]),
    ),
  );
  render(
    <ClubFormatTestProvider>
      <ClubTimeProvider zone="Pacific/Auckland" locale={CLUB_FORMAT_TEST.locale}>
        <SeasonsPage />
      </ClubTimeProvider>
    </ClubFormatTestProvider>,
  );
}

const saveWindow: (answer: Answer) => Promise<void> = async (answer) => {
  stubWrite(answer);
  fireEvent.click(await screen.findByRole("button", { name: "Edit window of Winter 2026" }));
  fireEvent.click(screen.getByRole("button", { name: "Update Season" }));
};

const toggle: (answer: Answer) => Promise<void> = async (answer) => {
  stubWrite(answer);
  fireEvent.click(await screen.findByRole("button", { name: "Deactivate Winter 2026" }));
};

const remove: (answer: Answer) => Promise<void> = async (answer) => {
  stubWrite(answer);
  fireEvent.click(await screen.findByRole("button", { name: "Delete Winter 2026" }));
  fireEvent.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete season" }),
  );
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([
  ["a window save", saveWindow, "Failed to save season"],
  ["a toggle", toggle, "Failed to update"],
  ["a delete", remove, "Failed to delete"],
] as const)("Seasons page: refused %s", (_name, submit, fallback) => {
  itWordsA403Save({ submit });

  it("shows the screen's own message for a 5xx that carries a sentence", async () => {
    await submit(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});
