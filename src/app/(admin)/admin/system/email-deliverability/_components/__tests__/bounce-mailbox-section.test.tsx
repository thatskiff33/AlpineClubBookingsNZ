// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5517: the bounce mailbox setup card. What an officer sees with and without
 * a mailbox, what Save sends (the password only when typed), the route's
 * refusal shown in the card's words, and the Full Admin gate.
 */

const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined, roles: ["ADMIN"], preview: null as unknown }));

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "Your admin role can view this area but cannot make changes.",
  useAdminAreaEditAccess: () => access.canEdit,
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "admin-1", accessRoles: access.roles } } }),
}));
// A role preview: a preview is never of Full Admin, whoever is signed in.
vi.mock("@/components/admin/admin-preview-provider", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/components/admin/admin-preview-provider")),
  useAdminPreviewMatrix: () => access.preview,
}));

import { itWordsABareForbiddenLoad } from "@/lib/__tests__/support/failed-write-cases";
import {
  BOUNCE_MAILBOX_GOOGLE_ACCESS,
  BOUNCE_MAILBOX_NO_REDIRECT_URI_ERROR,
  BOUNCE_MAILBOX_SIGN_IN_ERRORS,
  UNSAVED_GOOGLE_ACCESS,
} from "@/lib/email/bounce-mailbox-oauth-shared";
import { BOUNCE_MAILBOX_NOT_READ, type BounceMailboxNotReadReason } from "@/lib/email/bounce-mailbox-settings-shared";
import {
  BOUNCE_MAILBOX_VIEW_FORBIDDEN_REASON,
  BounceMailboxSection,
} from "../bounce-mailbox-section";
import { adminHref } from "@/lib/admin-hubs";
import { REAUTH_REQUIRED_CODE } from "@/lib/recent-auth";

