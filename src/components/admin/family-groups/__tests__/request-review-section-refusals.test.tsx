// @vitest-environment jsdom

/**
 * A refused member search or request review reads the one way every admin
 * screen does (#5347). Both routes need Membership access (view to search, edit
 * to review): a worded 403 keeps its own sentence, a bare 403 shows the
 * search's own "cannot search" sentence or the shared save reason for a review,
 * never the raw word "Forbidden", a 4xx shows the route's sentence and a 5xx the
 * section's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  htmlErrorPage,
  itShowsEveryAnsweredRefusal,
  itWordsARefusedMemberSearch,
  itKeepsAWordedForbiddenLoad,
  itWordsABareForbiddenLoad,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases";
import type { FamilyGroupRequest } from "@/lib/admin-family-group-ui-helpers";
import type { FamilyGroupRequestReviewCardProps } from "@/components/admin/family-groups/request-review-card";

// The card is stubbed: the section owns the fetches and the sentence it hands
// the card, which the stub echoes.
vi.mock("@/components/admin/family-groups/request-review-card", () => ({
  FamilyGroupRequestReviewCard: (props: FamilyGroupRequestReviewCardProps) => (
    <div>
      <p data-testid="error">{props.requestError ?? ""}</p>
      <input
        aria-label="term"
        value={props.requestSearchTerm ?? ""}
        onChange={(event) => props.onSearchTermChange(event.target.value)}
      />
      <button onClick={props.onSearchMembers}>search</button>
      <button onClick={props.onReject}>reject</button>
    </div>
  ),
}));

import { MEMBER_SEARCH_FORBIDDEN_REASON } from "@/hooks/member-search-refusal";
import { FamilyGroupRequestReviewSection } from "@/components/admin/family-groups/request-review-section";

const SEARCH_FALLBACK = "Failed to search member records.";

const REQUEST: FamilyGroupRequest = {
  id: "req-child",
  type: "CHILD_REQUEST",
  createdAt: "2026-05-01T00:00:00.000Z",
  requester: { id: "parent-1", firstName: "Ada", lastName: "Parent", email: "ada@example.com" },
  familyGroup: { id: "group-1", name: "Parent Family", members: [] },
  childFirstName: "Bea",
  childLastName: "Child",
  childDateOfBirth: "2018-01-01",
  matchingMembers: [],
};

type Answer = () => Response | Promise<Response>;

function renderSection(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<FamilyGroupRequestReviewSection requests={[REQUEST]} onReviewed={vi.fn()} canEdit />);
}

async function search(answer: Answer) {
  renderSection(answer);
  fireEvent.change(screen.getByLabelText("term"), { target: { value: "Bea" } });
  fireEvent.click(screen.getByText("search"));
}

async function review(answer: Answer) {
  renderSection(answer);
  fireEvent.click(screen.getByText("reject"));
  // Rejecting a child request offers to email the requester first.
  fireEvent.click(await screen.findByRole("button", { name: "Reject and email member" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Request review: a refused member search", () => {
  itWordsABareForbiddenLoad({ submit: search, viewForbidden: MEMBER_SEARCH_FORBIDDEN_REASON });
  itKeepsAWordedForbiddenLoad({ submit: search });
  itShowsEveryAnsweredRefusal({ fallback: SEARCH_FALLBACK, submit: search });
  itWordsARefusedMemberSearch({ submit: search });

  // Neither is an answer, so neither may read as "no member records found",
  // which invites the officer to create a second record for the same person.
  it.each([
    ["a 200 that is not JSON", () => htmlErrorPage(200)],
    ["a request that never gets an answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("shows its own message for %s, never no matches", async (_name, answer) => {
    await search(answer);

    expect(await screen.findByText(SEARCH_FALLBACK)).toBeInTheDocument();
    expect(screen.queryByText(/No eligible member records|Failed to fetch/)).not.toBeInTheDocument();
  });
});

describe("Request review: a refused review", () => {
  itWordsA403Save({ submit: review });
  itShowsEveryAnsweredRefusal({ fallback: "Failed to reject request.", submit: review });
});
