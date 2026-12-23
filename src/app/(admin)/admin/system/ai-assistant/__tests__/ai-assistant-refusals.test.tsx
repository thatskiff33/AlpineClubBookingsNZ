// @vitest-environment jsdom

// #5347: a refused spend-cap load or save and a refused usage load word
// themselves the one way every admin screen does. A worded 403 keeps its own
// sentence, a bare 403 shows the shared reason on a save and the card's own
// "cannot view" sentence on a load (never the raw word "Forbidden"), a 4xx
// shows the server's sentence, and a 5xx or an unreadable reply shows the
// card's own message.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { AiAssistantClient } from "../ai-assistant-client";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { accessRoles: ["FULL_ADMIN"] } },
    status: "authenticated",
  }),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
  useFullAdminEditAccess: () => true,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/access-roles", () => ({ isFullAdmin: () => true }));

type Answer = () => Response | Promise<Response>;

const usage = {
  budget: { limitCents: 1000, warningThresholds: [0.7, 0.85, 0.95] },
  month: {
    month: "2026-07",
    requestCount: 1,
    failedCount: 0,
    inputTokens: 1,
    outputTokens: 1,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    costCents: 10,
    usagePercent: 0.01,
    budgetStatus: "healthy",
  },
  recentFailures: [],
  bySurface: [],
};

/** Every request answers success except the one under test, answered by `answer`. */
function stubFetch(refuse: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (refuse(url, method)) return answer();
      if (url.includes("/ai-assistant/usage")) return Response.json(usage);
      if (url.includes("/ai-assistant/settings")) return Response.json({ monthlyBudgetCents: 1000 });
      return Response.json({ ok: true });
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("spend cap load", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url, method) => url.includes("/ai-assistant/settings") && method === "GET", answer);
    render(<AiAssistantClient initialKeyState="saved" keySetAt={null} />);
  };
  itWordsABareForbiddenLoad({
    submit,
    viewForbidden:
      "Your admin role cannot view the spend cap. Support view access is required. Refresh the page to see the latest permissions.",
  });
  itKeepsAWordedForbiddenLoad({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not load the spend cap." });
});

describe("spend cap save", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url, method) => url.includes("/ai-assistant/settings") && method === "PUT", answer);
    render(<AiAssistantClient initialKeyState="saved" keySetAt={null} />);
    const input = (await screen.findByLabelText(/Monthly cap/i)) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("10.00"));
    fireEvent.change(input, { target: { value: "12.00" } });
    fireEvent.click(screen.getByRole("button", { name: "Save spend cap" }));
  };
  itWordsA403Save({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not save the spend cap." });
});

describe("usage load", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url) => url.includes("/ai-assistant/usage"), answer);
    render(<AiAssistantClient initialKeyState="saved" keySetAt={null} />);
  };
  itWordsABareForbiddenLoad({
    submit,
    viewForbidden:
      "Your admin role cannot view AI usage. Support view access is required. Refresh the page to see the latest permissions.",
  });
  itKeepsAWordedForbiddenLoad({ submit });
  itShowsEveryRefusal({ submit, fallback: "Could not load AI usage." });
});
