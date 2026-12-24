// @vitest-environment jsdom

/**
 * A refused member search says so (#5347). `GET /api/admin/members` and
 * `GET /api/admin/family-groups/member-search` need Membership view, and both
 * answer an admin without it with a 401 "Unauthorized", not a 403 (their own
 * `forbiddenResponse`). The picker and the family group editor used to drop the
 * search's `error` on the floor, so a refused search read as "No members
 * found". Each now shows the refusal, never the raw word, and a stale list from
 * an earlier good search never sits beside it.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemberPicker } from "@/components/admin/member-picker";
import { FamilyGroupEditor } from "@/components/admin/family-group-editor";
import { MEMBER_SEARCH_FORBIDDEN_REASON, MEMBER_SEARCH_UNAUTHORISED_REASON } from "@/hooks/member-search-refusal";
import { htmlErrorPage, itWordsARefusedMemberSearch } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("@/components/admin/family-groups/request-review-section", () => ({
  FamilyGroupRequestReviewSection: () => <div />,
}));

const FALLBACK = "Failed to search members";
const WORDED = "Confirm it's you before continuing.";
const FAKE_MATCH = {
  id: "m-1",
  firstName: "Fake",
  lastName: "Person",
  email: "fake.person@example.com",
  ageTier: "ADULT",
  ageLabel: "40 years",
};

type Answer = () => Response | Promise<Response>;

function stubFetch(search: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/member-search") || url.startsWith("/api/admin/members?")) return search();
      if (url.endsWith("/family-groups/fg-1")) return Response.json(GROUP);
      return Response.json({ requests: [] });
    }),
  );
}

const GROUP = {
  id: "fg-1",
  name: "Fake Family",
  createdAt: "2026-01-01T00:00:00.000Z",
  members: [
    { id: "p-1", firstName: "Pat", lastName: "Fake", email: "pat@example.com", ageTier: "ADULT", active: true, canLogin: true, ageLabel: "40 years" },
  ],
};

const surfaces = [
  {
    name: "member picker",
    render: async (search: Answer) => {
      stubFetch(search);
      render(<MemberPicker onSelect={vi.fn()} />);
      return screen.getByPlaceholderText("Type a name or email...");
    },
  },
  {
    name: "family group editor",
    render: async (search: Answer) => {
      stubFetch(search);
      render(<FamilyGroupEditor groupId="fg-1" onClose={vi.fn()} canEdit />);
      return screen.findByPlaceholderText("Search members by name or email...");
    },
  },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(surfaces)("Member search in the $name", ({ render: open }) => {
  async function type(search: Answer, text = "smi") {
    const box = await open(search);
    fireEvent.change(box, { target: { value: text } });
    return box;
  }

  it("shows the view sentence for a bare 403, never the raw word", async () => {
    await type(() => Response.json({ error: "Forbidden" }, { status: 403 }));

    expect(await screen.findByRole("alert")).toHaveTextContent(MEMBER_SEARCH_FORBIDDEN_REASON);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  itWordsARefusedMemberSearch({ submit: async (search) => void (await type(search)) });

  it("keeps a worded 403's own sentence", async () => {
    await type(() => Response.json({ error: WORDED }, { status: 403 }));

    expect(await screen.findByRole("alert")).toHaveTextContent(WORDED);
  });

  it("shows the route's sentence for a 4xx", async () => {
    await type(() => Response.json({ error: "Invalid query parameters" }, { status: 400 }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid query parameters");
  });

  it.each([
    ["a 500 with internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 })],
    ["an HTML 502", () => htmlErrorPage(502)],
    ["a request that never gets an answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 200 that is not JSON", () => new Response("<html></html>", { status: 200 })],
  ])("shows the screen's own message for %s", async (_name, answer) => {
    await type(answer);

    expect(await screen.findByRole("alert")).toHaveTextContent(FALLBACK);
    expect(screen.queryByText(/ECONNREFUSED|Failed to fetch|Unexpected/)).not.toBeInTheDocument();
  });
});

describe("Member picker: a refusal after a good search", () => {
  it("replaces the earlier list and never says No members found", async () => {
    let refused = false;
    stubFetch(() =>
      refused
        ? Response.json({ error: "Forbidden" }, { status: 403 })
        : Response.json({ members: [FAKE_MATCH], total: 1 }),
    );
    render(<MemberPicker onSelect={vi.fn()} />);
    const box = screen.getByPlaceholderText("Type a name or email...");

    fireEvent.change(box, { target: { value: "fak" } });
    expect(await screen.findByText("fake.person@example.com")).toBeInTheDocument();

    refused = true;
    fireEvent.change(box, { target: { value: "fake" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(MEMBER_SEARCH_FORBIDDEN_REASON);
    await waitFor(() => expect(screen.queryByText("fake.person@example.com")).not.toBeInTheDocument());
    expect(screen.queryByText("No members found")).not.toBeInTheDocument();
  });

  it("still says No members found when the search simply matched nobody", async () => {
    stubFetch(() => Response.json({ members: [], total: 0 }));
    render(<MemberPicker onSelect={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText("Type a name or email..."), { target: { value: "zzz" } });

    expect(await screen.findByText("No members found")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("the sentence for the member search's 401", () => {
  it("claims neither cause as fact, and says what to do", () => {
    expect(MEMBER_SEARCH_UNAUTHORISED_REASON).toBe(
      "The member search was refused. Either your sign-in has expired or your admin role does not have Membership view access. Refresh the page, and sign in again if you are asked to.",
    );
  });
});
