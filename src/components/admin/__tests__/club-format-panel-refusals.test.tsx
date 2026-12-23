// @vitest-environment jsdom

/**
 * A refused club currency and locale save reads the one way every admin screen
 * does (#5347): a worded 403 keeps its own sentence; a bare 403 shows the
 * Full-Admin reason this panel's write needs (the shared "can view but cannot
 * change" reason would name the wrong permission), never the raw word
 * "Forbidden"; a 4xx shows the route's sentence; a 5xx or unreadable reply
 * shows the panel's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bareForbiddenReply,
  itShowsEveryRefusal,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "member-1", accessRoles: ["ADMIN"], canLogin: true } },
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { ClubFormatPanel } from "@/components/admin/club-format-panel";
import { ADMIN_FULL_ADMIN_ONLY_ACTION_REASON } from "@/hooks/use-admin-area-edit-access";

type Answer = () => Response | Promise<Response>;

const STATE = {
  currencyCode: "CHF",
  locale: "de-CH",
  currencySource: "persisted",
  localeSource: "persisted",
  updatedAt: "2026-06-30T21:30:00.000Z",
  updatedByName: "Ada Lovelace",
  unusableStoredCurrency: null,
  unusableStoredLocale: null,
};

async function save(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PUT" ? answer() : Response.json({ state: STATE }),
    ),
  );
  render(<ClubFormatPanel xeroBaseCurrency={null} />);
  await screen.findByTestId("current-club-currency");
  fireEvent.click(screen.getByRole("button", { name: "Change currency and format" }));
  fireEvent.change(screen.getByLabelText("Number and date format"), { target: { value: "fr-CH" } });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Save currency and format" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a refused club currency and locale save", () => {
  itShowsEveryRefusal({ submit: save, fallback: "Could not save the club's currency and locale." });

  it("keeps a worded 403's own sentence", async () => {
    await save(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));

    expect(await screen.findByText("Confirm it's you before continuing.")).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(ADMIN_FULL_ADMIN_ONLY_ACTION_REASON))).not.toBeInTheDocument();
  });

  it("shows the Full-Admin reason for a bare 403, never the raw word", async () => {
    await save(bareForbiddenReply);

    expect(await screen.findByRole("alert")).toHaveTextContent(ADMIN_FULL_ADMIN_ONLY_ACTION_REASON);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
});
