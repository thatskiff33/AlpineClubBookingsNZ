import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bookingFindUnique: vi.fn(),
  memberFindUnique: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findUnique: mocks.bookingFindUnique },
    member: { findUnique: mocks.memberFindUnique },
  },
}));
vi.mock("@/lib/logger", () => ({
  default: { error: mocks.loggerError },
}));

import { isCurrentMemberAddress, resolveBookingEmailLink } from "@/lib/booking-email-authority";

const ACTIVE_MEMBER = {
  email: "member@example.test",
  inheritEmailFromId: null,
  inheritEmailFrom: null,
  role: "MEMBER",
  financeAccessLevel: "NONE",
  active: true,
  archivedAt: null,
  canLogin: true,
  accessRoles: [{ role: "USER", roleDefinitionId: null, roleDefinition: null }],
};

function booking(params?: {
  memberId?: string;
  linked?: boolean;
  deleted?: boolean;
}) {
  return {
    memberId: params?.memberId ?? "owner_1",
    deletedAt: params?.deleted ? new Date("2026-08-01T00:00:00Z") : null,
    guests: params?.linked ? [{ id: "guest_1" }] : [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTAUTH_URL", "https://bookings.example.nz/base-path");
  mocks.bookingFindUnique.mockResolvedValue(booking());
  mocks.memberFindUnique.mockResolvedValue(ACTIVE_MEMBER);
});

describe("booking email detail-link authority", () => {
  it("gives the signed-in owner the canonical encoded detail URL", async () => {
    mocks.bookingFindUnique.mockResolvedValue(booking({ memberId: "owner_1" }));

    await expect(
      resolveBookingEmailLink({
        bookingId: "bk/one ?",
        templateName: "booking-confirmed",
        recipient: { kind: "member", memberId: "owner_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toEqual({
      authority: "signed-in-booking-owner",
      bookingUrl: "https://bookings.example.nz/bookings/bk%2Fone%20%3F",
    });
    expect(mocks.memberFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "owner_1" } }),
    );
  });

  it("allows an explicitly identified linked member", async () => {
    mocks.bookingFindUnique.mockResolvedValue(booking({ linked: true }));

    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "chore-roster",
        recipient: { kind: "member", memberId: "guest_member_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toMatchObject({
      authority: "signed-in-linked-member",
      bookingUrl: "https://bookings.example.nz/bookings/bk_1",
    });
  });

  it("fails closed when the delivery address is no longer the member's current mailbox", async () => {
    mocks.bookingFindUnique.mockResolvedValue(booking({ memberId: "owner_1" }));
    mocks.memberFindUnique.mockResolvedValue({
      ...ACTIVE_MEMBER,
      email: "new-address@example.test",
    });

    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "booking-confirmed",
        recipient: { kind: "member", memberId: "owner_1" },
        deliveryAddress: "old-address@example.test",
      }),
    ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null, noLinkReason: "address_mismatch" });
  });

  it("matches inherited delivery against the current flattened mailbox source", async () => {
    mocks.bookingFindUnique.mockResolvedValue(booking({ linked: true }));
    mocks.memberFindUnique.mockResolvedValue({
      ...ACTIVE_MEMBER,
      email: "dependent-stale-copy@example.test",
      inheritEmailFromId: "parent_1",
      inheritEmailFrom: { email: "parent-current@example.test" },
    });

    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "chore-roster",
        recipient: { kind: "member", memberId: "guest_member_1" },
        deliveryAddress: "parent-current@example.test",
      }),
    ).resolves.toMatchObject({ authority: "signed-in-linked-member" });

    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "chore-roster",
        recipient: { kind: "member", memberId: "guest_member_1" },
        deliveryAddress: "dependent-stale-copy@example.test",
      }),
    ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null, noLinkReason: "address_mismatch" });
  });

  it("allows a bookings-view admin but not an unrelated member", async () => {
    mocks.memberFindUnique.mockResolvedValue({
      ...ACTIVE_MEMBER,
      accessRoles: [
        { role: "ADMIN_READONLY", roleDefinitionId: null, roleDefinition: null },
      ],
    });
    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "refund-request-approved",
        recipient: { kind: "member", memberId: "viewer_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toMatchObject({ authority: "bookings-view-admin" });

    mocks.memberFindUnique.mockResolvedValue(ACTIVE_MEMBER);
    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "refund-request-approved",
        recipient: { kind: "member", memberId: "stranger_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null });
  });

  it.each(["non-login-public-contact", "aggregate-operator"] as const)(
    "omits the authenticated URL for %s without querying member data",
    async (kind) => {
      await expect(
        resolveBookingEmailLink({
          bookingId: "bk_private",
          templateName: "booking-confirmed",
          recipient: { kind },
          deliveryAddress: "public@example.test",
        }),
      ).resolves.toEqual({ authority: kind, bookingUrl: null });
      expect(mocks.bookingFindUnique).not.toHaveBeenCalled();
      expect(mocks.memberFindUnique).not.toHaveBeenCalled();
    },
  );

  it("fails closed for disabled login, deleted-booking non-admin, and query errors", async () => {
    mocks.memberFindUnique.mockResolvedValue({ ...ACTIVE_MEMBER, canLogin: false });
    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "booking-confirmed",
        recipient: { kind: "member", memberId: "owner_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null, noLinkReason: "cannot_sign_in" });

    mocks.bookingFindUnique.mockResolvedValue(booking({ deleted: true }));
    mocks.memberFindUnique.mockResolvedValue(ACTIVE_MEMBER);
    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "booking-confirmed",
        recipient: { kind: "member", memberId: "owner_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null });

    mocks.bookingFindUnique.mockRejectedValue(new Error("database unavailable"));
    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "booking-confirmed",
        recipient: { kind: "member", memberId: "owner_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null, noLinkReason: "read_failed" });
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
  });

  it.each([{ canLogin: false }, { active: false }, { archivedAt: new Date() }])(
    "says the member cannot sign in, whatever the address: %j",
    async (over) => {
      mocks.memberFindUnique.mockResolvedValue({ ...ACTIVE_MEMBER, ...over });
      await expect(
        resolveBookingEmailLink({
          bookingId: "bk_1",
          templateName: "booking-confirmed",
          recipient: { kind: "member", memberId: "owner_1" },
          deliveryAddress: "other@example.test",
        }),
      ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null, noLinkReason: "cannot_sign_in" });
    },
  );

  it.each([
    [null, null, "own@example.test", true],
    [null, null, " Own@Example.test ", true],
    [null, null, "parent@example.test", false],
    ["parent", { email: "parent@example.test" }, "parent@example.test", true],
    // The member's own column is only a copy while they inherit.
    ["parent", { email: "parent@example.test" }, "own@example.test", false],
    ["parent", null, "own@example.test", false],
  ])("knows the member's current address: inherits %s %j, asked about %s", (inheritEmailFromId, inheritEmailFrom, address, current) => {
    expect(isCurrentMemberAddress({ email: "own@example.test", inheritEmailFromId, inheritEmailFrom }, address)).toBe(current);
  });

  it("does not classify templates outside the booking-scoped inventory", async () => {
    await expect(
      resolveBookingEmailLink({
        bookingId: "bk_1",
        templateName: "admin-daily-digest",
        recipient: { kind: "member", memberId: "owner_1" },
        deliveryAddress: "member@example.test",
      }),
    ).resolves.toEqual({ authority: "unauthorized", bookingUrl: null });
    expect(mocks.bookingFindUnique).not.toHaveBeenCalled();
  });
});
