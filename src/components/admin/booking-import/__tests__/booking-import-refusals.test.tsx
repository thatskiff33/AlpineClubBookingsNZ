// @vitest-environment jsdom

/**
 * #5347 step 12c: the paid-booking import dialog and its batch page read a refused
 * request the one shared way.
 *
 * A preview and a batch load write nothing: a bare 403 says the admin role cannot
 * preview or view, and names the two permissions. Confirm and Reverse do write, in
 * slices: a bare 403 shows the shared save reason, and a 4xx shows the route's
 * sentence. A server fault, a dropped connection or a slice whose reply cannot be
 * read says to run it again to carry on, which is true because the batch key makes
 * a repeat skip what is done; it never says the import or the reversal failed. The
 * route's own 500 sentences are the screens' "stopped" sentences, pinned against
 * the route source below.
 *
 * MUTATION PROOF. Put `saveRefusalFromBody(..., IMPORT_STOPPED)` back to
 * `reply.error || ...`, or the `loadRefusalFromResponse` call in the batch load to
 * `apiErrorMessageFromResponse`, and the cases fail.
 */
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ toastSuccess: vi.fn(), toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));
vi.mock("@/components/admin/booking-import/booking-import-plan-view", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  BookingImportPlanView: () => <div data-testid="plan-view" />,
}));
vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({ lodges: [{ id: "lodge-1", name: "Lodge" }], loading: false, failed: false, forbidden: false, reload: vi.fn() }),
  LodgeSelect: ({ value, onChange }: { value: string | null; onChange: (id: string | null) => void }) => {
    useEffect(() => {
      if (value === null) onChange("lodge-1");
    }, [onChange, value]);
    return <div />;
  },
}));

import { BookingImportBatchDetail } from "@/components/admin/booking-import/booking-import-batch-detail";
import { BookingImportDialog } from "@/components/admin/booking-import/booking-import-dialog";
import {
  IMPORT_BATCH_LOAD_FAILED,
  IMPORT_BATCH_VIEW_FORBIDDEN,
  IMPORT_DROPPED,
  IMPORT_PREVIEW_FAILED,
  IMPORT_PREVIEW_FORBIDDEN,
  IMPORT_STOPPED,
  IMPORT_UNREADABLE,
  REVERSE_DROPPED,
  REVERSE_STOPPED,
  REVERSE_UNREADABLE,
} from "@/components/admin/booking-desk-refusals";
import { BOOKING_IMPORT_COLUMNS } from "@/lib/booking-import/columns";
import { loadRefusalCases, refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reply = (status: number, body: unknown) => Response.json(body, { status });
// The route's own 409 for a changed preview, pinned against its source below.
const STALE_409 =
  "The preview has changed since you checked it. Any bookings already imported stay imported and are not imported twice; check the new preview before you confirm again.";
const html = (status: number) => new Response("<html>Gateway</html>", { status, headers: { "Content-Type": "text/html" } });
const says = (text: string | RegExp) => waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text));

// --- The dialog --------------------------------------------------------------
const TOTALS = { bookings: 2, guests: 2, guestNights: 4, amountCents: 20_000 };
const PLAN = { digest: "d1", importTotals: TOTALS, rows: [] };
const PREVIEW = { plan: PLAN, existingBatch: null };
const CSV = `${BOOKING_IMPORT_COLUMNS.map((column) => column.label).join(",")}\n${BOOKING_IMPORT_COLUMNS.map(() => "x").join(",")}\n`;

type Answers = { preview?: () => Response; confirm?: () => Response | Promise<Response> };

function serveImport({ preview, confirm }: Answers) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/import/preview")) return (preview ?? (() => reply(200, PREVIEW)))();
      return (confirm ?? (() => reply(200, { batchId: "batch-1", imported: 2, refused: 0, remaining: 0 })))();
    }),
  );
}

