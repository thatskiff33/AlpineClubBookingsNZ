// @vitest-environment jsdom

/**
 * A refused refund appeal or credit review reads the one way every admin
 * screen does (#5347). Both writes need Finance edit access: a worded 403 keeps
 * its own sentence, a bare 403 shows the shared save reason (never the raw word
 * "Forbidden"), a 4xx shows the route's sentence and a 5xx, or a request that
 * never gets an answer, the review's own message. Wording only: the request is
 * the one the page always sent.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, vi } from "vitest";
import { itShowsEveryRefusal, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";
import RefundRequestsPage from "@/app/(admin)/admin/finance/refund-requests/page";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/admin/finance/refund-requests",
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "admin-1" } }, status: "authenticated" }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

const MEMBER = { id: "member-1", firstName: "Aroha", lastName: "Ngata", email: "a@example.test" };

const APPEAL = {
  id: "refund-1",
  bookingId: "booking-1",
  memberId: MEMBER.id,
  reason: "Snowed in",
  requestedAmountCents: 5000,
  status: "PENDING",
  adminNotes: null,
  approvedAmountCents: null,
  reviewedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  booking: {
    id: "booking-1",
    checkIn: "2026-07-10",
    checkOut: "2026-07-12",
    finalPriceCents: 10_000,
    status: "CANCELLED",
    noEmails: false,
    creditsFromCancellation: [],
    payment: {
      status: "SUCCEEDED",
      amountCents: 10_000,
      refundedAmountCents: 0,
      stripePaymentIntentId: null,
    },
    appealCeilingCents: 10_000,
    appealCardRefundOwedCents: 0,
  },
  member: MEMBER,
};

const CREDIT_APPROVAL = {
  id: "credit-1",
  memberId: "member-2",
  amountCents: 2500,
  description: "Goodwill after a closure",
  grantAccount: "GOODWILL",
  status: "PENDING",
  createdAt: "2026-06-21T00:00:00.000Z",
  reviewedAt: null,
  member: { id: "member-2", firstName: "Grace", lastName: "Hopper", email: "g@example.test" },
  requestedBy: { id: "admin-2", firstName: "Ada", lastName: "Lovelace" },
  reviewedBy: null,
  approvedCredit: null,
};

function serve(appeals: unknown[], credits: unknown[], write: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return write();
      if (url.includes("/api/admin/refund-requests")) {
        return Response.json({ data: appeals, total: appeals.length, page: 1, pageSize: 25 });
      }
      if (url.includes("/api/admin/credit-approvals")) return Response.json(credits);
      return Response.json({ batches: [] });
    }),
  );
}

async function rejectAppeal(answer: () => Response | Promise<Response>) {
  serve([APPEAL], [], answer);
  render(<RefundRequestsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Review" }));
  fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
  fireEvent.click(await screen.findByRole("button", { name: "Reject without emailing" }));
}

async function rejectCredit(answer: () => Response | Promise<Response>) {
  serve([], [CREDIT_APPROVAL], answer);
  render(<RefundRequestsPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Refunds & Credits: a refused appeal review", () => {
  const failure = { submit: rejectAppeal, fallback: "Failed to process" };
  itWordsA403Save(failure);
  itShowsEveryRefusal(failure);
});

describe("Refunds & Credits: a refused credit review", () => {
  const failure = { submit: rejectCredit, fallback: "Failed to review credit adjustment" };
  itWordsA403Save(failure);
  itShowsEveryRefusal(failure);
});
