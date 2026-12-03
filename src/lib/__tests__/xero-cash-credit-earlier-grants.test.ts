import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { matchesWhere } from "./support/prisma-where";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { assertOwnMoneyGrantNotConverted } from "@/lib/xero-cash-credit-earlier-grants";

// #5204 (`INV-PAY-173`, lane decision of 2 Dec 2026): a "Member's own money"
// grant is refused while converted credit exists for the member or their
// contact. PR #5641 review D: the words say whether this member holds the lot or
// another member on their Xero contact does, without naming that member; review
// A: a request for that payment is rejected and the rest converted.
type Row = Record<string, unknown>;
const DOCUMENT = { kind: "OVERPAYMENT", xeroDocumentId: "xero-doc-1", xeroContactId: "contact-c" };
const lot = (id: string, memberId: string, amountCents: number, createdAt = "2026-06-10T00:00:00.000Z"): Row => ({
  id, memberId, amountCents, xeroCashCreditId: "cash-1", xeroCashCredit: DOCUMENT, createdAt: new Date(createdAt),
});

function tx(credits: Row[], members: Row[]) {
  return {
    member: { findUnique: async ({ where }: { where: { id: string } }) => members.find((member) => member.id === where.id) ?? null },
    memberCredit: {
      findFirst: async ({ where }: { where: unknown }) => {
        const rows = credits.filter((row) => matchesWhere(row, where as Record<string, unknown>));
        rows.sort((a, b) => (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime());
        return rows[0] ? { xeroCashCredit: { kind: DOCUMENT.kind, xeroDocumentId: DOCUMENT.xeroDocumentId } } : null;
      },
    },
  } as unknown as Prisma.TransactionClient;
}

const grant = (memberId: string) => ({ memberId, amountCents: 10_000, grantAccount: "MEMBER_OWN_MONEY", xeroCashCreditId: null });

describe("assertOwnMoneyGrantNotConverted", () => {
  it("says this member holds the converted credit when they do, and points a request for that payment to the rest", async () => {
    const refusal = assertOwnMoneyGrantNotConverted(tx([lot("lot-m", "m", 20_000)], [{ id: "m", xeroContactId: "contact-c" }]), grant("m"));
    await expect(refusal).rejects.toThrow(/^This member holds credit converted from Xero overpayment xero-doc-1, .*may give them the same money twice\./);
    await expect(assertOwnMoneyGrantNotConverted(tx([lot("lot-m", "m", 20_000)], [{ id: "m", xeroContactId: null }]), grant("m")))
      .rejects.toThrow(/reject or drop this request: the member already has the credit converted from it, and once this request is gone any part of that payment Xero Unallocated Payments still offers to convert can be converted there\./);
  });

  it("says another member holds it when the lot is on this member's contact but held by someone else, naming no one", async () => {
    // Contact C was re-linked from L, who holds the $300 lot, to M, who holds nothing.
    const db = tx([lot("lot-l", "l", 30_000)], [{ id: "m", xeroContactId: "contact-c" }, { id: "l", xeroContactId: null }]);
    const refusal = assertOwnMoneyGrantNotConverted(db, grant("m"));
    await expect(refusal).rejects.toThrow(/^Another member holds credit converted from Xero overpayment xero-doc-1, which is on this member's Xero contact, /);
    await expect(assertOwnMoneyGrantNotConverted(db, grant("m"))).rejects.not.toThrow(/This member holds|member already has/);
  });

  it("prefers the member's own lot over an older one on their contact", async () => {
    const db = tx([lot("lot-l", "l", 30_000, "2026-06-01T00:00:00.000Z"), lot("lot-m", "m", 5_000)], [{ id: "m", xeroContactId: "contact-c" }]);
    await expect(assertOwnMoneyGrantNotConverted(db, grant("m"))).rejects.toThrow(/^This member holds/);
  });

  it("lets a grant through with no converted lot, and never reads for goodwill or a conversion", async () => {
    const db = tx([lot("lot-l", "l", 30_000)], [{ id: "m", xeroContactId: "contact-other" }]);
    await expect(assertOwnMoneyGrantNotConverted(db, grant("m"))).resolves.toBeUndefined();
    const held = tx([lot("lot-m", "m", 20_000)], [{ id: "m", xeroContactId: "contact-c" }]);
    await expect(assertOwnMoneyGrantNotConverted(held, { ...grant("m"), grantAccount: "GOODWILL" })).resolves.toBeUndefined();
    await expect(assertOwnMoneyGrantNotConverted(held, { ...grant("m"), xeroCashCreditId: "cash-1" })).resolves.toBeUndefined();
  });
});
