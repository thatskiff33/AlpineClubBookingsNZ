import "@testing-library/jest-dom/vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

type Answer = () => Response | Promise<Response>;

const WORDED_403 = "Password change required";

/**
 * A list that got no answer never reads as an empty one (#5347). `load` renders
 * the screen and starts the read, with `answer` as its reply. The alert must
 * carry the reason (`viewForbidden` for a bare 403, a worded 403's own words,
 * `failed` for a fault or a 2xx that is not the list, `dropped` for no answer)
 * and none of the replies may show `empty`. A true empty list shows no alert.
 */
export function itNeverReadsAFailedListAsEmpty({
  load,
  key,
  viewForbidden,
  failed,
  dropped = failed,
  empty,
}: {
  load: (answer: Answer) => Promise<void>;
  key: string;
  viewForbidden: string;
  failed: string;
  dropped?: string;
  empty?: RegExp;
}): void {
  it.each<[string, Answer, string]>([
    ["a worded 403", () => Response.json({ error: WORDED_403 }, { status: 403 }), WORDED_403],
    ["a bare 403", bareForbiddenReply, viewForbidden],
    ["a 401", () => Response.json({ error: "Unauthorised" }, { status: 401 }), failed],
    ["a module-gated 404 for a signed-out officer", () => Response.json({ error: "Not found" }, { status: 404 }), failed],
    ["a 500 that carries internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }), failed],
    ["an HTML 502", () => htmlErrorPage(502), failed],
    ["a 200 that is not JSON", () => htmlErrorPage(200), failed],
    ["a 200 with no list", () => Response.json({}), failed],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), dropped],
  ])("says why for %s, and never that nobody was found", async (_label, answer, sentence) => {
    await load(answer);

    // The whole of one element, so a second sentence cannot run on from it.
    expect(within(await screen.findByRole("alert")).getByText(sentence)).toBeInTheDocument();
    expect(screen.queryByText(/Forbidden|Not found|Unauthorised|ECONNREFUSED|Failed to fetch/)).not.toBeInTheDocument();
    if (empty) expect(screen.queryByText(empty)).not.toBeInTheDocument();
  });

  it("shows no alert for a true empty list", async () => {
    let answered = false;
    await load(() => {
      answered = true;
      return Response.json({ [key]: [] });
    });

    await waitFor(() => expect(answered).toBe(true));
    if (empty) expect(await screen.findByText(empty)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
}