async function reachPreview() {
  render(<BookingImportDialog open onOpenChange={vi.fn()} onImported={vi.fn()} />);
  await uploadAndPreview();
}
const filePicker = () => screen.getByLabelText<HTMLInputElement>("CSV file");
function chooseFile(...texts: string[]) {
  // jsdom's File has no text(); the dialog only needs a name and its text.
  const files = texts.map((text) => ({ name: "bookings.csv", text: async () => text }));
  Object.defineProperty(filePicker(), "files", { value: files, configurable: true });
  fireEvent.change(filePicker());
}
async function uploadAndPreview() {
  chooseFile(CSV);
  fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
}
const confirmButton = () => screen.findByRole("button", { name: /^Import 2 bookings/ });
async function reachConfirm() {
  await reachPreview();
  fireEvent.click(await confirmButton());
}

// ALP-1086. MUTATION PROOF. Remove `input.value = ""` and every case goes red; clear
// the loaded file on a cancelled file window and the last one does.
describe("import dialog: choosing the file again", () => {
  // jsdom cannot hold a chosen file's name, so watch the picker being emptied:
  // Safari stays silent when the file it still holds is chosen again.
  const renderWatched = () => {
    render(<BookingImportDialog open onOpenChange={vi.fn()} onImported={vi.fn()} />);
    return vi.spyOn(filePicker(), "value", "set");
  };
  const previewButton = () => screen.getByRole("button", { name: "Preview" });

  it.each([
    ["too large", "x".repeat(1_000_001), "That file is too large for one import"],
    ["impossible to parse", 'Lodge,Name\n"open', /quote/i],
  ])("names a file that is %s, and takes the corrected one", async (_name, text, refusal) => {
    const emptied = renderWatched();
    chooseFile(text);
    await says(refusal);
    expect(emptied).toHaveBeenCalledWith("");
    expect(screen.getByText("bookings.csv")).toBeInTheDocument();
    expect(previewButton()).toBeDisabled();
    chooseFile(CSV);
    await waitFor(() => expect(previewButton()).toBeEnabled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("bookings.csv")).toBeInTheDocument();
  });

  it("previews the corrected file, and a cancelled file window keeps the one loaded", async () => {
    serveImport({});
    const emptied = renderWatched();
    chooseFile(CSV);
    // Named before the read finishes, so a file that cannot be read is named too.
    expect(screen.getByText("bookings.csv")).toBeInTheDocument();
    await waitFor(() => expect(previewButton()).toBeEnabled());
    expect(emptied).toHaveBeenCalledWith("");
    const corrected = CSV.replaceAll("x", "y");
    chooseFile(corrected);
    await waitFor(() => expect(previewButton()).toBeEnabled());
    chooseFile();
    expect(screen.getByText("bookings.csv")).toBeInTheDocument();
    expect(previewButton()).toBeEnabled();
    fireEvent.click(previewButton());
    await confirmButton();
    const [, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(JSON.parse(String(init?.body)).csvText).toBe(corrected);
  });
});

describe("import dialog: the preview", () => {
  it.each(loadRefusalCases(IMPORT_PREVIEW_FAILED, IMPORT_PREVIEW_FORBIDDEN))("%s", async (_name, answer, expected) => {
    serveImport({ preview: answer });
    await reachPreview();
    await says(expected);
  });

  it("says a dropped connection or a reply with no plan could not be previewed, never 'Failed to fetch'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    await reachPreview();
    await says(IMPORT_PREVIEW_FAILED);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Failed to fetch");
    cleanup();
    serveImport({ preview: () => reply(200, { existingBatch: null }) });
    await reachPreview();
    await says(IMPORT_PREVIEW_FAILED);
  });
});

