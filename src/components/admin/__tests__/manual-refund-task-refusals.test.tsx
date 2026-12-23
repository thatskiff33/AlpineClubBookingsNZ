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
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { ManualRefundTaskDismissReasons } from "@/components/admin/manual-refund-task-dismiss-reasons";
import { ManualRefundTaskDisputeReduction } from "@/components/admin/manual-refund-task-dispute-reduction";
import { ManualRefundTaskImportedCredit } from "@/components/admin/manual-refund-task-imported-credit";
import { ManualRefundTaskQueue } from "@/components/admin/manual-refund-task-queue";
import { ManualRefundTaskReopenCard, type DismissedManualRefundTask } from "@/components/admin/manual-refund-task-reopen-card";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { DISPUTED_HAND_BACK_REDUCTION_FAILED } from "@/lib/manual-refund-task-copy";
import { waitForManualRefundQueueLoaded } from "@/lib/__tests__/support/manual-refund-task-queue-loaded";

/**
 * #5347 step 11c: the refund task screens read a refused write the shared way
 * (`saveRefusalSentence`). A worded 403 keeps its sentence, a bare 403 shows the
 * shared reason, a 4xx shows the route's sentence and a 5xx or an unreadable
 * page shows the screen's own message, never the bare word "Forbidden".
 *
 * MUTATION PROOF. Put `data?.error ?? fallback` back in any one screen and its
 * bare-403 case (the word "Forbidden"), its 5xx case (the server's text) and
 * its unreadable-403 case (the screen's own message) fail.
 */

const WORDED_403 = "Finance edit access is needed to settle a refund.";
const SERVER_4XX = "That refund task changed since you opened it.";
const SERVER_5XX = "PrismaClientKnownRequestError: connection pool timeout";

function reply(status: number, body: unknown) {
  return typeof body === "string"
    ? new Response(body, { status, headers: { "Content-Type": "text/html" } })
    : Response.json(body, { status });
}

function refusalCases(fallback: string): Array<[string, () => Response, string]> {
  return [
    ["a worded 403 keeps its own sentence", () => reply(403, { error: WORDED_403 }), WORDED_403],
    ["a bare 403 shows the shared reason, not 'Forbidden'", () => reply(403, { error: "Forbidden" }), ADMIN_FORBIDDEN_SAVE_REASON],
    ["a 403 page that is not JSON shows the shared reason", () => reply(403, "<html>Forbidden</html>"), ADMIN_FORBIDDEN_SAVE_REASON],
    ["a 4xx shows the route's sentence", () => reply(409, { error: SERVER_4XX }), SERVER_4XX],
    ["a 5xx shows the screen's own message, not the server's text", () => reply(500, { error: SERVER_5XX }), fallback],
    ["an unreadable 502 shows the screen's own message", () => reply(502, "<html>Bad gateway</html>"), fallback],
  ];
}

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
  it.each(refusalCases(FALLBACK))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<ManualRefundTaskDismissReasons task={{ ...MEMBER, dismissReasons: ["club-keeps"] }} canEdit onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    fireEvent.click(await screen.findByLabelText(new RegExp(HAND_BACK_DISMISS_REASON_COPY["club-keeps"].label)));
    fireEvent.change(screen.getByLabelText("Note (required)"), { target: { value: "Agreed with the member" } });
    fireEvent.click(screen.getByRole("button", { name: "The club keeps it" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("the lost-dispute reduction (manual-refund-task-dispute-reduction)", () => {
  it.each(refusalCases(DISPUTED_HAND_BACK_REDUCTION_FAILED))("%s", async (_name, answer, expected) => {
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
  it.each(refusalCases("Could not give this refund as account credit."))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<ManualRefundTaskImportedCredit task={{ ...MEMBER, importedRefundCredit: true }} canEdit onCredited={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Give as account credit" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Give as account credit" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("putting a dismissal back on the queue (manual-refund-task-reopen-card)", () => {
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

  it.each(refusalCases("Could not put this item back on the queue."))("%s", async (_name, answer, expected) => {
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
  it.each(refusalCases("Could not close this refund task."))("%s", async (_name, answer, expected) => {
    stubWrite(answer, { tasks: [TASK], viewerCanViewBookings: true });
    render(<ManualRefundTaskQueue />);
    await waitForManualRefundQueueLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Mark paid back" }));
    fireEvent.click(await screen.findByRole("button", { name: "Record as paid back" }));
    await shown(expected);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
