// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { BankRefundVoidsToAnswerPanel, type BankRefundVoidToAnswerRow } from "@/components/admin/bank-refund-voids-to-answer-panel";
import { BANK_REFUND_VOID_WRITES } from "@/components/admin/bank-refund-void-refusals";
import { contendedRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { recentAuthRefusalBody } from "@/lib/recent-auth";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * #5347 step 13: the Stuck States panel for voided bank refund notes records an
 * officer's pick or answer through `pick` and `answered`. Both routes write in one
 * transaction (a claimed refund task and ledger reversal for a pick, a marker and
 * audit row for an answer), and only revalidate pages after the commit, so a server
 * fault may follow a saved pick or answer. A worded 403 keeps its sentence, a bare
 * 403 shows the shared save reason, a 4xx shows the route's sentence (every 409 also
 * reloads the list), the busy 503 keeps "nothing was saved, try again", and every
 * other server fault, a dropped connection and a 2xx that cannot be read included,
 * says the result could not be confirmed and to check before pressing again.
 *
 * MUTATION PROOF. Put `typeof data.error === "string" ? data.error : "Could not
 * record that."` back in the panel and the bare 403, the 5xx and the busy 503 cases
 * fail. Read an unreadable 2xx as saved in `sendWrite` and its case fails.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const base = {
  mayAct: true,
  amountCents: 20_000,
  remainingCents: 20_000,
  foundVoidedAt: "2026-06-30T00:00:00.000Z",
  retiredNotFoundInXero: false,
  partlyCoveredLines: [],
};
const pickRow: BankRefundVoidToAnswerRow = {
  ...base,
  linkId: "link-pick",
  bookingId: "booking-1",
  bookingReference: "B-1",
  creditNoteNumber: "CN-1",
  reason: "no-line",
  pickableLines: [{ lineId: "line-1", amountCents: 20_000, matchesNote: true, recordedAt: null }],
};
const answerRow: BankRefundVoidToAnswerRow = {
  ...base,
  linkId: "link-answer",
  bookingId: "booking-2",
  bookingReference: "B-2",
  creditNoteNumber: "CN-2",
  reason: "card-refund",
  pickableLines: [],
};

const TYPED_NOTE = "Checked in Xero, nothing to take back.";

/** Opens the dialog for the row and presses its action, which posts to `pick` or `answered`. */
async function submit(mode: "pick" | "answer") {
  const row = mode === "pick" ? pickRow : answerRow;
  const panel: ReactElement = <BankRefundVoidsToAnswerPanel rows={[row]} />;
  render(panel);
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`${mode === "pick" ? "Pick the refund for" : "Answer"} the voided refund note on booking ${row.bookingReference}`) }));
  const dialog = within(await screen.findByRole("dialog"));
  if (mode === "pick") fireEvent.click(dialog.getByRole("radio"));
  else fireEvent.change(dialog.getByLabelText(/What did you find/), { target: { value: TYPED_NOTE } });
  fireEvent.click(dialog.getByRole("button", { name: mode === "pick" ? "Take this refund back" : "Record the answer" }));
  return dialog;
}

const alertSays = async (dialog: ReturnType<typeof within>, expected: string) => {
  const alert = await dialog.findByRole("alert");
  await waitFor(() => expect(alert).toHaveTextContent(expected));
  expect(alert.textContent).not.toMatch(/Forbidden|Failed to fetch/);
};

function stub(answer: () => Response) {
  const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => answer());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const reply = (status: number, body: unknown) => Response.json(body, { status });

