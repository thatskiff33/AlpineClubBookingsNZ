import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * THE PUBLIC APPLICATION FORM NEVER NAMES ANOTHER MEMBER OR SAYS WHY THEY CANNOT
 * NOMINATE (#5612, owner decision 30 Nov 2026: hide the name and the reason).
 *
 * `POST /api/applications` is anonymous. A nominator email that cannot be used
 * used to be answered in two ways: "<email> is not an active, paid-up member",
 * or, for a member not yet eligible, that member's full name and the reasons.
 * Now every case gets one sentence naming only the email the applicant typed.
 *
 * These tests drive the real route and the real `nomination.ts` with the
 * database mocked, and compare WHOLE serialised responses (status, headers and
 * body), so a difference anywhere in the response fails them, not only in the
 * message. The officer's replace path is checked too: it still names the member
 * and the reason, because an officer choosing a replacement needs them.
 */

const { prismaMock, emailMock, policyMock, eligibilityMock } = vi.hoisted(() => ({
  prismaMock: {
    member: {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
    },
    memberApplication: {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  },
  emailMock: {
    sendNominationRequestEmail: vi.fn().mockResolvedValue(undefined),
    sendInductionSignOffRequestEmail: vi.fn().mockResolvedValue(undefined),
    sendAdminMembershipApplicationPendingEmail: vi.fn().mockResolvedValue(undefined),
    sendMembershipApplicationApprovedEmail: vi.fn().mockResolvedValue(undefined),
    sendMembershipApplicationRejectedEmail: vi.fn().mockResolvedValue(undefined),
  },
  policyMock: {
    resolveMembershipTypePolicyForMember: vi.fn(),
  },
  eligibilityMock: {
    checkNominatorEligibility: vi.fn(),
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/age-tier", () => ({
  computeAgeTier: vi.fn().mockResolvedValue("ADULT"),
  getSeasonStartDate: vi.fn().mockReturnValue(new Date("2026-04-01T00:00:00.000Z")),
}));
vi.mock("@/lib/email", () => emailMock);
vi.mock("@/lib/xero-token-store", () => ({ isXeroConnected: vi.fn().mockResolvedValue(false) }));
vi.mock("@/lib/xero-contacts", () => ({ findOrCreateXeroContact: vi.fn() }));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroEntranceFeeInvoiceOperation: vi.fn(),
  processQueuedXeroOutboxOperations: vi.fn(),
}));
vi.mock("@/lib/membership-subscription-billing", () => ({
  queueApprovedMembershipSubscriptionCharges: vi.fn(),
}));
vi.mock("@/lib/xero-invoicing-guard", () =>
  import("@/lib/__tests__/helpers/xero-invoicing-guard-mock"),
);
vi.mock("@/lib/membership-type-policy", () => policyMock);
vi.mock("@/lib/nominator-eligibility", () => eligibilityMock);
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/lib/induction", () => ({ createMemberInduction: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { membershipApplication: {} },
}));

import { CLUB_NAME } from "@/config/club-identity";
import { POST as submitApplication } from "@/app/api/applications/route";
import { replaceMemberApplicationNominator } from "@/lib/nomination";

type NominatorState = "usable" | "no-member" | "not-paid-up" | "not-eligible";
const REFUSED_STATES = ["no-member", "not-paid-up", "not-eligible"] as const;

const APPLICANT_EMAIL = "jane@test.com";
const FIRST = { email: "nominator1@test.com", id: "nom-1", firstName: "Noradine", lastName: "Quillfeather" };
const SECOND = { email: "nominator2@test.com", id: "nom-2", firstName: "Noelani", lastName: "Ashgrove" };
const PEOPLE = [FIRST, SECOND];

/**
 * Every reason the eligibility check can give, as the real
 * `evaluateNominatorEligibility` words them for a member who fails all three
 * rules. Read from the real module so the test follows its wording.
 */
const { evaluateNominatorEligibility } = (await vi.importActual(
  "@/lib/nominator-eligibility",
)) as typeof import("@/lib/nominator-eligibility");
const ALL_REASONS = evaluateNominatorEligibility({
  gateEnabled: true,
  minimumMembershipMonths: 12,
  minimumNights: 5,
  gateEffectiveFrom: null,
  membershipStart: new Date("2026-06-01T00:00:00.000Z"),
  inducted: false,
  nightsStayed: 0,
  now: new Date("2026-07-01T00:00:00.000Z"),
}).reasons;

