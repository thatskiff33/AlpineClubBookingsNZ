// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

const toastError = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "u1", adminPermissionMatrix: { finance: "edit", bookings: "edit" } } } }),
}));

import { FinanceReportMappingsPanel } from "@/components/admin/finance-report-mappings-panel";
import { InternetBankingSettingsPanel } from "@/components/admin/internet-banking/internet-banking-settings-panel";
import { OpeningCreditBatchesCard } from "@/components/admin/opening-credit-batches-card";
import { OpeningCreditImportDialog } from "@/components/admin/opening-credit-import-dialog";
import { SchoolContactEditor } from "@/components/admin/school-contact-editor";
import { XeroRecordActivityPanel } from "@/components/admin/xero-record-activity-panel";
import { loadRefusalCases, refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";

/**
 * #5347 step 11d: the last finance screens read a refused request the shared way
 * (`use-section-edit-state.ts`). A worded 403 keeps its sentence, a bare 403 is
 * the shared save reason on a write and the screen's own view-forbidden sentence
 * on a load, a 4xx shows the route's sentence and a 5xx or an unreadable page
 * shows the screen's own message, never the bare word "Forbidden".
 *
 * MUTATION PROOF. Put `responseBody?.error ?? fallback` (or
 * `apiErrorMessageFromBody`) back in any one screen and its bare-403 and 5xx
 * cases fail.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type Answer = () => Response;

/** Answers a URL fragment with `answer`; every other request gets `rest`. */
function stub(routes: Array<[fragment: string, answer: Answer]>, rest: Answer = () => Response.json({})) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      return (routes.find(([fragment]) => url.includes(fragment))?.[1] ?? rest)();
    }),
  );
}

const MAPPINGS = {
  categories: [
    { id: "c1", kind: "REVENUE", name: "Lodge fees", subtype: null, sortOrder: 0, archived: false, mappings: [] },
  ],
  unmappedLines: [],
  snapshotCoverage: { latestProfitAndLossSnapshot: null, inspectedSnapshotCount: 0 },
};
const IB = {
  settings: { holdBedSlots: true, holdDays: 3, minimumDaysBeforeCheckIn: 7 },
  moduleState: { xeroIntegrationEnabled: true, internetBankingPaymentsEnabled: true, ready: true },
};
const SCHOOL = {
  school: {
    id: "org-1", name: "Tokoroa Primary School", email: "a@b.example", phone: null,
    updatedAt: "2026-07-01T00:00:00.000Z", hasXeroContact: true, xeroSync: null,
  },
};
const BATCH = {
  id: "batch-1", totalCents: 5000, rowCount: 2, postedAt: "2026-06-01T00:00:00.000Z", postedBy: "Sam",
  reversedAt: null, reversedBy: null, reversalReason: null,
};

describe("finance report mappings panel", () => {
  const loadFallback = "Failed to load finance mappings";
  it("shows a worded 403 on load, and still hides quietly for a bare one", async () => {
    stub([["finance-report-mappings", () => Response.json({ error: "Finance manager access required" }, { status: 403 })]]);
    render(<FinanceReportMappingsPanel />);
    expect(await screen.findByText("Finance manager access required")).toBeInTheDocument();
    cleanup();
    stub([["finance-report-mappings", () => Response.json({ error: "Forbidden" }, { status: 403 })]]);
    render(<FinanceReportMappingsPanel />);
    await waitFor(() => expect(screen.queryByText("Finance Report Mappings")).toBeNull());
    expect(screen.queryByText(/Forbidden/)).toBeNull();
  });
  it("shows a 4xx sentence and the fallback for a 5xx on load", async () => {
    stub([["finance-report-mappings", () => Response.json({ error: "Not for you" }, { status: 400 })]]);
    render(<FinanceReportMappingsPanel />);
    expect(await screen.findByText("Not for you")).toBeInTheDocument();
    cleanup();
    stub([["finance-report-mappings", () => Response.json({ error: "pool timeout" }, { status: 500 })]]);
    render(<FinanceReportMappingsPanel />);
    expect(await screen.findByText(loadFallback)).toBeInTheDocument();
  });
  it.each([
    ["Save", "Failed to save finance mappings"],
    ["Backfill History", "Finance backfill failed"],
  ])("%s words a refused write the shared way", async (button, fallback) => {
    for (const [, answer, expected] of refusalCases(fallback)) {
      stub(
        [
          ["finance-report-mappings/backfill", answer],
          ["finance-report-mappings", (() => {
            let first = true;
            return () => {
              if (first) { first = false; return Response.json(MAPPINGS); }
              return answer();
            };
          })()],
        ],
        () => Response.json({ accounts: [] }),
      );
      render(<FinanceReportMappingsPanel />);
      await screen.findByDisplayValue("Lodge fees");
      fireEvent.click(screen.getByRole("button", { name: button }));
      expect(await screen.findByText(expected)).toBeInTheDocument();
      cleanup();
    }
  });
});