describe("import dialog: the confirm", () => {
  it.each(refusalCases(IMPORT_STOPPED))("%s", async (_name, answer, expected) => {
    serveImport({ confirm: answer });
    await reachConfirm();
    await says(expected);
  });

  it("keeps a 409's sentence and takes its fresh plan", async () => {
    serveImport({ confirm: () => reply(409, { error: "The file changed since you previewed it.", plan: { ...PLAN, digest: "d2", importTotals: { ...TOTALS, bookings: 1 } } }) });
    await reachConfirm();
    await says("The file changed since you previewed it.");
    expect(await screen.findByRole("button", { name: /^Import 1 booking / })).toBeInTheDocument();
  });

  it("shows the route's 409 after an earlier slice imported bookings, which says they stay imported", async () => {
    let calls = 0;
    serveImport({
      confirm: () =>
        ++calls === 1
          ? reply(200, { batchId: "batch-1", imported: 1, refused: 0, remaining: 1 })
          : reply(409, { error: STALE_409, plan: { ...PLAN, digest: "d2" } }),
    });
    await reachConfirm();
    await says(STALE_409);
    expect(calls).toBe(2);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Nothing was written");
  });

  it("shows no figures until the first slice answers, so a resumed import never says 'Imported 0'", async () => {
    let release: (answer: Response) => void = () => {};
    serveImport({ confirm: () => new Promise<Response>((resolve) => (release = resolve)) });
    await reachConfirm();
    expect(await screen.findByRole("status")).toHaveTextContent(/^Importing\.\.\.$/);
    release(reply(500, { error: "PrismaClientKnownRequestError" }));
    await says(IMPORT_STOPPED);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows the batch's figures to date as each slice reports them, not a running sum", async () => {
    // The route returns the whole batch's imported and refused counts every time.
    const slices = [
      { batchId: "batch-1", imported: 2, refused: 0, remaining: 2 },
      { batchId: "batch-1", imported: 3, refused: 1, remaining: 1 },
    ];
    let release: (answer: Response) => void = () => {};
    let calls = 0;
    serveImport({
      confirm: () => {
        const slice = slices[calls++];
        return slice ? reply(200, slice) : new Promise<Response>((resolve) => (release = resolve));
      },
    });
    const onImported = vi.fn();
    render(<BookingImportDialog open onOpenChange={vi.fn()} onImported={onImported} />);
    await uploadAndPreview();
    fireEvent.click(await confirmButton());
    // The third slice is in flight: the progress shows the second slice's figures as sent.
    await waitFor(() => expect(calls).toBe(3));
    expect(screen.getByRole("status")).toHaveTextContent("Imported 3, refused 1; 1 still to do.");
    release(reply(200, { batchId: "batch-1", imported: 4, refused: 1, remaining: 0 }));
    await waitFor(() => expect(onImported).toHaveBeenCalledWith("batch-1"));
  });

  it("says a 409 with no sentence could not continue, never that it failed", async () => {
    serveImport({ confirm: () => reply(409, {}) });
    await reachConfirm();
    await says("The import could not continue");
  });

  it("says a dropped connection means to confirm again, never 'Failed to fetch'", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/import/preview")) return reply(200, PREVIEW);
      throw new TypeError("Failed to fetch");
    }));
    await reachConfirm();
    await says(IMPORT_DROPPED);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/Failed to fetch|failed/);
  });

  it("says a slice whose reply cannot be read may have been imported, and to confirm again", async () => {
    serveImport({ confirm: () => html(200) });
    await reachConfirm();
    await says(IMPORT_UNREADABLE);
    expect(screen.getByRole("alert")).not.toHaveTextContent(IMPORT_DROPPED);
  });

  it("says a later slice's server fault stopped it, and to confirm again", async () => {
    let calls = 0;
    serveImport({
      confirm: () => (++calls === 1 ? reply(200, { batchId: "batch-1", imported: 1, refused: 0, remaining: 1 }) : reply(500, { error: "PrismaClientKnownRequestError" })),
    });
    await reachConfirm();
    await says(IMPORT_STOPPED);
    expect(calls).toBe(2);
  });
});

// --- The batch page ----------------------------------------------------------
const BATCH_TOTALS = { bookings: 0, guests: 0, guestNights: 0, amountCents: 0 };
const DETAIL = {
  batch: {
    id: "batch-1", lodgeId: "lodge-1", lodgeName: "Lodge", status: "COMPLETED",
    confirmedAt: "2026-06-30T22:00:00.000Z", confirmedByName: "Oli", completedAt: "2026-06-30T22:01:00.000Z",
    reversedAt: null, reversedByName: null,
    file: TOTALS, imported: TOTALS, refused: BATCH_TOTALS, reversed: BATCH_TOTALS, pending: 0,
  },
  reversal: {
    batchId: "batch-1", lodgeId: "lodge-1", status: "COMPLETED",
    rows: [{ bookingRef: "B1", firstLineNumber: 2, bookingId: "b1", state: "UNTOUCHED", reasons: [], refusals: [], cancelPending: false, amountCents: 10_000, guestCount: 1, guestNightCount: 2 }],
    totals: { UNTOUCHED: TOTALS, TOUCHED: BATCH_TOTALS, REVERSED: BATCH_TOTALS, NOT_IMPORTED: BATCH_TOTALS },
  },
};

