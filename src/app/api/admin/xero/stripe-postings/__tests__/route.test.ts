/**
 * `/api/admin/xero/stripe-postings` (#4997 PR 2b): the Stripe fee and payout
 * posting settings. Reading them, and previewing a start date, needs
 * `finance:view` and is counted per officer because a preview reads Xero;
 * saving needs `finance:edit`, so a view-only officer is refused before the
 * writer is reached. The save's own rules are the settings module's
 * (`stripe-xero-posting-settings.test.ts`); here they are passed through.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { financeAdminSession, readOnlyAdminSession } from "@/lib/__tests__/helpers/admin-area-gate-sessions";

const h = vi.hoisted(() => ({
  auth: vi.fn(),
  rate: vi.fn(),
  view: vi.fn(),
  preview: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("@/lib/__tests__/helpers/require-admin-mock")).evaluateRequireAdminMock,
  requireActiveSessionUser: async () => null,
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: h.rate,
  rateLimitedResponse: () => new Response("Too many requests", { status: 429 }),
}));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/stripe-xero-posting-settings", () => ({
  readStripeXeroPostingSettingsView: h.view,
  previewStripeXeroPostings: h.preview,
  saveStripeXeroPostingSettings: h.save,
}));

import { GET, PUT } from "@/app/api/admin/xero/stripe-postings/route";
import { NextRequest } from "next/server";

const URL = "http://localhost/api/admin/xero/stripe-postings";
const get = (query = "") => new NextRequest(`${URL}${query}`);
const put = (body: unknown) => new NextRequest(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const VIEW = { released: true, postFrom: null, stripeContact: null, checks: [], feeTaxTreatment: "STRIPE_FEES" };
/** A Xero contact id is a GUID; the route lets nothing else through to a Xero URL. */
const CONTACT = "6d42f03b-181f-43e3-93fb-2025c012de92";
const LOADED = { postFrom: null, stripeContactId: CONTACT };
const SWITCH_ON = { postFrom: "2026-06-01", stripeContactId: CONTACT, confirmed: true, previewDigest: "a".repeat(64), loaded: LOADED };

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { ...financeAdminSession.user, id: "treasurer" } });
  h.rate.mockResolvedValue({ success: true });
  h.view.mockResolvedValue(VIEW);
  h.preview.mockResolvedValue({ digest: "d" });
  h.save.mockResolvedValue({ ok: true, changed: true, postFrom: "2026-06-01", stripeContactId: CONTACT });
});

describe("GET /api/admin/xero/stripe-postings", () => {
  it("returns the settings to a view-only finance officer, with no preview unless a start date is asked for", async () => {
    h.auth.mockResolvedValue(readOnlyAdminSession);
    const response = await GET(get());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ settings: VIEW });
    expect(h.preview).not.toHaveBeenCalled();
  });

  it("previews the start date and contact asked for, without reading the settings (and Xero's contact) again", async () => {
    const response = await GET(get(`?postFrom=2026-06-01&stripeContactId=${CONTACT}`));
    expect(await response.json()).toEqual({ preview: { digest: "d" } });
    expect(h.preview).toHaveBeenCalledWith({ postFrom: "2026-06-01", stripeContactId: CONTACT });
    expect(h.view).not.toHaveBeenCalled();
  });

  // "." and ".." would turn Xero's "this contact" address into its contact list, whose first row is someone else.
  it.each([".", "..", "contact-stripe", `${CONTACT}/history`, "c".repeat(101)])("refuses a contact id that is not a Xero id before previewing: %s", async (id) => {
    const response = await GET(get(`?postFrom=2026-06-01&stripeContactId=${encodeURIComponent(id)}`));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Choose the contact again." });
    expect(h.preview).not.toHaveBeenCalled();
  });

  it("previews with no contact when none is sent, and refuses a start date that is not a real day", async () => {
    await GET(get("?postFrom=2026-06-01"));
    expect(h.preview).toHaveBeenCalledWith({ postFrom: "2026-06-01", stripeContactId: null });
    const response = await GET(get("?postFrom=2026-02-30"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Choose a real date to preview from." });
  });

  it("counts each read against the officer's own budget, and reads nothing once it is spent", async () => {
    await GET(get());
    expect(h.rate).toHaveBeenCalledWith({ id: "xero-stripe-postings", limit: 30, windowSeconds: 60 }, "treasurer");
    h.rate.mockResolvedValue({ success: false });
    h.view.mockClear();
    expect((await GET(get("?postFrom=2026-06-01"))).status).toBe(429);
    expect(h.view).not.toHaveBeenCalled();
    expect(h.preview).not.toHaveBeenCalled();
  });

  it("refuses an admin with no finance access", async () => {
    h.auth.mockResolvedValue({ user: { id: "content", role: "USER", accessRoles: [{ role: "ADMIN_CONTENT" }] } });
    expect((await GET(get())).status).toBe(403);
    expect(h.view).not.toHaveBeenCalled();
  });
});

