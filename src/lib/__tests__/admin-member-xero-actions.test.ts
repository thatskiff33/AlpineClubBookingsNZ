import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import {
  AdminMemberXeroActionError,
  linkMemberXeroContact,
  XERO_SEARCH_NETWORK_ERROR,
  pushMemberToXero,
  searchXeroContacts,
  unlinkMemberXeroContact,
} from "@/lib/admin-member-xero-actions";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

function jsonResponse(payload: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

describe("searchXeroContacts", () => {
  it("encodes the query and returns the contacts list", async () => {
    const contacts = [{ contactId: "c1", name: "Jane Smith", email: null, isLinked: false }];
    fetchMock.mockResolvedValue(jsonResponse({ contacts }));

    const result = await searchXeroContacts("jane smith");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/xero/search-contacts?q=jane%20smith",
    );
    expect(result).toEqual(contacts);
  });

  it("returns an empty array when the response has no contacts field", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    const result = await searchXeroContacts("nobody");

    expect(result).toEqual([]);
  });

  it("throws with the server error message when the response is not ok", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "Xero is not connected" }, { ok: false, status: 503 }),
    );

    await expect(searchXeroContacts("anyone")).rejects.toThrow("Xero is not connected");
  });
});

describe("linkMemberXeroContact", () => {
  it("posts the contact id and returns the parsed body", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ contactName: "Jane Smith" }));

    const result = await linkMemberXeroContact("mem_1", "contact_1");

    expect(fetchMock).toHaveBeenCalledWith("/api/admin/members/mem_1/xero-link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ xeroContactId: "contact_1" }),
    });
    expect(result).toEqual({ contactName: "Jane Smith" });
  });

  it("throws with the server error message when the response is not ok", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "Contact already linked" }, { ok: false, status: 409 }),
    );

    await expect(linkMemberXeroContact("mem_1", "contact_1")).rejects.toThrow(
      "Contact already linked",
    );
  });

  it("preserves committed-link recovery metadata for the UI", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: "retry safely",
          recoveryKind: "CONTACT_LINKED",
          xeroLinkMayHaveChanged: true,
          xeroContactLinked: true,
          xeroContactId: "contact_1",
          subscriptionRefreshPending: true,
          xeroPostProcessingPending: true,
        },
        { ok: false, status: 409 },
      ),
    );

    const error = await linkMemberXeroContact("mem_1", "contact_1").catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AdminMemberXeroActionError);
    expect((error as AdminMemberXeroActionError).recovery).toEqual({
      recoveryKind: "CONTACT_LINKED",
      xeroLinkMayHaveChanged: true,
      xeroContactLinked: true,
      xeroContactId: "contact_1",
      subscriptionRefreshPending: true,
      xeroPostProcessingPending: true,
    });
  });
});

describe("unlinkMemberXeroContact", () => {
  it("issues a POST without a body", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await unlinkMemberXeroContact("mem_1");

    expect(fetchMock).toHaveBeenCalledWith("/api/admin/members/mem_1/xero-unlink", {
      method: "POST",
    });
  });

  it("throws with the server error message when the response is not ok", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "Member not found" }, { ok: false, status: 404 }),
    );

    await expect(unlinkMemberXeroContact("mem_1")).rejects.toThrow("Member not found");
  });

  it("preserves committed-unlink cleanup recovery metadata", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: "retry safely",
          recoveryKind: "CONTACT_UNLINKED",
          xeroContactUnlinked: true,
          subscriptionCleanupPending: true,
          xeroPostProcessingPending: true,
        },
        { ok: false, status: 409 },
      ),
    );

    const error = await unlinkMemberXeroContact("mem_1").catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AdminMemberXeroActionError);
    expect((error as AdminMemberXeroActionError).recovery).toEqual({
      recoveryKind: "CONTACT_UNLINKED",
      xeroContactUnlinked: true,
      subscriptionCleanupPending: true,
      xeroPostProcessingPending: true,
    });
  });
});

