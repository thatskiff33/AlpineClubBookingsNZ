// @vitest-environment jsdom

/**
 * A refused message board moderation write reads the one way every admin
 * screen does (#5347): a worded 403 keeps its own sentence, a bare 403 shows
 * the shared save reason, never the raw word "Forbidden"; a 4xx shows the
 * route's sentence; a 5xx or unreadable reply shows the board's own message.
 * Covered on the post card's own action and on the "Sharing problems" panel's.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, vi } from "vitest";
import { itShowsEveryRefusal, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import type { AdminClubPost, AdminShareProblemPost } from "@/lib/club-posts-admin";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: () => true,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only reason",
}));

import { ClubPostsAdmin } from "@/components/admin/club-posts/club-posts-admin";

type Answer = () => Response | Promise<Response>;

const POST: AdminClubPost = {
  id: "post-1",
  authorName: "Jo Whitcombe",
  authorMemberId: "member-1",
  content: "Chains needed above the second cattle stop.",
  postedAt: "2026-06-14T00:00:00.000Z",
  hiddenAt: null,
  removedAt: null,
  originClubName: null,
  shareProblem: null,
};
const PROBLEM = {
  ...POST,
  id: "post-2",
  shareProblem: { kind: "outcome-unknown", shareError: null, serverPostId: null },
} as AdminShareProblemPost;

const FALLBACK = "That change could not be saved.";

function stubFetch(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
}

async function hidePost(answer: Answer) {
  stubFetch(answer);
  render(<ClubPostsAdmin posts={[POST]} tab="all" query="" shareProblems={[]} />);
  fireEvent.click(screen.getByRole("button", { name: "Hide" }));
}

async function dismissProblem(answer: Answer) {
  stubFetch(answer);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<ClubPostsAdmin posts={[]} tab="all" query="" shareProblems={[PROBLEM]} />);
  const panel = within(screen.getByRole("region", { name: /Sharing problems/ }));
  fireEvent.click(panel.getByRole("button", { name: "Mark as dealt with" }));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([
  ["hiding a post", hidePost],
  ["dismissing a sharing problem", dismissProblem],
])("%s refused", (_label, submit) => {
  itShowsEveryRefusal({ submit, fallback: FALLBACK });
  itWordsA403Save({ submit });
});
