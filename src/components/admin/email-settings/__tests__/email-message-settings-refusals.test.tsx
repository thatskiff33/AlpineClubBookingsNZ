// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError, warning: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { EmailMessageSettingsPanel } from "@/components/admin/email-settings/email-message-settings-panel";
import {
  EMAIL_PREVIEW_FORBIDDEN,
  EMAIL_SETTINGS_VIEW_FORBIDDEN,
  EMAIL_WRITES,
  LOAD_SETTINGS_FALLBACK,
  LOAD_TEMPLATES_FALLBACK,
  PREVIEW_FALLBACK,
  type EmailWrite,
} from "@/components/admin/email-settings/email-settings-refusals";
import { loadRefusalCases, refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * #5347 step 13: the email settings and templates panel reads every refused
 * request the one shared way. Its two loads (settings and templates) and its
 * preview write nothing, so a bare 403 says the role cannot view or preview and
 * names Support & System. Its three writes (settings, template, reset) keep a
 * worded 403, show the shared reason for a bare one (also as the standing notice),
 * show a 4xx's sentence (a template's validation problems listed beside it), and
 * say a server fault, a dropped connection or a success whose reply cannot be read
 * could not be confirmed, because none of the three routes writes in one
 * transaction. A failed or unconfirmed write never touches what was typed.
 *
 * MUTATION PROOF. Put `throw new Error(apiErrorMessageFromBody(body, "Failed to
 * save email settings"))` back in `saveSettings` and its bare 403, its 5xx and its
 * dropped-connection cases fail; do the same in the other two writes, or put
 * `apiRefusalFromResponse` back in `load`, and theirs fail.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const SETTINGS = {
  clubName: "Example Mountain Club",
  bookingsName: "Bookings",
  emailFromName: "From",
  supportEmail: "support@example.org",
  contactEmail: "contact@example.org",
  publicUrl: "https://bookings.example.org",
};
const TEMPLATE = {
  key: "WELCOME",
  label: "Welcome",
  audience: "Member",
  defaultSubject: "Hi",
  defaultBody: "Body",
  allowedTokens: [],
  requiredTokens: [],
  triggerSummary: "On join",
  frequency: "Once",
  override: null,
};

const reply = (status: number, body: unknown) => Response.json(body, { status });
const html = (status: number) => new Response("<html>Gateway</html>", { status, headers: { "Content-Type": "text/html" } });
const panel: ReactElement = <EmailMessageSettingsPanel />;

interface Routes {
  settings?: () => Response;
  templates?: () => Response;
  saveSettings?: () => Response;
  saveTemplate?: () => Response;
  reset?: () => Response;
  preview?: () => Response;
}

/** One route answering `answer`, the rest healthy. */
const only = (route: keyof Routes, answer: () => Response): Routes => ({ [route]: answer }) as Routes;