describe("pushMemberToXero", () => {
  it("posts the entrance fee invoice options and returns the created data", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        xeroContactId: "contact_new",
        entranceFeeInvoiceQueued: true,
      }),
    );

    const result = await pushMemberToXero("mem_1", {
      createEntranceFeeInvoice: true,
      entranceFeeInvoiceDecision: "CREATE",
      entranceFeeInvoiceAmountCents: 7500,
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/admin/members/mem_1/xero-push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        createEntranceFeeInvoice: true,
        entranceFeeInvoiceDecision: "CREATE",
        entranceFeeInvoiceSkipReason: undefined,
        entranceFeeInvoiceAmountCents: 7500,
        entranceFeeInvoiceNarration: undefined,
        forceCreate: false,
      }),
    });
    expect(result).toEqual({
      status: "created",
      data: { xeroContactId: "contact_new", entranceFeeInvoiceQueued: true },
    });
  });

  it("returns needsDecision when the server replies 409 with suggested contacts", async () => {
    const suggestedContacts = [
      { contactId: "contact_existing", name: "J. Smith", email: null, isLinked: false },
    ];
    fetchMock.mockResolvedValue(
      jsonResponse({ suggestedContacts }, { ok: false, status: 409 }),
    );

    const result = await pushMemberToXero("mem_1", { createEntranceFeeInvoice: false });

    expect(result).toEqual({ status: "needsDecision", suggestedContacts });
  });

  it("throws with the server error message on a non-409 failure", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "Xero rate limited" }, { ok: false, status: 429 }),
    );

    await expect(
      pushMemberToXero("mem_1", { createEntranceFeeInvoice: false }),
    ).rejects.toThrow("Xero rate limited");
  });

  it("preserves created-and-linked recovery metadata instead of offering duplicate create", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: "retry safely",
          recoveryKind: "CONTACT_CREATED_AND_LINKED",
          xeroContactCreated: true,
          xeroContactLinked: true,
          xeroContactId: "contact_new",
          subscriptionRefreshPending: true,
          xeroPostProcessingPending: true,
        },
        { ok: false, status: 409 },
      ),
    );

    const error = await pushMemberToXero("mem_1", {
      createEntranceFeeInvoice: false,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdminMemberXeroActionError);
    expect((error as AdminMemberXeroActionError).recovery).toEqual({
      recoveryKind: "CONTACT_CREATED_AND_LINKED",
      xeroContactCreated: true,
      xeroContactLinked: true,
      xeroContactId: "contact_new",
      subscriptionRefreshPending: true,
      xeroPostProcessingPending: true,
    });
  });

  it("preserves provider-created without inventing a local link", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: "retry safely",
          recoveryKind: "CONTACT_CREATED_LINK_UNCONFIRMED",
          xeroContactCreated: true,
          xeroContactId: "contact_new",
          xeroPostProcessingPending: true,
        },
        { ok: false, status: 409 },
      ),
    );

    const error = await pushMemberToXero("mem_1", {
      createEntranceFeeInvoice: false,
    }).catch((caught: unknown) => caught);

    expect((error as AdminMemberXeroActionError).recovery).toEqual({
      recoveryKind: "CONTACT_CREATED_LINK_UNCONFIRMED",
      xeroContactCreated: true,
      xeroContactId: "contact_new",
      xeroPostProcessingPending: true,
    });
    expect(
      (error as AdminMemberXeroActionError).recovery,
    ).not.toHaveProperty("xeroContactLinked");
  });

  it("passes forceCreate through and includes the skip-reason narration fields", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ xeroContactId: "contact_new" }));

    await pushMemberToXero("mem_1", {
      createEntranceFeeInvoice: false,
      entranceFeeInvoiceDecision: "SKIP",
      entranceFeeInvoiceSkipReason: "Already paid in 2018",
      forceCreate: true,
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      createEntranceFeeInvoice: false,
      entranceFeeInvoiceDecision: "SKIP",
      entranceFeeInvoiceSkipReason: "Already paid in 2018",
      entranceFeeInvoiceAmountCents: undefined,
      entranceFeeInvoiceNarration: undefined,
      forceCreate: true,
    });
  });
});

