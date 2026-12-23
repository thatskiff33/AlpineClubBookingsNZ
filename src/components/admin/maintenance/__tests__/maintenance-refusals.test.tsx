// @vitest-environment jsdom

/**
 * A refused maintenance write reads the one way every admin write does
 * (#5347): a worded 403 keeps its own sentence, a bare 403 shows the shared
 * reason (never the raw word "Forbidden"), a 4xx shows the route's sentence,
 * and a 5xx or an unreadable reply shows the section's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { htmlErrorPage, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("@/hooks/use-qr-data-url", () => ({ useQrDataUrl: () => null }));

import { MaintenanceQrSection } from "@/components/admin/maintenance/maintenance-qr-section";
import { MaintenanceQueueSection } from "@/components/admin/maintenance/maintenance-queue-section";

type Answer = () => Response | Promise<Response>;

const QR_ROWS = {
  signs: [
    {
      lodgeId: "lodge-1",
      lodgeName: "Lodge One",
      sign: { active: true, createdAt: "2026-06-01T00:00:00.000Z", rotatedAt: null, lastUsedAt: null },
    },
  ],
};

async function refuseQr(label: string, method: "POST" | "PATCH", answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === method ? answer() : Response.json(QR_ROWS),
    ),
  );
  render(<MaintenanceQrSection />);
  fireEvent.click(await screen.findByRole("button", { name: label }));
}

const replace = (answer: Answer) => refuseQr("Replace", "POST", answer);
const pause = (answer: Answer) => refuseQr("Pause", "PATCH", answer);

const REPORT = {
  id: "r-1",
  lodge: { id: "lodge-1", name: "Lodge One" },
  source: "MEMBER_PORTAL",
  status: "OPEN",
  summary: "Leaking tap",
  selfDeclaredName: null,
  selfDeclaredContact: null,
  member: { id: "m-1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" },
  photo: { contentType: null, capturedAt: null, expiresAt: null, deletedAt: null, deleteReason: null, retained: false, dataUrl: null },
  resolvedAt: null,
  resolutionNote: null,
  createdAt: "2026-06-30T10:00:00.000Z",
  updatedAt: "2026-06-30T10:00:00.000Z",
  answers: [],
};

async function refuseQueue(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") return answer();
      if (url.startsWith("/api/admin/maintenance-reports/r-1")) return Response.json({ report: REPORT });
      return Response.json({
        reports: [REPORT],
        lodges: [REPORT.lodge],
        page: 1,
        pageSize: 25,
        total: 1,
        totalPages: 1,
        outstandingCount: 1,
      });
    }),
  );
  render(<MaintenanceQueueSection />);
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  fireEvent.click(await screen.findByRole("button", { name: "Working on it" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("maintenance signs: replacing a sign is refused", () => {
  itWordsA403Save({ submit: async (answer) => replace(answer) });

  it("shows the section's own sentence for an HTML 502", async () => {
    await replace(() => htmlErrorPage(502));
    expect(await screen.findAllByText("Failed to create the sign")).not.toHaveLength(0);
  });
});

describe("maintenance signs: pausing a sign is refused", () => {
  itWordsA403Save({ submit: async (answer) => pause(answer) });

  it("shows the route's own sentence for a 4xx", async () => {
    await pause(() => Response.json({ error: "That sign is already paused." }, { status: 409 }));
    expect(await screen.findAllByText("That sign is already paused.")).not.toHaveLength(0);
  });
});

describe("maintenance queue: a refused report change", () => {
  itWordsA403Save({ submit: refuseQueue });

  it("shows the section's own sentence for an HTML 502", async () => {
    await refuseQueue(() => htmlErrorPage(502));
    expect(await screen.findAllByText("That change was refused.")).not.toHaveLength(0);
  });
});
