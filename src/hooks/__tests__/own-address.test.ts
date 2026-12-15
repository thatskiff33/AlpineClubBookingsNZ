// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { replaceOwnSearch, searchOf } from "@/hooks/own-address";
import { ownAddressSettled, ownAddressWrites, startAt } from "@/test/own-address";

beforeEach(() => {
  startAt("/admin/payments");
});

describe("replaceOwnSearch", () => {
  it("writes the query onto the browser's own path, keeping the hash and any non-router state", async () => {
    startAt("/finance/payments#row-3");
    History.prototype.replaceState.call(window.history, { kept: 1 }, "", window.location.href);
    const writes = ownAddressWrites();
    replaceOwnSearch(new URLSearchParams({ status: "SUCCEEDED", page: "2" }));
    await ownAddressSettled();
    expect(window.location.pathname).toBe("/finance/payments");
    expect(window.location.search).toBe("?status=SUCCEEDED&page=2");
    expect(window.location.hash).toBe("#row-3");
    expect(window.history.state).toEqual({ kept: 1 });
    expect(writes.spy).toHaveBeenCalledTimes(1);
  });

  // Next's patched `replaceState` passes state carrying its marker straight
  // through, so the router (and `useSearchParams`) would never see the move.
  it("leaves the router's markers for the router to copy back, so it hears of the write", async () => {
    startAt("/admin/payments");
    History.prototype.replaceState.call(
      window.history,
      { __NA: true, _N: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: [] }, kept: 1 },
      "",
      window.location.href,
    );
    const writes = ownAddressWrites();
    replaceOwnSearch("page=2");
    await ownAddressSettled();
    expect(writes.spy).toHaveBeenCalledTimes(1);
    expect(writes.spy.mock.calls[0][0]).toEqual({
      __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: [] },
      kept: 1,
    });
    expect(window.history.state).toMatchObject({ __NA: true, kept: 1 });
  });

  // On a full load a page's first effects run before Next's root effect
  // patches `replaceState`. Something else may already wrap it (Sentry's
  // history breadcrumbs, from src/instrumentation-client.ts), so the write
  // cannot tell Next's patch by the function: it always waits.
  it("waits for the router's patch even when a foreign wrapper is on replaceState first", async () => {
    startAt("/admin/payments");
    const history = window.history as unknown as Record<string, unknown>;
    const patched = history.replaceState;
    const native = History.prototype.replaceState;
    history.replaceState = function foreign(this: History, ...args: Parameters<History["replaceState"]>) {
      return native.apply(window.history, args);
    };
    try {
      replaceOwnSearch("page=2");
      expect(window.location.search).toBe("");
      history.replaceState = patched;
      const writes = ownAddressWrites();
      await ownAddressSettled();
      expect(writes.addresses()).toEqual(["/admin/payments?page=2"]);
      expect(writes.spy.mock.calls[0][0]).not.toHaveProperty("__NA");
      expect(window.history.state).toHaveProperty("__NA", true);
    } finally {
      history.replaceState = patched;
    }
  });

  // Were the router never to hear (no patch, only a foreign wrapper), the
  // entry must keep `__NA`: Next reloads the page on Back to an entry without it.
  it("puts the router's markers back when nothing copied them", async () => {
    startAt("/admin/payments");
    const history = window.history as unknown as Record<string, unknown>;
    const patched = history.replaceState;
    const native = History.prototype.replaceState;
    history.replaceState = function foreign(this: History, ...args: Parameters<History["replaceState"]>) {
      return native.apply(window.history, args);
    };
    try {
      replaceOwnSearch("page=2");
      await ownAddressSettled();
      expect(window.location.search).toBe("?page=2");
      expect(window.history.state).toHaveProperty("__NA", true);
      expect(window.history.state).toHaveProperty("__PRIVATE_NEXTJS_INTERNALS_TREE");
    } finally {
      history.replaceState = patched;
    }
  });

  it("does not add a history entry, so Back leaves the page as before", async () => {
    const before = window.history.length;
    replaceOwnSearch("tab=changes");
    await ownAddressSettled();
    expect(window.location.search).toBe("?tab=changes");
    expect(window.history.length).toBe(before);
  });

  it("drops the `?` when the query is empty", async () => {
    startAt("/admin/payments?page=2");
    replaceOwnSearch("");
    await ownAddressSettled();
    expect(window.location.href).toBe(`${window.location.origin}/admin/payments`);
  });

  it.each([
    ["the same query", "/admin/payments?tab=a&page=2", "tab=a&page=2"],
    ["the same query, encoded differently", "/admin/payments?q=a%20b", "q=a+b"],
    ["no query", "/admin/payments", new URLSearchParams()],
  ])("writes nothing when the address already has %s", async (_label, href, params) => {
    startAt(href);
    const writes = ownAddressWrites();
    replaceOwnSearch(params);
    await ownAddressSettled();
    expect(writes.spy).not.toHaveBeenCalled();
  });

  it("writes the same parameters in another order, as the caller's order is the address", async () => {
    startAt("/admin/payments?page=2&tab=a");
    const writes = ownAddressWrites();
    replaceOwnSearch("tab=a&page=2");
    await ownAddressSettled();
    expect(writes.addresses()).toEqual(["/admin/payments?tab=a&page=2"]);
  });
});

describe("searchOf", () => {
  it.each([
    ["/admin/payments", ""],
    ["/admin/payments?", ""],
    ["/admin/payments?b=1&a=2", "b=1&a=2"],
    ["/admin/payments?q=a%20b#top", "q=a+b"],
    ["?tab=x", "tab=x"],
  ])("reads the query of %s", (href, expected) => {
    expect(searchOf(href)).toBe(expected);
  });
});
