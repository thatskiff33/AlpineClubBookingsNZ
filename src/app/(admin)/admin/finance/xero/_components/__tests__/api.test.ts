/**
 * `fetchJson` hands a refused reply's status and parsed body to its caller
 * (#5752): the Account Mappings panel reads a refused save from them through
 * the shared rule (`saveRefusalFromBody`), not from the sentence's wording.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { XERO_VIEW_FORBIDDEN } from "../../../_lib/finance-refusals";
import { fetchJson, postJson, XeroRequestError, XERO_ACTION_NETWORK_ERROR } from "../api";

function refusedWith(response: Response): Promise<unknown> {
  vi.stubGlobal("fetch", vi.fn(async () => response));
  return fetchJson("/api/admin/xero/account-mappings", { method: "PUT" }, "Failed to save mappings").then(
    () => {
      throw new Error("the request was not refused");
    },
    (error: unknown) => error,
  );
}

describe("fetchJson — a refused reply", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carries the status and the parsed body beside the route's sentence", async () => {
    const body = { error: "Two-factor verification required", key: "hutFeeRefunds" };
    const error = await refusedWith(Response.json(body, { status: 403 }));

    expect(error).toBeInstanceOf(XeroRequestError);
    expect(error).toMatchObject({ message: body.error, status: 403, body });
  });

  it("carries the status with a null body when the reply is not JSON, worded by the fallback", async () => {
    const error = await refusedWith(new Response("<html>Bad gateway</html>", { status: 502 }));

    expect(error).toBeInstanceOf(XeroRequestError);
    expect(error).toMatchObject({ message: "Failed to save mappings", status: 502, body: null });
  });

  it("a request that got no reply is not a refused reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    const error = await fetchJson("/api/admin/xero/items").catch((caught: unknown) => caught);

    expect(error).not.toBeInstanceOf(XeroRequestError);
    expect(error).toMatchObject({ message: XERO_ACTION_NETWORK_ERROR });
  });
});

/**
 * A refused reply reads as every admin screen reads one (#5347): a worded 403
 * keeps its sentence, a bare 403 is the shared save reason on a write and a
 * view sentence on a read (never the raw word "Forbidden"), a 4xx shows the
 * route's sentence, and a 5xx the route worded keeps it (Xero's `clientMessage`).
 */
describe("fetchJson — the wording of a refusal (#5347)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function refusal(url: string, init: RequestInit | undefined, response: Response): Promise<string> {
    vi.stubGlobal("fetch", vi.fn(async () => response));
    const error = await fetchJson(url, init, "Fallback sentence").catch((caught: unknown) => caught);
    return (error as Error).message;
  }

  const worded = "Confirm it's you before continuing.";
  const bare = () => Response.json({ error: "Forbidden" }, { status: 403 });

  it("keeps a worded 403's own sentence on a write and on a read", async () => {
    expect(await refusal("/api/admin/xero/sync-contacts", { method: "POST" }, Response.json({ error: worded }, { status: 403 }))).toBe(worded);
    expect(await refusal("/api/admin/xero/health", undefined, Response.json({ error: worded }, { status: 403 }))).toBe(worded);
  });

  it("shows the shared reason for a bare 403 on a write, never the raw word", async () => {
    expect(await refusal("/api/admin/xero/sync-contacts", { method: "POST" }, bare())).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("names Finance view for a bare 403 on a Xero read, and no area for another route's read", async () => {
    expect(await refusal("/api/admin/xero/health", undefined, bare())).toBe(XERO_VIEW_FORBIDDEN);
    expect(XERO_VIEW_FORBIDDEN).toContain("Finance view");
    const other = await refusal("/api/admin/members?q=ri", undefined, bare());
    expect(other).toMatch(/cannot view this/);
    expect(other).not.toMatch(/Forbidden|Finance/);
  });

  it("shows the route's sentence for a 4xx, and a Xero route's worded 5xx", async () => {
    expect(await refusal("/api/admin/xero/force-sync", { method: "POST" }, Response.json({ error: "Name is required" }, { status: 400 }))).toBe("Name is required");
    const unavailable = "Xero is temporarily unavailable (HTTP 503). Try again shortly.";
    expect(await refusal("/api/admin/xero/sync-contacts", { method: "POST" }, Response.json({ error: unavailable }, { status: 502 }))).toBe(unavailable);
    const busy = "Another update is in progress — try again shortly.";
    expect(await refusal("/api/admin/xero/stripe-postings", { method: "PUT" }, Response.json({ error: busy }, { status: 503 }))).toBe(busy);
  });

  it("shows the caller's own message for any other 5xx, never the route's text", async () => {
    const internal = Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 });
    expect(await refusal("/api/admin/xero/force-sync", { method: "POST" }, internal)).toBe("Fallback sentence");
    expect(await refusal("/api/admin/xero/health", undefined, Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }))).toBe("Fallback sentence");
  });

  it("shows the caller's own message for an unreadable page, and the `message` key before it for a 4xx", async () => {
    expect(await refusal("/api/admin/xero/health", undefined, new Response("<html>Bad gateway</html>", { status: 502 }))).toBe("Fallback sentence");
    expect(await refusal("/api/admin/xero/health", undefined, Response.json({ message: "Xero says no" }, { status: 409 }))).toBe("Xero says no");
  });

  it("words a POST helper's refusal as a write", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => bare()));
    const error = await postJson("/api/admin/xero/sync-contacts", {}, "Sync failed").catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
  });
});
