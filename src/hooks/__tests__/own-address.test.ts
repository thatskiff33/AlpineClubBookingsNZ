// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { replaceOwnSearch, searchOf } from "@/hooks/own-address";
import { ownAddressWrites, startAt } from "@/test/own-address";

beforeEach(() => {
  startAt("/admin/payments");
});

describe("replaceOwnSearch", () => {
  it("writes the query onto the browser's own path, keeping the hash and history state", () => {
    startAt("/finance/payments#row-3");
    window.history.replaceState({ kept: 1 }, "", window.location.href);
    const writes = ownAddressWrites();
    replaceOwnSearch(new URLSearchParams({ status: "SUCCEEDED", page: "2" }));
    expect(window.location.pathname).toBe("/finance/payments");
    expect(window.location.search).toBe("?status=SUCCEEDED&page=2");
    expect(window.location.hash).toBe("#row-3");
    expect(window.history.state).toEqual({ kept: 1 });
    expect(writes.spy).toHaveBeenCalledTimes(1);
  });

  // Next's patched `replaceState` passes state carrying its marker straight
  // through, so the router (and `useSearchParams`) would never see the move.
  it("leaves the router's markers for the router to copy back, so it hears of the write", () => {
    startAt("/admin/payments");
    window.history.replaceState(
      { __NA: true, _N: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: [] }, kept: 1 },
      "",
      window.location.href,
    );
    const writes = ownAddressWrites();
    replaceOwnSearch("page=2");
    expect(writes.spy).toHaveBeenCalledTimes(1);
    expect(writes.spy.mock.calls[0][0]).toEqual({
      __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: [] },
      kept: 1,
    });
  });

  // On a full load a page's first effects run before Next's root effect
  // patches `replaceState`; the write waits for it rather than going unheard.
  it("waits for the router's patch when called before it is in place", async () => {
    startAt("/admin/payments");
    const history = window.history as unknown as Record<string, unknown>;
    const patched = history.replaceState;
    delete history.replaceState;
    try {
      replaceOwnSearch("page=2");
      expect(window.location.search).toBe("");
      history.replaceState = patched;
      const writes = ownAddressWrites();
      await Promise.resolve();
      expect(writes.addresses()).toEqual(["/admin/payments?page=2"]);
      expect(writes.spy.mock.calls[0][0]).not.toHaveProperty("__NA");
    } finally {
      history.replaceState = patched;
    }
  });

  it("keeps the router's markers when no router ever patches history", async () => {
    startAt("/admin/payments");
    const history = window.history as unknown as Record<string, unknown>;
    const patched = history.replaceState;
    delete history.replaceState;
    try {
      replaceOwnSearch("page=2");
      await Promise.resolve();
      expect(window.location.search).toBe("?page=2");
      expect(window.history.state).toHaveProperty("__NA", true);
    } finally {
      history.replaceState = patched;
    }
  });

  it("does not add a history entry, so Back leaves the page as before", () => {
    const before = window.history.length;
    replaceOwnSearch("tab=changes");
    expect(window.history.length).toBe(before);
  });

  it("drops the `?` when the query is empty", () => {
    startAt("/admin/payments?page=2");
    replaceOwnSearch("");
    expect(window.location.href).toBe(`${window.location.origin}/admin/payments`);
  });

  it.each([
    ["the same query", "/admin/payments?tab=a&page=2", "tab=a&page=2"],
    ["the same query, encoded differently", "/admin/payments?q=a%20b", "q=a+b"],
    ["no query", "/admin/payments", new URLSearchParams()],
  ])("writes nothing when the address already has %s", (_label, href, params) => {
    startAt(href);
    const writes = ownAddressWrites();
    replaceOwnSearch(params);
    expect(writes.spy).not.toHaveBeenCalled();
  });

  it("writes the same parameters in another order, as the caller's order is the address", () => {
    startAt("/admin/payments?page=2&tab=a");
    const writes = ownAddressWrites();
    replaceOwnSearch("tab=a&page=2");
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