describe("Xero action network failures", () => {
  it("uses actionable copy and leaves caller-owned draft state untouched", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await expect(searchXeroContacts("draft query")).rejects.toMatchObject({
      message: XERO_SEARCH_NETWORK_ERROR,
      recovery: {},
    });
  });
});

/**
 * #5347: a refused or unconfirmed link, unlink or create. `xero-link`,
 * `xero-unlink` and `xero-push` all need Finance edit. Every one can finish
 * and still not say so: the reply can drop, the last 500 can follow a commit,
 * and Xero can create a contact whose answer never comes back.
 */
describe.each([
  {
    name: "link",
    write: () => linkMemberXeroContact("mem_1", "contact_1"),
    failed: "Failed to link Xero contact",
    unknown: /whether the member was linked to the Xero contact\. Reload the page and check the member's Xero link before trying again\.$/,
  },
  {
    name: "unlink",
    write: () => unlinkMemberXeroContact("mem_1"),
    failed: "Failed to unlink Xero contact",
    unknown: /whether the member's Xero link was removed\. Reload the page and check the member's Xero link before trying again\.$/,
  },
  {
    name: "create",
    write: () => pushMemberToXero("mem_1", { createEntranceFeeInvoice: false }),
    failed: "Failed to create Xero contact",
    unknown:
      /whether a Xero contact was created for this member\. It may already exist and be linked, .* search Xero for the contact before creating it again\.$/,
  },
])("a Xero $name that is refused or not confirmed", ({ write, failed, unknown }) => {
  const caught = async () => {
    const error = await Promise.resolve(write()).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(AdminMemberXeroActionError);
    return error as AdminMemberXeroActionError;
  };
  const answer = (status: number, body: unknown) =>
    fetchMock.mockResolvedValue(jsonResponse(body, { ok: status < 300, status }));
  const page = (status: number) =>
    fetchMock.mockResolvedValue(new Response("<html>Sign in</html>", { status }));

  it("shows the shared save reason for a bare 403, never the raw word", async () => {
    answer(403, { error: "Forbidden" });
    expect((await caught()).message).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("keeps a worded 403, 404 and 409, and says it failed for a 4xx with no sentence", async () => {
    for (const status of [403, 404, 409]) {
      answer(status, { error: "The route's own sentence." });
      expect((await caught()).message).toBe("The route's own sentence.");
    }
    answer(400, {});
    expect((await caught()).message).toBe(failed);
  });

  it.each([
    ["the route's last 500", () => answer(500, { error: failed })],
    ["a 500 with internal text", () => answer(500, { error: "connect ECONNREFUSED 10.0.0.4" })],
    ["an HTML 502", () => page(502)],
    ["an HTML 503", () => page(503)],
    ["a dropped connection", () => fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))],
    ["a 200 that is not JSON", () => page(200)],
  ])("says the result could not be confirmed for %s, and what to check", async (_label, reply) => {
    reply();
    const error = await caught();

    expect(error.message).toMatch(unknown);
    expect(error.message).not.toMatch(/ECONNREFUSED|Failed to|Unexpected token|could not be reached/);
    // Nothing is known, so no recovery path may be opened from it.
    expect(error.recovery).toEqual({});
  });
});

describe("the 5xx that Xero's own fault policy words", () => {
  it.each([
    ["link", () => linkMemberXeroContact("mem_1", "contact_1")],
    ["create", () => pushMemberToXero("mem_1", { createEntranceFeeInvoice: false })],
  ])("are kept on a %s", async (_name, write) => {
    for (const status of [502, 503]) {
      const sentence = "Xero is temporarily unavailable. Please try again in a few minutes.";
      fetchMock.mockResolvedValue(jsonResponse({ error: sentence }, { ok: false, status }));
      await expect(write()).rejects.toThrow(sentence);
    }
  });
});
