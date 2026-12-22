// @vitest-environment jsdom

/**
 * A refused "Restore built-in boards" reads the one way every admin write does
 * (#5347): a worded 403 keeps its own sentence, a bare 403 shows the shared
 * reason (never the raw word "Forbidden"), a 4xx shows the route's sentence,
 * and a 5xx or an unreadable reply shows the page's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("@/components/confirm-dialog", () => ({
  useConfirm: () => ({ confirm: vi.fn(async () => true), prompt: vi.fn(), confirmDialog: null }),
}));

import { useRestoreBuiltInBoards } from "@/app/(admin)/admin/lodge-ops/display/templates/restore-built-ins";

function Host({ onResult }: { onResult: (message: string, restored: boolean) => void }) {
  const { run } = useRestoreBuiltInBoards({ onResult });
  return (
    <button type="button" onClick={() => void run()}>
      Restore built-in boards
    </button>
  );
}

async function refusedWith(answer: () => Response): Promise<string> {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  const onResult = vi.fn();
  render(<Host onResult={onResult} />);
  fireEvent.click(screen.getByRole("button", { name: /Restore built-in boards/ }));
  await waitFor(() => expect(onResult).toHaveBeenCalled());
  const [message, restored] = onResult.mock.calls.at(-1) as [string, boolean];
  expect(restored).toBe(false);
  return message;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Restore built-in boards: a refused restore", () => {
  it("keeps a worded 403's own sentence", async () => {
    expect(
      await refusedWith(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 })),
    ).toBe("Confirm it's you before continuing.");
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    expect(await refusedWith(bareForbiddenReply)).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("shows the route's own sentence for a 4xx", async () => {
    expect(await refusedWith(() => Response.json({ error: "Seed is locked." }, { status: 409 }))).toBe(
      "Seed is locked.",
    );
  });

  it("shows the page's own sentence for an HTML 502", async () => {
    expect(await refusedWith(() => htmlErrorPage(502))).toBe("Could not restore the built-in boards.");
  });
});
