// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ canEdit: true as boolean | undefined, write: vi.fn(), refresh: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: h.refresh }) }));
vi.mock("@/components/confirm-its-you", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/components/confirm-its-you")), fetchWithRecentAuth: h.write,
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => h.canEdit,
}));

import { BankRefundVoidsToAnswerPanel, type BankRefundVoidToAnswerRow } from "@/components/admin/bank-refund-voids-to-answer-panel";
import { ManualRefundTaskQueue } from "@/components/admin/manual-refund-task-queue";
import { waitForManualRefundQueueLoaded } from "@/lib/__tests__/support/manual-refund-task-queue-loaded";

/**
 * #5678 (`INV-PAY-186`): where a finance officer finds Undo retirement for a bank refund's note. The Stuck States
 * list names the note by its link and Money to settle by its open item, and the server works the note out from
 * either. A note Xero voided is never offered it, and a view-only officer sees the button disabled.
 *
 * MUTATION PROOF. Offer the button whatever `retiredNotFoundInXero` says and each "voided" test fails. Drop `canEdit`
 * from a button and its view-only test fails. Send the link id from Money to settle, or the task id from Stuck
 * States, and that list's request-body assertion fails.
 */
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ORGANISATION = { organisationName: "Example Club", tenantId: ["tenant", "test"].join("-") };

const panelRow = (retired: boolean): BankRefundVoidToAnswerRow => ({
  linkId: "link-1", bookingId: "booking-1", bookingReference: "B-1", creditNoteNumber: "CN-0456", amountCents: 12_000, remainingCents: 12_000,
  foundVoidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: retired, reason: "no-line", pickableLines: [], partlyCoveredLines: [],
});
const followUp = (retired: boolean) => ({
  id: "task-follow-up", bookingId: "booking-1", amountCents: 12_000, raisedAmountCents: 12_000, kind: "CANCELLED_BOOKING_HAND_BACK",
  reason: "Refund to re-confirm", createdAt: "2026-06-30T00:00:00Z", memberName: "Sam Lee",
  checkIn: "2026-08-10T00:00:00Z", checkOut: "2026-08-12T00:00:00Z",
  bankRefundVoidFollowUp: { voidedCreditNoteNumber: "CN-0456", voidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: retired },
});

/** The queue's own read, then the dialog's read of the connected organisation. */
function stubReads(task: ReturnType<typeof followUp> | null) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/refund-notes/retire-not-found")
    ? json(ORGANISATION)
    : json({ tasks: task ? [task] : [], viewerCanViewBookings: true }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function confirmAndUndo(whatCounts: string) {
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Undo retiring credit note CN-0456?");
  expect(dialog).toHaveTextContent(whatCounts);
  fireEvent.click(await screen.findByRole("checkbox", { name: /Xero is connected to Example Club/ }));
  fireEvent.change(screen.getByLabelText("Why are you undoing it? (required)"), { target: { value: "Retired under the wrong organisation" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Undo retirement" }));
}
const sentBody = () => JSON.parse(h.write.mock.calls[0]?.[1].body);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  h.canEdit = true;
});

describe("Undo retirement on the Stuck States list of bank refund notes (#5678)", () => {
  const UNDO = "Undo the retirement of the refund note on booking B-1";

  it("undoes a retired note by its link, then says what happened and reloads the list", async () => {
    stubReads(null);
    h.write.mockResolvedValue(json({ message: "Credit note CN-0456 counts again for the $120.00 refund." }));
    render(<BankRefundVoidsToAnswerPanel rows={[panelRow(true)]} writesEnabled />);
    fireEvent.click(screen.getByRole("button", { name: UNDO }));
    await confirmAndUndo("This note counts again for the $120.00 it refunded, once.");
    await waitFor(() => expect(screen.getByText("Credit note CN-0456 counts again for the $120.00 refund.")).toHaveAttribute("role", "status"));
    expect(h.write).toHaveBeenCalledWith("/api/admin/xero/refund-notes/undo-retirement", expect.objectContaining({ method: "POST" }));
    expect(sentBody()).toEqual({ linkId: "link-1", tenantId: ORGANISATION.tenantId, reason: "Retired under the wrong organisation" });
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("is offered even while the list's answers are switched off, since an undo is not an answer", () => {
    render(<BankRefundVoidsToAnswerPanel rows={[panelRow(true)]} writesEnabled={false} />);
    expect(screen.getByRole("button", { name: UNDO })).toBeEnabled();
  });

  it("is never offered for a note Xero voided", () => {
    render(<BankRefundVoidsToAnswerPanel rows={[panelRow(false)]} writesEnabled />);
    expect(screen.queryByRole("button", { name: /Undo/ })).not.toBeInTheDocument();
  });

  it.each([false, undefined])("is disabled for an officer whose finance edit access is %s", (canEdit) => {
    h.canEdit = canEdit;
    render(<BankRefundVoidsToAnswerPanel rows={[panelRow(true)]} writesEnabled />);
    expect(screen.getByRole("button", { name: UNDO })).toBeDisabled();
  });
});

describe("Undo retirement on a Money to settle refund to re-confirm (#5678)", () => {
  it("undoes a retired note by its open item, then says what happened and reads the list again", async () => {
    const fetch = stubReads(followUp(true));
    h.write.mockResolvedValue(json({ message: "Credit note CN-0456 counts again. Its open item is closed." }));
    render(<ManualRefundTaskQueue />);
    await waitForManualRefundQueueLoaded();
    const listReads = fetch.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Undo retirement" }));
    await confirmAndUndo("The $120.00 refund counts again with this note, once.");
    await waitFor(() => expect(screen.getByText("Credit note CN-0456 counts again. Its open item is closed.")).toHaveAttribute("role", "status"));
    expect(sentBody()).toEqual({ taskId: "task-follow-up", tenantId: ORGANISATION.tenantId, reason: "Retired under the wrong organisation" });
    // The organisation read, then the list again: the closed item leaves it.
    await waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(listReads + 1));
  });

  it("is never offered on a follow-up whose note Xero voided", async () => {
    stubReads(followUp(false));
    render(<ManualRefundTaskQueue />);
    await waitForManualRefundQueueLoaded();
    expect(screen.queryByRole("button", { name: "Undo retirement" })).not.toBeInTheDocument();
  });

  it("is disabled for a view-only officer", async () => {
    h.canEdit = false;
    stubReads(followUp(true));
    render(<ManualRefundTaskQueue />);
    await waitForManualRefundQueueLoaded();
    expect(screen.getByRole("button", { name: "Undo retirement" })).toBeDisabled();
  });
});
