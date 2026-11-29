// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClubIdentityProvider } from "@/components/club-identity-provider";
import { clubIdentity } from "@/config/club-identity";
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

/**
 * The heading outline of Induction and Induction Settings in every state they
 * render (#5216, `INV-PUB-006`): each page's h1, and its cards a level 2 under
 * it. Induction Settings draws its eligibility card only once the settings
 * arrive, so while they load the templates card is the page's only level 2.
 */

const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined }));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));

import AdminInductionPage from "../page";
import AdminInductionSettingsPage from "../settings/page";

const INDUCTION = {
  id: "induction-1",
  kind: "NEW_MEMBER",
  status: "IN_PROGRESS",
  requiredSignOffs: 2,
  signOffCount: 1,
  completedAt: null,
  completionSource: null,
  createdAt: "2026-06-01T00:00:00.000Z",
  member: {
    id: "member-1",
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.org",
    ageTier: "ADULT",
  },
  assignedSigners: [],
};

const TEMPLATE = {
  id: "template-1",
  name: "Lodge Induction Checklist",
  version: "2026.1",
  kind: "NEW_MEMBER",
  isActive: true,
  createdAt: "2026-06-01T00:00:00.000Z",
  sectionCount: 1,
  inductionCount: 0,
  used: false,
};

const ACTIVE_TEMPLATE = {
  ...TEMPLATE,
  sections: [
    {
      id: "section-1",
      title: "Safety",
      description: null,
      items: [
        {
          id: "item-1",
          label: "Knows where the fire extinguishers are",
          competencyPrompt: null,
          isMandatory: true,
          requiresDemonstration: false,
        },
      ],
    },
  ],
};

const NOMINATION_SETTINGS = {
  settings: {
    gateEnabled: true,
    minimumMembershipMonths: 12,
    minimumNights: 5,
    requiredSignOffs: 2,
    gateEffectiveFrom: null,
  },
};

type Answer = () => Response | Promise<Response>;

/** Every read behind the two pages answers through `answer`; pass a pending promise to hold them loading. */
function serve(answer: Answer, inductions: unknown[] = [INDUCTION]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const gate = await answer();
      if (!gate.ok) return gate;
      const url = String(input);
      if (url.includes("/api/admin/inductions")) return Response.json({ inductions });
      if (url.includes(`/api/admin/induction-templates/${TEMPLATE.id}`)) {
        return Response.json({ template: ACTIVE_TEMPLATE });
      }
      if (url.includes("/api/admin/induction-templates")) return Response.json({ templates: [TEMPLATE] });
      if (url.includes("/api/admin/membership-nomination-settings")) return Response.json(NOMINATION_SETTINGS);
      return Response.json({});
    }),
  );
}

function renderPage(page: ReactElement) {
  render(<ClubIdentityProvider value={clubIdentity}>{page}</ClubIdentityProvider>);
}

function expectLevelTwo(names: string[]) {
  expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(names);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  access.canEdit = true;
});

describe("/admin/membership/induction heading outline (#5216)", () => {
  const H1 = "Induction";
  const CARDS = ["Start an induction", "Induction register"];

  it("while the register loads", () => {
    serve(() => new Promise<Response>(() => {}));
    renderPage(<AdminInductionPage />);
    expectLevelTwo(CARDS);
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", true],
    ["a view-only officer", false],
  ])("with an induction in the register, for %s", async (_who, canEdit) => {
    access.canEdit = canEdit;
    serve(() => Response.json({}));
    renderPage(<AdminInductionPage />);
    await screen.findByText("Ada Lovelace");
    expectLevelTwo(CARDS);
    expectSoundOutline(H1);
  });

  it("with an empty register", async () => {
    serve(() => Response.json({}), []);
    renderPage(<AdminInductionPage />);
    await screen.findByText("No induction records found.");
    expectLevelTwo(CARDS);
    expectSoundOutline(H1);
  });

  it("the register failed to load", async () => {
    serve(() => Response.json({ error: "down" }, { status: 500 }));
    renderPage(<AdminInductionPage />);
    // A failed read settles on the empty register.
    await screen.findByText("No induction records found.");
    expectLevelTwo(CARDS);
    expectSoundOutline(H1);
  });
});

describe("/admin/membership/induction/settings heading outline (#5216)", () => {
  const H1 = "Induction Settings";
  const GATE = "Nomination eligibility gate";
  const TEMPLATES = "Induction checklist templates";

  it("while the settings and templates load", () => {
    serve(() => new Promise<Response>(() => {}));
    renderPage(<AdminInductionSettingsPage />);
    expectLevelTwo([TEMPLATES]);
    expectSoundOutline(H1);
  });

  it.each([
    ["an officer who can edit", true],
    ["a view-only officer", false],
  ])("loaded, for %s", async (_who, canEdit) => {
    access.canEdit = canEdit;
    serve(() => Response.json({}));
    renderPage(<AdminInductionSettingsPage />);
    await screen.findByRole("heading", { name: GATE });
    await screen.findByText(/View active checklist/);
    expectLevelTwo([GATE, TEMPLATES]);
    expectSoundOutline(H1);
  });

  it("the settings failed to load", async () => {
    serve(() => Response.json({ error: "down" }, { status: 500 }));
    renderPage(<AdminInductionSettingsPage />);
    // The templates card settles on an empty list; the eligibility card never arrives.
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    expect(screen.getByText("Loading settings…")).toBeInTheDocument();
    expectLevelTwo([TEMPLATES]);
    expectSoundOutline(H1);
  });
});
