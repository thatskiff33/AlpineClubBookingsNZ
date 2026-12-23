// @vitest-environment jsdom

/**
 * A refused family group load, save, delete, password setup email or login
 * holder change reads the one way every admin screen does (#5347). The group
 * read needs Membership view access and every write Membership edit access: a
 * worded 403 keeps its own sentence, a bare 403 shows the editor's own "cannot
 * view" sentence on the load or the shared save reason on a write, never the
 * raw word "Forbidden", a 4xx shows the route's sentence and a 5xx the editor's
 * own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryAnsweredRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("@/hooks/use-debounced-member-search", () => ({
  useDebouncedMemberSearch: () => ({ results: [], searching: false, error: "", total: 0, active: false }),
}));

vi.mock("@/components/admin/family-groups/request-review-section", () => ({
  FamilyGroupRequestReviewSection: () => <div />,
}));

import { FamilyGroupEditor } from "@/components/admin/family-group-editor";

const GROUP = {
  id: "fg-1",
  name: "Smith Family",
  createdAt: "2026-01-01T00:00:00.000Z",
  members: ["parent-1", "child-1"].map((id) => ({
    id,
    firstName: "John",
    lastName: "Smith",
    email: "smiths@example.com",
    ageTier: "ADULT",
    active: true,
    canLogin: id === "parent-1",
    ageLabel: "40 years",
  })),
};

const VIEW_FORBIDDEN =
  "Your admin role cannot view this family group. Membership view access is required. Refresh the page to see the latest permissions.";

type Answer = () => Response | Promise<Response>;

/** Renders the editor with `answer` standing in for the reply to the requests `refused` picks out. */
async function renderEditor(refused: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (refused(url, method)) return answer();
      if (url.endsWith("/family-groups/requests")) return Response.json({ requests: [] });
      return Response.json(GROUP);
    }),
  );
  render(<FamilyGroupEditor groupId="fg-1" onClose={vi.fn()} canEdit />);
}

async function load(answer: Answer) {
  await renderEditor((url, method) => url.endsWith("/family-groups/fg-1") && method === "GET", answer);
}

async function press(refused: (url: string, method: string) => boolean, name: string | RegExp, answer: Answer) {
  await renderEditor(refused, answer);
  fireEvent.click((await screen.findAllByRole("button", { name }))[0]);
}

const save = (answer: Answer) =>
  press((_url, method) => method === "PUT", "Update Group", answer);
const remove = (answer: Answer) =>
  press((_url, method) => method === "DELETE", /^Delete$/, answer);
const invite = (answer: Answer) =>
  press((url) => url.includes("send-setup-invite"), "Send password setup email", answer);
const loginHolder = (answer: Answer) =>
  press((url) => url.includes("/login-holder"), "Save login holder", answer);

beforeEach(() => {
  vi.stubGlobal("confirm", () => true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Family group editor: a refused load", () => {
  itWordsABareForbiddenLoad({ submit: load, viewForbidden: VIEW_FORBIDDEN });
  itKeepsAWordedForbiddenLoad({ submit: load });
  itShowsEveryAnsweredRefusal({ fallback: "Failed to load family group", submit: load });
});

describe("Family group editor: a refused save", () => {
  itWordsA403Save({ submit: save });
  itShowsEveryAnsweredRefusal({ fallback: "Failed to save family group", submit: save });
});

describe("Family group editor: a refused delete", () => {
  itWordsA403Save({ submit: remove });
  itShowsEveryAnsweredRefusal({ fallback: "Failed to delete family group", submit: remove });
});

describe("Family group editor: a refused password setup email", () => {
  itWordsA403Save({ submit: invite });
  itShowsEveryAnsweredRefusal({ fallback: "Password setup email could not be sent.", submit: invite });

  it("keeps the sentence of a 200 that sent nothing", async () => {
    await invite(() => Response.json({ sent: 0, error: "That member has no email address." }));

    expect(await screen.findByText("That member has no email address.")).toBeInTheDocument();
  });

  it("falls back to its own message for a 200 that sent nothing and says nothing else", async () => {
    await invite(() => Response.json({ sent: 0 }));

    await waitFor(() =>
      expect(screen.getByText("Password setup email could not be sent.")).toBeInTheDocument(),
    );
  });
});

describe("Family group editor: a refused login holder change", () => {
  itWordsA403Save({ submit: loginHolder });
  itShowsEveryAnsweredRefusal({ fallback: "Failed to save login holder.", submit: loginHolder });
});
