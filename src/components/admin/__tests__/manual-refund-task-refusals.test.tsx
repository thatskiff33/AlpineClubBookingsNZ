// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { toast } from "sonner";
import { ManualRefundTaskDismissReasons } from "@/components/admin/manual-refund-task-dismiss-reasons";
import { ManualRefundTaskDisputeReduction } from "@/components/admin/manual-refund-task-dispute-reduction";
import { ManualRefundTaskImportedCredit } from "@/components/admin/manual-refund-task-imported-credit";
import { ManualRefundTaskQueue } from "@/components/admin/manual-refund-task-queue";
import { ManualRefundTaskReopenCard, type DismissedManualRefundTask } from "@/components/admin/manual-refund-task-reopen-card";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { ACCOUNT_CREDIT_FAILED, DISPUTED_HAND_BACK_REDUCTION_FAILED } from "@/lib/manual-refund-task-copy";
import { waitForManualRefundQueueLoaded } from "@/lib/__tests__/support/manual-refund-task-queue-loaded";
import { contendedRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";

/**
 * #5347 step 11c: the refund task screens read a refused write the shared way
 * (`saveRefusalSentence`). A worded 403 keeps its sentence, a bare 403 shows the
 * shared reason, a 4xx shows the route's sentence and a 5xx or an unreadable
 * page shows the screen's own message, never the bare word "Forbidden". A busy
 * 503 keeps "nothing was saved, try again" (`contendedWriteRefusalSentence`).
 *
 * MUTATION PROOF. Put `data?.error ?? fallback` back in any one screen and its
 * bare-403 case (the word "Forbidden"), its 5xx case (the server's text) and
 * its unreadable-403 case (the screen's own message) fail.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function stubWrite(answer: () => Response, load?: unknown) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "POST" || !load ? answer() : Response.json(load));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const shown = (message: string) => waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));

const MEMBER = { id: "task-1", amountCents: 10_000, memberName: "Ada Lovelace" };

describe("the dismiss dialog (manual-refund-task-dismiss-reasons)", () => {
  const FALLBACK = "Could not record this refund.";
  it.each(contendedRefusalCases(FALLBACK))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<ManualRefundTaskDismissReasons task={{ ...MEMBER, dismissReasons: ["club-keeps"] }} canEdit onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    fireEvent.click(await screen.findByLabelText(new RegExp(HAND_BACK_DISMISS_REASON_COPY["club-keeps"].label)));
    fireEvent.change(screen.getByLabelText("Note (required)"), { target: { value: "Agreed with the member" } });
    fireEvent.click(screen.getByRole("button", { name: "The club keeps it" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });

  // #5740: an approved appeal's declined refund is cancelled, so its choice and button never say the club keeps it.
  // MUTATION: wording either by its reason alone fails the appeal row.
  it.each([
    [{ refundRequestHandBack: true }, "The member declined it", "Record as declined", "It is not recorded as booking income."],
    // ALP-1230: one the app held, which the club owed.
    [{ refundRequestHandBack: true, heldRefundHandBack: true }, "The member declined it, so the club keeps it", "The club keeps it", "the club keeps the money as booking income."],
    [{ refundRequestHandBack: false }, "The member declined it, so the club keeps it", "The club keeps it", "the club keeps the money as booking income."],
  ] as const)("words the declined choice for an appeal's refund (%s) and any other", async (kind, label, confirm, says) => {
    const fetchMock = stubWrite(() => Response.json({ message: "ok" }));
    render(<ManualRefundTaskDismissReasons task={{ ...MEMBER, dismissReasons: ["club-keeps", "not-now"], ...kind }} canEdit onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.getByText((text) => text.includes(says))).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(new RegExp(label)));
    fireEvent.change(screen.getByLabelText("Note (required)"), { target: { value: "They want the club to have it" } });
    fireEvent.click(screen.getByRole("button", { name: confirm }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toMatchObject({ dismissReason: "club-keeps" });
  });
});

describe("the lost-dispute reduction (manual-refund-task-dispute-reduction)", () => {
  it.each(contendedRefusalCases(DISPUTED_HAND_BACK_REDUCTION_FAILED))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(
      <ManualRefundTaskDisputeReduction
        task={{ ...MEMBER, disputeReduction: { reducedByCents: 3_000, stillOwedCents: 7_000 } }}
        canEdit
        onReduced={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reduce by lost dispute" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reduce the refund" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("giving a refund as account credit (manual-refund-task-imported-credit)", () => {
  it.each(contendedRefusalCases(ACCOUNT_CREDIT_FAILED))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<ManualRefundTaskImportedCredit task={{ ...MEMBER, importedRefundCredit: true }} canEdit onCredited={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Give as account credit" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Give as account credit" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

const DISMISSED = {
  id: "task-dismissed",
  bookingId: "booking-1",
  amountCents: 4_500,
  kind: "CANCELLED_BOOKING_HAND_BACK",
  reason: "Cancelled after a cash payment.",
  note: "Nothing owed either way.",
  dismissedAt: "2026-06-25T02:00:00.000Z",
  bookingDeleted: false,
  memberName: "Ada Lovelace",
  checkIn: "2026-08-10T00:00:00Z",
  checkOut: "2026-08-12T00:00:00Z",
} as unknown as DismissedManualRefundTask;

describe("putting a dismissal back on the queue (manual-refund-task-reopen-card)", () => {

  it.each(contendedRefusalCases("Could not put this item back on the queue."))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<ManualRefundTaskReopenCard dismissed={[DISMISSED]} onReopened={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Put back on the queue" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Note (required)"), { target: { value: "Closed by mistake" } });
    fireEvent.click(dialog.getByRole("button", { name: "Put back on the queue" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("what the recently dismissed list says of a declined refund (#5740)", () => {
  // MUTATION: naming it by its outcome alone would say the club kept an appeal's goodwill.
  it.each([
    [true, "Member declined: the approved refund was cancelled"],
    [false, "Member declined: the club kept it"],
  ])("an appeal's (%s) reads %s", (refundRequestHandBack, label) => {
    render(<ManualRefundTaskReopenCard dismissed={[{ ...DISMISSED, dismissalOutcome: "CLUB_KEEPS", refundRequestHandBack }]} onReopened={vi.fn()} />);
    expect(screen.getByText((text) => text.includes(`${label}. `))).toBeInTheDocument();
  });
});

describe("closing a refund task (manual-refund-task-queue)", () => {
  const TASK = {
    id: "task-1",
    bookingId: "booking-1",
    amountCents: 12_000,
    reason: "Cancelled after a cash payment",
    createdAt: "2026-08-01T00:00:00Z",
    memberName: "Ada Lovelace",
    checkIn: "2026-08-10T00:00:00Z",
    checkOut: "2026-08-12T00:00:00Z",
  };
  it.each(contendedRefusalCases("Could not close this refund task."))("%s", async (_name, answer, expected) => {
    stubWrite(answer, { tasks: [TASK], viewerCanViewBookings: true });
    render(<ManualRefundTaskQueue />);
    await waitForManualRefundQueueLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Mark paid back" }));
    fireEvent.click(await screen.findByRole("button", { name: "Record as paid back" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
