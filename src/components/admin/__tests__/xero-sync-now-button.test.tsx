// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
const h = vi.hoisted(() => ({ edit: undefined as boolean | undefined, refresh: vi.fn(), fetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: h.refresh }) }));
vi.mock("@/hooks/use-admin-area-edit-access", () => ({ ADMIN_VIEW_ONLY_ACTION_REASON: "View only", useAdminAreaEditAccess: () => h.edit, useAdminAreaViewAccess: () => true }));
vi.mock("@/components/admin/admin-booking-tools-card", () => ({ AdminBookingToolsCard: () => <div>Booking edit tools</div> }));
vi.mock("@/components/admin/booking-withheld-emails-banner", () => ({ BookingWithheldEmailsBanner: () => null }));
vi.mock("@/lib/booking-payment-state", () => ({ savedCardChargeCents: () => 0 }));
import { XeroSyncNowButton } from "@/components/admin/xero-sync-now-button";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { BookingAdminToolsSection } from "@/app/(authenticated)/bookings/[id]/_components/booking-admin-tools-section";
import { renderWithClubFormat } from "@/lib/__tests__/support/club-time-render";

const missingNote = { creditNoteId: "note-1", number: "CN-0042", role: "REFUND_CREDIT_NOTE", paymentId: "payment", countedCents: 2500, recountOwed: false };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("Xero sync-now controls", () => {
  beforeEach(() => { h.edit = true; vi.stubGlobal("fetch", h.fetch); });
  it.each([false, undefined])("keeps the action disabled for permission state %s", (edit) => {
    h.edit = edit;
    render(<XeroSyncNowButton target={{ scope: "member", id: "member" }} />);
    expect(screen.getByRole("button", { name: "Sync from Xero now" })).toBeDisabled();
    if (edit === false) expect(screen.getByTestId("admin-view-only-banner")).toHaveTextContent("Finance edit access");
    else expect(screen.getByTestId("admin-view-only-banner")).toBeEmptyDOMElement();
  });
  it("shows the returned summary, refreshes data, and prevents duplicate clicks", async () => {
    let complete!: (response: Response) => void;
    h.fetch.mockReturnValue(new Promise<Response>((resolve) => { complete = resolve; }));
    const onSynced = vi.fn();
    render(<XeroSyncNowButton target={{ scope: "booking", id: "booking" }} onSynced={onSynced} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync from Xero now" }));
    expect(screen.getByRole("button", { name: "Syncing from Xero…" })).toBeDisabled();
    complete(new Response(JSON.stringify({ message: "Already in step." })));
    expect(await screen.findByText("Already in step.")).toBeVisible();
    await waitFor(() => expect(onSynced).toHaveBeenCalledOnce());
    expect(h.fetch).toHaveBeenCalledOnce(); expect(h.refresh).toHaveBeenCalledOnce();
  });
  it("shows rate-limit errors without refreshing or claiming success", async () => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ error: "Try again shortly." }), { status: 429 }));
    render(<XeroSyncNowButton target={{ scope: "club" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync everything from Xero now" }));
    expect(await screen.findByText("Try again shortly.")).toBeVisible();
    expect(h.refresh).not.toHaveBeenCalled();
  });
  // #5323: a proxy's HTML page is never read as the refusal.
  it.each([
    [403, "<html>Forbidden</html>", ADMIN_FORBIDDEN_SAVE_REASON],
    [502, "<html>Bad gateway</html>", "Sync could not finish. It is safe to retry."],
  ])("words an HTML %i as the shared reason or the button's fallback", async (status, body, shown) => {
    h.fetch.mockResolvedValue(new Response(body, { status }));
    render(<XeroSyncNowButton target={{ scope: "club" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync everything from Xero now" }));
    expect(await screen.findByText(shown)).toBeVisible();
    expect(h.refresh).not.toHaveBeenCalled();
  });
  it("lists a refund note Xero cannot find and retires it only once the organisation is confirmed", async () => {
    h.fetch
      .mockResolvedValueOnce(json({ message: "Already in step. Xero has no such note for 1 refund-note link(s): CN-0042.", missingRefundNotes: [missingNote] }))
      .mockResolvedValueOnce(json({ organisationName: "Test Alpine Club", tenantId: "tenant-1" }))
      .mockResolvedValueOnce(json({ message: "Refund-note link retired." }));
    renderWithClubFormat(<XeroSyncNowButton target={{ scope: "booking", id: "booking" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync from Xero now" }));
    expect(await screen.findByText("CN-0042: Xero has no such note.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retire" }));
    const tick = await screen.findByRole("checkbox", { name: /Xero is connected to Test Alpine Club, the club's organisation/ });
    expect(screen.getByRole("button", { name: "Retire link" })).toBeDisabled();
    fireEvent.click(tick);
    fireEvent.click(screen.getByRole("button", { name: "Retire link" }));
    expect(await screen.findByText("Refund-note link retired.")).toBeVisible();
    expect(JSON.parse(h.fetch.mock.calls[2]?.[1].body)).toEqual({
      bookingId: "booking", paymentId: "payment", creditNoteId: "note-1", role: "REFUND_CREDIT_NOTE", confirmed: true, confirmedTenantId: "tenant-1",
    });
    expect(screen.queryByText("CN-0042: Xero has no such note.")).not.toBeInTheDocument();
  });
  it("offers to finish a retirement whose recount did not finish", async () => {
    h.fetch
      .mockResolvedValueOnce(json({ message: "Already in step.", missingRefundNotes: [{ ...missingNote, recountOwed: true }] }))
      .mockResolvedValueOnce(json({ organisationName: "Test Alpine Club", tenantId: "tenant-1" }));
    renderWithClubFormat(<XeroSyncNowButton target={{ scope: "booking", id: "booking" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync from Xero now" }));
    expect(await screen.findByText("CN-0042: retired, but its recount did not finish.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Finish recount" }));
    expect(await screen.findByRole("heading", { name: "Finish retiring this refund note?" })).toBeVisible();
  });
  it("lists a retired refund note after a booking sync and undoes it by its link, taking it off both lists (#5678)", async () => {
    const retiredNote = { ...missingNote, recountOwed: true, linkId: "retired-link", retiredAt: "2026-06-30T00:00:00.000Z" };
    h.fetch
      .mockResolvedValueOnce(json({ message: "Already in step.", missingRefundNotes: [{ ...missingNote, recountOwed: true }], retiredRefundNotes: [retiredNote] }))
      .mockResolvedValueOnce(json({ organisationName: "Test Alpine Club", tenantId: "tenant-1" }))
      .mockResolvedValueOnce(json({ message: "Credit note CN-0042 counts again." }));
    renderWithClubFormat(<XeroSyncNowButton target={{ scope: "booking", id: "booking" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync from Xero now" }));
    expect(await screen.findByText("CN-0042: retired here. Undo checks the connected Xero organisation.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo retirement" }));
    expect(await screen.findByRole("heading", { name: "Undo retiring credit note CN-0042?" })).toBeVisible();
    expect(screen.getByRole("dialog")).toHaveTextContent("This note counts again for the $25.00 it refunded, once.");
    fireEvent.click(await screen.findByRole("checkbox", { name: /Xero is connected to Test Alpine Club/ }));
    fireEvent.change(screen.getByLabelText("Why are you undoing it? (required)"), { target: { value: "Retired under the wrong organisation" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Undo retirement" }).at(-1)!);
    expect(await screen.findByText("Credit note CN-0042 counts again.")).toBeVisible();
    expect(h.fetch.mock.calls[2]?.[0]).toBe("/api/admin/xero/refund-notes/undo-retirement");
    expect(JSON.parse(h.fetch.mock.calls[2]?.[1].body)).toEqual({ linkId: "retired-link", tenantId: "tenant-1", reason: "Retired under the wrong organisation" });
    // Undone, so neither Undo nor Finish recount is still offered for it.
    expect(screen.queryByRole("list", { name: "Retired refund notes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finish recount" })).not.toBeInTheDocument();
  });
  it("disables Undo when finance edit access is lost after the list was read (#5678)", async () => {
    h.fetch.mockResolvedValueOnce(json({ message: "Already in step.", retiredRefundNotes: [{ ...missingNote, linkId: "retired-link", retiredAt: null }] }));
    const { rerender } = render(<XeroSyncNowButton target={{ scope: "booking", id: "booking" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync from Xero now" }));
    expect(await screen.findByRole("button", { name: "Undo retirement" })).toBeEnabled();
    h.edit = false;
    rerender(<XeroSyncNowButton target={{ scope: "booking", id: "booking" }} />);
    expect(screen.getByRole("button", { name: "Undo retirement" })).toBeDisabled();
  });
  it("lists no retired note outside a booking sync", async () => {
    h.fetch.mockResolvedValueOnce(json({ message: "Already in step.", retiredRefundNotes: [{ ...missingNote, linkId: "retired-link", retiredAt: null }] }));
    render(<XeroSyncNowButton target={{ scope: "member", id: "member" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Sync from Xero now" }));
    expect(await screen.findByText("Already in step.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Undo retirement" })).not.toBeInTheDocument();
  });
  it.each([false, true])("shows booking sync with finance edit=%s and no booking edit tools", (edit) => {
    h.edit = edit;
    // Only the finance control renders; operational tools and their reads stay gated.
    const props = {
      booking: { id: "booking" }, editorData: {}, modules: { xeroIntegration: true },
      viewer: { canSeeAdminTools: false }, access: { isDeleted: false }, adminTools: {}, payment: { savedCard: null },
    } as ComponentProps<typeof BookingAdminToolsSection>;
    render(<BookingAdminToolsSection {...props} />);
    expect(screen.queryByText("Booking edit tools")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync from Xero now" })).toHaveProperty("disabled", !edit);
  });
});
