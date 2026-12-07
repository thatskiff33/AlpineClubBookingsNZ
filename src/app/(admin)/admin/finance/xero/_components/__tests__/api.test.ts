/**
 * `fetchJson` hands a refused reply's status and parsed body to its caller
 * (#5752): the Account Mappings panel reads a refused save from them through
 * the shared rule (`saveRefusalFromBody`), not from the sentence's wording.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchJson, XeroRequestError, XERO_ACTION_NETWORK_ERROR } from "../api";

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
