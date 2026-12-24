// @vitest-environment jsdom

/**
 * The induction admin screens word a refused request the one way every admin
 * screen does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the
 * shared reason on a write (and the screen's own sentence on a read), never the
 * raw word "Forbidden", a 4xx shows the route's sentence, and a 5xx shows the
 * screen's own sentence.
 */

import { MEMBER_SEARCH_FORBIDDEN_REASON, MEMBER_SEARCH_UNAUTHORISED_REASON } from "@/hooks/member-search-refusal";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { ClubIdentityProvider } from "@/components/club-identity-provider";
import { clubIdentity } from "@/config/club-identity";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { bareForbiddenReply } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "admin-1", adminPermissionMatrix: { membership: "edit" } } },
  }),
}));

import { InductionRegisterTable } from "@/components/admin/induction-register-table";
import { InductionSettingsPanel } from "@/components/admin/induction-settings-panel";
import { InductionTemplateManager } from "@/components/admin/induction-template-manager";

type Answer = () => Response | Promise<Response>;

const WORDED = "Confirm it's you before continuing.";
const OPEN_FORBIDDEN =
  "Your admin role cannot open induction templates. Membership view access is required. Refresh the page to see the latest permissions.";

const SETTINGS = {
  gateEnabled: false,
  minimumMembershipMonths: 6,
  minimumNights: 3,
  requiredSignOffs: 2,
  gateEffectiveFrom: null,
};

const ROW = {
  id: "ind-1",
  kind: "RE_INDUCTION",
  status: "IN_PROGRESS",
  requiredSignOffs: 2,
  signOffCount: 0,
  completedAt: null,
  completionSource: null,
  createdAt: "2026-06-01T00:00:00.000Z",
  member: { id: "m1", firstName: "Jo", lastName: "Member", email: "jo@example.test", ageTier: "ADULT" },
  assignedSigners: [],
};

const TEMPLATE = {
  id: "t1",
  name: "Lodge Induction",
  version: "1",
  kind: "NEW_MEMBER",
  isActive: false,
  createdAt: "2026-07-01T00:00:00.000Z",
  sectionCount: 0,
  inductionCount: 0,
  used: false,
};

const TEMPLATE_DETAIL = {
  used: false,
  template: { id: "t1", name: "Lodge Induction", version: "1", kind: "NEW_MEMBER", sections: [] },
};

/** Every request succeeds; `refuses` picks the one request `answer` stands in for. */
function stubFetch(refuses: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (refuses(url, method)) return answer();
      if (url.startsWith("/api/admin/membership-nomination-settings")) {
        return Response.json({ settings: SETTINGS });
      }
      if (url.startsWith("/api/admin/inductions")) return Response.json({ inductions: [ROW] });
      if (url.startsWith("/api/admin/members")) {
        return Response.json({ members: [ROW.member] });
      }
      if (url === "/api/admin/induction-templates/t1") return Response.json(TEMPLATE_DETAIL);
      return Response.json({ templates: [TEMPLATE] });
    }),
  );
}

const writes = (fragment: string, method: string) => (url: string, m: string) =>
  m === method && url.includes(fragment);

async function saveSettings(answer: Answer) {
  stubFetch(writes("membership-nomination-settings", "PUT"), answer);
  render(<InductionSettingsPanel />);
  fireEvent.click(await screen.findByRole("button", { name: /Save settings/i }));
}

async function completeInduction(answer: Answer) {
  stubFetch(writes("/api/admin/inductions/ind-1", "PATCH"), answer);
  render(
    <ClubIdentityProvider value={clubIdentity}>
      <InductionRegisterTable />
    </ClubIdentityProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Complete" }));
}

async function createInduction(answer: Answer) {
  stubFetch(writes("/api/admin/inductions", "POST"), answer);
  render(
    <ClubIdentityProvider value={clubIdentity}>
      <InductionRegisterTable />
    </ClubIdentityProvider>,
  );
  // The first search box finds the member; the second finds signers.
  fireEvent.change((await screen.findAllByPlaceholderText("Name or email"))[0], { target: { value: "Jo" } });
  fireEvent.click(screen.getAllByRole("button", { name: "Search" })[0]);
  fireEvent.click(await screen.findByRole("button", { name: /Jo Member — jo@example.test/ }));
  fireEvent.click(screen.getByRole("button", { name: "Create induction" }));
}

async function deleteTemplate(answer: Answer) {
  stubFetch(writes("/api/admin/induction-templates/t1", "DELETE"), answer);
  render(<InductionTemplateManager />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete template" }));
}

async function createTemplate(answer: Answer) {
  stubFetch(writes("/api/admin/induction-templates", "POST"), answer);
  render(<InductionTemplateManager />);
  fireEvent.change(await screen.findByLabelText("Version"), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "Create blank" }));
}

