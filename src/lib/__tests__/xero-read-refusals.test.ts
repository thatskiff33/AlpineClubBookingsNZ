/**
 * A refused read of Xero through an admin route says why (#5347). The contact
 * search (`GET /api/admin/xero/search-contacts`) and the contact-group list
 * (`GET /api/admin/xero/contact-groups`) both call `requireAdmin()` with no
 * area, so a bare 403 means the admin role lacks Finance view (the area
 * `/api/admin/xero` maps to, at the view level for a GET). Xero's own faults
 * are worded by `getXeroApiErrorInfo` (401 reconnect, 429 rate limit, 502 and
 * 503 "temporarily unavailable"): a 4xx keeps that sentence and so do those two
 * 5xx, because the screen's own message would lose what to do next. Any other
 * server fault shows the screen's own message.
 */

import { describe, expect, it, vi } from "vitest";
import { loadAdminXeroContactGroups, type ContactGroupsFetch } from "@/lib/admin-xero-contact-groups";
import { isModuleGatedNotFound } from "@/lib/api-error-message";
import { getFeatureFlagBlockResponse } from "@/proxy";
import {
  XERO_SEARCH_NETWORK_ERROR,
  searchXeroContacts,
} from "@/lib/admin-member-xero-actions";
import {
  XERO_CONTACT_GROUPS_VIEW_FORBIDDEN,
  XERO_CONTACT_SEARCH_VIEW_FORBIDDEN,
  XeroModuleOffError,
  xeroReadRefusal,
} from "@/hooks/xero-read-refusal";

const GROUPS_FALLBACK = "Failed to load Xero contact groups";
const SEARCH_FALLBACK = "Failed to search Xero contacts";
const RECONNECT = "Xero connection expired. Please reconnect Xero from the admin panel.";
const RATE_LIMIT = "Xero rate limit hit. Please wait a moment and try again.";
const UNAVAILABLE = "Xero is temporarily unavailable. Please try again shortly.";
const A_FEW_MINUTES = "Xero is temporarily unavailable. Please try again in a few minutes.";
const WORDED_403 = "Two-factor verification required";

type Reply = { status: number; body: object | null };

const bare403: Reply = { status: 403, body: { error: "Forbidden" } };
const unreadable403: Reply = { status: 403, body: null };
const worded403: Reply = { status: 403, body: { error: WORDED_403 } };
const worded: Reply[] = [
  { status: 401, body: { error: RECONNECT } },
  { status: 429, body: { error: RATE_LIMIT } },
  { status: 503, body: { error: UNAVAILABLE } },
  { status: 502, body: { error: A_FEW_MINUTES } },
];

function reply({ status, body }: Reply) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => {
      if (body === null) throw new SyntaxError("Unexpected token '<'");
      return body;
    }),
  };
}

async function groups(answer: Reply | Error, refreshFromXero = false) {
  const fetchImpl = vi.fn<ContactGroupsFetch>(async () => {
    if (answer instanceof Error) throw answer;
    return reply(answer);
  });
  return loadAdminXeroContactGroups({ fetchImpl, refreshFromXero }).then(
    () => null,
    (error: Error) => error.message,
  );
}

async function search(answer: Reply | Error) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return reply(answer);
    }),
  );
  return searchXeroContacts("fake").then(
    () => null,
    (error: Error) => error.message,
  );
}

describe.each([
  ["the contact group list", (answer: Reply) => groups(answer), GROUPS_FALLBACK, XERO_CONTACT_GROUPS_VIEW_FORBIDDEN, "view Xero contact groups"],
  ["the contact search", search, SEARCH_FALLBACK, XERO_CONTACT_SEARCH_VIEW_FORBIDDEN, "search Xero contacts"],
])("%s", (_name, read, fallback, viewForbidden, phrase) => {
  it("names the permission for a bare 403, never the raw word", async () => {
    expect(await read(bare403)).toBe(viewForbidden);
    expect(await read(unreadable403)).toBe(viewForbidden);
    expect(viewForbidden).toContain(phrase);
    expect(viewForbidden).toContain("Finance view access is required");
  });

  it("keeps a worded 403's own sentence", async () => {
    expect(await read(worded403)).toBe(WORDED_403);
  });

  it.each(worded)("keeps Xero's own sentence for a worded $status", async (answer) => {
    expect(await read(answer)).toBe((answer.body as { error: string }).error);
  });

  it.each([
    ["a bare 500", { status: 500, body: { error: fallback } }],
    ["a 500 with internal text", { status: 500, body: { error: "connect ECONNREFUSED 10.0.0.4" } }],
    ["an HTML 504", { status: 504, body: null }],
    ["an HTML 502", { status: 502, body: null }],
  ])("shows the screen's own message for %s", async (_label, answer) => {
    const shown = await read(answer);

    expect(shown).not.toMatch(/ECONNREFUSED|Unexpected token/);
    // The generic 500 is the route's own fallback, which reads the same.
    expect(shown).toBe(fallback);
  });
});