describe("PUT /api/admin/xero/stripe-postings", () => {
  it("refuses a view-only officer with 403 before the writer is reached", async () => {
    h.auth.mockResolvedValue(readOnlyAdminSession);
    const response = await PUT(put(SWITCH_ON));
    expect(response.status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it("saves for a finance officer, naming who saved", async () => {
    const request = put(SWITCH_ON);
    const response = await PUT(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ changed: true, postFrom: "2026-06-01", stripeContactId: CONTACT });
    expect(h.save).toHaveBeenCalledWith({ ...SWITCH_ON, actingMemberId: "treasurer", request });
  });

  it("reads a missing tick as not ticked and a missing digest as none, and a null start date as switching off", async () => {
    await PUT(put({ postFrom: null, stripeContactId: null, loaded: LOADED }));
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ postFrom: null, stripeContactId: null, confirmed: false, previewDigest: null, loaded: LOADED }));
  });

  it("switches posting off over a contact id stored by hand, keeping that id, but never lets one in otherwise", async () => {
    const handStored = { postFrom: "2026-06-01", stripeContactId: "contact-stripe" };
    const response = await PUT(put({ postFrom: null, stripeContactId: "contact-stripe", loaded: handStored }));
    expect(response.status).toBe(200);
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ postFrom: null, stripeContactId: "contact-stripe", loaded: handStored }));
    h.save.mockClear();
    // Kept while switching on, or new while switching off: either would reach Xero later, so it must be a Xero id.
    expect((await PUT(put({ ...SWITCH_ON, stripeContactId: "contact-stripe", loaded: handStored }))).status).toBe(400);
    expect((await PUT(put({ postFrom: null, stripeContactId: "contact-other", loaded: handStored }))).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each([
    [400, "Set these first: Stripe supplier contact."],
    [409, "What would post has changed since the preview was read. Read the new preview, then save again."],
    [503, "Xero's tax settings could not be checked. Try again."],
  ])("passes a %i refusal through with its reasons", async (status, reason) => {
    h.save.mockResolvedValue({ ok: false, status, error: reason, reasons: [reason] });
    const response = await PUT(put(SWITCH_ON));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: reason, reasons: [reason] });
  });

  it.each([
    [{ ...SWITCH_ON, postFrom: "2026-02-30" }],
    [{ ...SWITCH_ON, postFrom: "1 June" }],
    [{ ...SWITCH_ON, enabled: true }],
    [{ stripeContactId: CONTACT, loaded: LOADED }],
    [{ ...SWITCH_ON, stripeContactId: "." }],
    [{ ...SWITCH_ON, stripeContactId: "contact-stripe" }],
    // Without what the screen read, the writer could not tell a stale screen from a current one.
    [{ postFrom: null, stripeContactId: null }],
    [{ ...SWITCH_ON, loaded: { postFrom: "June", stripeContactId: null } }],
    [{ ...SWITCH_ON, confirmed: "yes" }],
  ])("refuses a malformed body: %j", async (body) => {
    const response = await PUT(put(body));
    expect(response.status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it("counts a save against the same budget as the reads, and saves nothing once it is spent", async () => {
    h.rate.mockResolvedValue({ success: false });
    expect((await PUT(put(SWITCH_ON))).status).toBe(429);
    expect(h.rate).toHaveBeenCalledWith({ id: "xero-stripe-postings", limit: 30, windowSeconds: 60 }, "treasurer");
    expect(h.save).not.toHaveBeenCalled();
  });

  it("answers 503 when another save holds the one settings row", async () => {
    h.save.mockRejectedValue(Object.assign(new Error("could not serialize access"), { code: "P2034" }));
    const response = await PUT(put(SWITCH_ON));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Another update is in progress — try again shortly." });
  });

  it("does not swallow any other failure", async () => {
    h.save.mockRejectedValue(new Error("database is down"));
    await expect(PUT(put(SWITCH_ON))).rejects.toThrow("database is down");
  });
});
