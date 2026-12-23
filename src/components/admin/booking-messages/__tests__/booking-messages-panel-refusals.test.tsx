// @vitest-environment jsdom

/**
 * A refused booking message read or write reads the one way every admin screen
 * does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the shared
 * save reason (or, on a read, the panel's own view-forbidden sentence), never
 * the raw word "Forbidden"; a 400 listing content issues shows them; a 4xx shows
 * the route's sentence; a 5xx or unreadable reply shows the panel's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";

vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only",
  useAdminAreaEditAccess: () => true,
}));

import { BookingMessagesPanel } from "@/components/admin/booking-messages/booking-messages-panel";
import {
  LOAD_VIEW_FORBIDDEN,
  PREVIEW_VIEW_FORBIDDEN,
} from "@/components/admin/booking-messages/booking-message-refusal";

type Answer = () => Response | Promise<Response>;

const LISTED = () =>
  Response.json({
    messages: [
      {
        key: "BOOKING_CONFIRM",
        section: "Booking",
        label: "Confirmation",
        description: "Sent on confirm",
        defaultBody: "Default",
        bodyText: "Body",
        tokens: [],
        override: null,
      },
    ],
  });

/** The list answers GET; each write route answers as given. */
function stubFetch(routes: { list?: Answer; put?: Answer; reset?: Answer; preview?: Answer }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/reset")) return (routes.reset ?? LISTED)();
      if (url.endsWith("/preview")) return (routes.preview ?? LISTED)();
      if (init?.method === "PUT") return (routes.put ?? LISTED)();
      return (routes.list ?? LISTED)();
    }),
  );
}

async function load(answer: Answer) {
  stubFetch({ list: answer });
  render(<BookingMessagesPanel />);
}

async function press(name: RegExp, routes: Parameters<typeof stubFetch>[0]) {
  stubFetch(routes);
  render(<BookingMessagesPanel />);
  fireEvent.click(await screen.findByRole("button", { name }));
}

const save = (answer: Answer) => press(/Save Message/i, { put: answer });
const reset = (answer: Answer) => press(/Restore Default/i, { reset: answer });
const preview = (answer: Answer) => press(/Preview/i, { preview: answer });

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("a refused booking message read", () => {
  itShowsEveryRefusal({ submit: load, fallback: "Failed to load booking messages" });
  itKeepsAWordedForbiddenLoad({ submit: load });
  itWordsABareForbiddenLoad({ submit: load, viewForbidden: LOAD_VIEW_FORBIDDEN });
});

describe("a refused booking message save", () => {
  itShowsEveryRefusal({ submit: save, fallback: "Failed to save booking message" });
  itWordsA403Save({ submit: save });

  it("shows the content issues a 400 lists, not the generic headline", async () => {
    await save(() =>
      Response.json(
        { error: "Invalid booking message", issues: ["Unknown merge field {{nope}}.", "Add {{bookingRef}}."] },
        { status: 400 },
      ),
    );

    expect(await screen.findByText("Unknown merge field {{nope}}. Add {{bookingRef}}.")).toBeInTheDocument();
    expect(screen.queryByText("Invalid booking message")).not.toBeInTheDocument();
  });

  it("shows a field line for a 400 that names the refused field", async () => {
    await save(() =>
      Response.json(
        { error: "Invalid input", details: { formErrors: [], fieldErrors: { bodyText: ["Too long"] } } },
        { status: 400 },
      ),
    );

    expect(await screen.findByText("Body text: Too long")).toBeInTheDocument();
  });

  it("keeps the standing notice on a bare 403, in the shared words", async () => {
    await save(() => Response.json({ error: "Forbidden" }, { status: 403 }));

    // The toast and the standing notice.
    await waitFor(() => expect(screen.getAllByText(ADMIN_FORBIDDEN_SAVE_REASON)).toHaveLength(2));
    expect(screen.getByRole("alert")).toHaveTextContent(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("puts a worded 403's own sentence in the standing notice too", async () => {
    await save(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));

    await waitFor(() => expect(screen.getAllByText("Confirm it's you before continuing.")).toHaveLength(2));
    expect(screen.getByRole("alert")).toHaveTextContent("Confirm it's you before continuing.");
  });
});

describe("a refused restore of the default", () => {
  itShowsEveryRefusal({ submit: reset, fallback: "Failed to restore default" });
  itWordsA403Save({ submit: reset });
});

describe("a refused preview", () => {
  itShowsEveryRefusal({ submit: preview, fallback: "Failed to preview booking message" });

  it("shows the preview's own view sentence for a bare 403, not the save reason", async () => {
    await preview(() => Response.json({ error: "Forbidden" }, { status: 403 }));

    expect(await screen.findByText(PREVIEW_VIEW_FORBIDDEN)).toBeInTheDocument();
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });

  it("keeps a worded 403's own sentence", async () => {
    await preview(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));

    expect(await screen.findByText("Confirm it's you before continuing.")).toBeInTheDocument();
  });

  it("shows the content issues a 400 lists", async () => {
    await preview(() => Response.json({ error: "Invalid booking message", issues: ["Unknown merge field."] }, { status: 400 }));

    expect(await screen.findByText("Unknown merge field.")).toBeInTheDocument();
  });
});
