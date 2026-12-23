// @vitest-environment jsdom

/**
 * A refused notice save, or a refused lodge-audience load, reads the one way
 * every admin screen does (#5347): a worded 403 keeps its own sentence, a bare
 * 403 shows the shared reason on the save and the picker's own "cannot view"
 * sentence on the load (never the raw word "Forbidden"), a 4xx shows the
 * route's sentence and a 5xx or unreadable reply shows the screen's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, it, vi } from "vitest";
import {
  htmlErrorPage,
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("@/components/admin/page-content-panel", () => ({
  WysiwygEditor: () => <div data-testid="wysiwyg" />,
}));

import { NoticeEditor, type AdminNoticeData } from "@/components/admin/notice-editor";
import { NoticeAudiencePicker } from "@/components/admin/notice-audience-picker";

type Answer = () => Response | Promise<Response>;

const NOTICE: AdminNoticeData = {
  id: "notice-1",
  title: "Lodge closed for maintenance",
  status: "DRAFT",
  bodyHtml: "<p>The lodge is closed.</p>",
  publishedAt: null,
  expiresAt: null,
  pinned: false,
  requiresAcknowledgement: false,
  financialMembersOnly: false,
  emailedAt: null,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  createdByName: "Ada Officer",
  audiences: [],
  audienceCount: 0,
  readCount: 0,
  acknowledgedCount: 0,
};

async function refuseSave(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<NoticeEditor mode="edit" notice={NOTICE} />);
  fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
}

async function loadLodges(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/admin/lodges")) return answer();
      if (url.startsWith("/api/admin/membership-types")) return Response.json({ membershipTypes: [] });
      return Response.json({ roles: [] });
    }),
  );
  render(<NoticeAudiencePicker initialAudiences={[{ kind: "LODGE", targetId: "l1", targetName: "Lodge" }]} onChange={vi.fn()} canEdit />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("notice editor: a refused save", () => {
  itShowsEveryRefusal({ submit: refuseSave, fallback: "Failed to save the notice. Please try again." });
  itWordsA403Save({ submit: refuseSave });
});

describe("notice audience picker: a refused lodge list", () => {
  it("shows the route's own sentence for a 4xx", async () => {
    await loadLodges(() => Response.json({ error: "Lodges are unavailable." }, { status: 404 }));

    expect(await screen.findByText("Lodges are unavailable.")).toBeInTheDocument();
  });

  it("shows the picker's own sentence for a 5xx, with no parse error", async () => {
    await loadLodges(() => htmlErrorPage(502));

    expect(await screen.findByText("Failed to load lodge audiences.")).toBeInTheDocument();
  });

  itWordsABareForbiddenLoad({
    submit: loadLodges,
    viewForbidden:
      "Your admin role cannot view lodge audiences. Refresh the page to see the latest permissions.",
  });
  itKeepsAWordedForbiddenLoad({ submit: loadLodges });
});