/** The one sentence the applicant is shown, exactly. */
function expectedRefusal(email: string) {
  return `${email} cannot be used as a nominator. Check the address, or choose another current ${CLUB_NAME} member.`;
}

/** Arrange the database so each nominator email is in the given state. */
function arrange(states: Record<string, NominatorState>) {
  const stateFor = (email: string): NominatorState => states[email] ?? "no-member";

  prismaMock.member.findFirst.mockImplementation(
    async ({ where }: { where: { email?: string; id?: string } }) => {
      // The officer path looks a replacement up by id first.
      if (where.id) {
        const person = PEOPLE.find((candidate) => candidate.id === where.id);
        return person ? { id: person.id, email: person.email } : null;
      }
      if (where.email === APPLICANT_EMAIL) return null;
      const person = PEOPLE.find((candidate) => candidate.email === where.email);
      if (!person || stateFor(person.email) === "no-member") return null;
      return {
        id: person.id,
        email: person.email,
        firstName: person.firstName,
        lastName: person.lastName,
        joinedDate: new Date("2026-06-01T00:00:00.000Z"),
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
        subscriptions: stateFor(person.email) === "not-paid-up" ? [] : [{ id: `sub-${person.id}` }],
      };
    },
  );
  policyMock.resolveMembershipTypePolicyForMember.mockResolvedValue({
    subscriptionBehavior: "REQUIRED",
    membershipType: { key: "ordinary", name: "Ordinary" },
  });
  eligibilityMock.checkNominatorEligibility.mockImplementation(async ({ id }: { id: string }) => {
    const person = PEOPLE.find((candidate) => candidate.id === id);
    return person && stateFor(person.email) === "not-eligible"
      ? { eligible: false, reasons: ALL_REASONS }
      : { eligible: true, reasons: [] };
  });
}

async function submit(states: Record<string, NominatorState>) {
  arrange(states);
  const response = await submitApplication(
    new NextRequest("http://localhost/api/applications", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        applicantFirstName: "Jane",
        applicantLastName: "Doe",
        applicantEmail: APPLICANT_EMAIL,
        applicantDateOfBirth: "1990-05-01",
        familyMembers: [],
        nominator1Email: FIRST.email,
        nominator2Email: SECOND.email,
      }),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text) as unknown,
    /** The whole response as one string: status, every header, the body. */
    serialised: JSON.stringify({
      status: response.status,
      headers: [...response.headers.entries()].sort(),
      body: text,
    }),
  };
}

/** Nothing about either member's record may appear anywhere in the response. */
function expectNoMemberDetails(serialised: string) {
  for (const person of PEOPLE) {
    expect(serialised).not.toContain(person.firstName);
    expect(serialised).not.toContain(person.lastName);
  }
  for (const reason of ALL_REASONS) {
    expect(serialised).not.toContain(reason);
  }
  expect(serialised).not.toMatch(/eligib|paid-up|induction|nights|months|because/i);
}