const REDIRECT_URI = "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback";
const CONFIGURED = {
  settings: { host: "mail.club.example.org", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" },
  signIn: "PASSWORD",
  password: "set",
  oauth: null,
  oauthRedirectUri: REDIRECT_URI,
  pendingSignIn: false,
  lastCheckedAt: "2026-06-30T23:40:00.000Z",
  lastCheckOutcome: "OK",
  lastBouncesApplied: 2,
  nonBounceMessagesSeen: 0,
  notReadBecause: null,
};
const NOT_CONFIGURED = {
  settings: null,
  signIn: "PASSWORD",
  password: "not-set",
  oauth: null,
  oauthRedirectUri: REDIRECT_URI,
  pendingSignIn: false,
  lastCheckedAt: null,
  lastCheckOutcome: null,
  lastBouncesApplied: null,
  nonBounceMessagesSeen: 0,
  notReadBecause: null,
};

type Call = { url: string; method: string; body: Record<string, unknown> | null };

function stubApi(initial: unknown, replies: Array<{ status: number; body: unknown }> = []) {
  const calls: Call[] = [];
  let current = initial;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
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
  access.preview = null;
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

    await screen.findByText("Bounce mailbox saved.");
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

  /** ALP-1181 (INV-INT-057): only the club's live site reads the mailbox, and any other says why it does not. */
  describe("on a site that does not read the mailbox", () => {
    const REASONS = Object.keys(BOUNCE_MAILBOX_NOT_READ) as BounceMailboxNotReadReason[];
    const GOOGLE_MAILBOX = {
      ...CONFIGURED,
      signIn: "GOOGLE",
      password: "not-set",
      oauth: { clientId: "client-id", tenant: null, access: "set" },
    };

    it.each(REASONS)("says why beside a saved mailbox: %s", async (notReadBecause) => {
      for (const mailbox of [CONFIGURED, GOOGLE_MAILBOX]) {
        stubApi({ ...mailbox, notReadBecause });
        const { unmount } = renderSection();
        expect(await screen.findByText(BOUNCE_MAILBOX_NOT_READ[notReadBecause])).toBeInTheDocument();
        expect(screen.getByText(/^Last checked /)).toBeInTheDocument();
        unmount();
      }
    });

    it("promises no check there, before a first one or after a save", async () => {
      const mailbox = { ...CONFIGURED, lastCheckedAt: null, lastCheckOutcome: null, notReadBecause: "copy" };
      stubApi(mailbox, [{ status: 200, body: mailbox }]);
      renderSection();
      expect(await screen.findByText("Not checked yet.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      fireEvent.change(screen.getByLabelText("Folder"), { target: { value: "Bounces" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Bounce mailbox saved.")).toBeInTheDocument();
      expect(screen.queryByText(/within 30 minutes/)).not.toBeInTheDocument();
    });

    it("says so while a first mailbox is being set up, and not on a card nobody uses", async () => {
      stubApi({ ...NOT_CONFIGURED, notReadBecause: "copy" });
      renderSection();
      await screen.findByText("No bounce mailbox is set up, so bounces are not read.");
      expect(screen.queryByText(BOUNCE_MAILBOX_NOT_READ.copy)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Set up" }));
      expect(screen.getByText(BOUNCE_MAILBOX_NOT_READ.copy)).toBeInTheDocument();
    });

    it("says nothing on the live site", async () => {
      stubApi(CONFIGURED);
      renderSection();
      await screen.findByText(/^Last checked /);
      for (const reason of REASONS) expect(screen.queryByText(BOUNCE_MAILBOX_NOT_READ[reason])).not.toBeInTheDocument();
    });

    it("tells each site what to do, and the live site how to say it is one", () => {
      expect(BOUNCE_MAILBOX_NOT_READ.copy).toContain("Nothing needs doing on a copy.");
      expect(BOUNCE_MAILBOX_NOT_READ.copy).toContain("mark the live site's bounce reports as read");
      // Environment Safety opens for a Full Admin only, and this card is read by others.
      expect(BOUNCE_MAILBOX_NOT_READ.copy).toContain("ask a Full Admin to open Admin");
      for (const reason of ["declaration_missing", "declaration_invalid"] as const) {
        expect(BOUNCE_MAILBOX_NOT_READ[reason]).toContain("APP_ENVIRONMENT_ROLE=production");
      }
      // The declaration may be right already, so this one does not send anyone to change it.
      expect(BOUNCE_MAILBOX_NOT_READ.override_unreadable).not.toContain("APP_ENVIRONMENT_ROLE");
      expect(BOUNCE_MAILBOX_NOT_READ.override_unreadable).toContain("tries again");
    });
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
    await screen.findByText("Bounce reading turned off and the saved password or sign-in removed.");
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
    expect(screen.getByText("No bounce mailbox is set up, so bounces are not read.")).toBeInTheDocument();
  });
});

/** ALP-1172: what became of a Google sign-in's access once it was removed or replaced. */
describe("BounceMailboxSection after a Google sign-in is removed", () => {
  const REMOVE_IT_YOURSELF = /^Google did not confirm .* Remove it yourself: .*myaccount\.google\.com\/permissions/;

  /** What the card is announcing as an alert: its live regions are always there, empty until used. */
  const alerts = () => screen.getAllByRole("alert").flatMap((region) => region.textContent || []);

  async function turnOffNow() {
    fireEvent.click(await screen.findByRole("button", { name: "Turn off bounce reading" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
  }
  async function savePassword() {
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  }

  async function turnOff(googleAccess: unknown) {
    stubApi(CONFIGURED, [{ status: 200, body: { ...NOT_CONFIGURED, googleAccess } }]);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Turn off bounce reading" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await screen.findByText("Bounce reading turned off and the saved password or sign-in removed.");
  }

  it("says bounce reading is off, and as an alert that the access must be removed at Google by hand", async () => {
    await turnOff("not-confirmed");
    expect(alerts()).toEqual([expect.stringMatching(REMOVE_IT_YOURSELF)]);
  });

  it("says Google confirmed, without an alert", async () => {
    await turnOff("cancelled");
    expect(screen.getByText(BOUNCE_MAILBOX_GOOGLE_ACCESS.cancelled)).toBeInTheDocument();
    expect(alerts()).toEqual([]);
  });

  /** An alert's text ends with its own Dismiss button. */
  const announced = (...messages: string[]) => messages.map((message) => `${message}Dismiss`);
  const dismiss = (message: string) => fireEvent.click(within(screen.getByText(message)).getByRole("button", { name: "Dismiss" }));

  // On the live site, with its role undeclared or unreadable, that access stays live until someone removes it.
  it("says Google was not asked as an alert, which the next change keeps until it is dismissed", async () => {
    stubApi(CONFIGURED, [
      { status: 200, body: { ...CONFIGURED, googleAccess: "not-live-site" } },
      { status: 200, body: { ...NOT_CONFIGURED, googleAccess: null } },
    ]);
    renderSection();
    await savePassword();
    await screen.findByText("Bounce mailbox saved.");
    expect(alerts()).toEqual(announced(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-live-site"]));
    await turnOffNow();
    await screen.findByText("Bounce reading turned off and the saved password or sign-in removed.");
    expect(alerts()).toEqual(announced(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-live-site"]));
    dismiss(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-live-site"]);
    expect(alerts()).toEqual([]);
  });

  it("does not say Google confirmed beside an alert that access may be left", async () => {
    stubApi(CONFIGURED, [
      { status: 200, body: { ...CONFIGURED, googleAccess: "not-confirmed" } },
      { status: 200, body: { ...NOT_CONFIGURED, googleAccess: "cancelled" } },
    ]);
    renderSection();
    await savePassword();
    await screen.findByText("Bounce mailbox saved.");
    await turnOffNow();
    await screen.findByText("Bounce reading turned off and the saved password or sign-in removed.");
    expect(alerts()).toEqual(announced(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-confirmed"]));
    expect(screen.queryByText(BOUNCE_MAILBOX_GOOGLE_ACCESS.cancelled)).not.toBeInTheDocument();
  });

  it("keeps both instructions when Google was not asked once and did not confirm the next time, each dismissed on its own", async () => {
    stubApi(CONFIGURED, [
      { status: 200, body: { ...CONFIGURED, googleAccess: "not-live-site" } },
      { status: 200, body: { ...NOT_CONFIGURED, googleAccess: "not-confirmed" } },
    ]);
    renderSection();
    await savePassword();
    await screen.findByText("Bounce mailbox saved.");
    await turnOffNow();
    await screen.findByText("Bounce reading turned off and the saved password or sign-in removed.");
    expect(alerts()).toEqual(announced(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-confirmed"], BOUNCE_MAILBOX_GOOGLE_ACCESS["not-live-site"]));
    dismiss(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-confirmed"]);
    expect(alerts()).toEqual(announced(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-live-site"]));
  });

  // "__proto__" is on every object: looked up unchecked, it is a sentence that is not one.
  it.each([null, "<b>anything</b>", "__proto__"])("says nothing of Google for %s", async (googleAccess) => {
    await turnOff(googleAccess);
    expect(screen.queryByText(/earlier access|anything/)).not.toBeInTheDocument();
  });

  it("says so after a password save replaces the sign-in", async () => {
    stubApi(CONFIGURED, [{ status: 200, body: { ...CONFIGURED, googleAccess: "not-confirmed" } }]);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Bounce mailbox saved.");
    expect(alerts()).toEqual([expect.stringMatching(REMOVE_IT_YOURSELF)]);
  });

  it.each([
    ["has nothing to say of Google", null],
    ["had its own Google access cancelled", "cancelled"],
  ])("keeps the instruction, until it is dismissed, when the next change %s", async (_label, googleAccess) => {
    stubApi(CONFIGURED, [
      { status: 200, body: { ...CONFIGURED, googleAccess: "not-confirmed" } },
      { status: 200, body: { ...NOT_CONFIGURED, googleAccess } },
    ]);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Bounce mailbox saved.");
    fireEvent.click(screen.getByRole("button", { name: "Turn off bounce reading" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await screen.findByText("Bounce reading turned off and the saved password or sign-in removed.");
    expect(alerts()).toEqual([expect.stringMatching(REMOVE_IT_YOURSELF)]);
    fireEvent.click(within(screen.getByText(REMOVE_IT_YOURSELF)).getByRole("button", { name: "Dismiss" }));
    expect(alerts()).toEqual([]);
  });

  it("shows Google's answer, and that the save went through, when the card cannot be read again after it", async () => {
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return Response.json({ googleAccess: "not-confirmed" });
        reads += 1;
        return reads === 1 ? Response.json(CONFIGURED) : Response.json({ error: "Unavailable" }, { status: 503 });
      }),
    );
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(REMOVE_IT_YOURSELF)).toBeInTheDocument();
    expect(await screen.findByText("The bounce mailbox was saved, but this card could not be read again. Follow any Google instruction shown here, then reload the page.")).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  /**
   * The change is made, but its answer is lost: a retry would find nothing
   * left to cancel, so what became of the access must be looked up.
   */
  function loseTheAnswer(answer: () => Promise<Response>, after: unknown = NOT_CONFIGURED) {
    let changed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method) {
          changed = true;
          return answer();
        }
        return Response.json(changed ? after : CONFIGURED);
      }),
    );
  }
  const LOST = [
    ["the connection drops", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the proxy times out", async () => new Response("<html>504</html>", { status: 504 })],
    ["the answer is cut short", async () => new Response('{"googleAc', { status: 200 })],
  ] as const;
  const UNANSWERED =
    "The site could not confirm whether this change was made. If it removed a Google sign-in, the audit log says which account and whether Google confirmed that its access is cancelled. With no entry saying so, treat it as not confirmed. Follow any Google instruction shown here, then reload the page and check what this card shows before you try again.";

  it.each(LOST)("reads the card again and points to the audit log when %s during a turn-off", async (_label, answer) => {
    loseTheAnswer(answer);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Turn off bounce reading" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(await screen.findByText(UNANSWERED)).toBeInTheDocument();
    // The mailbox is gone, so there is nothing to turn off a second time.
    expect(screen.getByText("No bounce mailbox is set up, so bounces are not read.")).toBeInTheDocument();
    expect(screen.queryByText(/Failed to turn off|Bounce reading turned off/)).not.toBeInTheDocument();
  });

  it("asks for a new confirmation when the card, read again, shows the turn-off was not made", async () => {
    loseTheAnswer(LOST[0][1], CONFIGURED);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Turn off bounce reading" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await screen.findByText(UNANSWERED);
    expect(screen.getByRole("button", { name: "Turn off bounce reading" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn off" })).not.toBeInTheDocument();
  });

  it.each(LOST)("does not call a save failed, and points to the audit log, when %s", async (_label, answer) => {
    loseTheAnswer(answer);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(UNANSWERED)).toBeInTheDocument();
    expect(screen.queryByText(/Failed to save|Bounce mailbox saved/)).not.toBeInTheDocument();
  });

  /** Back from a Google sign-in that replaced another account, with Google's answer about that one on screen. */
  async function returnFromSignIn(googleAccess: "cancelled" | "not-confirmed") {
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxConnected=GOOGLE&bounceMailboxGoogleAccess=${googleAccess}`);
    loseTheAnswer(LOST[0][1]);
    renderSection();
    await screen.findByText(BOUNCE_MAILBOX_GOOGLE_ACCESS[googleAccess]);
  }
  async function turnOffUnanswered() {
    fireEvent.click(await screen.findByRole("button", { name: "Turn off bounce reading" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await screen.findByText(UNANSWERED);
  }
  async function saveUnanswered() {
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new password" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(UNANSWERED);
  }

  it.each([
    ["turn-off", turnOffUnanswered],
    ["save", saveUnanswered],
  ])("does not leave an earlier 'Google confirmed' beside a %s that got no answer", async (_label, change) => {
    await returnFromSignIn("cancelled");
    await change();
    expect(screen.queryByText(BOUNCE_MAILBOX_GOOGLE_ACCESS.cancelled)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Signed in with/)).not.toBeInTheDocument();
  });

  it("keeps an earlier instruction to remove access when the next change gets no answer", async () => {
    await returnFromSignIn("not-confirmed");
    await turnOffUnanswered();
    expect(screen.getByText(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-confirmed"])).toBeInTheDocument();
  });

  it.each(["changed-google", "no-address-google"] as const)("shows how to remove the access Google gave to a sign-in that ended %s", async (code) => {
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxError=${code}`);
    stubApi(CONFIGURED);
    renderSection();
    expect(await screen.findByText(/remove your club's app from the account at myaccount\.google\.com\/permissions\.$/)).toBeInTheDocument();
  });

  /** Back from a sign-in that ended `code`, with its own message on screen. */
  async function returnFromLostSignIn(code: "changed" | "changed-google" | "no-address-google") {
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxError=${code}`);
    renderSection();
    await screen.findByText(BOUNCE_MAILBOX_SIGN_IN_ERRORS[code]);
  }

  // The turn-off worked, so "someone else changed it, try again" would now be untrue; the access is still at Google.
  it.each([
    ["only the instruction about its Google access stays", "changed-google", [UNSAVED_GOOGLE_ACCESS]],
    ["only the instruction about its Google access stays", "no-address-google", [UNSAVED_GOOGLE_ACCESS]],
    ["nothing stays when Google gave no access", "changed", []],
  ] as const)("after a turn-off, of a lost sign-in's messages %s (%s)", async (_label, code, left) => {
    stubApi(CONFIGURED, [{ status: 200, body: { ...NOT_CONFIGURED, googleAccess: "cancelled" } }]);
    await returnFromLostSignIn(code);
    expect(alerts()).toEqual(announced(BOUNCE_MAILBOX_SIGN_IN_ERRORS[code], ...left));
    await turnOffNow();
    await screen.findByText(BOUNCE_MAILBOX_GOOGLE_ACCESS.cancelled);
    expect(alerts()).toEqual(announced(...left));
    if (left.length > 0) dismiss(UNSAVED_GOOGLE_ACCESS);
    expect(alerts()).toEqual([]);
  });

  it("keeps that instruction when the lost sign-in's own message is dismissed", async () => {
    stubApi(CONFIGURED);
    await returnFromLostSignIn("changed-google");
    dismiss(BOUNCE_MAILBOX_SIGN_IN_ERRORS["changed-google"]);
    expect(alerts()).toEqual(announced(UNSAVED_GOOGLE_ACCESS));
  });

  it.each([
    ["is refused", { status: 400, body: { error: "Enter the client id of your app registration, without spaces." } }, true],
    // With no dialog mounted, the check answers as it does when cancelled.
    ["has its identity check cancelled", { status: 403, body: { code: REAUTH_REQUIRED_CODE, error: "Confirm it's you" } }, true],
    ["succeeds", { status: 200, body: { authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth" } }, false],
  ] as const)("when the next sign-in %s, the instruction for the lost one stays: %s", async (_label, reply, stays) => {
    stubApi(CONFIGURED, [reply]);
    await returnFromLostSignIn("changed-google");
    const assign = vi.fn();
    const realLocation = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { href: realLocation.href, assign } });
    try {
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      fireEvent.click(screen.getByLabelText("Google Workspace or Gmail"));
      fireEvent.change(screen.getByLabelText("Client id"), { target: { value: "123.apps.googleusercontent.com" } });
      const start = screen.getByRole("button", { name: "Sign in with Google Workspace or Gmail" });
      fireEvent.click(start);
      if (stays) await waitFor(() => expect(start).toBeEnabled());
      else await waitFor(() => expect(assign).toHaveBeenCalled());
      expect(screen.queryAllByText(UNSAVED_GOOGLE_ACCESS)).toHaveLength(stays ? 1 : 0);
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: realLocation });
    }
  });

  it("keeps the instruction when only the sign-in's own message is dismissed", async () => {
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxConnected=GOOGLE&bounceMailboxGoogleAccess=not-confirmed`);
    stubApi(CONFIGURED);
    renderSection();
    const signedIn = await screen.findByText(/^Signed in with/);
    fireEvent.click(within(signedIn).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/^Signed in with/)).not.toBeInTheDocument();
    expect(alerts()).toEqual([expect.stringMatching(REMOVE_IT_YOURSELF)]);
  });

  // An app in another Google Cloud project keeps its access, whatever Google says of the one now dropped.
  it.each([
    ["Google confirmed", "cancelled", ["cancelled", "kept-same-account"], []],
    ["Google did not confirm", "not-confirmed", ["not-confirmed", "kept-same-account"], ["not-confirmed"]],
    ["nothing was at Google", null, ["kept-same-account"], []],
  ] as const)("keeps what to do about the app before the last sign-in, without an alert, after a turn-off where %s", async (_label, answer, shown, alerted) => {
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxConnected=GOOGLE&bounceMailboxGoogleAccess=kept-same-account`);
    stubApi(CONFIGURED, [{ status: 200, body: { ...NOT_CONFIGURED, googleAccess: answer } }]);
    renderSection();
    await turnOffNow();
    await screen.findByText("Bounce reading turned off and the saved password or sign-in removed.");
    const onShow = () => Object.entries(BOUNCE_MAILBOX_GOOGLE_ACCESS).flatMap(([code, text]) => (screen.queryByText(text) ? [code] : []));
    expect(onShow()).toEqual(shown);
    expect(alerts()).toEqual(announced(...alerted.map((code) => BOUNCE_MAILBOX_GOOGLE_ACCESS[code])));
    dismiss(BOUNCE_MAILBOX_GOOGLE_ACCESS["kept-same-account"]);
    expect(onShow()).toEqual(shown.filter((code) => code !== "kept-same-account"));
  });

  it.each([
    ["shows it beside a sign-in this tab started", true, "kept-same-account", BOUNCE_MAILBOX_GOOGLE_ACCESS["kept-same-account"]],
    ["ignores a crafted link's", false, "kept-same-account", null],
    ["ignores a code it does not know,", true, "%3Cb%3Eanything%3C%2Fb%3E", null],
    ["ignores a name every object has,", true, "__proto__", null],
  ])("%s callback result", async (_label, startedHere, code, shown) => {
    if (startedHere) window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    else window.sessionStorage.clear();
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxConnected=GOOGLE&bounceMailboxGoogleAccess=${code}`);
    stubApi(CONFIGURED);
    renderSection();
    await screen.findByDisplayValue("mail.club.example.org");
    if (shown) expect(screen.getByText(shown)).toBeInTheDocument();
    else expect(screen.queryByText(/earlier access|anything/)).not.toBeInTheDocument();
    expect(window.location.search).toBe("");
  });
});

/** #5518 review: a sign-in started and never finished, with no mailbox named, still holds a client secret. */
describe("BounceMailboxSection with an unfinished sign-in and no mailbox", () => {
  const UNFINISHED = { ...NOT_CONFIGURED, pendingSignIn: true };

  it("says so, and cancels it after a confirmation, through the turn-off request", async () => {
    const calls = stubApi(UNFINISHED, [{ status: 200, body: NOT_CONFIGURED }]);
    renderSection();
    expect(await screen.findByText(/A Google or Microsoft sign-in was started and not finished\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn off bounce reading" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel the unfinished sign-in" }));
    expect(screen.getByText("Cancel the unfinished sign-in and remove the client secret saved for it?")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    await screen.findByText("The unfinished sign-in was cancelled and the client secret saved for it removed.");
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([{ url: "/api/admin/email-bounce-mailbox", method: "DELETE", body: null }]);
    expect(screen.queryByText(/was started and not finished/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel the unfinished sign-in" })).not.toBeInTheDocument();
  });

  it("offers nothing to cancel when no sign-in is left unfinished", async () => {
    stubApi(NOT_CONFIGURED);
    renderSection();
    await screen.findByText("No bounce mailbox is set up, so bounces are not read.");
    expect(screen.queryByRole("button", { name: "Cancel the unfinished sign-in" })).not.toBeInTheDocument();
  });

  it.each([
    ["an admin who is not a Full Admin", () => (access.roles = ["ADMIN_BOOKINGS"])],
    ["a view-only admin", () => (access.canEdit = false)],
    ["a Full Admin previewing another role", () => (access.preview = { support: "edit" })],
  ])("offers no cancel to %s", async (_label, arrange) => {
    arrange();
    stubApi(UNFINISHED);
    renderSection();
    await screen.findByText(/was started and not finished/);
    expect(screen.queryByRole("button", { name: "Cancel the unfinished sign-in" })).not.toBeInTheDocument();
  });
});

/** #5518: a Google Workspace or Gmail, or Microsoft 365 or Outlook, mailbox. */
describe("BounceMailboxSection with a Google or Microsoft sign-in", () => {
  const originalLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  const SIGNED_IN = {
    ...CONFIGURED,
    settings: { host: "imap.gmail.com", port: 993, tls: "IMPLICIT", username: "bounces@club.example.org", folder: "INBOX" },
    signIn: "GOOGLE",
    password: "not-set",
    oauth: { clientId: "123.apps.googleusercontent.com", tenant: null, access: "set" },
  };

  beforeEach(() => {
    assign = vi.fn();
    Object.defineProperty(window, "location", { configurable: true, value: { ...originalLocation, href: originalLocation.href, assign } });
  });

  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
  });

  it("shows the provider, the mailbox and the app, never a secret", async () => {
    stubApi(SIGNED_IN);
    renderSection();
    expect(await screen.findByText("Google Workspace or Gmail")).toBeInTheDocument();
    expect(screen.getByText("bounces@club.example.org")).toBeInTheDocument();
    expect(screen.getByText("123.apps.googleusercontent.com")).toBeInTheDocument();
    expect(screen.getByText("Saved")).toBeInTheDocument();
    expect(screen.queryByLabelText("Mail server (IMAP)")).not.toBeInTheDocument();
  });

  it("asks for a new sign-in, not a password, when the access has lapsed", async () => {
    stubApi({ ...SIGNED_IN, lastCheckOutcome: "SIGN_IN_FAILED" });
    renderSection();
    expect(await screen.findByText(/the access was removed or has expired, so sign in again/)).toBeInTheDocument();
  });

  it("starts a Microsoft sign-in with the club's app, then goes to the provider", async () => {
    const calls = stubApi(NOT_CONFIGURED, [{ status: 200, body: { authorizationUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1" } }]);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
    fireEvent.click(screen.getByLabelText("Microsoft 365 or Outlook"));
    expect(screen.getByText(REDIRECT_URI)).toBeInTheDocument();
    const signIn = screen.getByRole("button", { name: "Sign in with Microsoft 365 or Outlook" });
    expect(signIn).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Client id"), { target: { value: "0000-app" } });
    fireEvent.change(screen.getByLabelText("Client secret"), { target: { value: "app secret" } });
    fireEvent.change(screen.getByLabelText("Directory (tenant) id or domain"), { target: { value: "club.onmicrosoft.com" } });
    fireEvent.click(signIn);

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?x=1"));
    expect(window.sessionStorage.getItem("bounce-mailbox-sign-in-started")).toBe("1");
    expect(calls.find((call) => call.method === "POST")).toEqual({
      url: "/api/admin/email-bounce-mailbox/sign-in",
      method: "POST",
      body: { provider: "MICROSOFT", clientId: "0000-app", tenant: "club.onmicrosoft.com", folder: "INBOX", clientSecret: "app secret" },
    });
  });

  it("shows the route's reason and stays on the page when the sign-in cannot start", async () => {
    stubApi(NOT_CONFIGURED, [{ status: 400, body: { error: "Enter the client id of your app registration, without spaces." } }]);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
    fireEvent.click(screen.getByLabelText("Google Workspace or Gmail"));
    fireEvent.change(screen.getByLabelText("Client id"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with Google Workspace or Gmail" }));
    expect(await screen.findByText("Enter the client id of your app registration, without spaces.")).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  it("shows the callback's result in its own words, and only for a code it knows", async () => {
    // The real location here: the result is read from the address and taken out of it.
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxError=token-refused`);
    stubApi(SIGNED_IN);
    renderSection();
    expect(
      await screen.findByText(
        "The provider would not finish the sign-in. Check the client id, client secret and redirect address in your app registration.",
      ),
    ).toBeInTheDocument();
    expect(window.location.search).toBe("");

    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxError=%3Cb%3Eanything%3C%2Fb%3E`);
    stubApi(SIGNED_IN);
    renderSection();
    await screen.findAllByText("Google Workspace or Gmail");
    expect(screen.queryByText(/anything/)).not.toBeInTheDocument();
  });

  it("says a reloaded sign-in is still finishing, not that someone else changed the mailbox (#5518 review)", async () => {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxError=in-progress`);
    stubApi(SIGNED_IN);
    renderSection();
    expect(await screen.findByText("This sign-in is already finishing. Reload the page to see the result.")).toBeInTheDocument();
    expect(screen.queryByText(/Someone else changed/)).not.toBeInTheDocument();
  });

  it("says nothing was connected for a crafted link this tab did not start", async () => {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    window.sessionStorage.clear();
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxConnected=GOOGLE`);
    stubApi(NOT_CONFIGURED);
    renderSection();
    expect(await screen.findByText("No bounce mailbox is set up, so bounces are not read.")).toBeInTheDocument();
    expect(screen.queryByText(/Signed in with/)).not.toBeInTheDocument();
    expect(window.location.search).toBe("");
  });

  it("forgets a sign-in this tab never came back from, so a crafted link opened later is not taken for its result", async () => {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    // The tab went to the provider once, and the person came back some other way.
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}`);
    stubApi(NOT_CONFIGURED);
    const first = renderSection();
    await screen.findByText("No bounce mailbox is set up, so bounces are not read.");
    expect(window.sessionStorage.getItem("bounce-mailbox-sign-in-started")).toBeNull();
    first.unmount();

    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxConnected=GOOGLE`);
    stubApi(NOT_CONFIGURED);
    renderSection();
    await screen.findByText("No bounce mailbox is set up, so bounces are not read.");
    expect(screen.queryByText(/Signed in with/)).not.toBeInTheDocument();
  });

  it("says why a sign-in cannot start, and offers none, while the site has no public address", async () => {
    stubApi({ ...NOT_CONFIGURED, oauthRedirectUri: null });
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
    fireEvent.click(screen.getByLabelText("Google Workspace or Gmail"));
    expect(screen.getByText(BOUNCE_MAILBOX_NO_REDIRECT_URI_ERROR)).toBeInTheDocument();
    expect(screen.queryByText(/localhost/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Client id"), { target: { value: "123.apps.googleusercontent.com" } });
    expect(screen.getByRole("button", { name: "Sign in with Google Workspace or Gmail" })).toBeDisabled();
  });

  it("offers to keep the saved secret for the app already connected, reading its client id as the server does", async () => {
    stubApi(SIGNED_IN);
    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Client id"), { target: { value: "  123.apps.googleusercontent.com " } });
    expect(screen.getByText("A client secret is saved. Leave this empty to keep it.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Client id"), { target: { value: "another-app" } });
    expect(screen.getByText("Needed to sign in. It is saved and never shown again.")).toBeInTheDocument();
  });

  it("confirms a sign-in this tab started", async () => {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    window.sessionStorage.setItem("bounce-mailbox-sign-in-started", "1");
    window.history.replaceState(null, "", `${adminHref("email-deliverability")}?bounceMailboxConnected=GOOGLE`);
    stubApi(SIGNED_IN);
    renderSection();
    expect(await screen.findByText("Signed in with Google Workspace or Gmail.")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("bounce-mailbox-sign-in-started")).toBeNull();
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
