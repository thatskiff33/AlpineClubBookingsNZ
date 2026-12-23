// @vitest-environment jsdom

/**
 * A refused role preview start or end reads the one way every admin write does
 * (#5347). The preview route is Full-Admin only, so a worded 403 keeps its own
 * sentence and a bare 403 says the change needs Full Admin access, never the
 * raw word "Forbidden"; a 4xx shows the route's sentence and a 5xx the hook's
 * own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsAFullAdminWrite,
} from "@/lib/__tests__/support/failed-write-cases";
import { useAdminPreviewControl } from "../use-admin-preview-control";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const FALLBACK = "Preview could not be changed.";

function Harness({ method }: { method: "POST" | "DELETE" }) {
  const { error, send } = useAdminPreviewControl();
  return (
    <div>
      <button onClick={() => void send(method, method === "POST" ? "role-1" : undefined)}>go</button>
      {error ? <p>{error}</p> : null}
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(["POST", "DELETE"] as const)("preview %s refusals", (method) => {
  async function submit(answer: () => Response | Promise<Response>) {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<Harness method={method} />);
    fireEvent.click(screen.getByRole("button", { name: "go" }));
  }

  itShowsEveryRefusal({ fallback: FALLBACK, submit });
  itWordsAFullAdminWrite({ fallback: FALLBACK, submit });
});
