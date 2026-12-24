// @vitest-environment jsdom

/**
 * A refused audit timeline load reads the way its reader needs (#5347). One
 * component serves two readers: an officer on a member's history
 * (`GET /api/admin/members/[id]/audit-log`, which `requireAdmin` gates on
 * Membership view) and a member on their own profile
 * (`GET /api/member/audit-log`, signed-in member only). So the sentence for a
 * bare 403 is the caller's to give, and the component will not render without
 * one. A worded 403 keeps its sentence, a 4xx keeps the route's, and a server
 * fault, a lost connection or a 200 that is not JSON shows the component's own
 * message, never "No records".
 */

import "@testing-library/jest-dom/vitest";
import { render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditTimeline } from "@/components/audit-timeline";
import { MEMBER_ACTIVITY_VIEW_FORBIDDEN } from "@/lib/member-refusal-copy";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

const ADMIN_VIEW_FORBIDDEN =
  "Your admin role cannot view this member's history. Membership view access is required. Refresh the page to see the latest permissions.";
const FALLBACK = "Failed to load audit history";

type Answer = () => Response | Promise<Response>;

async function load(endpoint: string, viewForbiddenReason: string, answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<AuditTimeline endpoint={endpoint} viewForbiddenReason={viewForbiddenReason} />);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ["an officer", "/api/admin/members/m-1/audit-log", ADMIN_VIEW_FORBIDDEN],
  ["a member", "/api/member/audit-log", MEMBER_ACTIVITY_VIEW_FORBIDDEN],
])("Audit timeline for %s", (_reader, endpoint, viewForbidden) => {
  it("shows the caller's own sentence for a bare 403, never the raw word", async () => {
    await load(endpoint, viewForbidden, bareForbiddenReply);

    expect(await screen.findByText(viewForbidden)).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("keeps a worded 403's own sentence", async () => {
    await load(endpoint, viewForbidden, () => Response.json({ error: "Account is deactivated" }, { status: 403 }));

    expect(await screen.findByText("Account is deactivated")).toBeInTheDocument();
    expect(screen.queryByText(viewForbidden)).not.toBeInTheDocument();
  });

  it("shows the route's sentence for a 4xx", async () => {
    await load(endpoint, viewForbidden, () => Response.json({ error: "Member not found" }, { status: 404 }));

    expect(await screen.findByText("Member not found")).toBeInTheDocument();
  });

  it.each([
    ["a 500 with internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 })],
    ["an HTML 502", () => htmlErrorPage(502)],
    ["a request that never gets an answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 200 that is not JSON", () => new Response("<html></html>", { status: 200 })],
  ])("shows the component's own message for %s", async (_name, answer) => {
    await load(endpoint, viewForbidden, answer);

    expect(await screen.findByText(FALLBACK)).toBeInTheDocument();
    expect(screen.queryByText(/ECONNREFUSED|Failed to fetch|Unexpected/)).not.toBeInTheDocument();
  });
});

describe("Audit timeline: who it speaks to", () => {
  it("never tells a member about an admin role", () => {
    expect(MEMBER_ACTIVITY_VIEW_FORBIDDEN).not.toMatch(/admin|Membership view/i);
  });
});
