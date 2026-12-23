// @vitest-environment jsdom

/**
 * A refused club contact read or write reads the one way every admin screen
 * does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the
 * shared save reason (or, on the read, the panel's own view-forbidden
 * sentence), never the raw word "Forbidden"; a 4xx shows the route's sentence;
 * a 5xx or unreadable reply shows the panel's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only",
  useAdminAreaEditAccess: () => true,
}));

import { ClubContactPanel } from "@/components/admin/club-contact-panel";

type Answer = () => Response | Promise<Response>;

const VIEW_FORBIDDEN =
  "Your admin role cannot view the club contact setting. Content view access is required. Refresh the page to see the latest permissions.";

function stubFetch(read: Answer, write: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PUT" ? write() : read(),
    ),
  );
}

const loaded = () => Response.json({ contactCommitteeRoleKey: null, roles: [] });

async function load(answer: Answer) {
  stubFetch(answer, loaded);
  render(<ClubContactPanel />);
}

async function save(answer: Answer) {
  stubFetch(loaded, answer);
  render(<ClubContactPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "Save club contact" }));
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("a refused club contact read", () => {
  itShowsEveryRefusal({ submit: load, fallback: "Could not load the club contact setting." });
  itKeepsAWordedForbiddenLoad({ submit: load });
  itWordsABareForbiddenLoad({ submit: load, viewForbidden: VIEW_FORBIDDEN });
});

describe("a refused club contact save", () => {
  itShowsEveryRefusal({ submit: save, fallback: "Could not update the club contact." });
  itWordsA403Save({ submit: save });
});
