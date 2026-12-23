// @vitest-environment jsdom

// #5347: a refused audit log load words itself the one way every admin screen
// does. A worded 403 keeps its own sentence, a bare 403 shows the page's own
// "cannot view" sentence (never the raw word "Forbidden"), a 4xx shows the
// server's sentence, and a 5xx or an unreadable reply shows "Failed to load
// audit log".

import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import AuditLogPage from "../page";

vi.mock("next/navigation", async () => {
  const { addressNavigation } = await import("@/test/own-address");
  return {
    usePathname: () => "/admin/system/audit-log",
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
    useSearchParams: () => addressNavigation.useSearchParams(),
  };
});

type Answer = () => Response | Promise<Response>;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("audit log load", () => {
  const submit = async (answer: Answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<AuditLogPage />);
  };
  itWordsABareForbiddenLoad({
    submit,
    viewForbidden:
      "Your admin role cannot view the audit log. Support view access is required. Refresh the page to see the latest permissions.",
  });
  itKeepsAWordedForbiddenLoad({ submit });
  itShowsEveryRefusal({ submit, fallback: "Failed to load audit log" });
});
