import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: { member: { findUnique: vi.fn() } } }));
vi.mock("../_lib/load-booking-detail", () => ({ loadBookingDetail: vi.fn() }));
vi.mock("@/lib/booking-supplementary-invoice-identities", () => ({ readBookingSupplementaryInvoiceIdentities: vi.fn() }));
import { prisma } from "@/lib/prisma";
import { loadBookingDetail } from "../_lib/load-booking-detail";
import { readBookingSupplementaryInvoiceIdentities } from "@/lib/booking-supplementary-invoice-identities";
import { bookingOwnerOrGuestWhere } from "@/lib/member-self-read";
import { loadBookingOutstandingState, readBookingOutstandingAction } from "../_lib/booking-detail-outstanding";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
const booking = () => ({ id: "booking", memberId: "owner", member: { firstName: "Owner", lastName: "Proof" }, organisationId: null, organisation: null,
  status: "COMPLETED", deletedAt: null, organiserSettled: false, guests: [{ memberId: "guest" }], payment: null });
const reads = (actor = "owner") => ({ session: vi.fn(async () => ({ user: { id: actor, role: "MEMBER", accessRoles: ["ADMIN"], canLogin: true } }) as never),
  active: vi.fn(async () => null), modules: vi.fn(async () => ({ xeroIntegration: true }) as never),
  connection: vi.fn(async () => ({ connected: true, tenantId: "tenant", tokenExpiresAt: null, needsReentry: false })),
  format: vi.fn(async () => CLUB_FORMAT_TEST) });
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadBookingDetail).mockResolvedValue(booking() as never);
  vi.mocked(prisma.member.findUnique).mockResolvedValue({ canLogin: true, accessRoles: [{ role: "USER", roleDefinition: null }] } as never);
  vi.mocked(readBookingSupplementaryInvoiceIdentities).mockResolvedValue({ invoiceIds: ["one"], incomplete: false, revision: "identity" });
});
describe("current booking financial audience before provider work", () => {
  it("uses the canonical active-session refusal before loading any financial data", async () => {
    const d = reads(); d.active.mockResolvedValue(new Response(null, { status: 403 }) as never);
    expect(await loadBookingOutstandingState("booking", "owner", d)).toBeNull();
    expect(prisma.member.findUnique).not.toHaveBeenCalled();
    expect(loadBookingDetail).not.toHaveBeenCalled(); expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled();
  });
  it("rejects a mismatched session actor", async () => {
    const d = reads("other"); expect(await loadBookingOutstandingState("booking", "owner", d)).toBeNull();
    expect(d.active).not.toHaveBeenCalled(); expect(prisma.member.findUnique).not.toHaveBeenCalled(); expect(loadBookingDetail).not.toHaveBeenCalled();
  });
  it("replaces stale session admin claims with current DB roles before the guest money gate", async () => {
    const d = reads("guest"); const result = await loadBookingOutstandingState("booking", "guest", d);
    expect(result?.viewer.canSeeOwnerCredit).toBe(false); expect(result?.collectable).toBe(false);
    expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled(); expect(d.connection).not.toHaveBeenCalled(); expect(d.modules).not.toHaveBeenCalled();
  });
  it("admits a read-only officer who is also a guest through the same canonical viewer", async () => {
    vi.mocked(prisma.member.findUnique).mockResolvedValue({ canLogin: true, accessRoles: [{ role: "ADMIN_READONLY", roleDefinition: null }] } as never);
    const result = await loadBookingOutstandingState("booking", "guest", reads("guest"));
    expect(result?.viewer.isLinkedGuestViewer).toBe(true); expect(result?.viewer.canSeeOwnerCredit).toBe(true); expect(result?.collectable).toBe(true);
    expect(readBookingSupplementaryInvoiceIdentities).toHaveBeenCalledWith("booking");
  });
  it.each(["CANCELLED", "BUMPED"])("stops %s before identities or token reads", async (status) => {
    vi.mocked(loadBookingDetail).mockResolvedValue({ ...booking(), status } as never);
    const d = reads(); expect((await loadBookingOutstandingState("booking", "owner", d))?.collectable).toBe(false);
    expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled(); expect(d.connection).not.toHaveBeenCalled();
  });
  it("stops a deleted booking before financial discovery even for an administrator", async () => {
    vi.mocked(loadBookingDetail).mockResolvedValue({ ...booking(), deletedAt: new Date("2026-06-01T00:00:00Z") } as never);
    vi.mocked(prisma.member.findUnique).mockResolvedValue({ canLogin: true, accessRoles: [{ role: "ADMIN", roleDefinition: null }] } as never);
    const d = reads(); expect((await loadBookingOutstandingState("booking", "owner", d))?.collectable).toBe(false);
    expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled(); expect(d.connection).not.toHaveBeenCalled();
  });
  it("invalidates the revision when module/connection eligibility changes and excludes organiser collection", async () => {
    const d = reads(); const first = await loadBookingOutstandingState("booking", "owner", d);
    d.connection.mockResolvedValue({ connected: false, tenantId: "tenant", tokenExpiresAt: null, needsReentry: true });
    const disconnected = await loadBookingOutstandingState("booking", "owner", d);
    expect(disconnected?.providerEligible).toBe(false); expect(disconnected?.revision).not.toBe(first?.revision);
    d.connection.mockResolvedValue({ connected: true, tenantId: "tenant", tokenExpiresAt: null, needsReentry: false });
    vi.mocked(loadBookingDetail).mockResolvedValue({ ...booking(), organiserSettled: true } as never);
    expect((await loadBookingOutstandingState("booking", "owner", d))?.providerEligible).toBe(false);
  });
});

