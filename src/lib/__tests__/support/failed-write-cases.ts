import "@testing-library/jest-dom/vitest";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { MEMBER_SEARCH_UNAUTHORISED_REASON } from "@/hooks/member-search-refusal";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";

/**
 * The refusals every admin write must survive (#4976, ALP-589): a JSON refusal
 * carrying the route's own sentence, an HTML error page from the web server in
 * front of the app, and a request that never gets an answer.
 *
 * `submit` renders the screen and presses the control, with `answer` standing
 * in for the write's response. Each case then asserts on what the officer
 * reads: the route's sentence, or the screen's own `fallback` — never a JSON
 * parse error and never the browser's "Failed to fetch". A screen may show the
 * sentence in more than one place (a page alert and the row's own card).
 */
export type FailedWriteCase = {
  submit: (answer: () => Response | Promise<Response>) => Promise<void>;
  fallback: string;
};

export function htmlErrorPage(status: number): Response {
  return new Response("<html><body>Bad Gateway</body></html>", {
    status,
    headers: { "content-type": "text/html" },
  });
}

const ROUTE_SENTENCE = "That record no longer exists.";

// What a bare `await res.json()` throws on an HTML page ("Unexpected token '<',
// … is not valid JSON") or on an empty body ("Unexpected end of JSON input").
// Matching the bare word "JSON" would also catch screens whose own copy names
// JSON, such as a raw-JSON editor.
const JSON_PARSE_ERROR = /Unexpected token|not valid JSON|Unexpected end of JSON|JSON\.parse/;

/**
 * {@link itShowsEveryRefusal} for the replies the server answered: a screen
 * whose request has no catch for a request that never gets an answer cannot
 * show a message for one, so that case is left out.
 */
export function itShowsEveryAnsweredRefusal({ submit, fallback }: FailedWriteCase): void {
  it("shows the route's own sentence from a JSON refusal", async () => {
    await submit(() => Response.json({ error: ROUTE_SENTENCE }, { status: 404 }));

    expect(await screen.findAllByText(ROUTE_SENTENCE)).not.toHaveLength(0);
  });

  it.each([500, 502])("shows the fallback, not a parse error, for an HTML %i", async (status) => {
    await submit(() => htmlErrorPage(status));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText(JSON_PARSE_ERROR)).not.toBeInTheDocument();
  });

  it("shows the fallback for a 5xx that carries a sentence", async () => {
    await submit(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
}

export function itShowsEveryRefusal({ submit, fallback }: FailedWriteCase): void {
  it("shows the route's own sentence from a JSON refusal", async () => {
    await submit(() => Response.json({ error: ROUTE_SENTENCE }, { status: 404 }));

    expect(await screen.findAllByText(ROUTE_SENTENCE)).not.toHaveLength(0);
  });

  it.each([500, 502])("shows the fallback, not a parse error, for an HTML %i", async (status) => {
    await submit(() => htmlErrorPage(status));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText(JSON_PARSE_ERROR)).not.toBeInTheDocument();
  });

  it("shows the fallback when the request never gets an answer", async () => {
    await submit(() => Promise.reject(new TypeError("Failed to fetch")));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
  });
}

/** The reply `requireAdmin` gives a plain permission refusal: the bare word. */
export function bareForbiddenReply(): Response {
  return Response.json({ error: "Forbidden" }, { status: 403 });
}

/**
 * A bare 403 on a card's LOAD shows the card's own sentence about viewing it,
 * never the raw word "Forbidden" (#5347). `submit` renders the card with
 * `answer` standing in for the load's reply.
 */
export function itWordsABareForbiddenLoad({
  submit,
  viewForbidden,
}: {
  submit: FailedWriteCase["submit"];
  viewForbidden: string;
}): void {
  it("shows the card's own sentence for a bare 403 on the load, never the raw word", async () => {
    await submit(bareForbiddenReply);

    expect(await screen.findAllByText(viewForbidden)).not.toHaveLength(0);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
}

const WORDED_FORBIDDEN_SENTENCE = "Confirm it's you before continuing.";

/**
 * A refused SAVE answered 403 reads the one way on every admin screen (#5347):
 * a worded 403 keeps the route's own sentence, and a bare 403 shows the shared
 * reason ({@link ADMIN_FORBIDDEN_SAVE_REASON}), never the raw word "Forbidden".
 * `submit` renders the screen and presses the control, with `answer` standing
 * in for the write's response.
 */
export function itWordsA403Save({ submit }: Pick<FailedWriteCase, "submit">): void {
  it("keeps a worded 403's own sentence on a save", async () => {
    await submit(() => Response.json({ error: WORDED_FORBIDDEN_SENTENCE }, { status: 403 }));

    expect(await screen.findAllByText(WORDED_FORBIDDEN_SENTENCE)).not.toHaveLength(0);
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
  });

  it("shows the shared reason for a bare 403 on a save, never the raw word", async () => {
    await submit(bareForbiddenReply);

    expect(await screen.findAllByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toHaveLength(0);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
}

/** A worded 403 on a card's LOAD keeps the route's own sentence (#5347). */
export function itKeepsAWordedForbiddenLoad({ submit }: Pick<FailedWriteCase, "submit">): void {
  it("keeps a worded 403's own sentence on the load", async () => {
    await submit(() => Response.json({ error: WORDED_FORBIDDEN_SENTENCE }, { status: 403 }));

    expect(await screen.findAllByText(WORDED_FORBIDDEN_SENTENCE)).not.toHaveLength(0);
  });
}

/**
 * {@link itWordsA403Save} for a write only a Full Admin may make (#5347): the
 * bare 403 shows the Full-Admin sentence, not the shared area-edit reason,
 * which names the wrong permission. A 4xx still shows the route's sentence and
 * a 5xx carrying one shows the screen's own `fallback`.
 */
export function itWordsAFullAdminWrite({
  submit,
  fallback,
}: FailedWriteCase): void {
  it("keeps a worded 403's own sentence on a Full-Admin write", async () => {
    await submit(() => Response.json({ error: WORDED_FORBIDDEN_SENTENCE }, { status: 403 }));

    expect(await screen.findAllByText(WORDED_FORBIDDEN_SENTENCE)).not.toHaveLength(0);
    expect(screen.queryByText(ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE)).not.toBeInTheDocument();
  });

  it("shows the Full-Admin sentence for a bare 403, never the raw word or the area reason", async () => {
    await submit(bareForbiddenReply);

    expect(await screen.findAllByText(ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE)).not.toHaveLength(0);
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
    expect(screen.queryByText(ADMIN_FORBIDDEN_SAVE_REASON)).not.toBeInTheDocument();
  });

  it("shows the screen's own message for a 500 that carries a sentence", async () => {
    await submit(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }));

    expect(await screen.findAllByText(fallback)).not.toHaveLength(0);
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument();
  });
}

/**
 * The 401 both member search routes send an admin without Membership view, and
 * anyone whose sign-in lapsed (#5347): both causes are named, and the raw word
 * "Unauthorized" is not.
 */
export function itWordsARefusedMemberSearch({ submit }: Pick<FailedWriteCase, "submit">): void {
  it("says the sign-in has expired for the member search's 401, never the raw word", async () => {
    await submit(() => Response.json({ error: "Unauthorized" }, { status: 401 }));

    expect(await screen.findAllByText(MEMBER_SEARCH_UNAUTHORISED_REASON)).not.toHaveLength(0);
    expect(screen.queryByText("Unauthorized")).not.toBeInTheDocument();
  });
}
