// @vitest-environment jsdom

/**
 * A refused hut-fee season read, save, delete or toggle reads the one way every
 * admin screen does (#5347). The seasons read needs Bookings view access: a
 * worded 403 shows the route's own sentence in the notice and a bare 403 the
 * section's own "no permission to view" sentence, never the raw word
 * "Forbidden". Writes need Bookings edit access: a worded 403 keeps its
 * sentence, a bare one shows the shared reason, and a 5xx the section's own
 * message.
 */

import "@testing-library/jest-dom/vitest";
import { useEffect } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bareForbiddenReply,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("@/components/lodge-select", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/lodge-select");
  return {
    ...actual,
    initialLodgeIdFromLocation: () => null,
    useLodgeOptions: () => ({
      lodges: [{ id: "lodge-a", name: "Lodge A" }, { id: "lodge-b", name: "Lodge B" }],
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
      return <button type="button" onClick={() => onChange("lodge-b")}>Switch to Lodge B</button>;
    },
  };
});

import { ClubTimeTestProvider } from "@/lib/__tests__/support/club-time-render";
import { HutFeesSection } from "../hut-fees-section";

const FULL = {
  id: "type-full",
  key: "FULL",
  name: "Full",
  bookingBehavior: "MEMBER_RATE",
  ageGroupsApply: false,
  isActive: true,
};

const WINTER = {
  id: "season-1",
  name: "Winter 2026",
  type: "WINTER",
  startDate: "2026-06-01T00:00:00.000Z",
  endDate: "2026-09-30T00:00:00.000Z",
  active: true,
  flatWholeLodgeNightCents: null,
  membershipTypeRates: [{ membershipTypeId: FULL.id, ageTier: null, pricePerNightCents: 4500 }],
};

const VIEW_FORBIDDEN =
  "You don't have permission to view this section. Hut fees are managed by bookings admins; ask a bookings admin if you need to see nightly rates.";
const WORDED = "Confirm it's you before continuing.";

type Answer = () => Response | Promise<Response>;

function stub({ seasons, write }: { seasons?: Answer; write?: Answer }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT" || init?.method === "DELETE") return (write ?? (() => Response.json(WINTER)))();
      if (url.startsWith("/api/admin/age-tier-settings")) return Response.json({ settings: [] });
      if (url.startsWith("/api/admin/membership-types")) return Response.json({ membershipTypes: [FULL] });
      if (url.startsWith("/api/admin/seasons")) return (seasons ?? (() => Response.json([WINTER])))();
      throw new Error(`unexpected request: ${url}`);
    }),
  );
  render(<HutFeesSection canEdit={true} />, { wrapper: ClubTimeTestProvider });
}

const saveSeason: (answer: Answer) => Promise<void> = async (answer) => {
  stub({ write: answer });
  fireEvent.click(await screen.findByRole("button", { name: "Edit Winter 2026" }));
  fireEvent.click(screen.getByRole("button", { name: "Update Season" }));
};

const toggle: (answer: Answer) => Promise<void> = async (answer) => {
  stub({ write: answer });
  fireEvent.click(await screen.findByRole("button", { name: "Deactivate Winter 2026" }));
};

const remove: (answer: Answer) => Promise<void> = async (answer) => {
  stub({ write: answer });
  fireEvent.click(await screen.findByRole("button", { name: "Delete Winter 2026" }));
  fireEvent.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete season" }),
  );
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Hut Fees: a refused seasons read", () => {
  it("shows the section's own sentence for a bare 403, never the raw word", async () => {
    stub({ seasons: bareForbiddenReply });

    expect(await screen.findByText(VIEW_FORBIDDEN)).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("keeps a worded 403's own sentence in the notice", async () => {
    stub({ seasons: () => Response.json({ error: WORDED }, { status: 403 }) });

    expect(await screen.findByText(WORDED)).toBeInTheDocument();
    expect(screen.queryByText(VIEW_FORBIDDEN)).not.toBeInTheDocument();
  });
});

describe("Hut Fees: a superseded lodge's refused read", () => {
  it("leaves the newer lodge's rates up when the old 403's body lands late", async () => {
    let finishBody: () => void = () => {};
    const lateBody = new ReadableStream<Uint8Array>({
      start(controller) {
        finishBody = () => {
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        };
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/admin/age-tier-settings")) return Response.json({ settings: [] });
        if (url.startsWith("/api/admin/membership-types")) return Response.json({ membershipTypes: [FULL] });
        if (url.startsWith("/api/admin/seasons?lodgeId=lodge-a")) return new Response(lateBody, { status: 403 });
        if (url.startsWith("/api/admin/seasons")) return Response.json([WINTER]);
        throw new Error(`unexpected request: ${url}`);
      }),
    );
    render(<HutFeesSection canEdit={true} />, { wrapper: ClubTimeTestProvider });

    fireEvent.click(await screen.findByRole("button", { name: "Switch to Lodge B" }));
    expect(await screen.findByRole("button", { name: "Edit Winter 2026" })).toBeInTheDocument();
    finishBody();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.queryByText(VIEW_FORBIDDEN)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit Winter 2026" })).toBeInTheDocument();
  });
});

describe.each([
  ["a season save", saveSeason, "Failed to save season"],
  ["a toggle", toggle, "Failed to update"],
  ["a delete", remove, "Failed to delete"],
] as const)("Hut Fees: refused %s", (_name, submit, fallback) => {
  itWordsA403Save({ submit });

  it("shows the section's own message for a 5xx that carries a sentence", async () => {
    await submit(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
});