describe.each([
  ["pick", "link-pick/pick"],
  ["answer", "link-answer/answered"],
] as const)("the %s write", (mode, path) => {
  const { failed, outcome, check } = BANK_REFUND_VOID_WRITES[mode];
  const serverUnconfirmed = unconfirmedServerWriteMessage(outcome, check);
  const unread = unverifiedWriteMessage(outcome, check);

  it.each(contendedRefusalCases(serverUnconfirmed))("%s", async (_name, answer, expected) => {
    const fetchMock = stub(answer);
    const dialog = await submit(mode);
    await alertSays(dialog, expected);
    expect(String(fetchMock.mock.calls[0][0])).toContain(path);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    // The dialog stays open so the officer can read the sentence and try again.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("says the route's own 500 could not be confirmed, because it can follow the commit", async () => {
    stub(() => reply(500, { error: mode === "pick" ? "Could not take the refund back." : "Could not record the answer." }));
    const dialog = await submit(mode);
    await alertSays(dialog, serverUnconfirmed);
    expect(dialog.getByRole("alert").textContent).not.toMatch(/Could not (take|record)/);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("shows a 4xx with no sentence as the screen's own failure", async () => {
    stub(() => reply(400, {}));
    const dialog = await submit(mode);
    await alertSays(dialog, failed);
  });

  it.each([
    ["a worded 409 from the route", 409, "That refund note no longer takes an answer here. The list has been refreshed."],
    ["its lock-busy 409", 409, "This payment is being updated right now. Try again in a minute."],
    ["a 404 for a note that has gone", 404, "Voided refund note not found."],
  ])("%s shows its sentence, and a 409 reloads the list", async (_name, status, sentence) => {
    stub(() => reply(status, { error: sentence }));
    const dialog = await submit(mode);
    await alertSays(dialog, sentence);
    expect(mocks.refresh).toHaveBeenCalledTimes(status === 409 ? 1 : 0);
  });

  it("says a dropped connection could not be confirmed, never failed or 'Failed to fetch'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const dialog = await submit(mode);
    await alertSays(dialog, unread);
    expect(dialog.getByRole("alert").textContent).not.toContain(failed);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("says a 2xx that cannot be read is unconfirmed, never saved, and keeps the dialog as it was", async () => {
    stub(() => new Response("<html>Sign in</html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    const dialog = await submit(mode);
    await alertSays(dialog, unread);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
    if (mode === "pick") expect(dialog.getByRole("radio")).toBeChecked();
    else expect(dialog.getByLabelText(/What did you find/)).toHaveValue(TYPED_NOTE);
  });

  it("keeps the server's own 403 sentence when the officer cancels the confirm prompt", async () => {
    // No confirm dialog is mounted here, which `fetchWithRecentAuth` answers as a cancel.
    const fetchMock = stub(() => reply(403, recentAuthRefusalBody()));
    const dialog = await submit(mode);
    await alertSays(dialog, "Confirm it's you before continuing.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("closes the dialog and reloads the list once the route says it was saved", async () => {
    stub(() => reply(200, { success: true }));
    await submit(mode);
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledTimes(1));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText(/was dealt with/)).toBeInTheDocument();
  });
});

describe("the sentences an officer reads", () => {
  it("sends a pick to the reloaded list first, and to Money to settle to finish the job", () => {
    expect(BANK_REFUND_VOID_WRITES.pick.check).toBe(
      "Reload this page before picking again. If the note has left the list, or that refund is no longer offered for it, look on Money to settle for a refund to re-confirm on this booking. If it is not there, this pick may not have been recorded, and the note comes back here if it still needs one.",
    );
  });

  it("says to copy a typed answer before reloading, and that another officer may have answered", () => {
    expect(BANK_REFUND_VOID_WRITES.answer.check).toBe(
      "Copy what you typed first, because reloading clears it. Then reload this page before recording it again: if the note has left the list, it no longer needs an answer here.",
    );
  });
});

it.each([
  ["linked-twice", /both as the payment's own and as a refund request's/],
  ["resolved-by-hand", /answer "Yes, I already recorded it in Xero myself" with that note's number, and do not ask for a fresh one/],
])("MUTATION (#4391): a %s note says what to check before its refund is picked", (reason, expected) => {
  render(<BankRefundVoidsToAnswerPanel rows={[{ ...pickRow, reason }]} />);
  expect(screen.getByText(expected)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Pick the refund for/ })).toBeInTheDocument();
});

it("MUTATION (#4391): a retired note whose refund is already asked about offers its Undo and no second answer", () => {
  render(<BankRefundVoidsToAnswerPanel rows={[{ ...answerRow, reason: "asked", retiredNotFoundInXero: true }]} />);
  expect(screen.getByText(/already on Money to settle, so answer the question there/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Undo the retirement/ })).toBeEnabled();
  expect(screen.queryByRole("button", { name: /^(Answer|Pick)/ })).not.toBeInTheDocument();
});
