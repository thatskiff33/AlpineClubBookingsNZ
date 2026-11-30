// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * Deletion Requests' heading outline in every state it renders (#5216,
 * `INV-PUB-006`): the "Deletion Requests" h1, and the member self-service and
 * admin-initiated queues each a level 2 under it. The page and both queues
 * render for real; only the session and the two list reads are answered here.
 */

const officer = vi.hoisted(() => ({ membership: "edit" as "edit" | "view" }));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "admin-1" } })),
}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "admin-1",
        accessRoles: [{ role: "ADMIN" }],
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

import DeletionRequestsPage from "../page";

const SELF_SERVICE_REQUEST = {
  id: "request-1",
  status: "PENDING",
  reason: "Moving overseas",
  adminNote: null,
  reviewedBy: null,
  reviewedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  member: {
    id: "member-1",
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.org",
    role: "MEMBER",
    active: true,
  },
};

const ADMIN_REQUEST = {
  id: "lifecycle-1",
  status: "REQUESTED",
  reason: "Duplicate created in error",
  reviewNote: null,
  requestedAt: "2026-06-21T00:00:00.000Z",
  reviewedAt: null,
  requestedByMemberId: "admin-2",
  requestedBy: { id: "admin-2", name: "Other Admin", email: "other@example.org" },
  targetName: "Erroneous Record",
  member: null,
};

type Answer = () => Response | Promise<Response>;

function queue(requests: unknown[]) {
  return { requests, total: requests.length, page: 1, pageSize: 25, totalPages: requests.length ? 1 : 0 };
}

/** Both queues answer through `answer`; a successful answer carries `filled` or empty lists. */
function serve(answer: Answer, filled = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const gate = await answer();
      if (!gate.ok) return gate;
      return String(input).includes("/api/admin/member-lifecycle-action-requests")
        ? Response.json(queue(filled ? [ADMIN_REQUEST] : []))
        : Response.json(queue(filled ? [SELF_SERVICE_REQUEST] : []));
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  officer.membership = "edit";
});

const H1 = "Deletion Requests";

function expectQueuesAtLevelTwo() {
  expect(headingNamesAt(2)).toEqual([
    "Member self-service requests",
    "Admin-initiated deletion requests",
  ]);
}

describe("/admin/membership/deletion-requests heading outline (#5216)", () => {
  it("while the queues load", async () => {
    serve(() => new Promise<Response>(() => {}));
    render(await DeletionRequestsPage());
    expectQueuesAtLevelTwo();
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", "edit"],
    ["a view-only officer", "view"],
  ] as const)("with a request in each queue, for %s", async (_who, membership) => {
    officer.membership = membership;
    serve(() => Response.json({}));
    render(await DeletionRequestsPage());
    await screen.findByText("Ada Lovelace");
    await screen.findByText("Erroneous Record");
    expectQueuesAtLevelTwo();
    expectSoundOutline(H1);
  });

  it("with both queues empty", async () => {
    serve(() => Response.json({}), false);
    render(await DeletionRequestsPage());
    await screen.findByText(/^No \w* ?deletion requests\.$/);
    await screen.findByText(/admin-initiated deletion requests\.$/);
    expectQueuesAtLevelTwo();
    expectSoundOutline(H1);
  });

  it("both queues failed to load", async () => {
    serve(() => Response.json({ error: "down" }, { status: 500 }));
    render(await DeletionRequestsPage());
    await screen.findByText("Failed to load admin-initiated deletion requests.");
    expectQueuesAtLevelTwo();
    expectSoundOutline(H1);
  });
});