describe("booking read carries the page entitlement filter", () => {
  /**
   * Honour the filter the way `loadBookingDetail` does. A miss returns null
   * and never materialises the relation include. Leaving the filter off is
   * the bug: the row comes back, relations and all.
   */
  function honouring(row: { id: string; memberId: string | null; deletedAt: Date | null; guests: Array<{ memberId: string | null }> }) {
    let detailLoaded = false;
    vi.mocked(loadBookingDetail).mockImplementation(async (id, options) => {
      if (id !== row.id) return null;
      const opts = options as { includeDeleted?: boolean; onlyIf?: ReturnType<typeof bookingOwnerOrGuestWhere> } | undefined;
      if (opts?.includeDeleted === false && row.deletedAt) return null;
      const onlyIf = opts?.onlyIf;
      const guestIds = row.guests.flatMap((guest) => (guest.memberId ? [guest.memberId] : []));
      const admitted =
        onlyIf == null ||
        (row.memberId != null && JSON.stringify(onlyIf) === JSON.stringify(bookingOwnerOrGuestWhere(row.memberId))) ||
        guestIds.some((guestId) => JSON.stringify(onlyIf) === JSON.stringify(bookingOwnerOrGuestWhere(guestId)));
      if (!admitted) return null;
      detailLoaded = true;
      return row as never;
    });
    return { detailWasLoaded: () => detailLoaded };
  }
  const memberWith = (role: string) => ({ canLogin: true, accessRoles: [{ role, roleDefinition: null }] });
  async function ask(actor: string, role: string, id: string) {
    vi.mocked(prisma.member.findUnique).mockResolvedValue(memberWith(role) as never);
    const limit = vi.fn(async () => ({ success: true, limit: 60, remaining: 59, resetAt: 1 }));
    const authenticate = vi.fn(async () => ({ tenantId: "tenant", xero: {} as never }));
    const result = await readBookingOutstandingAction(id, actor, undefined, {
      loadState: (bookingId, actorId) => loadBookingOutstandingState(bookingId, actorId, reads(actor)),
      limit,
      authenticate,
      readInvoices: vi.fn(async () => []),
    });
    return { result, limit, authenticate };
  }

  it("reads current roles before the booking, so a stale admin session cannot start the load", async () => {
    let release!: (row: unknown) => void;
    const gate = new Promise((resolve) => { release = resolve; });
    vi.mocked(prisma.member.findUnique).mockReturnValue(gate as never);
    const pending = loadBookingOutstandingState("booking", "stranger", reads("stranger"));
    try {
      for (let step = 0; step < 8; step += 1) await Promise.resolve();
      expect(prisma.member.findUnique).toHaveBeenCalled();
      expect(loadBookingDetail).not.toHaveBeenCalled();
    } finally {
      release(memberWith("USER"));
    }
    expect(await pending).toBeNull();
    expect(loadBookingDetail).toHaveBeenCalledWith("booking", {
      includeDeleted: false,
      onlyIf: bookingOwnerOrGuestWhere("stranger"),
    });
    expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled();
  });

  it("does not load a booking when the member row is gone", async () => {
    vi.mocked(prisma.member.findUnique).mockResolvedValue(null);
    expect(await loadBookingOutstandingState("booking", "owner", reads())).toBeNull();
    expect(loadBookingDetail).not.toHaveBeenCalled();
  });

  it.each([
    ["a stranger", "stranger", "USER"],
    ["a content officer", "content", "ADMIN_CONTENT"],
  ] as const)("gives %s the same hidden answer for a real id and a missing id, and loads no detail", async (_label, actor, role) => {
    const row = booking();
    const probe = honouring(row);
    const real = await ask(actor, role, row.id);
    const missing = await ask(actor, role, "missing");
    expect(real.result).toEqual({ view: { kind: "hidden" }, state: null });
    expect(missing.result).toEqual(real.result);
    expect(probe.detailWasLoaded()).toBe(false);
    const options = { includeDeleted: false, onlyIf: bookingOwnerOrGuestWhere(actor) };
    expect(vi.mocked(loadBookingDetail).mock.calls[0]?.[1]).toEqual(options);
    expect(vi.mocked(loadBookingDetail).mock.calls[1]?.[1]).toEqual(options);
    expect(real.limit).not.toHaveBeenCalled();
    expect(missing.limit).not.toHaveBeenCalled();
    expect(real.authenticate).not.toHaveBeenCalled();
    expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled();
  });

  it.each([
    ["the owner", "owner", "USER", false, "owner"],
    ["a booking officer", "officer", "ADMIN_BOOKINGS", false, "officer"],
    ["a read-only admin", "readonly", "ADMIN_READONLY", false, "officer"],
    ["a full admin", "admin", "ADMIN", true, "officer"],
  ] as const)("still answers %s, and the booking limit stays after that read", async (_label, actor, role, includeDeleted, audience) => {
    const row = booking();
    const probe = honouring(row);
    const seen: string[] = [];
    vi.mocked(prisma.member.findUnique).mockResolvedValue(memberWith(role) as never);
    const d = reads(actor);
    const limit = vi.fn(async () => { seen.push("limit"); return { success: true, limit: 60, remaining: 59, resetAt: 1 }; });
    const authenticate = vi.fn(async () => { seen.push("auth"); return { tenantId: "tenant", xero: {} as never }; });
    const wrapped = vi.mocked(loadBookingDetail).getMockImplementation();
    vi.mocked(loadBookingDetail).mockImplementation(async (id, options) => {
      seen.push("read");
      return wrapped ? wrapped(id, options) : null;
    });
    const result = await readBookingOutstandingAction(row.id, actor, undefined, {
      loadState: (bookingId, actorId) => loadBookingOutstandingState(bookingId, actorId, d),
      limit, authenticate, readInvoices: vi.fn(async () => []),
    });
    expect(probe.detailWasLoaded()).toBe(true);
    expect(result.view).toMatchObject({ kind: "ready", audience });
    const options = vi.mocked(loadBookingDetail).mock.calls[0]?.[1] as { includeDeleted?: boolean; onlyIf?: unknown };
    expect(options.includeDeleted).toBe(includeDeleted);
    expect(options.onlyIf).toEqual(actor === "owner" ? bookingOwnerOrGuestWhere("owner") : undefined);
    expect(seen[0]).toBe("read");
    expect(seen.indexOf("limit")).toBeGreaterThan(seen.indexOf("read"));
    expect(seen.indexOf("auth")).toBeGreaterThan(seen.indexOf("limit"));
  });

  it.each([
    ["the owner", "owner", "USER"],
    ["a booking officer", "officer", "ADMIN_BOOKINGS"],
    ["a read-only admin", "readonly", "ADMIN_READONLY"],
  ] as const)("loads no detail of a removed booking for %s, the same as a missing id", async (_label, actor, role) => {
    const probe = honouring({ ...booking(), deletedAt: new Date("2026-06-01T00:00:00Z") });
    const real = await ask(actor, role, "booking");
    const missing = await ask(actor, role, "missing");
    expect(real.result).toEqual({ view: { kind: "hidden" }, state: null });
    expect(missing.result).toEqual(real.result);
    expect(probe.detailWasLoaded()).toBe(false);
    const options = vi.mocked(loadBookingDetail).mock.calls[0]?.[1] as { includeDeleted?: boolean; onlyIf?: unknown };
    expect(options.includeDeleted).toBe(false);
    expect(options.onlyIf).toEqual(actor === "owner" ? bookingOwnerOrGuestWhere("owner") : undefined);
    expect(vi.mocked(loadBookingDetail).mock.calls[1]?.[1]).toEqual(vi.mocked(loadBookingDetail).mock.calls[0]?.[1]);
    expect(real.limit).not.toHaveBeenCalled();
    expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled();
  });

  it("still loads a removed booking for a full admin, and keeps the payment door shut", async () => {
    const probe = honouring({ ...booking(), deletedAt: new Date("2026-06-01T00:00:00Z") });
    const { result, limit } = await ask("admin", "ADMIN", "booking");
    expect(probe.detailWasLoaded()).toBe(true);
    const options = vi.mocked(loadBookingDetail).mock.calls[0]?.[1] as { includeDeleted?: boolean; onlyIf?: unknown };
    expect(options.includeDeleted).toBe(true);
    expect(options.onlyIf).toBeUndefined();
    expect(result.view).toEqual({ kind: "hidden" });
    expect(result.state?.collectable).toBe(false);
    expect(limit).not.toHaveBeenCalled();
    expect(readBookingSupplementaryInvoiceIdentities).not.toHaveBeenCalled();
  });
});
