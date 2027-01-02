// @vitest-environment jsdom

// The account choice on a manual credit grant (#4431): two radios, required
// before submit, and a pending request shows the chosen account to the
// approver. A positive request stored with no account can be rejected and
// cannot be approved.

import "@testing-library/jest-dom/vitest";
import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MemberCreditCard } from "@/app/(admin)/admin/membership/members/[id]/_components/member-credit-card";
import type { PendingCreditAdjustmentItem } from "@/app/(admin)/admin/membership/members/[id]/_types";
import { GRANT_ACCOUNT_MISSING_MESSAGE, LEGACY_OWN_MONEY_GRANT_MESSAGE, OWN_MONEY_GRANT_CONFIRMATION_LABEL, type OwnMoneyDocumentNotice } from "@/lib/admin-credit-grant-account";
import type { AdminPermissionMatrix } from "@/lib/admin-permissions";
import { adminHref } from "@/lib/admin-hubs";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "approver",
        adminPermissionMatrix: {
          overview: "view",
          bookings: "view",
          membership: "view",
          finance: "edit",
          lodge: "view",
          content: "view",
          support: "view",
        } satisfies AdminPermissionMatrix,
      },
    },
    status: "authenticated",
  }),
}));

const requester = { id: "requester", firstName: "Ada", lastName: "Lovelace" };

function pending(overrides: Partial<PendingCreditAdjustmentItem> = {}): PendingCreditAdjustmentItem {
  return {
    id: "req-1",
    amountCents: 2500,
    description: "Double charge",
    createdAt: "2026-07-01T00:00:00.000Z",
    grantAccount: null,
    ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK",
    requestedBy: requester,
    ...overrides,
  };
}

function props(
  overrides: Partial<ComponentProps<typeof MemberCreditCard>> = {},
): ComponentProps<typeof MemberCreditCard> {
  return {
    creditBalance: 0,
    creditHistory: [],
    creditLoading: false,
    creditError: "",
    pendingAdjustmentRequests: [],
    pendingCorrections: [],
    ownMoneyReceiptAccounts: { MEMBER_RECEIPTS_BANK: "091", STRIPE_BANK: null },
    cancellingCorrectionId: null,
    onCancelCorrection: vi.fn(),
    reviewingAdjustmentId: null,
    showAdjustmentForm: true,
    adjustmentError: "",
    adjustmentAmount: "25.00",
    adjustmentDescription: "Double charge",
    adjustmentSaving: false,
    onToggleAdjustmentForm: vi.fn(),
    onChangeAdjustmentAmount: vi.fn(),
    onChangeAdjustmentDescription: vi.fn(),
    onSubmitAdjustment: vi.fn(),
    onReviewAdjustment: vi.fn(),
    ...overrides,
  };
}

afterEach(cleanup);

const notice: OwnMoneyDocumentNotice = {
  snapshot: "a".repeat(64),
  documents: [{ id: "local-document", xeroDocumentId: "xero-document", kind: "OVERPAYMENT", documentDate: "2026-06-01", totalCents: 30_000, remainingCents: 30_000, convertedCents: 20_000, currencyCode: "NZD" }],
};

it("shows the requester existing money as a notice with no confirmation tick", () => {
  render(<MemberCreditCard {...props({ ownMoneyDocumentNotice: notice })} />);
  fireEvent.click(screen.getByRole("radio", { name: "Member's own money (overpayment, double charge)" }));
  expect(screen.getByText(/Overpayment xero-document, 2026-06-01/)).toHaveTextContent(/converted to account credit/);
  expect(screen.queryByRole("checkbox", { name: OWN_MONEY_GRANT_CONFIRMATION_LABEL })).toBeNull();
});

it("sends the displayed snapshot and the approver's explicit tick, and clears it when the displayed documents change", () => {
  const onReviewAdjustment = vi.fn();
  const values = props({ showAdjustmentForm: false, pendingAdjustmentRequests: [pending()], ownMoneyDocumentNotice: notice, onReviewAdjustment });
  const { rerender } = render(<MemberCreditCard {...values} />);
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(onReviewAdjustment).toHaveBeenLastCalledWith("req-1", "APPROVE", { confirmed: false, snapshot: notice.snapshot });
  fireEvent.click(screen.getByRole("checkbox", { name: OWN_MONEY_GRANT_CONFIRMATION_LABEL }));
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(onReviewAdjustment).toHaveBeenLastCalledWith("req-1", "APPROVE", { confirmed: true, snapshot: notice.snapshot });
  rerender(<MemberCreditCard {...values} ownMoneyDocumentNotice={{ ...notice, snapshot: "b".repeat(64) }} />);
  expect(screen.getByRole("checkbox", { name: OWN_MONEY_GRANT_CONFIRMATION_LABEL })).not.toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(onReviewAdjustment).toHaveBeenLastCalledWith("req-1", "APPROVE", { confirmed: false, snapshot: "b".repeat(64) });
});