async function saveTemplate(answer: Answer) {
  stubFetch(writes("/api/admin/induction-templates/t1", "PUT"), answer);
  render(<InductionTemplateManager />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save template" }));
}

async function openTemplate(answer: Answer) {
  stubFetch(writes("/api/admin/induction-templates/t1", "GET"), answer);
  render(<InductionTemplateManager />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
}

beforeEach(() => vi.mocked(toast.error).mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([
  ["settings save", saveSettings, "Failed to save settings"],
  ["induction complete", completeInduction, "Failed to complete induction"],
  ["induction create", createInduction, "Failed to create induction"],
  ["template delete", deleteTemplate, "Failed to delete template"],
  ["template create", createTemplate, "Failed to create template"],
  ["template save", saveTemplate, "Failed to save template"],
])("a refused %s", (_label, refuse, fallback) => {
  it("keeps a worded 403's own sentence", async () => {
    await refuse(() => Response.json({ error: WORDED }, { status: 403 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
    expect(toast.error).not.toHaveBeenCalledWith(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    await refuse(bareForbiddenReply);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADMIN_FORBIDDEN_SAVE_REASON));
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the route's sentence for a 4xx", async () => {
    await refuse(() => Response.json({ error: "That is not allowed." }, { status: 409 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That is not allowed."));
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await refuse(() => Response.json({ error: "private database detail" }, { status: 500 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(fallback));
    expect(toast.error).not.toHaveBeenCalledWith("private database detail");
  });
});

describe("a refused settings save also stands as a notice", () => {
  it("carries the worded sentence in the standing notice", async () => {
    await saveSettings(() => Response.json({ error: WORDED }, { status: 403 }));

    expect(await screen.findByRole("alert")).toHaveTextContent(WORDED);
  });

  it("carries the shared reason in the standing notice for a bare 403", async () => {
    await saveSettings(bareForbiddenReply);

    expect(await screen.findByRole("alert")).toHaveTextContent(ADMIN_FORBIDDEN_SAVE_REASON);
  });
});

describe("a refused template open", () => {
  it("keeps a worded 403's own sentence", async () => {
    await openTemplate(() => Response.json({ error: WORDED }, { status: 403 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
  });

  it("shows the screen's own view-forbidden sentence for a bare 403, never the raw word", async () => {
    await openTemplate(bareForbiddenReply);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OPEN_FORBIDDEN));
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the screen's own sentence for a 500", async () => {
    await openTemplate(() => Response.json({ error: "private database detail" }, { status: 500 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to open template"));
  });
});

const REGISTER_FORBIDDEN =
  "Your admin role cannot view the induction register. Membership view access is required. Refresh the page to see the latest permissions.";
const TEMPLATES_FORBIDDEN =
  "Your admin role cannot view induction templates. Membership view access is required. Refresh the page to see the latest permissions.";

function renderRegister() {
  render(
    <ClubIdentityProvider value={clubIdentity}>
      <InductionRegisterTable />
    </ClubIdentityProvider>,
  );
}

describe("a refused induction register load", () => {
  const refusesLoad = (url: string, m: string) => m === "GET" && url.startsWith("/api/admin/inductions");

  it("keeps a worded 403's own sentence, not an empty register", async () => {
    stubFetch(refusesLoad, () => Response.json({ error: WORDED }, { status: 403 }));
    renderRegister();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
  });

  it("names view access for a bare 403", async () => {
    stubFetch(refusesLoad, bareForbiddenReply);
    renderRegister();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REGISTER_FORBIDDEN));
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the screen's own sentence for a 500", async () => {
    stubFetch(refusesLoad, () => Response.json({ error: "private database detail" }, { status: 500 }));
    renderRegister();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to load register"));
  });
});

describe("a refused member search", () => {
  const refusesSearch = (url: string) => url.startsWith("/api/admin/members");

  it("shows the refusal for the member search, not an empty result list", async () => {
    stubFetch(refusesSearch, bareForbiddenReply);
    renderRegister();
    fireEvent.change((await screen.findAllByPlaceholderText("Name or email"))[0], { target: { value: "Jo" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Search" })[0]);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MEMBER_SEARCH_FORBIDDEN_REASON));
  });

  it.each([
    ["the 401 the route sends an admin without access", () => Response.json({ error: "Unauthorized" }, { status: 401 }), MEMBER_SEARCH_UNAUTHORISED_REASON],
    ["a 200 that is not JSON", () => new Response("<html></html>", { status: 200 }), "Failed to search members"],
  ])("words %s", async (_name, answer, expected) => {
    stubFetch(refusesSearch, answer);
    renderRegister();
    fireEvent.change((await screen.findAllByPlaceholderText("Name or email"))[0], { target: { value: "Jo" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Search" })[0]);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expected));
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("shows the refusal for the signer search", async () => {
    stubFetch(refusesSearch, () => Response.json({ error: WORDED }, { status: 403 }));
    renderRegister();
    fireEvent.change((await screen.findAllByPlaceholderText("Name or email"))[1], { target: { value: "Jo" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Search" })[1]);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
  });
});

describe("a refused template list load or activate", () => {
  it("names view access for a bare 403 on the list", async () => {
    stubFetch((url, m) => m === "GET" && url === "/api/admin/induction-templates", bareForbiddenReply);
    render(<InductionTemplateManager />);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(TEMPLATES_FORBIDDEN));
  });

  it("shows the server's reason for a refused activate", async () => {
    stubFetch(writes("/api/admin/induction-templates/t1", "PATCH"), () =>
      Response.json({ error: WORDED }, { status: 403 }),
    );
    render(<InductionTemplateManager />);
    fireEvent.click(await screen.findByRole("button", { name: /Activate/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
  });
});
