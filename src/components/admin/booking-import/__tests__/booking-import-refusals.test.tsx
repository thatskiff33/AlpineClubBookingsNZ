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
  const input = document.getElementById("booking-import-file") as HTMLInputElement;
  // jsdom's File has no text(); the dialog only needs a name and its text.
  const file = { name: "bookings.csv", text: async () => CSV };
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
  fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
}
const confirmButton = () => screen.findByRole("button", { name: /^Import 2 bookings/ });
async function reachConfirm() {
  await reachPreview();
  fireEvent.click(await confirmButton());
}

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

  it("says a later slice's server fault stopped it, with the earlier progress kept", async () => {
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
    expect(readFileSync("src/app/api/admin/bookings/import/confirm/route.ts", "utf8")).toContain(IMPORT_STOPPED);
    expect(readFileSync("src/app/api/admin/bookings/import/batches/[id]/reverse/route.ts", "utf8")).toContain(REVERSE_STOPPED);
  });
});