describe("a request that never gets an answer", () => {
  it("never shows the browser's words on the group list", async () => {
    expect(await groups(new TypeError("Failed to fetch"))).toBe(GROUPS_FALLBACK);
  });

  it("says the search got no answer, and leaves the officer free to try again", async () => {
    expect(XERO_SEARCH_NETWORK_ERROR).toMatch(/got no answer.*try again/);
    // Both callers clear the results, so it promises nothing about the screen.
    expect(XERO_SEARCH_NETWORK_ERROR).not.toMatch(/still here|selection/i);
    expect(await search(new TypeError("Failed to fetch"))).toBe(XERO_SEARCH_NETWORK_ERROR);
  });
});

describe("a 200 that is not JSON", () => {
  it("is no answer on the group list, rather than Xero having no contact groups", async () => {
    expect(await groups({ status: 200, body: null })).toBe(GROUPS_FALLBACK);
  });

  it("is no answer on the contact search, never a parser's words or no contacts", async () => {
    expect(await search({ status: 200, body: null })).toBe(SEARCH_FALLBACK);
  });
});

describe("a refresh of the group list from Xero", () => {
  const CHECK = "Reload the page to see the groups as they are now, then refresh again if you need to.";
  const UNREAD = `The service response could not be read, so we could not verify whether the Xero contact groups were refreshed. ${CHECK}`;
  const UNCONFIRMED = `We could not confirm whether the Xero contact groups were refreshed. ${CHECK}`;

  it.each([
    ["a dropped connection", new TypeError("Failed to fetch"), UNREAD],
    ["a 200 that is not JSON", { status: 200, body: null }, UNREAD],
    ["a 500", { status: 500, body: { error: "connect ECONNREFUSED 10.0.0.4" } }, UNCONFIRMED],
    ["an HTML 504", { status: 504, body: null }, UNCONFIRMED],
  ] as Array<[string, Reply | Error, string]>)("may have finished after %s, so it is not a failed load", async (_label, answer, sentence) => {
    expect(await groups(answer, true)).toBe(sentence);
  });

  it.each(worded)("keeps Xero's own sentence for a worded $status", async (answer) => {
    expect(await groups(answer, true)).toBe((answer.body as { error: string }).error);
  });

  it("still names the permission for a bare 403", async () => {
    expect(await groups(bare403, true)).toBe(XERO_CONTACT_GROUPS_VIEW_FORBIDDEN);
  });
});

describe("the module gate's answer while Xero is switched off", () => {
  it("is recognised from the reply the gate itself sends", async () => {
    const gated = getFeatureFlagBlockResponse("/api/admin/xero/contact-groups", { xeroIntegration: false } as never)!;
    expect(isModuleGatedNotFound(gated.status, await gated.json())).toBe(true);
  });

  it("is its own error on the group list, and any other 404 is not", async () => {
    const thrown = (body: object | null, status = 404) =>
      loadAdminXeroContactGroups({ fetchImpl: vi.fn<ContactGroupsFetch>(async () => reply({ status, body })) }).catch((error: unknown) => error);
    expect(await thrown({ error: "Not found" })).toBeInstanceOf(XeroModuleOffError);
    expect(await thrown(null)).not.toBeInstanceOf(XeroModuleOffError);
    expect(await thrown({ error: "That group was not found." })).not.toBeInstanceOf(XeroModuleOffError);
    expect(await thrown({ error: "Not found" }, 500)).not.toBeInstanceOf(XeroModuleOffError);
  });
});

describe("xeroReadRefusal", () => {
  it("keeps the 5xx the Xero fault policy words and no other", () => {
    expect(xeroReadRefusal(503, { error: UNAVAILABLE }, "fb", "view").message).toBe(UNAVAILABLE);
    expect(xeroReadRefusal(504, { error: "gateway" }, "fb", "view").message).toBe("fb");
  });
});
