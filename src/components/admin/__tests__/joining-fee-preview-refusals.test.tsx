// @vitest-environment jsdom

/**
 * A refused joining fee preview reads the one way every admin screen does
 * (#5347). The route needs Finance view access: a worded 403 keeps its own
 * sentence, a bare 403 shows the preview's own "cannot view" sentence, never the
 * raw word "Forbidden", a 4xx shows the route's sentence and a 5xx, or a request
 * that never gets an answer, the preview's own message. Wording only: the
 * request is the one the preview always made.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { useJoiningFeePreview } from "@/components/admin/joining-fee-preview";

const VIEW_FORBIDDEN =
  "Your admin role cannot view the default joining fee. Finance view access is required. Refresh the page to see the latest permissions.";

function Preview() {
  const state = useJoiningFeePreview({ pathId: "member-1", enabled: true });
  // The hint wraps the sentence in prose, so the test reads the sentence itself.
  return state.loading ? <p>Loading</p> : <p data-testid="settled">{state.error}</p>;
}

async function load(answer: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async () => answer());
  vi.stubGlobal("fetch", fetchMock);
  render(<Preview />);
  await screen.findByTestId("settled");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Joining fee preview: a refused load", () => {
  itWordsABareForbiddenLoad({ submit: load, viewForbidden: VIEW_FORBIDDEN });
  itKeepsAWordedForbiddenLoad({ submit: load });
  itShowsEveryRefusal({ fallback: "Failed to load default", submit: load });
});
