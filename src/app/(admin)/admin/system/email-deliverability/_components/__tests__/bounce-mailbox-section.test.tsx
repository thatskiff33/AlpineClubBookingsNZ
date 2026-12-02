// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5517: the bounce mailbox setup card. What an officer sees with and without
 * a mailbox, what Save sends (the password only when typed), the route's
 * refusal shown in the card's words, and the Full Admin gate.
 */

const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined, roles: ["ADMIN"] }));

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "Your admin role can view this area but cannot make changes.",
  useAdminAreaEditAccess: () => access.canEdit,
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "admin-1", accessRoles: access.roles } } }),
}));

import { itWordsABareForbiddenLoad } from "@/lib/__tests__/support/failed-write-cases";
import {
  BOUNCE_MAILBOX_VIEW_FORBIDDEN_REASON,
  BounceMailboxSection,
} from "../bounce-mailbox-section";

const CONFIGURED = {
  settings: { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" },
  password: "set",
  lastCheckedAt: "2026-06-30T23:40:00.000Z",
  lastCheckOutcome: "OK",
  lastBouncesApplied: 2,
  nonBounceMessagesSeen: 0,
};
const NOT_CONFIGURED = {
  settings: null,
  password: "not-set",
  lastCheckedAt: null,
  lastCheckOutcome: null,
  lastBouncesApplied: null,
  nonBounceMessagesSeen: 0,
};

type Call = { method: string; body: Record<string, unknown> | null };

function stubApi(initial: unknown, replies: Array<{ status: number; body: unknown }> = []) {
  const calls: Call[] = [];
  let current = initial;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(String(init.body)) : null });
      const reply = method === "GET" ? { status: 200, body: current } : (replies.shift() ?? { status: 200, body: current });
      if (method !== "GET" && reply.status === 200) current = reply.body;
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

function renderSection() {
  return render(<BounceMailboxSection />);
}

beforeEach(() => {
  vi.unstubAllGlobals();
  access.canEdit = true;
  access.roles = ["ADMIN"];
});

describe("BounceMailboxSection", () => {
  it("says no mailbox is set up, and sets one up with its password", async () => {
    const calls = stubApi(NOT_CONFIGURED, [{ status: 200, body: { ...CONFIGURED, lastCheckedAt: null, lastCheckOutcome: null } }]);
    renderSection();
    expect(await screen.findByText("No bounce mailbox is set up, so bounces are not read.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Mail server (IMAP)"), { target: { value: "mail.club.example.org" } });
    fireEvent.change(screen.getByLabelText("User name"), { target: { value: "bounces@club.example.org" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse" } });
    fireEvent.click(save);

    await screen.findByText("Bounce mailbox saved. It is read within 30 minutes.");
    expect(calls.find((call) => call.method === "PUT")?.body).toEqual({
      host: "mail.club.example.org",
      port: 993,
      tls: "IMPLICIT",
      username: "bounces@club.example.org",
      folder: "INBOX",
      password: "correct horse",
    });
    expect(screen.getByText("Not checked yet. The first check runs within 30 minutes.")).toBeInTheDocument();
  });

  it("shows the saved mailbox and its last check, never a password", async () => {
    stubApi(CONFIGURED);
    renderSection();
    expect(await screen.findByDisplayValue("mail.club.example.org")).toBeDisabled();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.getByText(/^Last checked .*: read the mailbox, 2 bounces applied\.$/)).toBeInTheDocument();
  });

  it("says how many messages in the mailbox were not bounce reports, and nothing when there were none", async () => {
    stubApi({ ...CONFIGURED, nonBounceMessagesSeen: 14 });
    const { unmount } = renderSection();
    expect(
      await screen.findByText("14 messages in this mailbox were not bounce reports. They were left as they were."),
    ).toBeInTheDocument();
    unmount();

    stubApi({ ...CONFIGURED, nonBounceMessagesSeen: 1 });
    const one = renderSection();
    expect(await screen.findByText("1 message in this mailbox was not a bounce report. It was left as it was.")).toBeInTheDocument();
    one.unmount();

    stubApi(CONFIGURED);
    renderSection();
    await screen.findByText(/^Last checked /);
    expect(screen.queryByText(/not a bounce report|not bounce reports/)).not.toBeInTheDocument();
  });

  it("shows a failed check as a warning in plain words", async () => {
    stubApi({ ...CONFIGURED, lastCheckOutcome: "SIGN_IN_FAILED" });
    renderSection();
    expect(await screen.findByText(/could not sign in: check the user name and password\.$/)).toBeInTheDocument();
  });

  it("sends no password when the box is left empty, so the saved one is kept", async () => {
    const calls = stubApi(CONFIGURED);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "Bounces" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(calls.find((call) => call.method === "PUT")?.body).not.toHaveProperty("password");
  });

  it("shows the route's reason when it refuses the server", async () => {
    stubApi(CONFIGURED, [
      { status: 400, body: { error: "The mail server must be a public server, not this machine or a private network address." } },
    ]);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Mail server (IMAP)"), { target: { value: "10.0.0.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("The mail server must be a public server, not this machine or a private network address."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("is view-only for an admin who is not a Full Admin", async () => {
    access.roles = ["ADMIN_BOOKINGS"];
    stubApi(CONFIGURED);
    renderSection();
    expect(await screen.findByText(/Only a Full Admin can/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn off bounce reading" })).not.toBeInTheDocument();
  });

  it("turns bounce reading off after a confirmation", async () => {
    const calls = stubApi(CONFIGURED, [{ status: 200, body: NOT_CONFIGURED }]);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Turn off bounce reading" }));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await screen.findByText("Bounce reading turned off and the password removed.");
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
    expect(screen.getByText("No bounce mailbox is set up, so bounces are not read.")).toBeInTheDocument();
  });
});

describe("BounceMailboxSection: a refused load (#5347)", () => {
  itWordsABareForbiddenLoad({
    submit: async (answer) => {
      vi.stubGlobal("fetch", vi.fn(async () => answer()));
      renderSection();
    },
    viewForbidden: BOUNCE_MAILBOX_VIEW_FORBIDDEN_REASON,
  });
});
