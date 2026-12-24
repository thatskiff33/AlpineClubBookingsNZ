// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("@/hooks/use-effective-is-full-admin", () => ({ useEffectiveIsFullAdmin: () => true }));

import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";
import { MIROTALK_CREDENTIAL_KEYS, MIROTALK_CREDENTIAL_LABELS, type MirotalkConfigurationStatus } from "@/lib/mirotalk-settings-shared";
import { VideoMeetingsSetup } from "../video-meetings-setup";
import {
  VIDEO_MEETING_CLEAR_FAILED,
  VIDEO_MEETING_STORE_FAILED,
  videoMeetingServerUnconfirmed,
  videoMeetingUnconfirmed,
} from "../video-meetings-refusals";

/**
 * #5347 step 13: storing and clearing a host sign-in value (Full Admin only) read
 * a refused request the one shared way. A worded 403 keeps its sentence, a bare
 * 403 says the write needs Full Admin access (never "Forbidden"), a 4xx shows the
 * route's sentence (the out-of-date 409 included), and any server fault or dropped
 * connection says the result could not be confirmed, because the route's 500 can
 * follow a committed write. No message ever holds the typed value: the tests type
 * an obviously fake one and check it never appears.
 *
 * MUTATION PROOF. Put `throw new Error(data?.error ?? "Could not store that
 * value.")` back in either handler and its bare 403, its 5xx and its dropped
 * connection cases fail.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const FAKE_VALUE = "fake-value-for-tests-only-0000";
const KEY = MIROTALK_CREDENTIAL_KEYS.jwtKey;
const LABEL = MIROTALK_CREDENTIAL_LABELS[KEY];
const field = { effective: "https://meet.example.org", source: "derived" as const, problem: null };
const status: MirotalkConfigurationStatus = {
  baseUrl: field,
  presenter: field,
  tokenLifetime: field,
  tokenMintable: false,
  secrets: Object.values(MIROTALK_CREDENTIAL_KEYS).map((key) => ({
    key,
    source: key === KEY ? ("database" as const) : ("unset" as const),
    version: key === KEY ? "version-1" : null,
    updatedAt: key === KEY ? "2026-06-30T00:00:00.000Z" : null,
    needsReentry: false,
  })),
};
const panel: ReactElement = (
  <VideoMeetingsSetup
    initialStatus={status}
    initialSettings={{ baseUrl: "", presenterEnabled: null, tokenLifetime: "" }}
    initialSettingsUpdatedAt={null}
  />
);

const reply = (status: number, body: unknown) => Response.json(body, { status });
const html = (status: number) => new Response("<html>Gateway</html>", { status, headers: { "Content-Type": "text/html" } });

/** Answers the credentials write with `answer`; any status read after it is a fresh status. */
function serve(answer: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (url: string) => (String(url).includes("/credentials") ? answer() : reply(200, { status, settingsUpdatedAt: null })));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function store() {
  render(panel);
  const input = screen.getByLabelText(new RegExp(LABEL));
  fireEvent.change(input, { target: { value: FAKE_VALUE } });
  fireEvent.click(input.closest("div.space-y-2")!.querySelector("button")!);
}
async function clear() {
  render(panel);
  fireEvent.click(await screen.findByRole("button", { name: "Clear" }));
}

const says = async (expected: string) => {
  const alert = await screen.findByRole("alert");
  await waitFor(() => expect(alert).toHaveTextContent(expected));
  expect(alert.textContent).not.toMatch(/Forbidden|Failed to fetch/);
  expect(alert.textContent).not.toContain(FAKE_VALUE);
};

const WORDED_403 = "Full admin access is required.";
const STALE_409 = "Somebody else changed the signing key first, so this change was not applied. Reload the page to see what is stored now.";

describe.each([
  ["storing a value", store, "store", VIDEO_MEETING_STORE_FAILED],
  ["clearing a value", clear, "clear", VIDEO_MEETING_CLEAR_FAILED],
] as const)("%s", (_name, act, action, failed) => {
  const unconfirmed = videoMeetingServerUnconfirmed(KEY, action);

  it.each([
    ["a worded 403 keeps its own sentence", () => reply(403, { error: WORDED_403 }), WORDED_403],
    ["a bare 403 says the write needs Full Admin access, not 'Forbidden'", () => reply(403, { error: "Forbidden" }), ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE],
    ["a 403 page that is not JSON says the same", () => html(403), ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE],
    ["the out-of-date 409 keeps the route's sentence", () => reply(409, { error: STALE_409 }), STALE_409],
    ["a 400 with no sentence shows the screen's own failure", () => reply(400, {}), failed],
    ["a 500 says the result could not be confirmed, not the route's text", () => reply(500, { error: "Could not store that value." }), unconfirmed],
    ["an unreadable 502 says the result could not be confirmed", () => html(502), unconfirmed],
  ])("%s", async (_case, answer, expected) => {
    serve(answer);
    await act();
    await says(expected);
  });

  it("says a dropped connection could not be confirmed, never failed or 'Failed to fetch'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await act();
    await says(videoMeetingUnconfirmed(KEY, action));
    expect(screen.getByRole("alert").textContent).not.toContain(failed);
  });
});

describe("the sentences name the value by its label only", () => {
  it("say what may have happened and to check the badge", () => {
    expect(videoMeetingServerUnconfirmed(KEY, "store")).toBe(
      "We could not confirm whether the signing key was stored. Reload the page: the badge beside the value shows whether it is stored, before you try again.",
    );
    expect(videoMeetingUnconfirmed(KEY, "clear")).toContain("whether the signing key was cleared");
  });
});

describe("a successful write", () => {
  it("stores, clears the box and says so, without an error", async () => {
    serve(() => reply(200, { ok: true, key: KEY, warning: null }));
    await store();
    expect(await screen.findByText(`${LABEL} stored.`)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText(new RegExp(LABEL))).toHaveValue("");
  });

  it("keeps a weak-key warning the route words", async () => {
    serve(() => reply(200, { ok: true, key: KEY, warning: "The signing key is only 5 characters long." }));
    await store();
    expect(await screen.findByText("The signing key is only 5 characters long.")).toBeInTheDocument();
  });

  it("does not report a failed status reload as a failed write", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/credentials")) return reply(200, { ok: true });
      throw new TypeError("Failed to fetch");
    }));
    await store();
    expect(await screen.findByText(`${LABEL} stored.`)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
