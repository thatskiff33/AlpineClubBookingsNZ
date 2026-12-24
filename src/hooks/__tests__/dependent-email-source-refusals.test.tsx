// @vitest-environment jsdom

/**
 * A refused check of where a dependent's notifications would go reads the one
 * way every admin load does (#5347). `GET /api/admin/members/[id]/dependent-email-source`
 * needs Membership view: a worded 403 keeps its sentence, a bare 403 says the
 * admin role cannot check it (never the raw word), a 4xx keeps the route's
 * sentence, and a server fault, a lost connection or a reply that is not JSON
 * shows the screen's own message. The last matters most: `{ source: null }` is
 * a real answer ("nobody can receive club email"), so an unreadable 200 must not
 * be taken for it.
 */

import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEPENDENT_EMAIL_SOURCE_VIEW_FORBIDDEN,
  useDependentEmailSource,
} from "@/hooks/use-dependent-email-source";
import { htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

const FALLBACK = "Could not check where notifications would go";

async function check(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  const { result } = renderHook(() => useDependentEmailSource("parent-1"));
  await waitFor(() => expect(result.current.status).not.toBe("loading"));
  return result.current;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useDependentEmailSource: a refused check", () => {
  it("says the admin role cannot check it for a bare 403, never the raw word", async () => {
    const state = await check(() => Response.json({ error: "Forbidden" }, { status: 403 }));

    expect(state).toMatchObject({ status: "error", error: DEPENDENT_EMAIL_SOURCE_VIEW_FORBIDDEN });
    expect(state.error).toContain("Membership view access is required");
  });

  it("keeps a worded 403's own sentence", async () => {
    const state = await check(() =>
      Response.json({ error: "Two-factor verification required" }, { status: 403 }),
    );

    expect(state).toMatchObject({ status: "error", error: "Two-factor verification required" });
  });

  it("keeps the route's sentence for a 404", async () => {
    const state = await check(() => Response.json({ error: "Member not found" }, { status: 404 }));

    expect(state).toMatchObject({ status: "error", error: "Member not found" });
  });

  it.each([
    ["a 500 with internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 })],
    ["an HTML 502", () => htmlErrorPage(502)],
    ["a request that never gets an answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 200 that is not JSON", () => new Response("<html></html>", { status: 200 })],
  ])("shows the screen's own message for %s", async (_name, answer) => {
    const state = await check(answer);

    expect(state).toMatchObject({ status: "error", error: FALLBACK });
  });

  it("still reads a real answer of nobody as ready with no source", async () => {
    const state = await check(() => Response.json({ source: null }));

    expect(state).toMatchObject({ status: "ready", source: null });
  });
});
