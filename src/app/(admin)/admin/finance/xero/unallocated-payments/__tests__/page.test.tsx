// @vitest-environment jsdom

/**
 * #5204: the Xero Unallocated Payments queue. Each open document shows its
 * balance and member (or that none is linked); Refresh is a finance-edit
 * action whose failure takes focus and leaves the list as it was.
 */

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ finance: "edit" as "edit" | "view", bookings: "view" as "view" | "none" }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "admin-1", adminPermissionMatrix: { finance: session.finance, bookings: session.bookings } } } }),
}));

import XeroUnallocatedPaymentsPage from "@/app/(admin)/admin/finance/xero/unallocated-payments/page";
import { ClubFormatProvider } from "@/components/club-format-provider";

const QUEUE = {
  refreshedAt: "2026-06-30T14:00:00.000Z",
  rows: [
    { id: "a", kind: "OVERPAYMENT", xeroDocumentId: "6f1e2c4a-9b3d-4e8f-a1c2-7d5b9e0f3a61", xeroContactId: "contact-1", currencyCode: "NZD", documentDate: "2026-06-20", totalCents: 20_000, remainingCents: 12_345, member: { id: "member-1", name: "Cash Credit" }, problems: [], mismatches: [], overlapMarks: [], convertibleCents: 10_000, convertLimitedBy: "ALREADY_CREDIT" },
    { id: "b", kind: "PREPAYMENT", xeroDocumentId: "c3a8d7e2-41f5-4b6c-9e0d-2f8a1b7c5d94", xeroContactId: "contact-2", currencyCode: "AUD", documentDate: null, totalCents: 8_000, remainingCents: 5_000, member: null, problems: [], mismatches: [], overlapMarks: [], convertibleCents: 5_000, convertLimitedBy: null },
  ],
};

const fetchMock = vi.fn();
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

beforeEach(() => {
  session.finance = "edit";
  session.bookings = "view";
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/admin/xero/organisation") return json(200, { shortCode: "!abc" });
    if (url === "/api/admin/xero/cash-credits" && !init?.method) return json(200, QUEUE);
    throw new Error(`unexpected fetch ${url}`);
  });
  global.fetch = fetchMock as typeof fetch;
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

