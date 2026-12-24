// @vitest-environment jsdom

// #5347: a refused partner assign or removal words itself the one way every
// admin write does. A worded 403 keeps its own sentence, a bare 403 shows the
// shared reason (never the raw word "Forbidden"), a 4xx shows the server's
// sentence and a 5xx shows the card's own message.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMBER_SEARCH_FORBIDDEN_REASON } from "@/hooks/member-search-refusal";
import { itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { MemberPartnerLinkCard } from "../member-partner-link-card";

const PENDING_LINK = {
  id: "link-1",
  status: "PENDING",
  partner: { id: "partner-1", firstName: "Pat", lastName: "Partner", canLogin: true },
  initiatedByMe: true,
  assignedByAdmin: false,
  confirmedAt: null,
  createdAt: "2026-06-01T00:00:00.000Z",
};

type Answer = () => Response | Promise<Response>;

function stubFetch(
  state: { confirmed: null; pendingIncoming: unknown[]; pendingOutgoing: unknown[] },
  refuses: (method: string) => boolean,
  answer: Answer,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (refuses(method)) return answer();
      if (String(input).includes("/api/admin/members?")) {
        return Response.json({
          members: [{ id: "partner-2", firstName: "Sam", lastName: "Suggest", email: "sam@example.test" }],
          total: 1,
        });
      }
      return Response.json(state);
    }),
  );
}

function renderCard() {
  render(
    <MemberPartnerLinkCard
      memberId="member-1"
      isAdultMember
      memberIsArchived={false}
      currentMemberPath="/admin/membership/members/member-1"
    />,
  );
}

async function removePendingLink(answer: Answer) {
  stubFetch({ confirmed: null, pendingIncoming: [], pendingOutgoing: [PENDING_LINK] }, (m) => m === "DELETE", answer);
  renderCard();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
}

async function assignPartner(answer: Answer) {
  stubFetch({ confirmed: null, pendingIncoming: [], pendingOutgoing: [] }, (m) => m === "POST", answer);
  renderCard();
  fireEvent.click(await screen.findByRole("button", { name: "Assign Partner" }));
  fireEvent.change(await screen.findByLabelText("Partner search"), { target: { value: "Sam" } });
  fireEvent.click(await screen.findByRole("button", { name: "Assign" }, { timeout: 3000 }));
  fireEvent.click(await screen.findByRole("button", { name: "Assign without emailing" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("member partner link card: a refused removal", () => {
  itWordsA403Save({ submit: removePendingLink });

  it("shows the server's sentence for a 409", async () => {
    await removePendingLink(() => Response.json({ error: "That link is already gone." }, { status: 409 }));
    expect(await screen.findByText("That link is already gone.")).toBeInTheDocument();
  });

  it("shows the card's own sentence for a 500, never the server's text", async () => {
    await removePendingLink(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Failed to remove partner link")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});

describe("member partner link card: a refused assign", () => {
  itWordsA403Save({ submit: assignPartner });

  it("shows the card's own sentence for a 500, never the server's text", async () => {
    await assignPartner(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Failed to assign partner")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
  });
});

describe("member partner link card: a refused or failed read", () => {
  function refuseRead(answer: Answer) {
    stubFetch({ confirmed: null, pendingIncoming: [], pendingOutgoing: [] }, (m) => m === "GET", answer);
    renderCard();
  }

  it("words a bare 403 as the view reason and offers no Assign Partner", async () => {
    refuseRead(() => Response.json({ error: "Forbidden" }, { status: 403 }));
    expect(
      await screen.findByText(/cannot view this member's partner link/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
    expect(screen.queryByText("No partner recorded.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign Partner" })).not.toBeInTheDocument();
  });

  it("shows the card's own sentence for a 500, never the server's text", async () => {
    refuseRead(() => Response.json({ error: "db exploded" }, { status: 500 }));
    expect(await screen.findByText("Failed to load partner link")).toBeInTheDocument();
    expect(screen.queryByText("db exploded")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign Partner" })).not.toBeInTheDocument();
  });

  it("reads again on Load the partner link again and shows the card once the read succeeds", async () => {
    let refuse = true;
    stubFetch({ confirmed: null, pendingIncoming: [], pendingOutgoing: [] }, (m) => m === "GET" && refuse, () =>
      Response.json({ error: "db exploded" }, { status: 500 }),
    );
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Load the partner link again" }));
    refuse = false;
    fireEvent.click(screen.getByRole("button", { name: "Load the partner link again" }));
    expect(await screen.findByText("No partner recorded.")).toBeInTheDocument();
    expect(screen.queryByText("Failed to load partner link")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Assign Partner" })).toBeInTheDocument();
  });
});

describe("member partner link card: a refused member search", () => {
  it("shows the refusal and never says nobody was found beside it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes("/api/admin/members?")
          ? Response.json({ error: "Forbidden" }, { status: 403 })
          : Response.json({ confirmed: null, pendingIncoming: [], pendingOutgoing: [] }),
      ),
    );
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Assign Partner" }));
    fireEvent.change(await screen.findByLabelText("Partner search"), { target: { value: "Sam" } });
    expect(await screen.findByText(MEMBER_SEARCH_FORBIDDEN_REASON, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText("No eligible adult members found.")).not.toBeInTheDocument();
  });
});
