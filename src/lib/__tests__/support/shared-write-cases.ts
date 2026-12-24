import "@testing-library/jest-dom/vitest";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import type { RefusalAudience } from "@/hooks/refused-write";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

type Answer = () => Response | Promise<Response>;

const WORDED_403 = "Password change required";
const ROUTE_404 = "That record no longer exists.";

/**
 * A write that members and officers both make reads the right way for each
 * (#5347). `submit` renders the control for `audience` and presses it, with
 * `answer` as the write's reply. A 4xx keeps the route's sentence, a bare 403
 * is worded for the reader, and a reply that proves nothing names `outcome`
 * ("the notes were saved") as unknown, never as failed. `expectUnsaved` checks
 * the control still holds what was typed and claims nothing was saved.
 */
export function itWordsASharedWrite({
  submit,
  outcome,
  memberForbidden,
  adminForbidden = ADMIN_FORBIDDEN_SAVE_REASON,
  audiences = ["admin", "member"],
  expectShown = async (sentence) => void (await screen.findByText(sentence)),
  expectUnsaved,
}: {
  submit: (audience: RefusalAudience, answer: Answer) => Promise<void>;
  outcome: string;
  memberForbidden: string;
  adminForbidden?: string;
  audiences?: readonly RefusalAudience[];
  expectShown?: (sentence: string | RegExp) => Promise<void>;
  expectUnsaved: () => void;
}): void {
  const unconfirmed = new RegExp(`^We could not confirm whether ${outcome}\\. `);
  const unread = new RegExp(`we could not verify whether ${outcome}\\. `);

  describe.each(audiences)("read by the %s", (audience) => {
    const forbidden = audience === "admin" ? adminForbidden : memberForbidden;

    it.each<[string, Answer, string | RegExp]>([
      ["a worded 403", () => Response.json({ error: WORDED_403 }, { status: 403 }), WORDED_403],
      ["a bare 403", bareForbiddenReply, forbidden],
      ["an HTML 403", () => htmlErrorPage(403), forbidden],
      ["a worded 404", () => Response.json({ error: ROUTE_404 }, { status: 404 }), ROUTE_404],
      ["a 500 that carries internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }), unconfirmed],
      ["an HTML 502", () => htmlErrorPage(502), unconfirmed],
      ["a 200 that is not JSON", () => htmlErrorPage(200), unread],
      ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), unread],
    ])("words %s", async (_label, answer, sentence) => {
      await submit(audience, answer);

      await expectShown(sentence);
      expect(screen.queryByText(/^Forbidden$|ECONNREFUSED|Failed to fetch|not valid JSON/)).not.toBeInTheDocument();
      if (audience === "member") expect(screen.queryByText(/admin role/i)).not.toBeInTheDocument();
      expectUnsaved();
    });
  });
}
