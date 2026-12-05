import { beforeEach, describe, expect, it, vi } from "vitest";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { buildOwnMoneyOverpaymentPayload, ownMoneyOverpaymentReference, OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE } from "@/lib/own-money-overpayment-payload";
import { assertNoLiveOwnMoneyReceipts, createOwnMoneyOverpayment } from "@/lib/xero-own-money-overpayment";

const mocks = vi.hoisted(() => ({
  session: null as ReturnType<typeof xeroTransport> | null,
  lot: vi.fn(), links: vi.fn(), deactivate: vi.fn(), complete: vi.fn(), fail: vi.fn(),
}));
vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: async () => mocks.session,
  callXeroApi: async (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {
  memberCredit: { findUnique: mocks.lot },
  xeroObjectLink: { findMany: mocks.links, updateMany: mocks.deactivate },
  xeroSyncOperation: { findUnique: async () => ({ idempotencyKey: "receipt-key", createdByMemberId: null }), findFirst: async () => ({ id: "operation" }) },
} }));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: vi.fn() }));
vi.mock("@/lib/xero-cash-credit-conversion", () => ({ lockXeroCashCreditDocument: vi.fn() }));
vi.mock("@/lib/xero-contacts", () => ({ findOrCreateXeroContact: async () => "contact-contact-1" }));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: async () => ({ currencyCode: "NZD" }) }));
vi.mock("@/lib/xero-sync", () => ({ completeXeroSyncOperation: mocks.complete, failXeroSyncOperation: mocks.fail, upsertXeroObjectLink: vi.fn() }));

const payload = buildOwnMoneyOverpaymentPayload({ memberCreditId: "lot", amountCents: 30000,
  receiptAccount: "MEMBER_RECEIPTS_BANK", bankAccountCode: "091", receivedOn: "2026-07-01", approvedContactId: null });
const claim = { id: "operation", startedAt: new Date("2026-07-01T00:00:00Z") };
let fake: XeroFake;
let bankId: string;
let overpaymentId: string;

beforeEach(() => {
  vi.clearAllMocks();
  fake = new XeroFake("contact-");
  const contact = fake.createContact("contact-key", "member");
  const receipt = fake.createReceiveOverpayment("original", contact.contactID, "091", 30000, "2026-07-01", ownMoneyOverpaymentReference("lot"));
  bankId = receipt.bankTransactionID;
  overpaymentId = receipt.overpaymentID;
  mocks.session = xeroTransport(fake);
  mocks.lot.mockResolvedValue({ memberId: "member", type: "ADMIN_ADJUSTMENT", amountCents: 30000,
    description: "duplicate payment", xeroCashCreditId: null, xeroCashCredit: null, outsideSpendConvergedAt: null,
    approvalRequest: { ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" } });
  mocks.links.mockResolvedValue([
    { role: OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, active: true, xeroObjectId: bankId, metadata: { receiptGeneration: 1 } },
    { role: OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, active: true, xeroObjectId: overpaymentId },
  ]);
});

describe("receipt retry and recovery read Xero again", () => {
  it.each([
    [{ currencyCode: "AUD" }, /currency differs/],
    [{ reference: "Edited by treasurer" }, /reference differs/],
    [{ bankAccountCode: "999" }, /another bank account/],
  ] as const)("refuses edited saved receipt %j", async (changes, reason) => {
    fake.editBankTransaction(bankId, changes);
    await createOwnMoneyOverpayment({ syncOperation: claim, payload });
    expect(mocks.complete).toHaveBeenCalledWith(claim, expect.objectContaining({ status: "PARTIAL", lastErrorMessage: expect.stringMatching(reason) }));
    expect(mocks.fail).not.toHaveBeenCalled();
    expect(fake.snapshot().bankTransactions).toHaveLength(1);
  });

  it("deactivates removed links and tells finance to use the explicit recovery actions", async () => {
    fake.deleteBankTransaction(bankId);
    await createOwnMoneyOverpayment({ syncOperation: claim, payload });
    expect(mocks.deactivate).toHaveBeenCalledWith(expect.objectContaining({ data: { active: false } }));
    expect(mocks.complete).toHaveBeenCalledWith(claim, expect.objectContaining({ status: "PARTIAL", lastErrorMessage: expect.stringMatching(/Record the receipt again/) }));
    expect(fake.snapshot().bankTransactions).toHaveLength(1);
  });

  it("refuses recovery of a live recorded receipt whose reference was edited", async () => {
    fake.editBankTransaction(bankId, { reference: "Edited reference" });
    await expect(assertNoLiveOwnMoneyReceipts(payload)).rejects.toThrow(/reference was edited/);
  });

  it("checks retired links as well as the reference before allowing recovery", async () => {
    fake.deleteBankTransaction(bankId);
    await expect(assertNoLiveOwnMoneyReceipts(payload)).resolves.toBeUndefined();
    fake.createReceiveOverpayment("unlinked", "contact-contact-1", "091", 30000, "2026-07-01", ownMoneyOverpaymentReference("lot"));
    await expect(assertNoLiveOwnMoneyReceipts(payload)).rejects.toThrow(/still holds a live receipt/);
  });

  it("a replacement retry checks previous generations but does not refuse its own saved receipt", async () => {
    fake.deleteBankTransaction(bankId);
    const replacement = fake.createReceiveOverpayment("replacement", "contact-contact-1", "091", 30000, "2026-07-01", ownMoneyOverpaymentReference("lot", 2));
    mocks.links.mockResolvedValue([
      { role: OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, xeroObjectId: bankId, metadata: { receiptGeneration: 1 } },
      { role: OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, xeroObjectId: replacement.bankTransactionID, metadata: { receiptGeneration: 2 } },
    ]);
    await expect(assertNoLiveOwnMoneyReceipts({ ...payload, receiptGeneration: 2 }, 1)).resolves.toBeUndefined();
    await expect(assertNoLiveOwnMoneyReceipts({ ...payload, receiptGeneration: 2 })).rejects.toThrow(/recorded receipt/);
  });
});

describe("the receipt request sent to Xero", () => {
  it("is pinned byte for byte: a receive-overpayment with no tax, at the club's bank account (F2)", async () => {
    const empty = new XeroFake("contact-");
    empty.createContact("contact-key", "member");
    const session = xeroTransport(empty);
    const sent: unknown[] = [];
    const create = session.xero.accountingApi.createBankTransactions.bind(session.xero.accountingApi);
    session.xero.accountingApi.createBankTransactions = (async (...args: Parameters<typeof create>) => {
      sent.push(args[1]);
      return create(...args);
    }) as typeof create;
    mocks.session = session;
    mocks.links.mockResolvedValue([]);
    // Only the request matters here: the snapshot row after it needs a database this mock does not give.
    await createOwnMoneyOverpayment({ syncOperation: claim, payload }).catch(() => undefined);
    expect(sent.map(body => JSON.stringify(body))).toEqual([JSON.stringify({ bankTransactions: [{
      type: "RECEIVE-OVERPAYMENT",
      contact: { contactID: "contact-contact-1" },
      bankAccount: { code: "091" },
      date: "2026-07-01",
      reference: ownMoneyOverpaymentReference("lot"),
      lineAmountTypes: "NoTax",
      lineItems: [{ description: "Member's own money held as account credit: duplicate payment", quantity: 1, unitAmount: 300 }],
      status: "AUTHORISED",
    }] })]);
  });
});