it("tells officers where to map an unavailable account and distinguishes a mapping read failure", () => {
  const { rerender } = render(<MemberCreditCard {...props({ ownMoneyReceiptAccounts: { MEMBER_RECEIPTS_BANK: null } })} />);
  fireEvent.click(screen.getByRole("radio", { name: "Member's own money (overpayment, double charge)" }));
  expect(screen.getByRole("radio", { name: /Bank account.*set this account in Xero account mappings/ })).toBeDisabled();
  expect(screen.getByRole("radio", { name: /Stripe account.*could not be read/ })).toBeDisabled();
  rerender(<MemberCreditCard {...props({ ownMoneyReceiptAccounts: { MEMBER_RECEIPTS_BANK: "091", STRIPE_BANK: null } })} />);
  expect(screen.getByRole("radio", { name: /Stripe account.*set this account in Xero account mappings/ })).toBeDisabled();
});

describe("MemberCreditCard grant account (#4431)", () => {
  it("requires one of the two accounts before a positive grant can be submitted", () => {
    const onSubmitAdjustment = vi.fn();
    render(<MemberCreditCard {...props({ onSubmitAdjustment })} />);

    const own = screen.getByRole("radio", { name: "Member's own money (overpayment, double charge)" });
    const goodwill = screen.getByRole("radio", { name: "Goodwill" });
    const submit = screen.getByRole("button", { name: "Submit for Approval" });

    expect(own).not.toBeChecked();
    expect(goodwill).not.toBeChecked();
    expect(submit).toBeDisabled();

    fireEvent.click(goodwill);
    expect(goodwill).toBeChecked();
    expect(own).not.toBeChecked();
    expect(submit).toBeEnabled();

    fireEvent.click(submit);
    expect(onSubmitAdjustment).toHaveBeenCalledWith("GOODWILL", null);
  });

  it("omits the account choice on a deduction", () => {
    const onSubmitAdjustment = vi.fn();
    render(
      <MemberCreditCard
        {...props({ adjustmentAmount: "-10.00", onSubmitAdjustment })}
      />,
    );

    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Submit for Approval" }));
    expect(onSubmitAdjustment).toHaveBeenCalledWith(null, null);
  });

  it("shows the chosen account to the approver, and withholds Approve when none was stored", () => {
    const onReviewAdjustment = vi.fn();
    render(
      <MemberCreditCard
        {...props({
          showAdjustmentForm: false,
          onReviewAdjustment,
          pendingAdjustmentRequests: [
            pending(),
            pending({
              id: "req-old",
              description: "Old grant",
              grantAccount: null,
              ownMoneyReceiptAccount: null,
            }),
          ],
        })}
      />,
    );

    expect(screen.getByText(/received in: Bank account \(internet banking or deposit\) \(recorded in Xero as an overpayment\)/)).toBeTruthy();
    expect(screen.getByText(GRANT_ACCOUNT_MISSING_MESSAGE)).toBeTruthy();

    const approve = screen.getAllByRole("button", { name: "Approve" });
    expect(approve).toHaveLength(1);
    fireEvent.click(approve[0]);
    expect(onReviewAdjustment).toHaveBeenCalledWith("req-1", "APPROVE");

    const reject = screen.getAllByRole("button", { name: "Reject" });
    expect(reject).toHaveLength(2);
    fireEvent.click(reject[1]);
    expect(onReviewAdjustment).toHaveBeenCalledWith("req-old", "REJECT");
  });

  // #5527: a member's own money says where it arrived; only a mapped account can be chosen.
  it("asks where a member's own money arrived, offers only mapped accounts, and sends the choice", () => {
    const onSubmitAdjustment = vi.fn();
    render(<MemberCreditCard {...props({ onSubmitAdjustment })} />);
    fireEvent.click(screen.getByRole("radio", { name: "Member's own money (overpayment, double charge)" }));
    const submit = screen.getByRole("button", { name: "Submit for Approval" });
    expect(submit).toBeDisabled();

    const bank = screen.getByRole("radio", { name: /Bank account \(internet banking or deposit\) \(Xero account 091\)/ });
    const stripe = screen.getByRole("radio", { name: /Stripe account \(card payment\) \(not available/ });
    expect(stripe).toBeDisabled();
    expect(screen.getByText(/convert it from Xero Unallocated Payments instead/)).toBeInTheDocument();

    fireEvent.click(bank);
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(onSubmitAdjustment).toHaveBeenCalledWith("MEMBER_OWN_MONEY", "MEMBER_RECEIPTS_BANK");
  });

  it("withholds Approve on a \"Member's own money\" request from before receipts, saying why", () => {
    render(<MemberCreditCard {...props({
      showAdjustmentForm: false,
      pendingAdjustmentRequests: [pending({ id: "req-legacy", grantAccount: "MEMBER_OWN_MONEY", ownMoneyReceiptAccount: null })],
    })} />);
    expect(screen.getByText(LEGACY_OWN_MONEY_GRANT_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument();
  });

  it("says on the ledger where a credit's Xero receipt stands", () => {
    render(<MemberCreditCard {...props({
      showAdjustmentForm: false,
      creditHistory: [{
        id: "lot", amountCents: 2500, type: "ADMIN_ADJUSTMENT", description: "Paid twice", createdAt: "2026-07-01T00:00:00.000Z",
        requestedBy: null, approvedBy: null, approvalRequest: null, sourceBooking: null, appliedToBooking: null, receiptStatus: "NEEDS_FINANCE",
      }],
    })} />);
    expect(screen.getByText(/member can use this credit now, but the booking invoice in Xero stays short/i)).toBeInTheDocument();
  });

  // #5204: a conversion names its Xero document, not an account, and is approvable.
  it("shows a conversion of a Xero overpayment to the approver and offers Approve", () => {
    const onReviewAdjustment = vi.fn();
    render(
      <MemberCreditCard
        {...props({
          showAdjustmentForm: false,
          onReviewAdjustment,
          pendingAdjustmentRequests: [pending({ id: "req-convert", grantAccount: null, xeroCashCredit: { kind: "OVERPAYMENT" } })],
        })}
      />,
    );

    expect(screen.getByText("From a Xero overpayment (no credit note)")).toBeTruthy();
    expect(screen.queryByText(GRANT_ACCOUNT_MISSING_MESSAGE)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onReviewAdjustment).toHaveBeenCalledWith("req-convert", "APPROVE");
  });

  // INV-PAY-187 (#5682): a mark adds no credit, so it carries no plus sign, and names the grant and the document.
  it("shows a mark that an overlap was sorted in Xero as no credit, naming what it is for", () => {
    const onReviewAdjustment = vi.fn();
    render(<MemberCreditCard {...props({
      showAdjustmentForm: false,
      onReviewAdjustment,
      pendingAdjustmentRequests: [pending({
        id: "req-mark", amountCents: 10_000, ownMoneyReceiptAccount: null, overlapGrantRequestId: "grant",
        overlapGrantRequest: { amountCents: 10_000, createdAt: "2026-06-19T00:00:00.000Z", reviewedAt: "2026-06-20T00:00:00.000Z" },
        overlapXeroCashCredit: { kind: "OVERPAYMENT", documentDate: "2026-06-01T00:00:00.000Z", totalCents: 30_000 },
        overlapXeroFigures: { remainingCents: 5_000, readAt: "2026-06-30T00:00:00.000Z", leftOutsideAppCents: 25_000, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: null },
      })],
    })} />);
    expect(screen.getByRole("cell", { name: "$100.00" })).not.toHaveClass("text-success-11");
    expect(screen.getByText(/^Grant of \$100\.00 on .*beside the Xero overpayment of \$300\.00 dated/)).toHaveTextContent(/it held \$50\.00 on this overpayment\. \$250\.00 of the overpayment's \$300\.00 had left Xero outside the app/);
    expect(screen.queryByText(GRANT_ACCOUNT_MISSING_MESSAGE)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onReviewAdjustment).toHaveBeenCalledWith("req-mark", "APPROVE");
  });

  // ALP-1205: a deduction of a duplicate says which document's credit it takes, and for which grant.
  it("shows a deduction of a duplicate with the grant and the document it names", () => {
    render(<MemberCreditCard {...props({
      showAdjustmentForm: false,
      pendingAdjustmentRequests: [pending({
        id: "req-named", amountCents: -10_000, grantAccount: null, ownMoneyReceiptAccount: null, overlapGrantRequestId: "grant",
        overlapGrantRequest: { amountCents: 10_000, createdAt: "2026-06-19T00:00:00.000Z", reviewedAt: "2026-06-20T00:00:00.000Z" },
        overlapXeroCashCredit: { kind: "OVERPAYMENT", documentDate: "2026-06-01T00:00:00.000Z", totalCents: 30_000 },
        overlapXeroFigures: { remainingCents: 30_000, readAt: "2026-06-30T00:00:00.000Z", leftOutsideAppCents: 0, xeroShortOfCreditCents: 0, unnamedDeductionsSinceGrantCents: 0 },
      })],
    })} />);
    expect(screen.getByRole("cell", { name: "-$100.00" })).toHaveTextContent("-$100.00");
    expect(screen.getByText(/^Deducts a duplicate, only from the Xero overpayment or prepayment it names/)).toBeInTheDocument();
    expect(screen.getByText(/^Takes \$100\.00 only from credit converted from the Xero overpayment of \$300\.00 dated .*, as the duplicate of the grant of \$100\.00 on /)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });
});

it("shows a reserved deduction and lets an officer cancel it", () => {
  const onCancelCorrection = vi.fn();
  render(<MemberCreditCard {...props({
    showAdjustmentForm: false,
    pendingCorrections: [{ id: "correction-1", requestId: "request-1", amountCents: -2500, description: "Mistaken grant", createdAt: "2026-07-01T00:00:00.000Z", correctedCents: 0, unfinishedCents: 2500, notelessCents: 0 }],
    cancellingCorrectionId: null,
    onCancelCorrection,
  })} />);
  expect(screen.getByText("Waiting for Xero correction")).toBeInTheDocument();
  expect(screen.getByText(/Mistaken grant/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Retry in Xero operations" })).toHaveAttribute("href", `${adminHref("xero")}?section=operations`);
  fireEvent.click(screen.getByRole("button", { name: "Cancel correction" }));
  expect(onCancelCorrection).toHaveBeenCalledWith("correction-1");
});
