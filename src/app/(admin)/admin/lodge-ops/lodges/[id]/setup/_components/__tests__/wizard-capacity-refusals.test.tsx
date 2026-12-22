// @vitest-environment jsdom

/**
 * A refused capacity save in the lodge setup wizard reads the one way every
 * admin save does (#5347): a worded 403 keeps its own sentence, a bare 403
 * shows the shared reason, a 4xx shows the route's sentence, and a 5xx or an
 * unreadable reply shows the step's own sentence.
 */

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";
import { useWizardCapacity } from "../wizard-capacity";

async function failureOf(answer: () => Response | Promise<Response>): Promise<string> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "PUT" ? answer() : Response.json({ capacity: null }),
    ),
  );
  const fail = vi.fn();
  const { result } = renderHook(() =>
    useWizardCapacity({
      lodgeId: "lodge-1",
      onFinishStep: false,
      failure: { fail, clear: vi.fn() },
      setSaving: vi.fn(),
      goNext: vi.fn(),
    }),
  );
  act(() => result.current.setCapacityInput("30"));
  await act(async () => {
    await result.current.saveCapacity();
  });
  await waitFor(() => expect(fail).toHaveBeenCalledTimes(1));
  return fail.mock.calls[0][0] as string;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("wizard capacity: a refused save", () => {
  it("keeps a worded 403's own sentence", async () => {
    expect(
      await failureOf(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 })),
    ).toBe("Confirm it's you before continuing.");
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    expect(await failureOf(bareForbiddenReply)).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("shows the route's own sentence for a 4xx", async () => {
    expect(await failureOf(() => Response.json({ error: "Capacity is too high." }, { status: 400 }))).toBe(
      "Capacity is too high.",
    );
  });

  it("shows the step's own sentence for an HTML 502", async () => {
    expect(await failureOf(() => htmlErrorPage(502))).toBe("Failed to save capacity");
  });
});
