import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({ mapping: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-mappings", () => ({ getResolvedAccountMapping: mocks.mapping }));

import { confirmOwnMoneyGrant, ownMoneyGrantDocumentNotice, ownMoneyReceiptAccountCodes, resolveOwnMoneyReceiptAccountCode } from "@/lib/own-money-receipt";
import { OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE, OWN_MONEY_GRANT_DOCUMENTS_CHANGED_MESSAGE, OWN_MONEY_RECEIPT_MAPPING_READ_FAILED_MESSAGE } from "@/lib/admin-credit-grant-account";

const confirmedAt = new Date("2026-07-01T00:00:00.000Z");
const document = {
  id: "local-document", xeroDocumentId: "xero-document", kind: "OVERPAYMENT", documentDate: new Date("2026-06-01T00:00:00.000Z"),
  totalCents: 30_000, remainingCents: 30_000, currencyCode: "NZD", appReceiptMemberCreditId: null as string | null,
  backedCredits: [] as { amountCents: number }[],
};
function store(rows = [document], contactId: string | null = "contact", heldLots: { xeroCashCreditId: string }[] = []) {
  return {
    member: { findUnique: vi.fn().mockResolvedValue({ xeroContactId: contactId }) },
    memberCredit: { findMany: vi.fn().mockResolvedValue(heldLots) },
    xeroCashCredit: { findMany: vi.fn().mockResolvedValue(rows) },
  } as unknown as Prisma.TransactionClient;
}

describe("own-money approval confirmation", () => {
  it("needs no tick when there is no open or converted document", async () => {
    await expect(confirmOwnMoneyGrant(store([]), "member", "approver", undefined, confirmedAt)).resolves.toBeUndefined();
    await expect(confirmOwnMoneyGrant(store([{ ...document, remainingCents: 0 }]), "member", "approver", undefined, confirmedAt)).resolves.toBeUndefined();
  });

  it("lists a document backing a lot the member holds, used up and on another contact (#5527, after a merge)", async () => {
    const elsewhere = { ...document, id: "merged-document", remainingCents: 0 };
    const tx = store([elsewhere], "contact", [{ xeroCashCreditId: "merged-document" }]);
    const notice = await ownMoneyGrantDocumentNotice("member", tx);
    expect(notice.documents.map((row) => row.id)).toEqual(["merged-document"]);
    expect(vi.mocked(tx.xeroCashCredit.findMany).mock.calls[0]![0]!.where).toEqual({ OR: [{ xeroContactId: "contact" }, { id: { in: ["merged-document"] } }] });
    await expect(confirmOwnMoneyGrant(tx, "member", "approver", undefined, confirmedAt)).rejects.toThrow(OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE);
  });

  it("needs no tick when the member's only document is an app receipt whose credit is used up (#5527)", async () => {
    const usedUp = { ...document, id: "app-receipt", appReceiptMemberCreditId: "lot", remainingCents: 0, backedCredits: [{ amountCents: 30_000 }] };
    const tx = store([usedUp], "contact", [{ xeroCashCreditId: "app-receipt" }]);
    expect((await ownMoneyGrantDocumentNotice("member", tx)).documents).toEqual([]);
    await expect(confirmOwnMoneyGrant(tx, "member", "approver", undefined, confirmedAt)).resolves.toBeUndefined();
  });

  it("still needs the tick for an app receipt with a balance left (#5527)", async () => {
    const partSpent = { ...document, id: "app-receipt", appReceiptMemberCreditId: "lot", remainingCents: 10_000 };
    const tx = store([partSpent], "contact", [{ xeroCashCreditId: "app-receipt" }]);
    expect((await ownMoneyGrantDocumentNotice("member", tx)).documents).toMatchObject([{ id: "app-receipt", remainingCents: 10_000 }]);
    await expect(confirmOwnMoneyGrant(tx, "member", "approver", undefined, confirmedAt)).rejects.toThrow(OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE);
  });

  it("refuses an open document without the tick", async () => {
    await expect(confirmOwnMoneyGrant(store(), "member", "approver", undefined, confirmedAt)).rejects.toThrow(OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE);
  });

  it("records who confirmed, when, the document ids and what was converted", async () => {
    const tx = store([{ ...document, remainingCents: 0, backedCredits: [{ amountCents: 20_000 }, { amountCents: 10_000 }] }]);
    const notice = await ownMoneyGrantDocumentNotice("member", tx);
    await expect(confirmOwnMoneyGrant(tx, "member", "approver", { confirmed: true, snapshot: notice.snapshot }, confirmedAt)).resolves.toMatchObject({
      confirmedById: "approver", confirmedAt: confirmedAt.toISOString(),
      documents: [{ id: "local-document", xeroDocumentId: "xero-document", convertedCents: 30_000 }],
    });
  });

  it("refuses an unchecked confirmation even with a current snapshot", async () => {
    const tx = store();
    const notice = await ownMoneyGrantDocumentNotice("member", tx);
    await expect(confirmOwnMoneyGrant(tx, "member", "approver", { confirmed: false, snapshot: notice.snapshot }, confirmedAt)).rejects.toThrow(OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE);
  });

  it("requires a fresh confirmation if a conversion landed after the screen loaded, even for the same document ids", async () => {
    const before = await ownMoneyGrantDocumentNotice("member", store());
    const after = store([{ ...document, backedCredits: [{ amountCents: 30_000 }] }]);
    await expect(confirmOwnMoneyGrant(after, "member", "approver", { confirmed: true, snapshot: before.snapshot }, confirmedAt)).rejects.toThrow(OWN_MONEY_GRANT_DOCUMENTS_CHANGED_MESSAGE);
  });

  it("detects a newly visible document or changed contact", async () => {
    const before = await ownMoneyGrantDocumentNotice("member", store([]));
    await expect(confirmOwnMoneyGrant(store(), "member", "approver", { confirmed: true, snapshot: before.snapshot }, confirmedAt)).rejects.toThrow(OWN_MONEY_GRANT_DOCUMENTS_CHANGED_MESSAGE);
    const notice = await ownMoneyGrantDocumentNotice("member", store());
    await expect(confirmOwnMoneyGrant(store([], "other-contact"), "member", "approver", { confirmed: true, snapshot: notice.snapshot }, confirmedAt)).rejects.toThrow(OWN_MONEY_GRANT_DOCUMENTS_CHANGED_MESSAGE);
  });

  it("shows open prepayments as well as overpayments", async () => {
    const notice = await ownMoneyGrantDocumentNotice("member", store([{ ...document, kind: "PREPAYMENT" }]));
    expect(notice.documents).toMatchObject([{ kind: "PREPAYMENT", totalCents: 30_000, documentDate: "2026-06-01" }]);
  });
});

describe("explicit receipt account mappings", () => {
  beforeEach(() => vi.resetAllMocks());

  it("neither offers nor accepts the default Stripe code without a configured mapping", async () => {
    mocks.mapping.mockResolvedValue({ code: "606", codeExplicitlyConfigured: false });
    expect(await ownMoneyReceiptAccountCodes()).toEqual({ MEMBER_RECEIPTS_BANK: null, STRIPE_BANK: null });
    await expect(resolveOwnMoneyReceiptAccountCode("STRIPE_BANK")).rejects.toThrow(/Xero account mappings/);
  });

  it("offers and accepts an explicitly configured Stripe code", async () => {
    mocks.mapping.mockResolvedValue({ code: "606", codeExplicitlyConfigured: true });
    expect((await ownMoneyReceiptAccountCodes()).STRIPE_BANK).toBe("606");
    await expect(resolveOwnMoneyReceiptAccountCode("STRIPE_BANK")).resolves.toBe("606");
  });

  it("distinguishes an unreadable mapping from an unmapped account and refuses the write", async () => {
    mocks.mapping.mockRejectedValue(new Error("unavailable"));
    expect(await ownMoneyReceiptAccountCodes()).toEqual({});
    await expect(resolveOwnMoneyReceiptAccountCode("STRIPE_BANK")).rejects.toThrow(OWN_MONEY_RECEIPT_MAPPING_READ_FAILED_MESSAGE);
  });
});
