// @vitest-environment jsdom

/**
 * Five admin screens searched for a member and dropped a refusal, so an officer
 * without the permission read "no members found", or nothing (#5347). Each now
 * says why the search was refused, never "Forbidden", and never that nobody was
 * found.
 */

import "@testing-library/jest-dom/vitest";
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryAnsweredRefusal,
  itWordsABareForbiddenLoad,
  itWordsARefusedMemberSearch,
} from "@/lib/__tests__/support/failed-write-cases";
import { installScrollIntoViewSpy, removeScrollIntoViewSpy } from "@/lib/__tests__/helpers/focus";

const { MATRIX, params, router } = vi.hoisted(() => ({
  MATRIX: {
    overview: "edit",
    bookings: "edit",
    membership: "edit",
    finance: "edit",
    lodge: "edit",
    content: "edit",
    support: "edit",
  } as const,
  params: new URLSearchParams(),
  router: { push: vi.fn(), replace: vi.fn(), refresh: vi.fn() },
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin",
  useRouter: () => router,
  useSearchParams: () => params,
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "u1", adminPermissionMatrix: MATRIX } }, status: "authenticated" }),
}));
vi.mock("@/components/lodge-select", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  useLodgeOptions: () => ({
    lodges: [{ id: "lodge-a", name: "Lodge A" }],
    loading: false,
    failed: false,
    forbidden: false,
    reload: vi.fn(),
  }),
}));

import FamilyGroupsPage from "@/app/(admin)/admin/membership/family-groups/page";
import MemberMergePage from "@/app/(admin)/admin/membership/members/[id]/merge/page";
import { PromoCodesPageClient } from "@/app/(admin)/admin/rules/promo-codes/promo-codes-page-client";
import AuditLogPage from "@/app/(admin)/admin/system/audit-log/page";
import { NoticeAudiencePicker } from "@/components/admin/notice-audience-picker";
import { MEMBER_SEARCH_FORBIDDEN_REASON } from "@/hooks/member-search-refusal";

type Answer = () => Response | Promise<Response>;

const READS: Record<string, unknown> = {
  "/api/admin/promo-codes": [],
  "/api/admin/family-groups/requests": { requests: [] },
  "/api/admin/family-groups/partner-invites": { invites: [] },
  "/api/admin/family-groups": { familyGroups: [] },
  "/api/admin/audit-log": { entries: [], total: 0, page: 1, pageSize: 25, totalPages: 0 },
};

/** Every other read is answered; the member search gives `answer`. */
function stubSearch(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), "http://localhost");
      if (pathname === "/api/admin/members" || pathname === "/api/admin/family-groups/member-search") return answer();
      if (pathname === "/api/admin/members/master") {
        return Response.json({ member: { id: "master", firstName: "Test", lastName: "Member", email: "m@example.test" } });
      }
      return Response.json(READS[pathname] ?? {});
    }),
  );
}

const type = (box: HTMLElement) => fireEvent.change(box, { target: { value: "Sam" } });

async function searchNoticeAudience(answer: Answer) {
  stubSearch(answer);
  render(
    <NoticeAudiencePicker
      initialAudiences={[{ kind: "MEMBER", targetId: "m1", targetName: "Pat Member" }]}
      onChange={vi.fn()}
      canEdit
    />,
  );
  type(await screen.findByRole("combobox", { name: /member/i }));
}

async function searchAuditLog(answer: Answer) {
  stubSearch(answer);
  render(<AuditLogPage />);
  type(await screen.findByPlaceholderText("Name, email, or ID"));
}

async function searchFamilyGroups(answer: Answer) {
  stubSearch(answer);
  render(<FamilyGroupsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: /(Create|Add|New) (Family )?Group/i }))[0]!);
  type(await screen.findByPlaceholderText("Search members by name or email..."));
}

async function searchPromoCodes(answer: Answer) {
  stubSearch(answer);
  render(<PromoCodesPageClient permissionMatrix={MATRIX} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add Promo Code" }));
  type(await screen.findByPlaceholderText(/Search members/i));
}

async function openMerge(answer: Answer) {
  stubSearch(answer);
  const id = Promise.resolve({ id: "master" });
  await act(async () => {
    render(
      <Suspense fallback="Loading">
        <MemberMergePage params={id} />
      </Suspense>,
    );
  });
}

beforeEach(() => {
  installScrollIntoViewSpy();
});
afterEach(() => {
  cleanup();
  removeScrollIntoViewSpy();
  vi.unstubAllGlobals();
});

describe.each([
  ["the notice audience picker", searchNoticeAudience],
  ["the audit log's member filter", searchAuditLog],
  ["the family group form", searchFamilyGroups],
  ["the promo code form", searchPromoCodes],
] as const)("%s: a refused member search", (_name, submit) => {
  itWordsABareForbiddenLoad({ submit, viewForbidden: MEMBER_SEARCH_FORBIDDEN_REASON });
  itKeepsAWordedForbiddenLoad({ submit });
  itWordsARefusedMemberSearch({ submit });
  itShowsEveryAnsweredRefusal({ submit, fallback: "Failed to search members" });

  it("never says nobody was found beside the refusal", async () => {
    await submit(() => Response.json({ error: "Forbidden" }, { status: 403 }));
    await screen.findByText(MEMBER_SEARCH_FORBIDDEN_REASON);
    expect(screen.queryByText(/No members? found/)).not.toBeInTheDocument();
  });

  it("shows the members an answered search finds, with no error", async () => {
    await submit(() =>
      Response.json({
        members: [{ id: "s1", firstName: "Sam", lastName: "Searched", email: "sam@example.test", role: "USER", active: true }],
        total: 1,
      }),
    );
    expect(await screen.findByText(/Sam\s+Searched/)).toBeInTheDocument();
    expect(screen.queryByText("Failed to search members")).not.toBeInTheDocument();
  });
});

describe("the merge page: a refused search for possible duplicates", () => {
  const LEAD = "Possible duplicates could not be listed.";

  it.each([
    ["a bare 403", () => Response.json({ error: "Forbidden" }, { status: 403 }), MEMBER_SEARCH_FORBIDDEN_REASON],
    ["a 500", () => Response.json({ error: "db exploded" }, { status: 500 }), "Search for the duplicate by name instead."],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), "Search for the duplicate by name instead."],
  ] as Array<[string, Answer, string]>)("says so for %s", async (_label, answer, sentence) => {
    await openMerge(answer);
    expect(await screen.findByText(`${LEAD} ${sentence}`)).toBeInTheDocument();
  });

  it("says nothing when the search is answered", async () => {
    const twin = { id: "twin", firstName: "Terry", lastName: "Member", email: "t@example.test" };
    await openMerge(() => Response.json({ members: [twin], total: 1 }));
    await screen.findByRole("button", { name: /Terry Member/ });
    expect(screen.queryByText(new RegExp(LEAD))).not.toBeInTheDocument();
  });
});