describe("finance report mappings panel, other loads and writes", () => {
  const mappingsOk = () => Response.json(MAPPINGS);
  const COA = "/api/admin/xero/chart-of-accounts";
  const hidden = () => expect(screen.queryByText("Finance Report Mappings")).toBeNull();

  it.each([401, 404].map((status) => [status]))("a %i on the mappings load goes quiet", async (status) => {
    stub([["finance-report-mappings", () => Response.json({ error: "x" }, { status })]]);
    render(<FinanceReportMappingsPanel />);
    await waitFor(hidden);
    expect(screen.queryByText("x")).toBeNull();
  });
  it("a 401 on the chart of accounts goes quiet", async () => {
    stub([[COA, () => Response.json({ error: "x" }, { status: 401 })]], mappingsOk);
    render(<FinanceReportMappingsPanel />);
    await waitFor(hidden);
  });
  it.each([
    ["a worded 403", () => Response.json({ error: "Xero access needed" }, { status: 403 }), "Xero access needed"],
    ["a 4xx", () => Response.json({ error: "Bad scope" }, { status: 400 }), "Bad scope"],
    ["a 5xx", () => Response.json({ error: "pool timeout" }, { status: 500 }), "Failed to load Xero chart of accounts"],
  ] as Array<[string, Answer, string]>)("%s on the chart of accounts shows in the amber note", async (_n, answer, expected) => {
    stub([[COA, answer]], mappingsOk);
    render(<FinanceReportMappingsPanel />);
    expect(await screen.findByText(new RegExp(`Could not load the Xero chart of accounts \\(${expected}\\)`))).toBeInTheDocument();
    expect(screen.queryByText(/pool timeout/)).toBeNull();
  });
  it("a bare 403 on the chart of accounts hides the panel", async () => {
    stub([[COA, () => Response.json({ error: "Forbidden" }, { status: 403 })]], mappingsOk);
    render(<FinanceReportMappingsPanel />);
    await waitFor(hidden);
  });
  it("a save 400 appends the route's details", async () => {
    let first = true;
    stub([["finance-report-mappings", () => (first ? ((first = false), mappingsOk()) : Response.json({ error: "Invalid finance report mappings", details: ["Name is required.", "Code 200 is used twice."] }, { status: 400 }))]], () => Response.json({ accounts: [] }));
    render(<FinanceReportMappingsPanel />);
    await screen.findByDisplayValue("Lodge fees");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Invalid finance report mappings Name is required. Code 200 is used twice.")).toBeInTheDocument();
  });
  it.each([
    ["Save", "Could not confirm the save. Reload the page to check the finance mappings."],
    ["Backfill History", "Could not confirm the backfill. It may still be running, so wait a few minutes before running it again."],
  ])("%s with a dropped connection says it could not be confirmed, never that it failed", async (button, unconfirmed) => {
    let first = true;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      if (String(input).includes("chart-of-accounts")) return Response.json({ accounts: [] });
      if (first) { first = false; return mappingsOk(); }
      throw new TypeError("Failed to fetch");
    }));
    render(<FinanceReportMappingsPanel />);
    await screen.findByDisplayValue("Lodge fees");
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(await screen.findByText(unconfirmed)).toBeInTheDocument();
    expect(screen.queryByText(/failed/i)).toBeNull();
  });
  it("a 2xx save with an unreadable reply says it could not be confirmed", async () => {
    let first = true;
    stub([["finance-report-mappings", () => (first ? ((first = false), mappingsOk()) : new Response("<html>ok</html>", { status: 200 }))]], () => Response.json({ accounts: [] }));
    render(<FinanceReportMappingsPanel />);
    await screen.findByDisplayValue("Lodge fees");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Could not confirm the save. Reload the page to check the finance mappings.")).toBeInTheDocument();
  });
});

