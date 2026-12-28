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
import { afterEach, describe, expect, it, vi } from "vitest";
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

// INV-PAY-187 (#5682): a mark that an overlap was sorted in Xero adds no credit.
describe("Refunds & Credits: a mark that an overlap was sorted in Xero", () => {
  const MARK = {
    ...CREDIT_APPROVAL, grantAccount: null, amountCents: 10_000, description: "Refunded in Xero", overlapGrantRequestId: "grant",
    overlapGrantRequest: { amountCents: 10_000, createdAt: "2026-06-19T00:00:00.000Z", reviewedAt: "2026-06-20T00:00:00.000Z" },
    overlapXeroCashCredit: { kind: "OVERPAYMENT", documentDate: "2026-06-01T00:00:00.000Z", totalCents: 30_000 },
    overlapXeroFigures: { remainingCents: 5_000, readAt: "2026-06-30T00:00:00.000Z", leftOutsideAppCents: 25_000, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: null },
  };

  it("names the grant and the overpayment, with no plus sign, and can be approved", async () => {
    serve([], [MARK], () => Response.json({}));
    render(<RefundRequestsPage />);
    expect(await screen.findByText(/^Grant of \$100\.00 on .*beside the Xero overpayment of \$300\.00/)).toBeInTheDocument();
    expect(screen.getByText(/When Xero was last read, [^$]*2026[^$]*, it held \$50\.00 on this overpayment\. \$250\.00 of the overpayment's \$300\.00 had left Xero outside the app, beyond the credit converted from it, and no approved mark or deduction of a duplicate accounts for it\. Approve only if/)).toBeInTheDocument();
    expect(screen.getByText("$100.00")).not.toHaveClass("text-success-11");
    expect(screen.queryByText("+$100.00")).toBeNull();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("says what left Xero cannot be judged yet, rather than a figure", async () => {
    serve([], [{ ...MARK, overlapXeroFigures: { ...MARK.overlapXeroFigures, leftOutsideAppCents: null, xeroShortOfCreditCents: null } }], () => Response.json({}));
    render(<RefundRequestsPage />);
    expect(await screen.findByText(/it held \$50\.00 on this overpayment\. What has left it outside the app cannot be judged until any credit being returned to it is back and the list is then refreshed from Xero\./)).toBeInTheDocument();
  });

  it("warns where Xero holds less than the converted credit, which a mark does not settle", async () => {
    serve([], [{ ...MARK, overlapXeroFigures: { ...MARK.overlapXeroFigures, leftOutsideAppCents: 0, xeroShortOfCreditCents: 10_000 } }], () => Response.json({}));
    render(<RefundRequestsPage />);
    expect(await screen.findByText(/\$0\.00 of the overpayment's \$300\.00 had left Xero outside the app, .* Xero also holds \$100\.00 less than the credit converted from this overpayment that is still in the app\. This mark does not settle that: find out why before you approve\. Approve only if/)).toBeInTheDocument();
  });

  // ALP-1205: the approver of a deduction sees what it takes, what it is for, and what may already have settled it.
  describe("a deduction that names the duplicate it is for", () => {
    const DEDUCTION = {
      ...MARK, amountCents: -10_000, description: "Duplicate of the overpayment",
      overlapXeroFigures: { remainingCents: 30_000, readAt: "2026-06-30T00:00:00.000Z", leftOutsideAppCents: 0, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: 4_000 },
    };

    it("names the grant and the overpayment, and what was deducted or left Xero since, and can be approved", async () => {
      serve([], [DEDUCTION], () => Response.json({}));
      render(<RefundRequestsPage />);
      expect(await screen.findByText(/^Takes \$100\.00 only from credit converted from the Xero overpayment of \$300\.00 dated .*, as the duplicate of the grant of \$100\.00 on .*2026\. When Xero was last read, [^$]*2026[^$]*, it held \$300\.00 on this overpayment\. Since the grant, \$40\.00 was deducted without naming a duplicate, counting any since undone in Xero\. \$0\.00 of the overpayment's \$300\.00 had left Xero outside the app, .*\. If money that left Xero already settled any of this amount, reject this\. If one of those deductions did, reject it too, unless the reason says the extra will be put back\. Money paid back to the member or used by hand in Xero for something they owe does not settle it while they still have it twice\.$/)).toBeInTheDocument();
      expect(screen.getByText("-$100.00")).toHaveClass("text-danger-11");
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
    });

    it("warns when Xero holds less than the converted credit: approving it can end that warning too", async () => {
      serve([], [{ ...DEDUCTION, overlapXeroFigures: { ...DEDUCTION.overlapXeroFigures, xeroShortOfCreditCents: 10_000 } }], () => Response.json({}));
      render(<RefundRequestsPage />);
      expect(await screen.findByText(/Xero also holds \$100\.00 less than the credit converted from this overpayment that is still in the app\. This deduction may not explain that, yet once it is approved the page may stop listing it: find out why before you approve\. If that money was paid back to the member or used by hand in Xero for something they owe, deduct that much as well, with an ordinary deduction\. If money that left Xero already settled any of this amount/)).toBeInTheDocument();
    });

    it("still names both once it is decided, with nothing left to judge", async () => {
      serve([], [{ ...DEDUCTION, status: "APPROVED", reviewedAt: "2026-06-25T00:00:00.000Z", overlapXeroFigures: null }], () => Response.json({}));
      render(<RefundRequestsPage />);
      expect(await screen.findByText(/^Takes \$100\.00 only from credit converted from .*, as the duplicate of the grant of \$100\.00 on [^.]*\.$/)).toBeInTheDocument();
    });
  });

  it("says when and why one was withdrawn", async () => {
    serve([], [{ ...MARK, status: "APPROVED", reviewedAt: "2026-06-25T00:00:00.000Z", overlapWithdrawnAt: "2026-06-28T00:00:00.000Z", overlapWithdrawnReason: "Marked the wrong grant" }], () => Response.json({}));
    render(<RefundRequestsPage />);
    expect(await screen.findByText(/^Mark withdrawn .*: Marked the wrong grant$/)).toBeInTheDocument();
  });
});
