// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * Applications' heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Applications" h1, and each application's card a level 2
 * under it, named for the applicant. An application waiting on nominators and
 * one ready for the committee draw different panels inside the card; neither
 * adds a heading. The page and its approval panel render for real; only the
 * session, the router and the API are answered here.
 */

const officer = vi.hoisted(() => ({ membership: "edit" as "edit" | "view" }));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: officer.membership,
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/membership/member-applications",
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(""),
}));

import MemberApplicationsPage from "../page";

function application(overrides: Record<string, unknown>) {
  return {
    applicantEmail: "applicant@example.org",
    applicantDateOfBirth: "1990-01-01",
    applicantPhone: null,
    applicantAddress: {},
    familyMembers: [{ firstName: "Kit", lastName: "Lovelace", dateOfBirth: "2015-03-04" }],
    familyMemberCount: 1,
    nominator1Email: "nom1@example.org",
    nominator2Email: "nom2@example.org",
    nominator1Id: "nom-1",
    nominator2Id: "nom-2",
    nominator1Name: "Nom One",
    nominator2Name: "Nom Two",
    nominator1ConfirmedAt: null,
    nominator2ConfirmedAt: null,
    nominator1TokenExpiresAt: "2026-07-08T00:00:00.000Z",
    nominator2TokenExpiresAt: "2026-07-08T00:00:00.000Z",
    nominator1TokenLastSentAt: "2026-06-01T00:00:00.000Z",
    nominator2TokenLastSentAt: "2026-06-01T00:00:00.000Z",
    nominator1ReminderCount: 1,
    nominator2ReminderCount: 1,
    nominatorReminderLimit: 4,
    nominator1ReminderExhausted: false,
    nominator2ReminderExhausted: false,
    adminNotes: null,
    reviewerName: null,
    reviewedAt: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

const WAITING = application({
  id: "waiting-1",
  applicantFirstName: "Ada",
  applicantLastName: "Lovelace",
  status: "PENDING_NOMINATORS",
});
const READY = application({
  id: "ready-1",
  applicantFirstName: "Grace",
  applicantLastName: "Hopper",
  status: "PENDING_ADMIN",
  nominator1ConfirmedAt: "2026-06-02T00:00:00.000Z",
  nominator2ConfirmedAt: "2026-06-02T00:00:00.000Z",
});
const APPROVED = application({
  id: "approved-1",
  applicantFirstName: "Mary",
  applicantLastName: "Shelley",
  status: "APPROVED",
  reviewerName: "An Officer",
  reviewedAt: "2026-06-10T00:00:00.000Z",
});

type Answer = () => Response | Promise<Response>;

function serve(list: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/joining-fee/preview")) {
        return Response.json({
          defaultAmountCents: 7500,
          defaultNarration: "Membership joining fee (Adult)",
          exempt: false,
          effectiveFrom: "2026-01-01",
          source: "SCHEDULE",
        });
      }
      if (url.startsWith("/api/admin/member-applications?")) return list();
      return Response.json({});
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  officer.membership = "edit";
});

const H1 = "Applications";

function levelTwoNames() {
  return screen.queryAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
}

describe("/admin/membership/member-applications heading outline (#5216)", () => {
  it("while the applications load", () => {
    serve(() => new Promise<Response>(() => {}));
    render(<MemberApplicationsPage />);
    expect(screen.getByText("Loading applications...")).toBeInTheDocument();
    expect(levelTwoNames()).toEqual([]);
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("with applications at each stage, for %s", async (_who, membership) => {
    officer.membership = membership;
    serve(() => Response.json({ applications: [WAITING, READY, APPROVED], pendingCount: 1 }));
    render(<MemberApplicationsPage />);
    await screen.findByRole("button", { name: "Refresh nomination workflow" });
    await screen.findByRole("button", { name: "Approve" });
    expect(levelTwoNames()).toEqual(["Ada Lovelace", "Grace Hopper", "Mary Shelley"]);
    expectSoundOutline(H1);
  });

  it("with no application matching the filter", async () => {
    serve(() => Response.json({ applications: [], pendingCount: 0 }));
    render(<MemberApplicationsPage />);
    await screen.findByText("No applications match this filter.");
    expect(levelTwoNames()).toEqual([]);
    expectSoundOutline(H1);
  });

  it("the applications failed to load", async () => {
    serve(() => Response.json({ error: "Applications are unavailable" }, { status: 500 }));
    render(<MemberApplicationsPage />);
    await screen.findByText("Applications are unavailable");
    expect(levelTwoNames()).toEqual([]);
    expectSoundOutline(H1);
  });
});
