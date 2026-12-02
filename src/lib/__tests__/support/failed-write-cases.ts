import "@testing-library/jest-dom/vitest";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";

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
