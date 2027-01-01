import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

// -----------------------------------------------------------------------------
// #2089: the 422 create-gate mapping must fire only for the shrunk required set
// (name + email). A sparse member (name + email only) pushes through; a member
// missing email/name returns 422 listing only those fields. The duplicate
// pre-check (409 + suggestedContacts) is unchanged.
// -----------------------------------------------------------------------------

const mockRequireAdmin = vi.fn();
vi.mock("@/lib/session-guards", () => ({
  requireAdmin: (...args: unknown[]) => mockRequireAdmin(...args),
}));

const mockMemberFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { member: { findUnique: (...a: unknown[]) => mockMemberFindUnique(...a) }, },
}));

const mockCreate = vi.fn();
const mockFindPotential = vi.fn();
const mockFlush = vi.fn();
const mockSyncHistory = vi.fn();
const mockLogAudit = vi.fn();
// Fully stub the Xero contact modules. XeroContactValidationError is defined HERE
// so the route's `instanceof` check (which imports the same mocked class) matches
// when the test rejects createXeroContactForMember with it.
vi.mock("@/lib/xero-contacts", () => {
  class XeroContactValidationError extends Error {
    missingFields: string[];
    constructor(missingFields: string[]) {
      super(
        `Member is missing required fields for Xero contact creation: ${missingFields.join(", ")}`,
      );
      this.name = "XeroContactValidationError";
      this.missingFields = missingFields;
    }
  }
  class XeroContactCreatePartialSuccessError extends Error {
    constructor(
      readonly phase:
        "PROVIDER_CONTACT_CREATED" | "LOCAL_MEMBER_LINK_COMMITTED",
      readonly xeroContactId: string,
      readonly originalError: unknown,
    ) {
      super("Xero contact creation completed only in part");
      this.name = "XeroContactCreatePartialSuccessError";
    }
  }
  return {
    XeroContactCreatePartialSuccessError,
    XeroContactValidationError,
    createXeroContactForMember: (...a: unknown[]) => mockCreate(...a),
  };
});
vi.mock("@/lib/xero-duplicate-contacts", () => ({
  findPotentialXeroContactsForMember: (...a: unknown[]) =>
    mockFindPotential(...a),
}));
vi.mock("@/lib/xero-membership-sync", () => ({
  flushMemberSubscriptionHistory: (...a: unknown[]) => mockFlush(...a),
  syncMemberSubscriptionHistoryForLinkedContact: (...a: unknown[]) =>
    mockSyncHistory(...a),
}));

vi.mock("@/lib/audit", () => ({
  logAudit: (...args: unknown[]) => mockLogAudit(...args),
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/xero-links", () => ({
  buildXeroContactUrl: (id: string) =>
    `https://go.xero.com/app/contacts/contact/${id}`,
}));
vi.mock("@/lib/xero-api-errors", () => ({
  getXeroApiErrorInfo: () => ({
    handled: true,
    diagnosticMessage: "diag",
    clientMessage: "Failed to create Xero contact",
    status: 502,
  }),
}));
vi.mock("@/lib/joining-fee-later-charge", () => ({ chargeJoiningFeeLater: vi.fn(), joiningFeeLaterRefusal: vi.fn(async () => null) }));
vi.mock("@/lib/xero-operation-outbox", () => ({
  processQueuedXeroOutboxOperations: vi.fn(),
}));

import { chargeJoiningFeeLater, joiningFeeLaterRefusal } from "@/lib/joining-fee-later-charge";
import { POST } from "@/app/api/admin/members/[id]/xero-push/route";
import {
  XeroContactCreatePartialSuccessError,
  XeroContactValidationError,
} from "@/lib/xero-contacts";
import {
  HOSTING_COVERAGE_RETRY_CODE,
  HOSTING_COVERAGE_RETRY_MESSAGE,
  HostingCoverageParticipantRetryError,
} from "@/lib/adult-member-hosting-queue-participants";
import {
  XeroContactAlreadyLinkedError,
  XeroContactCreateInProgressError,
} from "@/lib/xero-contact-create-recovery";

