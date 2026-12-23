// @vitest-environment jsdom

/**
 * A refused export, preview, reseal or apply reads the one way every admin
 * write does (#5347). All four routes are Full-Admin only, so a worded 403
 * keeps its own sentence and a bare 403 says the change needs Full Admin
 * access, never the raw word "Forbidden"; a 4xx shows the route's sentence and
 * a 5xx the screen's own message. The page's own session is faked as a Full
 * Admin; only `fetch` answers.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsAFullAdminWrite,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "officer-1", canLogin: true, accessRoles: ["ADMIN"] } },
  }),
}));
vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));

import ConfigTransferPage from "../page";

const PLAN = {
  categories: [],
  fingerprint: "fp-1",
  doorCodesIncluded: false,
  doorCodeChanges: [],
  selectedCategories: [],
  integrityWarnings: [],
  errors: [],
  xero: { sourceTenantId: null, targetTenantId: null, mismatch: false },
  summary: { create: 0, update: 0, delete: 0, unchanged: 0 },
};

type Answer = () => Response | Promise<Response>;

/** The preview answers with a plan; the call under test with `answer`. */
function serve(route: string, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith(`/config-transfer/${route}`)
        ? answer()
        : Response.json({ plan: PLAN }),
    ),
  );
}

function chooseBundle() {
  const input = screen.getByLabelText("Configuration bundle (.zip)");
  fireEvent.change(input, { target: { files: [new File(["zip"], "bundle.zip")] } });
}

async function exportBundle(answer: Answer) {
  serve("export", answer);
  render(<ConfigTransferPage />);
  fireEvent.click(screen.getByRole("button", { name: "Export bundle" }));
}

async function previewBundle(answer: Answer) {
  serve("plan", answer);
  render(<ConfigTransferPage />);
  chooseBundle();
  fireEvent.click(screen.getByRole("button", { name: "Preview (dry-run)" }));
}

async function resealBundle(answer: Answer) {
  serve("reseal", answer);
  render(<ConfigTransferPage />);
  chooseBundle();
  fireEvent.click(screen.getByRole("button", { name: "Reseal edited bundle" }));
}

async function applyBundle(answer: Answer) {
  serve("apply", answer);
  render(<ConfigTransferPage />);
  chooseBundle();
  fireEvent.click(screen.getByRole("button", { name: "Preview (dry-run)" }));
  const apply = await screen.findByRole("button", { name: "Apply import" });
  await vi.waitFor(() => expect(apply).toBeEnabled());
  fireEvent.click(apply);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("config transfer refusals", () => {
  const cases = [
    ["exporting", "Export failed.", exportBundle],
    ["previewing", "Could not read the bundle.", previewBundle],
    ["resealing", "Reseal failed.", resealBundle],
    ["applying", "Apply failed.", applyBundle],
  ] as const;

  describe.each(cases)("%s", (_name, fallback, submit) => {
    itShowsEveryRefusal({ fallback, submit });
    itWordsAFullAdminWrite({ fallback, submit });
  });

  // A failed pre-apply backup answers a 503 worded for the officer; it is kept.
  it("keeps the apply route's backup-failed sentence for a 503", async () => {
    const sentence = "Refusing to import: the pre-apply database backup failed (disk full).";
    await applyBundle(() => Response.json({ error: sentence }, { status: 503 }));
    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });

  it("shows the screen's message, not the body, for an apply 500", async () => {
    await applyBundle(() => Response.json({ error: "raw internal detail" }, { status: 500 }));
    expect(await screen.findByText("Apply failed.")).toBeInTheDocument();
    expect(screen.queryByText("raw internal detail")).not.toBeInTheDocument();
  });
});