describe("internet banking settings panel", () => {
  it.each(loadRefusalCases("Failed to load Internet Banking settings", "Your admin role cannot view Internet Banking settings. Finance view access is required. Refresh the page to see the latest permissions."))(
    "load: %s",
    async (_name, answer, expected) => {
      stub([["internet-banking-settings", answer]]);
      render(<InternetBankingSettingsPanel />);
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(expected));
    },
  );
  it.each(refusalCases("Failed to save Internet Banking settings"))("save: %s", async (_name, answer, expected) => {
    let loaded = false;
    stub([["internet-banking-settings", () => (loaded ? answer() : ((loaded = true), Response.json(IB)))]]);
    render(<InternetBankingSettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expected));
    expect(toastError).not.toHaveBeenCalledWith("Forbidden");
  });
});

describe("internet banking settings panel, save outcome", () => {
  it("a 2xx with an unreadable body reloads the settings and says saved", async () => {
    let puts = 0;
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (init?.method === "PUT") { puts += 1; return new Response("<html>ok</html>", { status: 200 }); }
      return Response.json(IB);
    }));
    render(<InternetBankingSettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Internet Banking settings saved"));
    expect(puts).toBe(1);
    expect(toastError).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method !== "PUT")).toHaveLength(2);
  });
  it("a dropped connection says the save could not be confirmed", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (init?.method === "PUT") throw new TypeError("Failed to fetch");
      return Response.json(IB);
    }));
    render(<InternetBankingSettingsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Could not confirm the save. Reload the page to check the Internet Banking settings."));
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe("opening credit screens", () => {
  it.each(refusalCases("The batch could not be reversed"))("reversing a batch: %s", async (_name, answer, expected) => {
    stub([["/reverse", answer]], () => Response.json({ batches: [BATCH] }));
    render(<OpeningCreditBatchesCard canEdit />);
    fireEvent.click(await screen.findByRole("button", { name: "Reverse batch" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Reason"), { target: { value: "Wrong file" } });
    fireEvent.click(dialog.getAllByRole("button", { name: "Reverse batch" }).at(-1)!);
    expect(await dialog.findByRole("alert")).toHaveTextContent(expected);
  });

  const csv = () => new File(["Email,Amount\na@b.example,25"], "credits.csv", { type: "text/csv" });
  const PREVIEW = {
    batchKey: "key-1", totalCents: 2500, matchedCount: 1, errorCount: 0, skippedZeroRows: 0, rows: [], alreadyPosted: null,
  };
  async function chooseFile() {
    render(<OpeningCreditImportDialog open onOpenChange={vi.fn()} onPosted={async () => {}} when={(iso) => iso} />);
    fireEvent.change(screen.getByLabelText("CSV file"), { target: { files: [csv()] } });
  }
  it.each(loadRefusalCases("The file could not be previewed", "Your admin role cannot preview opening credits. Finance edit access is required. Refresh the page to see the latest permissions."))("previewing a file: %s", async (_name, answer, expected) => {
    stub([["/preview", answer]]);
    await chooseFile();
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });
  it.each(refusalCases("The batch could not be posted"))("posting a batch: %s", async (_name, answer, expected) => {
    stub([["/confirm", answer], ["/preview", () => Response.json(PREVIEW)]]);
    await chooseFile();
    fireEvent.click(await screen.findByRole("button", { name: /^Post / }));
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });
});

describe("school contact editor", () => {
  const VIEW = "Your admin role cannot view school details. Bookings view access is required. Refresh the page to see the latest permissions.";
  async function open() {
    render(<SchoolContactEditor organisationId="org-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit school details" }));
  }
  it.each(loadRefusalCases("Could not load the school's details.", VIEW))("load: %s", async (_name, answer, expected) => {
    stub([["/contact", answer]]);
    await open();
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });
  it.each(refusalCases("Could not save the school's details."))("save: %s", async (_name, answer, expected) => {
    stub([["/contact", (() => { let n = 0; return () => (n++ === 0 ? Response.json(SCHOOL) : answer()); })()]]);
    await open();
    await screen.findByLabelText("Email address");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});

describe("Xero record activity panel", () => {
  const VIEW = "Your admin role cannot view Xero activity. Finance view access is required. Refresh the page to see the latest permissions.";
  it.each(loadRefusalCases("Failed to load Xero activity", VIEW))("load: %s", async (_name, answer, expected) => {
    stub([["/api/admin/xero/records/", answer]]);
    render(<XeroRecordActivityPanel localModel="Payment" localId="pay_1" />);
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});