function serveBatch({ load, reverse }: { load?: () => Response; reverse?: () => Response }) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (String(input).endsWith("/reverse") ? (reverse ?? (() => reply(200, {})))() : (load ?? (() => reply(200, DETAIL)))())));
}
async function reachReverse() {
  render(<BookingImportBatchDetail batchId="batch-1" canReverse />);
  fireEvent.click(await screen.findByRole("button", { name: "Reverse batch" }));
  await screen.findByRole("dialog");
  fireEvent.click(screen.getAllByRole("button", { name: "Reverse batch" }).at(-1)!);
}

describe("import batch page: the load", () => {
  it.each(loadRefusalCases(IMPORT_BATCH_LOAD_FAILED, IMPORT_BATCH_VIEW_FORBIDDEN))("%s", async (_name, answer, expected) => {
    serveBatch({ load: answer });
    render(<BookingImportBatchDetail batchId="batch-1" canReverse />);
    await says(expected);
  });
});

describe("import batch page: the reversal", () => {
  it.each(refusalCases(REVERSE_STOPPED))("%s", async (_name, answer, expected) => {
    serveBatch({ reverse: answer });
    await reachReverse();
    await waitFor(() => expect(screen.getAllByRole("alert").map((alert) => alert.textContent).join(" ")).toContain(expected));
  });

  it("says a dropped connection means to reverse again, never 'Failed to fetch'", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/reverse")) throw new TypeError("Failed to fetch");
      return reply(200, DETAIL);
    }));
    await reachReverse();
    await waitFor(() => expect(screen.getAllByRole("alert").map((alert) => alert.textContent).join(" ")).toContain(REVERSE_DROPPED));
    expect(document.body).not.toHaveTextContent("Failed to fetch");
  });

  it("keeps the page and the dialog when the reload after a failed slice fails too, with the network down", async () => {
    let loads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/reverse")) throw new TypeError("Failed to fetch");
      // The first load shows the batch; the reload after the failed slice has no network.
      if (++loads === 1) return reply(200, DETAIL);
      throw new TypeError("Failed to fetch");
    }));
    await reachReverse();
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog).toHaveTextContent(REVERSE_DROPPED));
    await waitFor(() => expect(loads).toBe(2));
    // The load error sits beside the page; the dialog still offers to reverse again.
    expect(await screen.findByText(/The import batch could not be loaded.*The figures below are from before this/)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveTextContent(REVERSE_DROPPED);
    expect(screen.getAllByRole("button", { name: "Reverse batch" }).at(-1)).toBeEnabled();
    expect(screen.getByText("Lodge")).toBeInTheDocument();
  });

  it.each([
    ["an unreadable success", () => html(200)],
    ["a success with no rows", () => reply(200, { outcome: "reversed" })],
  ])("says %s may have reversed some bookings, and to reverse again", async (_name, answer) => {
    serveBatch({ reverse: answer });
    await reachReverse();
    await waitFor(() => expect(screen.getAllByRole("alert").map((alert) => alert.textContent).join(" ")).toContain(REVERSE_UNREADABLE));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });
});

// The screens' "stopped" sentences are the routes' own 500 texts: pinned against
// the route source so a reworded route cannot drift from what the screen says.
describe("the routes' 500 sentences", () => {
  it("are the ones the screens keep", () => {
    const confirmRoute = readFileSync("src/app/api/admin/bookings/import/confirm/route.ts", "utf8");
    expect(confirmRoute).toContain(IMPORT_STOPPED);
    expect(confirmRoute).toContain(STALE_409);
    expect(readFileSync("src/app/api/admin/bookings/import/batches/[id]/reverse/route.ts", "utf8")).toContain(REVERSE_STOPPED);
  });
});