/** Routes each request by URL and method; anything not given answers as a healthy server would. */
function serve(routes: Routes = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/admin/email-settings") {
      return method === "GET" ? (routes.settings ?? (() => reply(200, { settings: SETTINGS })))() : (routes.saveSettings ?? (() => reply(200, { settings: SETTINGS })))();
    }
    if (url === "/api/admin/email-templates/reset") return (routes.reset ?? (() => reply(200, { reset: true })))();
    if (url === "/api/admin/email-templates/preview") return (routes.preview ?? (() => reply(200, { subject: "Hi", html: "<p>Hi</p>" })))();
    if (url === "/api/admin/email-templates") {
      return method === "GET"
        ? (routes.templates ?? (() => reply(200, { templates: [TEMPLATE], staleOverrideCount: 0 })))()
        : (routes.saveTemplate ?? (() => reply(200, { override: {} })))();
    }
    throw new Error(`Unstubbed fetch in test: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Fails every non-GET request as a dropped connection does. */
function dropWrites() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") throw new TypeError("Failed to fetch");
    return String(input) === "/api/admin/email-settings"
      ? reply(200, { settings: SETTINGS })
      : reply(200, { templates: [TEMPLATE], staleOverrideCount: 0 });
  }));
}

const toastSays = async (expected: string) => {
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expected));
  expect(mocks.toastError.mock.calls.flat().join(" ")).not.toMatch(/Forbidden|Failed to fetch/);
};
const loaded = async () => screen.findByRole("button", { name: /Save Email Settings/i });

// --- The loads ---------------------------------------------------------------
describe("the loads", () => {
  it.each(loadRefusalCases(LOAD_SETTINGS_FALLBACK, EMAIL_SETTINGS_VIEW_FORBIDDEN))("settings: %s", async (_name, answer, expected) => {
    serve({ settings: answer });
    render(panel);
    await toastSays(expected);
  });

  it.each(loadRefusalCases(LOAD_TEMPLATES_FALLBACK, EMAIL_SETTINGS_VIEW_FORBIDDEN))("templates: %s", async (_name, answer, expected) => {
    serve({ templates: answer });
    render(panel);
    await toastSays(expected);
  });

  it("shows the screen's own message, never 'Failed to fetch', when a load never gets an answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    render(panel);
    await toastSays(LOAD_SETTINGS_FALLBACK);
  });

  it("names the permission a bare 403 needs", () => {
    expect(EMAIL_SETTINGS_VIEW_FORBIDDEN).toContain("Support & System view access is required");
    expect(EMAIL_PREVIEW_FORBIDDEN).toContain("Support & System view access is required");
  });
});

// --- The three writes --------------------------------------------------------
async function saveSettings() {
  render(panel);
  fireEvent.change(await screen.findByLabelText("Club name"), { target: { value: "Typed Club Name" } });
  fireEvent.click(await loaded());
}
async function saveTemplate() {
  render(panel);
  fireEvent.change(await screen.findByLabelText("Subject"), { target: { value: "Typed subject" } });
  fireEvent.click(await screen.findByRole("button", { name: /Save Template/i }));
}
async function resetTemplate() {
  render(panel);
  fireEvent.click(await screen.findByRole("button", { name: /Restore Default/i }));
  fireEvent.click(await screen.findByRole("button", { name: "Replace with the built-in wording" }));
}

const WRITES: Array<[string, EmailWrite, keyof Routes, () => Promise<void>, string]> = [
  ["save settings", "settings", "saveSettings", saveSettings, "Club name"],
  ["save template", "template", "saveTemplate", saveTemplate, "Subject"],
  ["reset template", "reset", "reset", resetTemplate, "Subject"],
];

describe.each(WRITES)("%s", (_name, write, route, act, typedLabel) => {
  const { failed, outcome, check } = EMAIL_WRITES[write];
  const unconfirmed = unconfirmedServerWriteMessage(outcome, check);
  const unread = unverifiedWriteMessage(outcome, check);

  it.each(refusalCases(unconfirmed))("%s", async (caseName, answer, expected) => {
    serve(only(route, answer));
    await act();
    await toastSays(expected);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    // A 403 also stays on screen as the standing notice, in the same words.
    if (caseName.includes("403")) {
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(expected));
    } else {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }
  });

  it("shows a 4xx with no sentence as the panel's own failure", async () => {
    serve(only(route, () => reply(400, {})));
    await act();
    await toastSays(failed);
  });

  it("says the route's own 500 could not be confirmed, because the first of its two writes may have landed", async () => {
    serve(only(route, () => reply(500, { error: "Internal Server Error" })));
    await act();
    await toastSays(unconfirmed);
  });

  it("says a dropped connection could not be confirmed, and keeps what was typed", async () => {
    dropWrites();
    await act();
    await toastSays(unread);
    expect(mocks.toastError.mock.calls.flat().join(" ")).not.toContain(failed);
    if (write === "settings") expect(screen.getByLabelText("Club name")).toHaveValue("Typed Club Name");
    if (write === "template") expect(screen.getByLabelText(typedLabel)).toHaveValue("Typed subject");
  });

  it("keeps what was typed after a refused write", async () => {
    const calls = serve(only(route, () => reply(500, {})));
    await act();
    await toastSays(unconfirmed);
    if (write === "settings") expect(screen.getByLabelText("Club name")).toHaveValue("Typed Club Name");
    if (write === "template") expect(screen.getByLabelText("Subject")).toHaveValue("Typed subject");
    // No reload followed the refusal: only the two loads ran.
    expect(calls.mock.calls.filter(([, init]) => (init?.method ?? "GET") === "GET")).toHaveLength(2);
  });

  it("says a success whose reply cannot be read is unconfirmed, never saved, and keeps what was typed", async () => {
    const calls = serve(only(route, () => html(200)));
    await act();
    await toastSays(unread);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    if (write === "settings") expect(screen.getByLabelText("Club name")).toHaveValue("Typed Club Name");
    if (write === "template") expect(screen.getByLabelText("Subject")).toHaveValue("Typed subject");
    // Nothing reloaded over what was typed: only the two loads ran.
    expect(calls.mock.calls.filter(([, init]) => (init?.method ?? "GET") === "GET")).toHaveLength(2);
  });

  it("says so, without an error, when the route answers that it was saved", async () => {
    serve();
    await act();
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledTimes(1));
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

describe("a saved settings reply", () => {
  it("shows the server's copy of the settings", async () => {
    serve({ saveSettings: () => reply(200, { settings: { ...SETTINGS, clubName: "Server Club Name" } }) });
    await saveSettings();
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Email settings saved"));
    expect(screen.getByLabelText("Club name")).toHaveValue("Server Club Name");
  });
});

describe("a template's validation problems", () => {
  const invalid = { error: "Invalid email template", issues: [{ message: "Subject is required" }, { message: "Subject is required" }, { message: "Use {{firstName}}" }] };

  it("are listed beside the headline on a save, once each", async () => {
    serve({ saveTemplate: () => reply(400, invalid) });
    await saveTemplate();
    await toastSays("Invalid email template: Subject is required; Use {{firstName}}");
  });

  it("are listed on a preview too", async () => {
    serve({ preview: () => reply(400, invalid) });
    render(panel);
    fireEvent.click(await screen.findByRole("button", { name: /Preview/i }));
    await toastSays("Invalid email template: Subject is required; Use {{firstName}}");
  });
});

// --- The preview -------------------------------------------------------------
describe("the preview", () => {
  async function preview() {
    render(panel);
    fireEvent.click(await screen.findByRole("button", { name: /Preview/i }));
  }

  it.each(loadRefusalCases(PREVIEW_FALLBACK, EMAIL_PREVIEW_FORBIDDEN))("%s", async (_name, answer, expected) => {
    serve({ preview: answer });
    await preview();
    await toastSays(expected);
  });

  it("shows the screen's own message for a dropped connection or a reply that cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") throw new TypeError("Failed to fetch");
      return String(input) === "/api/admin/email-settings" ? reply(200, { settings: SETTINGS }) : reply(200, { templates: [TEMPLATE], staleOverrideCount: 0 });
    }));
    await preview();
    await toastSays(PREVIEW_FALLBACK);
    cleanup();
    vi.clearAllMocks();
    serve({ preview: () => html(200) });
    await preview();
    await toastSays(PREVIEW_FALLBACK);
  });

  it("shows the rendered subject for a good reply", async () => {
    serve({ preview: () => reply(200, { subject: "Rendered subject", html: "<p>Rendered body</p>" }) });
    await preview();
    expect(await screen.findByText(/Subject: Rendered subject/)).toBeInTheDocument();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

describe("the sentences an officer reads", () => {
  it("say what may have happened, that the typed text is still there, and how to check", () => {
    const sentence = (write: EmailWrite) => unconfirmedServerWriteMessage(EMAIL_WRITES[write].outcome, EMAIL_WRITES[write].check);
    expect(sentence("settings")).toBe(
      "We could not confirm whether the email settings were saved. What you typed is still in the boxes. Copy it if you need it, then reload the page to see whether it was saved.",
    );
    expect(sentence("template")).toContain("whether the email template was saved. What you typed is still in the editor.");
    expect(sentence("reset")).toContain("reset to the built-in wording. Your wording is still in the editor.");
  });
});
