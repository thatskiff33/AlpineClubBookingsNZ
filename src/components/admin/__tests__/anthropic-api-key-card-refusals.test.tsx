// @vitest-environment jsdom

/**
 * A refused API key save reads the one way every admin write does (#5347). The
 * credentials route is Full-Admin only, so a worded 403 keeps its own sentence
 * and a bare 403 says the change needs Full Admin access, never the raw word
 * "Forbidden"; a 4xx shows the route's sentence and a 5xx the card's own
 * message. The typed key is never read back or shown.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsAFullAdminWrite,
} from "@/lib/__tests__/support/failed-write-cases";
import { AnthropicApiKeyCard } from "../anthropic-api-key-card";

const session = vi.hoisted(() => ({
  current: {
    data: { user: { accessRoles: ["ADMIN"], canLogin: true } },
    status: "authenticated",
  },
}));
vi.mock("next-auth/react", () => ({ useSession: () => session.current }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const FALLBACK = "Could not store the API key.";

async function save(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<AnthropicApiKeyCard slot="assistant" initialState="not_configured" keySetAt={null} />);
  fireEvent.change(screen.getByLabelText("API key"), {
    target: { value: "sk-ant-FAKE-test-only-0000000000" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save API key" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("anthropic api key card refusals", () => {
  itShowsEveryRefusal({ fallback: FALLBACK, submit: save });
  itWordsAFullAdminWrite({ fallback: FALLBACK, submit: save });
});