describe("public application form: nominator refusals (#5612)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.member.findMany.mockResolvedValue([]);
    prismaMock.memberApplication.findFirst.mockResolvedValue(null);
  });

  it("the test's members really fail for every eligibility reason", () => {
    // Guards the guard: if this list were empty, the absence checks below
    // would pass without testing anything.
    expect(ALL_REASONS).toHaveLength(3);
  });

  it.each(REFUSED_STATES)(
    "MUTATION: a first nominator in state %s gets the one sentence, naming only the email",
    async (state) => {
      const result = await submit({ [FIRST.email]: state, [SECOND.email]: "usable" });

      expect(result.status).toBe(422);
      expect(result.body).toEqual({
        error: expectedRefusal(FIRST.email),
        details: { nominator1Email: [expectedRefusal(FIRST.email)] },
      });
      expectNoMemberDetails(result.serialised);
      // Nothing was created and no one was emailed, in every case alike.
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(emailMock.sendNominationRequestEmail).not.toHaveBeenCalled();
    },
  );

  it.each(REFUSED_STATES)(
    "MUTATION: a second nominator in state %s gets the same sentence under its own field",
    async (state) => {
      const result = await submit({ [FIRST.email]: "usable", [SECOND.email]: state });

      expect(result.status).toBe(422);
      expect(result.body).toEqual({
        error: expectedRefusal(SECOND.email),
        details: { nominator2Email: [expectedRefusal(SECOND.email)] },
      });
      expectNoMemberDetails(result.serialised);
    },
  );

  it("MUTATION: the three cases give byte-identical responses", async () => {
    const responses: string[] = [];
    for (const state of REFUSED_STATES) {
      responses.push((await submit({ [FIRST.email]: state, [SECOND.email]: "usable" })).serialised);
    }
    expect(responses[1]).toBe(responses[0]);
    expect(responses[2]).toBe(responses[0]);
  });

  it("MUTATION: two refused nominators in any mix of states give one identical response, in slot order", async () => {
    const canonical = await submit({ [FIRST.email]: "no-member", [SECOND.email]: "no-member" });
    expect(canonical.status).toBe(422);
    expect(canonical.body).toEqual({
      error: `${expectedRefusal(FIRST.email)} ${expectedRefusal(SECOND.email)}`,
      details: {
        nominator1Email: [expectedRefusal(FIRST.email)],
        nominator2Email: [expectedRefusal(SECOND.email)],
      },
    });
    expectNoMemberDetails(canonical.serialised);

    // Every pairing, including a slow check on one side and a fast one on the
    // other: which email is reported, how many, and in what order never
    // depends on which check finished first.
    for (const firstState of REFUSED_STATES) {
      for (const secondState of REFUSED_STATES) {
        const result = await submit({ [FIRST.email]: firstState, [SECOND.email]: secondState });
        expect(result.serialised, `${firstState} + ${secondState}`).toBe(canonical.serialised);
      }
    }
  });

  it("MUTATION: two usable nominators go through, and the success body carries no member details", async () => {
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(undefined),
      member: { findFirst: vi.fn().mockResolvedValue(null) },
      memberApplication: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({
          id: "app-1",
          status: "PENDING_NOMINATORS",
          applicantFirstName: "Jane",
          applicantLastName: "Doe",
          applicantEmail: APPLICANT_EMAIL,
          familyMembers: [],
        }),
      },
      nominationToken: { createMany: vi.fn().mockResolvedValue({ count: 2 }) },
    };
    prismaMock.$transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) =>
      callback(tx),
    );

    const result = await submit({ [FIRST.email]: "usable", [SECOND.email]: "usable" });

    expect(result.status).toBe(201);
    expect(emailMock.sendNominationRequestEmail).toHaveBeenCalledTimes(2);
    // MUTATION: the success body is exactly these keys, and nothing from either
    // nominator's record (or the created row beyond its id and status) is in
    // the response.
    expect(result.body).toEqual({
      success: true,
      applicationId: "app-1",
      status: "PENDING_NOMINATORS",
      warnings: [],
    });
    expectNoMemberDetails(result.serialised);
  });
});

describe("officer replace path keeps the detail (#5612)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("MUTATION: an officer replacing a nominator is told the member's name and every reason", async () => {
    arrange({ [FIRST.email]: "not-eligible" });

    const refusal = replaceMemberApplicationNominator({
      applicationId: "app-1",
      slot: "nominator2",
      replacementMemberId: FIRST.id,
      adminMemberId: "admin-1",
    });

    await expect(refusal).rejects.toMatchObject({
      status: 422,
      message: `${FIRST.firstName} ${FIRST.lastName} is not yet eligible to nominate a new member because ${ALL_REASONS.join("; and ")}.`,
    });
  });

  it("an officer is told when the replacement is not paid up", async () => {
    arrange({ [FIRST.email]: "not-paid-up" });

    await expect(
      replaceMemberApplicationNominator({
        applicationId: "app-1",
        slot: "nominator2",
        replacementMemberId: FIRST.id,
        adminMemberId: "admin-1",
      }),
    ).rejects.toMatchObject({
      status: 422,
      message: `${FIRST.email} is not an active, paid-up ${CLUB_NAME} member`,
    });
  });
});