describe("XeroUnallocatedPaymentsPage", () => {
  it("lists each document's balance and member, or that no member is linked", async () => {
    render(<XeroUnallocatedPaymentsPage />);
    const rows = await screen.findAllByRole("row");
    const [, first, second] = rows;
    expect(within(first!).getByText("Overpayment")).toBeInTheDocument();
    expect(within(first!).getByText(/123\.45/)).toBeInTheDocument();
    expect(within(first!).getByText(/of .*200\.00/)).toBeInTheDocument();
    expect(within(first!).getByRole("link", { name: "Cash Credit" })).toHaveAttribute("href", expect.stringContaining("member-1"));
    expect(within(second!).getByText("Prepayment")).toBeInTheDocument();
    expect(within(second!).getByText("No member linked")).toBeInTheDocument();
    expect(within(second!).getByText("No date")).toBeInTheDocument();
    // The club's own currency keeps the club's symbol; only another currency shows a code.
    expect(within(first!).getByText(/123\.45/)).not.toHaveTextContent("NZD");
    expect(screen.getByRole("table", { name: "Unallocated Xero overpayments and prepayments" })).toBeInTheDocument();
    expect(within(second!).getByText("AUD 50.00")).toBeInTheDocument();
    expect(within(second!).getByText("of AUD 80.00")).toBeInTheDocument();
  });

  // #5359: each link is named from what its row shows, visible text first, never the Xero document id.
  it("names each Open contact in Xero link from its row, with or without a member", async () => {
    render(<XeroUnallocatedPaymentsPage />);
    const [, first, second] = await screen.findAllByRole("row");
    // The date as the row's Date column shows it, in the club's date format.
    const date = within(first!).getAllByRole("cell")[1]!.textContent;
    expect(date).toMatch(/20.*2026/);
    // The balance as the row's Balance column shows it.
    const balance = within(first!).getByText(/123\.45/).textContent;
    const linked = within(first!).getByRole("link", { name: `Open contact in Xero for overpayment of ${date}, balance ${balance}, Cash Credit (opens in a new tab)` });
    expect(linked).toHaveAttribute("href", expect.stringContaining("contact-1"));
    expect(linked).toHaveAttribute("target", "_blank");
    // Intl may space the code with a no-break space, so the expected name takes the row's own text.
    const foreign = within(second!).getByText("AUD 50.00").textContent;
    expect(foreign?.replace(/\s/g, " ")).toBe("AUD 50.00");
    const unlinked = within(second!).getByRole("link", { name: `Open contact in Xero for prepayment with no date, balance ${foreign}, no member linked (opens in a new tab)` });
    expect(unlinked).toHaveAttribute("href", expect.stringContaining("contact-2"));
    for (const link of [linked, unlinked]) expect(link.getAttribute("aria-label")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("gives two documents of the same kind, date and member distinct link names", async () => {
    const twin = { ...QUEUE, rows: [QUEUE.rows[0]!, { ...QUEUE.rows[0]!, id: "a2", xeroDocumentId: "9d0b3f7e-2c41-4a8e-b6d5-1e7f0a9c3b28", remainingCents: 4_500 }] };
    fetchMock.mockImplementation(async (url: string) => (url === "/api/admin/xero/organisation" ? json(200, { shortCode: null }) : json(200, twin)));
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findAllByText("Cash Credit");
    const names = screen.getAllByRole("link", { name: /^Open contact in Xero for/ }).map((link) => link.getAttribute("aria-label"));
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
  });

  it("shows a currency code it cannot format as written, before the plain amount", async () => {
    const odd = { ...QUEUE, rows: [{ ...QUEUE.rows[1]!, currencyCode: "AU$" }] };
    fetchMock.mockImplementation(async (url: string) => (url === "/api/admin/xero/organisation" ? json(200, { shortCode: null }) : json(200, odd)));
    render(<XeroUnallocatedPaymentsPage />);
    const [, row] = await screen.findAllByRole("row");
    expect(within(row!).getByText("AU$ 50.00")).toBeInTheDocument();
    expect(within(row!).getByText("of AU$ 80.00")).toBeInTheDocument();
  });

  it("shows above the list what went wrong returning or applying a document's credit, in the stored words", async () => {
    const lockedPeriod =
      "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.";
    const flagged = {
      ...QUEUE,
      rows: [
        {
          ...QUEUE.rows[0]!,
          remainingCents: 0,
          problems: [
            { kind: "RETURN_FAILED", bookingId: "booking-9", cents: 4_000, message: lockedPeriod, operationId: "operation-1" },
            { kind: "ALLOCATION_LEFT_BEHIND", bookingId: "booking-8", cents: 0, message: "This credit is recorded as returned, but an allocation is still recorded.", operationId: null },
          ],
        },
        QUEUE.rows[1]!,
      ],
    };
    fetchMock.mockImplementation(async (url: string) => (url === "/api/admin/xero/organisation" ? json(200, { shortCode: null }) : json(200, flagged)));
    render(<XeroUnallocatedPaymentsPage />);

    const [failed, leftBehind] = within(await screen.findByRole("region", { name: "Needs attention" })).getAllByRole("listitem");
    expect(within(failed!).getByText(lockedPeriod)).toBeInTheDocument();
    expect(failed).toHaveTextContent(/40\.00 from the overpayment of .*2026, Cash Credit/);
    expect(within(failed!).getByRole("link", { name: "Open booking" })).toHaveAttribute("href", expect.stringMatching(/\/booking-9$/));
    expect(within(failed!).getByRole("link", { name: "Retry in Xero operations" })).toHaveAttribute("href", expect.stringContaining("section=operations"));
    // Nothing to retry, and no cents held up, where the app has no failed operation to point at.
    expect(within(leftBehind!).getByRole("link", { name: "Open booking" })).toHaveAttribute("href", expect.stringMatching(/\/booking-8$/));
    expect(within(leftBehind!).queryByRole("link", { name: "Retry in Xero operations" })).not.toBeInTheDocument();
    expect(leftBehind).toHaveTextContent(/The overpayment of .*2026, Cash Credit/);
    expect(leftBehind).not.toHaveTextContent(/0\.00/);
    // The document is still listed below, though Xero shows it used up.
    expect(screen.getAllByRole("row")).toHaveLength(3);
  });

  it("links to the booking only for an admin who may open bookings", async () => {
    session.bookings = "none";
    const flagged = { ...QUEUE, rows: [{ ...QUEUE.rows[0]!, problems: [{ kind: "RETURN_FAILED", bookingId: "booking-9", cents: 4_000, message: "Xero refused to return this credit: no.", operationId: "operation-1" }] }] };
    fetchMock.mockImplementation(async (url: string) => (url === "/api/admin/xero/organisation" ? json(200, { shortCode: null }) : json(200, flagged)));
    render(<XeroUnallocatedPaymentsPage />);

    const [failed] = within(await screen.findByRole("region", { name: "Needs attention" })).getAllByRole("listitem");
    expect(within(failed!).getByText("Xero refused to return this credit: no.")).toBeInTheDocument();
    expect(within(failed!).queryByRole("link", { name: "Open booking" })).not.toBeInTheDocument();
    expect(within(failed!).getByRole("link", { name: "Retry in Xero operations" })).toBeInTheDocument();
  });

  it("shows no attention section when nothing is wrong", async () => {
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findByText("Cash Credit");
    expect(screen.queryByRole("region", { name: "Needs attention" })).not.toBeInTheDocument();
  });

  it("disables Refresh for a finance view-only officer", async () => {
    session.finance = "view";
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findByText("Cash Credit");
    expect(screen.getByRole("button", { name: /Refresh from Xero/ })).toBeDisabled();
  });

  it("shows a failed Refresh in a focused alert and keeps the list", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/xero/organisation") return json(200, { shortCode: null });
      if (init?.method === "POST") return json(502, { error: "Xero returned an overpayment the app cannot read (x); nothing was refreshed." });
      return json(200, QUEUE);
    });
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findByText("Cash Credit");
    fireEvent.click(screen.getByRole("button", { name: /Refresh from Xero/ }));
    const alert = await screen.findByText("Xero returned an overpayment the app cannot read (x); nothing was refreshed.");
    await waitFor(() => expect(document.activeElement).toBe(alert.closest("[tabindex]")));
    expect(screen.getByText("Cash Credit")).toBeInTheDocument();
  });

  it("replaces the list with the refreshed one", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/xero/organisation") return json(200, { shortCode: null });
      if (init?.method === "POST") return json(200, { result: { open: 0, written: 0, zeroed: 2, current: true }, queue: { refreshedAt: "2026-07-01T00:00:00.000Z", rows: [] } });
      return json(200, QUEUE);
    });
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findByText("Cash Credit");
    fireEvent.click(screen.getByRole("button", { name: /Refresh from Xero/ }));
    expect(await screen.findByText("No unallocated payments")).toBeInTheDocument();
    expect(screen.getByText("Refreshed from Xero.")).toBeInTheDocument();
  });

  it("keeps the previous list when the snapshot was saved but the list could not reload", async () => {
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findByText("Cash Credit");
    fetchMock.mockResolvedValueOnce(json(200, { result: { current: true }, queue: null }));
    fireEvent.click(screen.getByRole("button", { name: /Refresh from Xero/ }));
    expect(await screen.findByText("Refresh saved. Reload the page to see the list.")).toHaveAttribute("role", "status");
    expect(screen.getByText("Cash Credit")).toBeInTheDocument();
  });

  it.each([
    ["a failed reply with no message of its own", () => json(500, {})],
    ["a successful reply that carries no result", () => json(200, {})],
  ])("treats %s as an unconfirmed refresh, never as a Xero read failure", async (_what, reply) => {
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findByText("Cash Credit");
    fetchMock.mockResolvedValueOnce(reply());
    fireEvent.click(screen.getByRole("button", { name: /Refresh from Xero/ }));
    expect(
      await screen.findByText("The service response could not be read, so we could not verify whether the refresh from Xero was saved. Reload the page to see the list as it is now."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was changed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Refreshed from Xero|Refresh saved/)).not.toBeInTheDocument();
    expect(screen.getByText("Cash Credit")).toBeInTheDocument();
  });

  it.each([
    ["NZD", "en-NZ", "$25.00"],
    ["EUR", "de-DE", "25,00 €"],
  ])("labels the amount and explains invalid input in the club's %s format", async (currencyCode, locale, example) => {
    const queue = { ...QUEUE, rows: [{ ...QUEUE.rows[0]!, currencyCode }] };
    fetchMock.mockImplementation(async (url: string) => json(200, url === "/api/admin/xero/organisation" ? { shortCode: null } : queue));
    render(<ClubFormatProvider currencyCode={currencyCode} locale={locale}><XeroUnallocatedPaymentsPage /></ClubFormatProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Convert to credit" }));
    const form = within(screen.getByRole("group", { name: "Convert this overpayment to credit" }));
    fireEvent.change(form.getByRole("textbox", { name: `Amount (${currencyCode})` }), { target: { value: "" } });
    fireEvent.click(form.getByRole("button", { name: "Send for approval" }));
    expect(form.getByRole("alert")).toHaveTextContent(`Enter a positive amount. For ${example}, enter 25.00.`);
  });

  // #5204: Convert asks for the two-person credit adjustment naming the document.
  it("sends a linked member's document for approval as credit, never more than is left to convert", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/admin/xero/organisation") return json(200, { shortCode: null });
      if (url === "/api/admin/members/member-1/credits") return json(200, { success: true, requestId: "req-1", requestStatus: "PENDING", replayed: false });
      return json(200, QUEUE);
    });
    render(<XeroUnallocatedPaymentsPage />);
    const [, first, second] = await screen.findAllByRole("row");
    // No member linked: the control stays off, and the AUD row is never offered either.
    expect(within(second!).queryByRole("button", { name: "Convert to credit" })).not.toBeInTheDocument();
    expect(within(second!).getByText("No member linked")).toBeInTheDocument();
    expect(within(second!).getByText("Link the contact to a member to convert")).toBeInTheDocument();

    fireEvent.click(within(first!).getByRole("button", { name: "Convert to credit" }));
    const amount = within(first!).getByRole("textbox", { name: "Amount (NZD)" });
    expect(amount).toHaveValue("100.00");
    fireEvent.change(amount, { target: { value: "100.01" } });
    fireEvent.click(within(first!).getByRole("button", { name: "Send for approval" }));
    expect(await within(first!).findByRole("alert")).toHaveTextContent(/At most .*100\.00/);

    fireEvent.change(amount, { target: { value: "60.00" } });
    fireEvent.click(within(first!).getByRole("button", { name: "Send for approval" }));
    expect(await screen.findByText(/Conversion of .*60\.00 for Cash Credit sent for approval/)).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([url]) => url === "/api/admin/members/member-1/credits")!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toMatchObject({ amountCents: 6_000, xeroCashCreditId: "a", idempotencyKey: expect.any(String) });
    expect(JSON.parse(String((post[1] as RequestInit).body))).not.toHaveProperty("grantAccount");
  });

  it("disables Convert for a finance view-only officer", async () => {
    session.finance = "view";
    render(<XeroUnallocatedPaymentsPage />);
    await screen.findByText("Cash Credit");
    expect(screen.getByRole("button", { name: "Convert to credit" })).toBeDisabled();
  });

  it("lists documents out of step with the app, both ways, with their cents", async () => {
    const outOfStep = {
      ...QUEUE,
      rows: [
        { ...QUEUE.rows[0]!, mismatches: [{ kind: "APP_HOLDS_LESS", cents: 2_000, message: "Credit from this overpayment was deducted in the app, but Xero still holds the money on the overpayment." }] },
        { ...QUEUE.rows[1]!, remainingCents: 0, convertibleCents: 0, mismatches: [{ kind: "XERO_HOLDS_LESS", cents: 5_000, message: "Xero shows nothing left on this prepayment, but the app still holds credit backed by it." }] },
      ],
    };
    fetchMock.mockImplementation(async (url: string) => (url === "/api/admin/xero/organisation" ? json(200, { shortCode: null }) : json(200, outOfStep)));
    render(<XeroUnallocatedPaymentsPage />);
    const [deducted, used] = within(await screen.findByRole("region", { name: "Out of step with the app" })).getAllByRole("listitem");
    expect(deducted).toHaveTextContent(/deducted in the app.*20\.00 on the overpayment of .*2026, Cash Credit/);
    expect(used).toHaveTextContent(/nothing left on this prepayment.*50\.00 on the prepayment$/);
    expect(screen.queryByRole("region", { name: "Needs attention" })).not.toBeInTheDocument();
  });

  // #5204 review: the page offers Convert only where the conversion's cap would allow it (`conversionRoom`).
  it("does not offer Convert while credit is returning, or where an earlier ordinary grant may be the same money", async () => {
    const held = {
      ...QUEUE,
      rows: [
        { ...QUEUE.rows[0]!, convertibleCents: 0, convertLimitedBy: "RETURNING" },
        { ...QUEUE.rows[0]!, id: "c", xeroDocumentId: "op-2", convertibleCents: 0, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT", mismatches: [{ kind: "EARLIER_OWN_MONEY_GRANT", cents: 12_345, message: "Since this overpayment's date the member was granted ordinary credit that may be the same money.", parts: [{ cents: 12_345, message: "Held back from conversion to cover the grant." }] }] },
        { ...QUEUE.rows[0]!, id: "d", xeroDocumentId: "op-3", convertibleCents: 2_345, convertLimitedBy: "EARLIER_OWN_MONEY_GRANT" },
        { ...QUEUE.rows[0]!, id: "e", xeroDocumentId: "op-4", convertibleCents: 0, convertLimitedBy: "BACKING_CHANGING" },
      ],
    };
    fetchMock.mockImplementation(async (url: string) => (url === "/api/admin/xero/organisation" ? json(200, { shortCode: null }) : json(200, held)));
    render(<XeroUnallocatedPaymentsPage />);
    const [, returning, granted, partly, changing] = await screen.findAllByRole("row");
    expect(within(changing!).getByText(/reload to try again/)).toBeInTheDocument();
    expect(within(returning!).queryByRole("button", { name: "Convert to credit" })).not.toBeInTheDocument();
    expect(within(returning!).getByText(/being returned to it/)).toBeInTheDocument();
    expect(within(granted!).queryByRole("button", { name: "Convert to credit" })).not.toBeInTheDocument();
    expect(within(granted!).getByText("May already be credit: see Out of step with the app")).toBeInTheDocument();
    const [flag, part] = within(await screen.findByRole("region", { name: "Out of step with the app" })).getAllByRole("listitem");
    expect(flag).toHaveTextContent(/may be the same money.*123\.45/);
    // #5204 second delta review, item 2: each part of the flag carries its own amount and advice.
    expect(part).toHaveTextContent(/123\.45: Held back from conversion to cover the grant\./);
    fireEvent.click(within(partly!).getByRole("button", { name: "Convert to credit" }));
    expect(within(partly!).getByRole("textbox", { name: "Amount (NZD)" })).toHaveValue("23.45");
    expect(within(partly!).getByText(/may be the same money. It counts for what was not since deducted.*applies the rest by hand in Xero; marking it as sorted does not release it/)).toBeInTheDocument();
  });

  // #5682 (`INV-PAY-187`): beside the advice to deduct, finance can say the overlap was already sorted in Xero.
  describe("marking an overlap as sorted in Xero", () => {
    const GRANT = { requestId: "grant-1", memberId: "member-9", grantedOn: "2026-06-22", amountCents: 10_000, duplicateCents: 6_000, markableCents: 6_000, markLimitReason: null,
      deductible: { memberId: "member-1", cents: 4_000 }, deductionLimitReason: null, waitingDeductionCents: 0 };
    const MARK = { requestId: "mark-1", grantRequestId: "grant-1", memberId: "member-9", amountCents: 6_000, pending: false, grantedOn: "2026-06-22", grantAmountCents: 10_000,
      document: { kind: "OVERPAYMENT", documentDate: "2026-06-01", totalCents: 30_000, remainingCents: 6_000 } };
    const flagged = (overlapMarks: unknown[] = [], grants: unknown[] = [GRANT]) => ({
      ...QUEUE.rows[0]!,
      overlapMarks,
      mismatches: [{
        kind: "EARLIER_OWN_MONEY_GRANT", cents: 9_000, message: "May be the same money.",
        parts: [{ cents: 3_000, message: "Held back from conversion." }, { cents: 6_000, message: "If it is, deduct this amount.", grants }],
      }],
    });
    const serve = (rows: unknown[], posts: (url: string) => ReturnType<typeof json> = () => json(200, { success: true })) =>
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") return posts(url);
        return json(200, url === "/api/admin/xero/organisation" ? { shortCode: null } : { ...QUEUE, rows });
      });
    const posted = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST").map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))]);

    it("asks for a mark on the grant's own member, for no more than the possible duplicate, only on the part to deduct", async () => {
      serve([flagged()]);
      render(<XeroUnallocatedPaymentsPage />);
      const outOfStep = within(await screen.findByRole("region", { name: "Out of step with the app" }));
      expect(outOfStep.getAllByRole("button", { name: "Mark as sorted in Xero" })).toHaveLength(1);
      expect(outOfStep.getByText(/100\.00 granted on .*2026, up to .*60\.00 of it/)).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "Marked as sorted in Xero" })).not.toBeInTheDocument();

      fireEvent.click(outOfStep.getByRole("button", { name: "Mark as sorted in Xero" }));
      const form = within(outOfStep.getByRole("group", { name: /Mark the overlap with .*100\.00 granted on .* as sorted in Xero/ }));
      const amount = form.getByRole("textbox", { name: "Amount (NZD)" });
      expect(amount).toHaveValue("60.00");
      expect(form.getByText(/No credit is added or deducted/)).toBeInTheDocument();
      fireEvent.change(amount, { target: { value: "60.01" } });
      fireEvent.click(form.getByRole("button", { name: "Send for approval" }));
      expect(await form.findByRole("alert")).toHaveTextContent(/At most .*60\.00/);
      expect(posted()).toEqual([]);

      fireEvent.change(amount, { target: { value: "60.00" } });
      fireEvent.click(form.getByRole("button", { name: "Send for approval" }));
      expect(await screen.findByText(/Mark that .*60\.00 was sorted in Xero sent for approval/)).toBeInTheDocument();
      expect(posted()).toEqual([["/api/admin/members/member-9/credits", {
        amountCents: 6_000, description: expect.stringMatching(/^Sorted in Xero on the overpayment of /), idempotencyKey: expect.any(String),
        sortedInXero: { grantRequestId: "grant-1", xeroCashCreditId: "a" },
      }]]);
    });

    it("shows a mark already waiting for its second officer in place of the control, and offers no withdrawal", async () => {
      serve([flagged([{ ...MARK, pending: true }])]);
      render(<XeroUnallocatedPaymentsPage />);
      const outOfStep = within(await screen.findByRole("region", { name: "Out of step with the app" }));
      expect(outOfStep.getByText(/A mark for .*60\.00 is waiting for a different finance officer/)).toBeInTheDocument();
      expect(outOfStep.queryByRole("button", { name: "Mark as sorted in Xero" })).not.toBeInTheDocument();
      const marks = within(screen.getByRole("region", { name: "Marked as sorted in Xero" }));
      expect(marks.getByRole("listitem")).toHaveTextContent(/60\.00 of .*100\.00 granted to another member on .*waiting for a different finance officer/);
      // While the mark waits, a deduction would answer the same money again.
      expect(outOfStep.queryByRole("button", { name: "Deduct the duplicate" })).not.toBeInTheDocument();
      // True of a part mark and of a waiting one alike.
      expect(marks.getByText(/Once a mark is approved, this page stops asking for the marked amount to be deducted\. A mark still waiting for approval changes nothing yet\./)).toBeInTheDocument();
      expect(marks.queryByRole("button")).not.toBeInTheDocument();
    });

    // ALP-1205: the deduction is asked for on the holder of the document's credit, who after a re-link is not the grant's member.
    it("asks for a deduction of the duplicate on the holder of the credit, as a negative amount naming the grant and the document", async () => {
      serve([flagged()]);
      render(<XeroUnallocatedPaymentsPage />);
      const outOfStep = within(await screen.findByRole("region", { name: "Out of step with the app" }));
      fireEvent.click(outOfStep.getByRole("button", { name: "Deduct the duplicate" }));
      const form = within(outOfStep.getByRole("group", { name: /Deduct the duplicate of .*100\.00 granted on / }));
      const amount = form.getByRole("textbox", { name: "Amount (NZD)" });
      expect(amount).toHaveValue("40.00");
      expect(form.getByText(/^Takes credit only from this overpayment, never the member's other credit\. Do not use it for any part of this duplicate that was settled in Xero and the member does not have twice, or that was already deducted, unless this page says to deduct it and then put back the extra: if so, say that in the reason\./)).toBeInTheDocument();
      fireEvent.change(amount, { target: { value: "40.01" } });
      fireEvent.click(form.getByRole("button", { name: "Send for approval" }));
      expect(await form.findByRole("alert")).toHaveTextContent(/At most .*40\.00 of the credit converted from this overpayment/);
      expect(posted()).toEqual([]);

      fireEvent.change(amount, { target: { value: "40.00" } });
      fireEvent.click(form.getByRole("button", { name: "Send for approval" }));
      expect(await screen.findByText(/Deduction of .*40\.00 sent for approval/)).toBeInTheDocument();
      expect(posted()).toEqual([["/api/admin/members/member-1/credits", {
        amountCents: -4_000, description: expect.stringMatching(/^Duplicate of the overpayment of /), idempotencyKey: expect.any(String),
        duplicateDeduction: { grantRequestId: "grant-1", xeroCashCreditId: "a" },
      }]]);
    });

    it("shows a deduction already waiting in place of both controls", async () => {
      serve([flagged([], [{ ...GRANT, waitingDeductionCents: 4_000 }])]);
      render(<XeroUnallocatedPaymentsPage />);
      const outOfStep = within(await screen.findByRole("region", { name: "Out of step with the app" }));
      expect(outOfStep.getByText(/A deduction of .*40\.00 for this duplicate is waiting for a different finance officer/)).toBeInTheDocument();
      expect(outOfStep.queryByRole("button")).not.toBeInTheDocument();
    });

    it("offers only the mark, and says why, when none of the converted credit is unspent", async () => {
      serve([flagged([], [{ ...GRANT, deductible: null }])]);
      render(<XeroUnallocatedPaymentsPage />);
      const outOfStep = within(await screen.findByRole("region", { name: "Out of step with the app" }));
      expect(outOfStep.getByText("The member holds no unspent credit converted from this overpayment, so there is nothing to deduct here now.")).toBeInTheDocument();
      expect(outOfStep.getAllByRole("button").map((button) => button.textContent)).toEqual(["Mark as sorted in Xero"]);
    });

    it("shows why a duplicate cannot be marked or deducted now, in place of the button", async () => {
      const limited = (over: object) => serve([flagged([], [{ ...GRANT, ...over }])]);
      limited({ deductible: null, deductionLimitReason: "A mark says it was sorted; withdraw it." });
      const { unmount } = render(<XeroUnallocatedPaymentsPage />);
      const outOfStep = async () => within(await screen.findByRole("region", { name: "Out of step with the app" }));
      let region = await outOfStep();
      expect(region.getByText("A mark says it was sorted; withdraw it.")).toBeInTheDocument();
      expect(region.queryByText(/holds no unspent credit/)).not.toBeInTheDocument();
      expect(region.getAllByRole("button").map((button) => button.textContent)).toEqual(["Mark as sorted in Xero"]);
      unmount();

      limited({ markableCents: 0, markLimitReason: "Do not mark it: put it back." });
      render(<XeroUnallocatedPaymentsPage />);
      region = await outOfStep();
      expect(region.getByText(/up to .*60\.00 of it may be the same money/)).toBeInTheDocument();
      expect(region.getByText("Do not mark it: put it back.")).toBeInTheDocument();
      expect(region.getAllByRole("button").map((button) => button.textContent)).toEqual(["Deduct the duplicate"]);
    });

    it("lists a mark once though it counts on every document, names its member, and withdraws it with a reason", async () => {
      const row = { ...QUEUE.rows[0]!, member: { id: "member-9", name: "Kim Grant" }, overlapMarks: [MARK] };
      // "c" is on another contact now, where the mark was recorded: it is still Kim's.
      serve([row, { ...row, id: "c", member: { id: "member-2", name: "Pat Moss" } }]);
      render(<XeroUnallocatedPaymentsPage />);
      const marks = within(await screen.findByRole("region", { name: "Marked as sorted in Xero" }));
      expect(marks.getAllByRole("listitem")).toHaveLength(1);
      expect(marks.getByRole("listitem")).toHaveTextContent(/60\.00 of .*100\.00 granted to Kim Grant on .*2026, on the overpayment of .*300\.00 dated .*2026, balance .*60\.00/);
      fireEvent.click(marks.getByRole("button", { name: /^Withdraw the mark for .*60\.00 granted to Kim Grant on .*, on the overpayment of .*300\.00 dated / }));
      const form = within(marks.getByRole("group", { name: "Withdraw this mark" }));
      fireEvent.click(form.getByRole("button", { name: "Withdraw mark" }));
      expect(form.getByRole("alert")).toHaveTextContent("Enter a reason.");
      expect(posted()).toEqual([]);
      fireEvent.change(form.getByRole("textbox", { name: "Reason" }), { target: { value: " Wrong grant " } });
      fireEvent.click(form.getByRole("button", { name: "Withdraw mark" }));
      expect(await screen.findByText(/Mark for .*60\.00 withdrawn/)).toBeInTheDocument();
      expect(posted()).toEqual([["/api/admin/members/member-9/credits/mark-1/withdraw-mark", { reason: "Wrong grant" }]]);
    });

    it("tells apart two marks on documents alike but for their balance, in the list and on Withdraw", async () => {
      serve([{ ...QUEUE.rows[0]!, overlapMarks: [MARK, { ...MARK, requestId: "mark-2", document: { ...MARK.document, remainingCents: 4_500 } }] }]);
      render(<XeroUnallocatedPaymentsPage />);
      const marks = within(await screen.findByRole("region", { name: "Marked as sorted in Xero" }));
      expect(new Set(marks.getAllByRole("listitem").map((item) => item.textContent)).size).toBe(2);
      expect(new Set(marks.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).size).toBe(2);
    });

    it("shows the route's own refusal of a withdrawal, and keeps the form", async () => {
      serve([{ ...QUEUE.rows[0]!, overlapMarks: [MARK] }], () => json(409, { error: "This mark is not in force." }));
      render(<XeroUnallocatedPaymentsPage />);
      fireEvent.click(await screen.findByRole("button", { name: /^Withdraw the mark/ }));
      fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), { target: { value: "Wrong grant" } });
      fireEvent.click(screen.getByRole("button", { name: "Withdraw mark" }));
      expect(await within(screen.getByRole("group", { name: "Withdraw this mark" })).findByRole("alert")).toHaveTextContent("This mark is not in force.");
      expect(screen.getByRole("textbox", { name: "Reason" })).toHaveValue("Wrong grant");
    });

    it("disables every control for a finance view-only officer", async () => {
      session.finance = "view";
      serve([flagged([MARK])]);
      render(<XeroUnallocatedPaymentsPage />);
      expect(await screen.findByRole("button", { name: "Mark as sorted in Xero" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deduct the duplicate" })).toBeDisabled();
      expect(screen.getByRole("button", { name: /^Withdraw the mark/ })).toBeDisabled();
    });
  });
});
