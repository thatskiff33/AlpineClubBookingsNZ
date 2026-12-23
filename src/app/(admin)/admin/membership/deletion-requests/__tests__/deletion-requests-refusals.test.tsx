// @vitest-environment jsdom

// #5347: a refused deletion review reads the one way every admin write does. A
// worded 403 keeps its own sentence, a bare 403 shows the shared reason (never
// the raw word "Forbidden"), a 4xx shows the route's sentence, and a 5xx shows
// the screen's own sentence. Both queues are covered: the self-service one and
// the admin-initiated hard-delete one.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "admin-1",
        accessRoles: [{ role: "ADMIN" }],
        adminPermissionMatrix: { membership: "edit" },
      },
    },
  }),
}));

import DeletionRequestsClient from "../deletion-requests-client";

type Answer = () => Response | Promise<Response>;

const SELF_SERVICE = {
  id: "request-1",
  status: "PENDING",
  reason: "Please remove my account",
  adminNote: null,
  reviewedBy: null,
  reviewedAt: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  member: {
    id: "member-1",
    firstName: "Riley",
    lastName: "Chen",
    email: "riley@example.test",
    role: "MEMBER",
    active: true,
  },
};

const LIFECYCLE = {
  id: "del-1",
  status: "REQUESTED",
  reason: "Duplicate created in error",
  reviewNote: null,
  requestedAt: "2026-07-16T00:00:00.000Z",
  reviewedAt: null,
  requestedByMemberId: "admin-2",
  requestedBy: { id: "admin-2", name: "Other Admin", email: "o@a.test" },
  targetName: "Erroneous Record",
  member: null,
};

function page(requests: unknown[]) {
  return Response.json({
    requests,
    total: requests.length,
    page: 1,
    pageSize: 25,
    totalPages: requests.length ? 1 : 0,
  });
}

/** Lists succeed with one row in the queue under test; `answer` refuses its review. */
function stubFetch(queue: "self" | "lifecycle", answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" || init?.method === "PATCH") return answer();
      if (url.includes("/api/admin/member-lifecycle-action-requests")) {
        return page(queue === "lifecycle" ? [LIFECYCLE] : []);
      }
      return page(queue === "self" ? [SELF_SERVICE] : []);
    }),
  );
}

async function refuseSelfService(answer: Answer) {
  stubFetch("self", answer);
  render(<DeletionRequestsClient sessionMemberId="admin-1" />);
  await screen.findByText("Riley Chen");
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  fireEvent.click(await screen.findByRole("button", { name: "Approve & Delete Account" }));
}

async function refuseLifecycle(answer: Answer) {
  stubFetch("lifecycle", answer);
  render(<DeletionRequestsClient sessionMemberId="admin-1" />);
  await screen.findByText("Erroneous Record");
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  fireEvent.click(await screen.findByRole("button", { name: "Approve & Delete Record" }));
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([
  ["a self-service deletion review", refuseSelfService],
  ["an admin-initiated deletion review", refuseLifecycle],
])("%s that is refused", (_label, refuse) => {
  itWordsA403Save({ submit: async (answer) => void (await refuse(answer)) });

  it("shows the route's sentence for a 4xx", async () => {
    await refuse(() => Response.json({ error: "This request was already decided." }, { status: 409 }));

    expect(await screen.findByText("This request was already decided.")).toBeInTheDocument();
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await refuse(() => Response.json({ error: "private database detail" }, { status: 500 }));

    expect(await screen.findByText("Failed to process request")).toBeInTheDocument();
    expect(screen.queryByText("private database detail")).not.toBeInTheDocument();
  });
});

describe.each([
  ["self-service", "/api/admin/deletion-requests", "Failed to load deletion requests."],
  [
    "admin-initiated",
    "/api/admin/member-lifecycle-action-requests",
    "Failed to load admin-initiated deletion requests.",
  ],
])("a refused %s queue load", (_label, route, fallback) => {
  const VIEW_FORBIDDEN =
    "Your admin role cannot view deletion requests. Membership view access is required. Refresh the page to see the latest permissions.";

  function refuseLoad(answer: Answer) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        return url.includes(route) ? answer() : page([]);
      }),
    );
    render(<DeletionRequestsClient sessionMemberId="admin-1" />);
  }

  it("names view access for a bare 403, never the raw word", async () => {
    refuseLoad(() => Response.json({ error: "Forbidden" }, { status: 403 }));

    expect(await screen.findByText(VIEW_FORBIDDEN)).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("keeps a worded 403's own sentence", async () => {
    refuseLoad(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));

    expect(await screen.findByText("Confirm it's you before continuing.")).toBeInTheDocument();
  });

  it("shows the screen's own sentence for a 500", async () => {
    refuseLoad(() => Response.json({ error: "private database detail" }, { status: 500 }));

    expect(await screen.findByText(fallback)).toBeInTheDocument();
    expect(screen.queryByText("private database detail")).not.toBeInTheDocument();
  });
});
