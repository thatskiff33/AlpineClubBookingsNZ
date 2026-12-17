import { useMemo, useSyncExternalStore } from "react";
import { vi, type MockInstance } from "vitest";

/**
 * Test helpers for pages that write their own query through
 * `replaceOwnSearch` (src/hooks/own-address.ts). jsdom only.
 *
 * Next patches `history.replaceState` so `usePathname` and `useSearchParams`
 * follow a native write. `addressNavigation` does the same for a test's
 * `vi.mock("next/navigation")`, so a test sees where the page lands rather
 * than only the call it made:
 *
 *   vi.mock("next/navigation", async () => ({
 *     ...(await import("@/test/own-address")).addressNavigation,
 *     useRouter: () => router,
 *   }));
 */

const listeners = new Set<() => void>();

function followHistory(): void {
  const history = window.history as History & { __followed?: true };
  if (history.__followed) return;
  history.__followed = true;
  for (const method of ["replaceState", "pushState"] as const) {
    const original = history[method].bind(history);
    // As Next's patch does: state carrying the router's own marker is taken
    // for the router's write and not reported back to it; any other state gets
    // the current entry's marker and tree copied in, and the router is told.
    history[method] = (data: unknown, unused: string, url?: string | URL | null) => {
      const marked = data as Record<string, unknown> | null | undefined;
      if (marked?.__NA || marked?._N) return original(data, unused, url);
      original(withRouterState(marked), unused, url);
      listeners.forEach((listener) => listener());
    };
  }
}

/** Next's `copyNextJsInternalHistoryState`, into a copy so a spy's recorded call stays as made. */
function withRouterState(data: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...(data ?? {}) };
  const current = window.history.state as Record<string, unknown> | null;
  if (current?.__NA) copy.__NA = current.__NA;
  if (current?.__PRIVATE_NEXTJS_INTERNALS_TREE) {
    copy.__PRIVATE_NEXTJS_INTERNALS_TREE = current.__PRIVATE_NEXTJS_INTERNALS_TREE;
  }
  return copy;
}

function subscribe(listener: () => void): () => void {
  followHistory();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `usePathname` and `useSearchParams` that read jsdom's address bar and follow it. */
export const addressNavigation = {
  usePathname: () => useSyncExternalStore(subscribe, () => window.location.pathname),
  useSearchParams: () => {
    const search = useSyncExternalStore(subscribe, () => window.location.search);
    return useMemo(() => new URLSearchParams(search), [search]);
  },
};

/**
 * Puts jsdom's address bar at `href` (a path with any query and hash), with the
 * history state a hydrated Next page has, router marker included.
 */
export function startAt(href: string): void {
  followHistory();
  window.history.replaceState({ __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: {} }, "", href);
  listeners.forEach((listener) => listener());
}

/** The query of jsdom's address bar, without its `?`. */
export function currentQuery(): string {
  return window.location.search.slice(1);
}

/**
 * Spies on `history.replaceState` and `history.pushState`, counting from this
 * call. `addresses()` lists each address replaced in, as path plus query (the
 * hash dropped), in order; `pushes` should stay uncalled, as a page writing its
 * own query never adds a Back step.
 */
export function ownAddressWrites(): {
  spy: MockInstance<History["replaceState"]>;
  pushes: MockInstance<History["pushState"]>;
  addresses: () => string[];
  last: () => string | undefined;
} {
  followHistory();
  // A spy from an earlier call is the same one: count from now.
  const spy = vi.spyOn(window.history, "replaceState");
  spy.mockClear();
  const pushes = vi.spyOn(window.history, "pushState");
  pushes.mockClear();
  const addresses = () =>
    spy.mock.calls.map(([, , url]) => {
      const parsed = new URL(String(url), window.location.href);
      return `${parsed.pathname}${parsed.search}`;
    });
  return { spy, pushes, addresses, last: () => addresses().at(-1) };
}

/**
 * Resolves once a `replaceOwnSearch` called before it has written: the writer
 * always waits one microtask (src/hooks/own-address.ts). Await it before
 * asserting a write, or that none happened.
 */
export function ownAddressSettled(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}