function okGuard(userId = "admin-1") {
  return { ok: true as const, session: { user: { id: userId } } };
}
function forbiddenGuard() {
  return {
    ok: false as const,
    response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
  };
}

function postReq(body: unknown = {}) {
  return new NextRequest("http://localhost/api/admin/members/mem_1/xero-push", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

const params = Promise.resolve({ id: "mem_1" });

beforeEach(() => {
  vi.clearAllMocks();
  // #5407 item 41: clearAllMocks keeps each mock's implementation, so a case
  // that rejects the audit write or the create would leave it rejecting for
  // every case after it. These two are reset here; the rest are set below.
  mockCreate.mockReset();
  mockLogAudit.mockReset();
  mockLogAudit.mockResolvedValue(undefined);
  mockRequireAdmin.mockResolvedValue(okGuard());
  mockMemberFindUnique.mockResolvedValue({
    id: "mem_1",
    firstName: "Alice",
    lastName: "Example",
    email: "alice@example.org",
    deletedAt: null,
    xeroContactId: null,
  });
  mockFindPotential.mockResolvedValue([]);
  mockFlush.mockResolvedValue({ seasonYears: [], deletedCount: 0 });
  mockSyncHistory.mockResolvedValue({ errors: [], seasonYears: [] });
});

describe("POST /api/admin/members/[id]/xero-push (#2089)", () => {
  it("gates on finance:edit", async () => {
    mockCreate.mockResolvedValue("contact-1");
    await POST(postReq(), { params });
    expect(mockRequireAdmin).toHaveBeenCalledWith({
      permission: { area: "finance", level: "edit" },
    });
  });

  it("refuses a joining fee it could not invoice before the contact is made (ALP-1394)", async () => {
    vi.mocked(joiningFeeLaterRefusal).mockResolvedValueOnce("Already recorded at a different amount.");
    const res = await POST(postReq({ entranceFeeInvoiceDecision: "CREATE", entranceFeeInvoiceAmountCents: 9_000 }), { params });
    expect([res.status, await res.json()]).toEqual([409, { error: "Already recorded at a different amount. No Xero contact was created." }]);
    expect(joiningFeeLaterRefusal).toHaveBeenCalledExactlyOnceWith("mem_1", 9_000);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(chargeJoiningFeeLater).not.toHaveBeenCalled();
  });

  it("does not ask about the joining fee when none is to be invoiced", async () => {
    mockCreate.mockResolvedValue("contact-1");
    await POST(postReq(), { params });
    expect(joiningFeeLaterRefusal).not.toHaveBeenCalled();
  });

  it("403s a caller without finance:edit", async () => {
    mockRequireAdmin.mockResolvedValue(forbiddenGuard());
    const res = await POST(postReq(), { params });
    expect(res.status).toBe(403);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("creates a sparse member (name + email only)", async () => {
    mockCreate.mockResolvedValue("contact-1");
    const res = await POST(postReq(), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.xeroContactId).toBe("contact-1");
    expect(mockCreate).toHaveBeenCalledWith("mem_1", {
      createdByMemberId: "admin-1",
    });
  });

  it("maps the create-gate validation error to 422 listing only email", async () => {
    mockCreate.mockRejectedValue(new XeroContactValidationError(["Email"]));
    const res = await POST(postReq(), { params });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.missingFields).toEqual(["Email"]);
    expect(body.error).toBe("Complete these fields before creating in Xero: Email",);
  });

  it("maps a missing-name validation error to 422 listing only name fields", async () => {
    mockCreate.mockRejectedValue(
      new XeroContactValidationError(["First Name", "Last Name"]),
    );
    const res = await POST(postReq(), { params });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.missingFields).toEqual(["First Name", "Last Name"]);
  });

  it("returns 409 with suggestedContacts when duplicates are found (unchanged)", async () => {
    mockFindPotential.mockResolvedValue([
      { contactId: "c9", name: "Alice Example", email: "alice@example.org" },
    ]);
    const res = await POST(postReq(), { params });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.suggestedContacts).toHaveLength(1);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("skips the duplicate pre-check when forceCreate is set", async () => {
    mockCreate.mockResolvedValue("contact-1");
    const res = await POST(postReq({ forceCreate: true }), { params });
    expect(res.status).toBe(200);
    expect(mockFindPotential).not.toHaveBeenCalled();
  });

  it("returns 409 when the member is already linked", async () => {
    mockMemberFindUnique.mockResolvedValue({
      id: "mem_1",
      firstName: "Alice",
      lastName: "Example",
      email: "alice@example.org",
      xeroContactId: "already-linked",
    });
    const res = await POST(postReq(), { params });
    expect(res.status).toBe(409);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("returns the same 409 when a manual link wins after the initial read", async () => {
    mockCreate.mockRejectedValueOnce(new XeroContactAlreadyLinkedError());

    const response = await POST(postReq({ forceCreate: true }), { params });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Member already linked to Xero",
    });
  });

  it.each([
    ["direct", {}],
    ["force-create", { forceCreate: true }],
  ])(
    "maps an ambiguous reservation to the fixed safe 409 on the %s path",
    async (_label, body) => {
      mockCreate.mockRejectedValueOnce(
        new XeroContactCreateInProgressError()
      );

      const response = await POST(postReq(body), { params });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error:
          "A Xero contact create is still in progress or awaiting recovery. Refresh this member before taking another Xero action.",
        code: "XERO_CONTACT_CREATE_IN_PROGRESS",
      });
    },
  );

  it("refuses an anonymised member before suggestions, reservation, or provider work", async () => {
    mockMemberFindUnique.mockResolvedValue({
      id: "mem_1",
      firstName: "Deleted",
      lastName: "Member",
      email: "deleted-mem_1@deleted.invalid",
      passwordHash: "DELETED_ACCOUNT",
      xeroContactId: null,
    });

    const response = await POST(postReq(), { params });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "This member account is no longer available for Xero contact changes. Refresh the member and do not retry this action.",
      code: "XERO_MEMBER_UNAVAILABLE",
    });
    expect(mockFindPotential).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("marks a newly created contact as linked when history refresh is deferred", async () => {
    mockCreate.mockResolvedValue("contact-1");
    mockSyncHistory.mockRejectedValue(new HostingCoverageParticipantRetryError(),);

    const res = await POST(postReq(), { params });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
      memberId: "mem_1",
      xeroContactCreated: true,
      xeroContactLinked: true,
      xeroContactId: "contact-1",
      recoveryKind: "CONTACT_CREATED_AND_LINKED",
      subscriptionRefreshPending: true,
      xeroPostProcessingPending: true,
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("reports provider-created without claiming a failed local link", async () => {
    mockCreate.mockRejectedValue(
      new XeroContactCreatePartialSuccessError(
        "PROVIDER_CONTACT_CREATED",
        "contact-provider-only",
        new Error("private database detail"),
      ),
    );

    const res = await POST(postReq(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual({
      code: "XERO_PARTIAL_SUCCESS",
      error:
        "A Xero contact was created, but its local member link could not be confirmed. Do not create another contact. Reload the member, search Xero for the contact, and link it if needed.",
      recoveryKind: "CONTACT_CREATED_LINK_UNCONFIRMED",
      memberId: "mem_1",
      xeroContactCreated: true,
      xeroContactId: "contact-provider-only",
      xeroPostProcessingPending: true,
    });
    expect(body).not.toHaveProperty("xeroContactLinked");
    expect(JSON.stringify(body)).not.toContain("private database detail");
    expect(mockFlush).not.toHaveBeenCalled();
  });

  it("reports a committed local link when helper bookkeeping fails", async () => {
    mockCreate.mockRejectedValue(
      new XeroContactCreatePartialSuccessError(
        "LOCAL_MEMBER_LINK_COMMITTED",
        "contact-linked",
        new Error("private operation detail"),
      ),
    );

    const res = await POST(postReq(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual(
      expect.objectContaining({
        code: "XERO_PARTIAL_SUCCESS",
        recoveryKind: "CONTACT_CREATED_AND_LINKED",
        xeroContactCreated: true,
        xeroContactLinked: true,
        xeroContactId: "contact-linked",
        subscriptionRefreshPending: true,
        xeroPostProcessingPending: true,
      }),
    );
    expect(JSON.stringify(body)).not.toContain("private operation detail");
  });

  it("preserves the linked fact when subscription cleanup fails after create", async () => {
    mockCreate.mockResolvedValue("contact-linked");
    mockFlush.mockRejectedValue(new Error("private cleanup detail"));

    const res = await POST(postReq(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual(
      expect.objectContaining({
        code: "XERO_PARTIAL_SUCCESS",
        recoveryKind: "CONTACT_CREATED_AND_LINKED",
        xeroContactLinked: true,
        subscriptionRefreshPending: true,
      }),
    );
    expect(JSON.stringify(body)).not.toContain("private cleanup detail");
  });

  it("does not claim subscription refresh pending after refresh succeeded", async () => {
    mockCreate.mockResolvedValue("contact-linked");
    mockLogAudit.mockRejectedValue(new Error("private audit detail"));

    const res = await POST(postReq(), { params });
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toEqual(
      expect.objectContaining({
        code: "XERO_PARTIAL_SUCCESS",
        recoveryKind: "CONTACT_CREATED_AND_LINKED",
        xeroContactLinked: true,
      }),
    );
    expect(body).not.toHaveProperty("subscriptionRefreshPending");
    expect(JSON.stringify(body)).not.toContain("private audit detail");
  });
});

// #5407 item 28: the body is optional (an empty one is a plain create) and is
// read through the shared optional reader, no longer by hand. A body that is
// not JSON keeps this route's own invalid-JSON wording and reaches no
// provider call; a body of the wrong shape keeps its own answer.
describe("POST /api/admin/members/[id]/xero-push — optional body (#5407)", () => {
  function rawPost(body?: string) {
    return new NextRequest("http://localhost/api/admin/members/mem_1/xero-push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body }),
    });
  }

  it.each([
    ["no body", undefined],
    ["an empty body", ""],
  ])("goes on to a plain create for %s", async (_label, raw) => {
    mockCreate.mockResolvedValue("contact-1");

    const res = await POST(rawPost(raw), { params });

    // What happens after the create is the cases above; here, only that the
    // body was read as "no options" and the create ran.
    expect(res.status).not.toBe(400);
    expect(mockFindPotential).toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledWith("mem_1", { createdByMemberId: "admin-1" });
  });

  it("answers a body that is not JSON with its own invalid-JSON 400 and calls no provider", async () => {
    const res = await POST(rawPost("{not json"), { params });

    expect(res.status).toBe(400);
    expect(await res.text()).toBe(JSON.stringify({ error: "Invalid JSON" }));
    expect(mockFindPotential).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("keeps its own answer for a body of the wrong shape", async () => {
    const res = await POST(postReq({ forceCreate: "yes" }), { params });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid request body" });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

// #5407 item 41: a plain create placed after every other case still succeeds,
// so no earlier case's rejected mock (the audit write, the create) leaks
// into the cases after it.
describe("POST /api/admin/members/[id]/xero-push — no state left by earlier cases (#5407)", () => {
  it("creates and links a contact with a plain request", async () => {
    mockCreate.mockResolvedValue("contact-1");

    const res = await POST(postReq(), { params });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ xeroContactId: "contact-1" });
    expect(mockLogAudit).toHaveBeenCalled();
  });
});
