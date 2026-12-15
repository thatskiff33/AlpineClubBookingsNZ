/**
 * #5527 (owner decisions F1 and F2): the worker that records a member's-own-
 * money credit in Xero as a receive overpayment, run against the stateful
 * Xero fake and an in-memory store (`support/own-money-receipt-store.ts`).
 * These pin, at unit level, what `xero-own-money-receipt.realdb.test.ts`
 * proves against PostgreSQL: one receipt per lot whatever happens to a reply,
 * a match the app cannot prove left for finance and never created again, and
 * the stamp written under the owner's key and then the document's, all or
 * nothing. `xero-own-money-overpayment-recovery.test.ts` covers a saved
 * receipt edited or removed in Xero, and the request body byte for byte.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOwnMoneyOverpaymentPayload,
  ownMoneyOverpaymentReference,
  OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE,
  OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE,
  type OwnMoneyOverpaymentPayload,
} from "@/lib/own-money-overpayment-payload";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { createOwnMoneyReceiptStore, uniqueViolation, type OwnMoneyReceiptTables } from "./support/own-money-receipt-store";

type Row = Record<string, unknown>;
type Session = ReturnType<typeof xeroTransport>;
const mocks = vi.hoisted(() => ({
  client: null as unknown as Record<string, unknown>,
  session: null as unknown,
  connect: vi.fn(),
  events: [] as string[],
  lockMember: vi.fn(),
  lockDocument: vi.fn(),
  contact: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  upsertLink: vi.fn(),
  postCommit: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_target, key) => mocks.client[key as string] }) }));
vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: mocks.connect,
  callXeroApi: async (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: mocks.lockMember }));
vi.mock("@/lib/xero-cash-credit-conversion", () => ({ lockXeroCashCreditDocument: mocks.lockDocument }));
vi.mock("@/lib/xero-contacts", () => ({ findOrCreateXeroContact: mocks.contact }));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: async () => ({ currencyCode: "NZD" }) }));
vi.mock("@/lib/xero-sync", () => ({ completeXeroSyncOperation: mocks.complete, failXeroSyncOperation: mocks.fail, upsertXeroObjectLink: mocks.upsertLink }));

import { createOwnMoneyOverpayment, receiptMismatch } from "@/lib/xero-own-money-overpayment";

const CLAIMED_AT = new Date("2026-07-01T00:00:00.000Z");
const claim = { id: "receipt-op", startedAt: CLAIMED_AT };
const payloadOf = (receiptGeneration?: number): OwnMoneyOverpaymentPayload => buildOwnMoneyOverpaymentPayload({
  memberCreditId: "lot", amountCents: 30_000, receiptAccount: "MEMBER_RECEIPTS_BANK", bankAccountCode: "091",
  receivedOn: "2026-07-01", approvedContactId: null, ...(receiptGeneration === undefined ? {} : { receiptGeneration }),
});
const payload = payloadOf();
const REFERENCE = ownMoneyOverpaymentReference("lot");

let fake: XeroFake;
let session: Session;
let contactId: string;
let store: ReturnType<typeof createOwnMoneyReceiptStore>;

const lotRow = (changes: Row = {}): Row => ({
  id: "lot", memberId: "member", type: "ADMIN_ADJUSTMENT", amountCents: 30_000, description: "duplicate payment",
  xeroCashCreditId: null, outsideSpendConvergedAt: null, approvalRequest: { ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" }, ...changes,
});
function install(tables: Partial<OwnMoneyReceiptTables> = {}) {
  store = createOwnMoneyReceiptStore({
    xeroSyncOperation: [{ id: "receipt-op", status: "RUNNING", startedAt: CLAIMED_AT, idempotencyKey: "receipt-key", createdByMemberId: null }],
    memberCredit: [lotRow()],
    ...tables,
  });
  mocks.client = store.client as unknown as Record<string, unknown>;
}
const operation = () => store.tables.xeroSyncOperation.find((row) => row.id === "receipt-op")!;
const lot = () => store.tables.memberCredit.find((row) => row.id === "lot")!;
const bankLines = () => fake.snapshot().bankTransactions;
const run = (input: OwnMoneyOverpaymentPayload = payload) => createOwnMoneyOverpayment({ syncOperation: claim, payload: input });
/** A link the worker recorded on the lot, as `upsertXeroObjectLink` writes it. */
const link = (role: string, xeroObjectId: string, receiptGeneration = 1, active = true): Row =>
  ({ localModel: "MemberCredit", localId: "lot", role, xeroObjectId, active, metadata: { receiptGeneration } });
/** Another transaction commits a change to one row: it stays whatever the worker's transaction does next. */
const elsewhere = (model: keyof OwnMoneyReceiptTables, id: string, changes: Row) =>
  store.committedElsewhere((state) => { Object.assign(state[model].find((row) => row.id === id)!, changes); });
const expectPartial = (message: string | RegExp) =>
  expect(mocks.complete).toHaveBeenCalledWith(claim, { status: "PARTIAL", lastErrorMessage: expect.stringMatching(message), responsePayload: { needsFinance: expect.stringMatching(message) } });
const exactly = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.events.length = 0;
  fake = new XeroFake();
  contactId = fake.createContact("contact-key", "member").contactID;
  session = xeroTransport(fake);
  mocks.session = session;
  mocks.connect.mockImplementation(async () => mocks.session);
  mocks.contact.mockImplementation(async () => contactId);
  mocks.lockMember.mockImplementation(async (memberId: string) => { mocks.events.push(`lock member ${memberId}`); });
  mocks.lockDocument.mockImplementation(async (_tx: unknown, rowId: string) => { mocks.events.push(`lock document ${rowId}`); });
  mocks.postCommit.mockResolvedValue(undefined);
  // The outcome is written only onto this run's own RUNNING claim, as the real writer's guard does (INV-INT-029).
  mocks.complete.mockImplementation(async (owned: typeof claim, completion: Row, options?: { store?: typeof store.client }) => {
    const status = (completion.status as string | undefined) ?? "SUCCEEDED";
    const { count } = await (options?.store ?? store.client).xeroSyncOperation.updateMany({
      where: { id: owned.id, status: "RUNNING", startedAt: owned.startedAt },
      data: { status, lastErrorMessage: completion.lastErrorMessage ?? null, responsePayload: completion.responsePayload, xeroObjectId: completion.xeroObjectId ?? null },
    });
    return count === 1 ? { status, deferredPostCommit: mocks.postCommit } : null;
  });
  mocks.upsertLink.mockImplementation(async (input: Row) => {
    const existing = store.tables.xeroObjectLink.find((row) => row.localId === input.localId && row.role === input.role && row.xeroObjectId === input.xeroObjectId);
    if (existing) Object.assign(existing, { active: true, metadata: input.metadata });
    else store.tables.xeroObjectLink.push({ localModel: input.localModel, localId: input.localId, role: input.role, xeroObjectId: input.xeroObjectId, xeroObjectType: input.xeroObjectType, active: true, metadata: input.metadata });
  });
  install();
});

describe("a first receipt", () => {
  it("creates one receive overpayment, records both links and the snapshot row, stamps the lot and completes", async () => {
    await run();

    expect(bankLines()).toHaveLength(1);
    const [line] = bankLines();
    expect(line).toMatchObject({ contactID: contactId, bankAccountCode: "091", totalCents: 30_000, reference: REFERENCE, date: "2026-07-01", status: "AUTHORISED" });
    expect(store.tables.xeroObjectLink.map((row) => [row.role, row.xeroObjectId, row.metadata])).toEqual([
      [OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, line!.bankTransactionID, { receiptGeneration: 1 }],
      [OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, line!.overpaymentID, { receiptGeneration: 1 }],
    ]);
    expect(store.tables.xeroCashCredit).toHaveLength(1);
    const document = store.tables.xeroCashCredit[0]!;
    expect(document).toMatchObject({
      kind: "OVERPAYMENT", xeroDocumentId: line!.overpaymentID, xeroContactId: contactId, currencyCode: "NZD",
      documentDate: new Date("2026-07-01T00:00:00.000Z"), totalCents: 30_000, remainingCents: 30_000,
      appReceiptMemberCreditId: "lot", xeroBankTransactionId: line!.bankTransactionID,
    });
    expect(lot().xeroCashCreditId).toBe(document.id);
    expect(operation()).toMatchObject({
      status: "SUCCEEDED", xeroObjectId: line!.bankTransactionID,
      responsePayload: { bankTransactionId: line!.bankTransactionID, overpaymentId: line!.overpaymentID },
    });
    expect(mocks.postCommit).toHaveBeenCalledOnce();
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("takes the lot owner's credit-ledger key and then the document's before it stamps (INV-LOCK-002)", async () => {
    await run();
    expect(mocks.events).toEqual(["lock member member", `lock document ${store.tables.xeroCashCredit[0]!.id}`]);
  });

  it("records the receipt on the contact of the member who holds the lot now", async () => {
    store.tables.memberCredit[0]!.memberId = "merged-into";
    const other = fake.createContact("other-key", "merged-into").contactID;
    mocks.contact.mockImplementation(async (memberId: string) => (memberId === "merged-into" ? other : contactId));
    await run();
    expect(bankLines()[0]!.contactID).toBe(other);
    expect(mocks.events[0]).toBe("lock member merged-into");
  });
});

describe("one receipt per lot, whatever happens to a reply", () => {
  it("adopts the receipt a lost reply left in Xero and never creates a second", async () => {
    session.failAfterApply("createBankTransactions", { transportError: "ECONNRESET" });
    await expect(run()).rejects.toBeDefined();
    expect(mocks.fail).toHaveBeenCalledOnce();
    expect(lot().xeroCashCreditId).toBeNull();
    expect(bankLines()).toHaveLength(1);

    await run();

    expect(bankLines()).toHaveLength(1);
    expect(lot().xeroCashCreditId).toBe(store.tables.xeroCashCredit[0]!.id);
    expect(operation()).toMatchObject({ status: "SUCCEEDED", xeroObjectId: bankLines()[0]!.bankTransactionID });
  });

  it("completes a replay of a stamped lot without asking Xero anything", async () => {
    install({ memberCredit: [lotRow({ xeroCashCreditId: "cash-row" })],
      xeroCashCredit: [{ id: "cash-row", appReceiptMemberCreditId: "lot", xeroDocumentId: "overpayment-7", xeroBankTransactionId: "bank-7" }] });
    await run();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(operation()).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "bank-7", responsePayload: { bankTransactionId: "bank-7", overpaymentId: "overpayment-7" } });
  });

  it.each([
    ["converted from someone else's overpayment", { appReceiptMemberCreditId: "other-lot", xeroBankTransactionId: "bank-7" }],
    ["backed by a document with no bank line", { appReceiptMemberCreditId: "lot", xeroBankTransactionId: null }],
  ] as const)("leaves a lot already %s for finance, asking Xero nothing", async (_case, document) => {
    install({ memberCredit: [lotRow({ xeroCashCreditId: "cash-row" })], xeroCashCredit: [{ id: "cash-row", xeroDocumentId: "overpayment-7", ...document }] });
    await run();
    expectPartial(exactly("This credit is already backed by another Xero document; finance needs to check it."));
    expect(operation().status).toBe("PARTIAL");
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("uses a receipt it already recorded, read again from Xero, without creating another", async () => {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, line.bankTransactionID), link(OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, line.overpaymentID)] });
    await run();
    expect(bankLines()).toHaveLength(1);
    expect(store.tables.xeroCashCredit[0]).toMatchObject({ xeroDocumentId: line.overpaymentID, xeroBankTransactionId: line.bankTransactionID });
    expect(operation().status).toBe("SUCCEEDED");
  });

  it("records the overpayment link when only the bank line's link was saved", async () => {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, line.bankTransactionID)] });
    await run();
    expect(store.tables.xeroObjectLink.map((row) => [row.role, row.xeroObjectId])).toEqual([
      [OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, line.bankTransactionID], [OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, line.overpaymentID],
    ]);
    expect(bankLines()).toHaveLength(1);
    expect(operation().status).toBe("SUCCEEDED");
  });

  it("leaves for finance a saved receipt whose overpayment is not the one recorded", async () => {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, line.bankTransactionID), link(OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, "overpayment-elsewhere")] });
    await run();
    expectPartial(exactly("The recorded receipt changed in Xero: its overpayment differs. Correct it in Xero and Retry, or remove it and choose Record the receipt again."));
    expect(store.tables.xeroCashCredit).toHaveLength(0);
  });

  it("never creates again a receipt its links prove was made, when Xero cannot find it", async () => {
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, "bank-gone"), link(OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, "overpayment-gone")] });
    await run();
    expectPartial(exactly(`Xero cannot find the recorded receipt with the reference "${REFERENCE}". Check Xero, then choose Record the receipt again if the money arrived, or Withdraw this credit if it did not.`));
    expect(bankLines()).toHaveLength(0);
    expect(store.tables.xeroObjectLink.every((row) => row.active === false)).toBe(true);
  });

  it("reads a 404 for a saved receipt as not found, and still creates nothing", async () => {
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, "bank-gone")] });
    session.failNext({ statusCode: 404 });
    await run();
    expectPartial(/Xero cannot find the recorded receipt/);
    expect(bankLines()).toHaveLength(0);
  });

  it("fails, creating nothing, when reading a saved receipt fails for another reason", async () => {
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, "bank-1")] });
    session.failNext({ statusCode: 500 });
    await expect(run()).rejects.toBeDefined();
    expect(mocks.fail).toHaveBeenCalledOnce();
    expect(bankLines()).toHaveLength(0);
    expect(mocks.complete).not.toHaveBeenCalled();
  });
});

describe("a match the app cannot prove is left for finance", () => {
  it("never picks between two live receipts with the same reference", async () => {
    fake.createReceiveOverpayment("one", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    fake.createReceiveOverpayment("two", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    await run();
    expectPartial(exactly(`Xero holds 2 receipts with the reference "${REFERENCE}", so the app cannot tell which is this credit's. Finance needs to remove the extra one in Xero, then retry.`));
    expect(bankLines()).toHaveLength(2);
    expect(store.tables.xeroObjectLink).toHaveLength(0);
  });

  it("asks finance to record again or withdraw when the only receipt was removed in Xero", async () => {
    const removed = fake.createReceiveOverpayment("one", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    fake.deleteBankTransaction(removed.bankTransactionID);
    await run();
    expectPartial(exactly(`The receipt with the reference "${REFERENCE}" was removed in Xero. If the money arrived, choose Record the receipt again. If it never arrived, choose Withdraw this credit; a credit already spent must first be restored by cancelling or correcting the booking.`));
    expect(bankLines()).toHaveLength(1);
    expect(lot().xeroCashCreditId).toBeNull();
  });

  it("adopts the one live receipt beside a removed one", async () => {
    const removed = fake.createReceiveOverpayment("one", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    fake.deleteBankTransaction(removed.bankTransactionID);
    const live = fake.createReceiveOverpayment("two", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    await run();
    expect(bankLines()).toHaveLength(2);
    expect(store.tables.xeroCashCredit[0]).toMatchObject({ xeroBankTransactionId: live.bankTransactionID });
    expect(operation().status).toBe("SUCCEEDED");
  });

  it("does not link a receipt with this reference on another contact, nor create another", async () => {
    const stranger = fake.createContact("stranger-key", "stranger").contactID;
    fake.createReceiveOverpayment("one", stranger, "091", 30_000, "2026-07-01", REFERENCE);
    await run();
    expectPartial(exactly(`A receipt with the reference "${REFERENCE}" is in Xero, but it is on another Xero contact, so the app did not link it or create another. Finance needs to check it in Xero.`));
    expect(bankLines()).toHaveLength(1);
    expect(store.tables.xeroObjectLink).toHaveLength(0);
  });

  it("does not link a receipt Xero describes without its type, contact or overpayment", async () => {
    session.xero.accountingApi.getBankTransactions = (async () => ({ body: { bankTransactions: [{ bankTransactionID: "bare" }] } })) as never;
    await run();
    expectPartial(/is in Xero, but it is not a receive overpayment, so the app did not link it or create another/);
    expect(bankLines()).toHaveLength(0);
  });

  it("checks earlier generations first, and creates nothing while one is still live", async () => {
    fake.createReceiveOverpayment("first", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    await run(payloadOf(2));
    expectPartial(exactly(`Xero still holds a live receipt with the reference "${REFERENCE}". Remove or correct it in Xero before recording the receipt again or withdrawing the credit.`));
    expect(bankLines()).toHaveLength(1);
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("creates generation 2 under its own reference once generation 1 is gone", async () => {
    const first = fake.createReceiveOverpayment("first", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    fake.deleteBankTransaction(first.bankTransactionID);
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, first.bankTransactionID, 1, false)] });
    await run(payloadOf(2));
    expect(bankLines().map((line) => [line.reference, line.status])).toEqual([[REFERENCE, "DELETED"], [ownMoneyOverpaymentReference("lot", 2), "AUTHORISED"]]);
    expect(store.tables.xeroObjectLink.filter((row) => row.active).map((row) => row.metadata)).toEqual([{ receiptGeneration: 2 }, { receiptGeneration: 2 }]);
    expect(operation().status).toBe("SUCCEEDED");
  });
});

describe("refusals before anything is sent", () => {
  it.each(['lot"', 'lot\\', 'lot '])("fails the receipt lookup for unsafe lot id %j before the contact step, without posting or stamping", async (memberCreditId) => {
    // A recorded receipt Xero no longer holds: a safe reference would deactivate these links before searching.
    const recorded = { ...link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, "bank-gone"), localId: memberCreditId };
    install({ memberCredit: [lotRow({ id: memberCreditId })], xeroObjectLink: [recorded] });
    const read = vi.spyOn(session.xero.accountingApi, "getBankTransaction");
    const search = vi.spyOn(session.xero.accountingApi, "getBankTransactions");
    const create = vi.spyOn(session.xero.accountingApi, "createBankTransactions");
    await expect(run({ ...payload, memberCreditId })).rejects.toThrow("cannot be searched for exactly");
    expect(mocks.fail).toHaveBeenCalledOnce();
    expect(mocks.contact).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(store.tables.xeroObjectLink.map((row) => row.active)).toEqual([true]);
    expect(store.tables.memberCredit[0].xeroCashCreditId).toBeNull();
  });

  it("refuses generation 2 of a lot id ending in a space before the contact step, though its own reference is safe", async () => {
    // "App credit lot  v2" passes on its own; generation 1's "App credit lot " is searched too, so it refuses first.
    install({ memberCredit: [lotRow({ id: "lot " })] });
    const search = vi.spyOn(session.xero.accountingApi, "getBankTransactions");
    await expect(run({ ...payloadOf(2), memberCreditId: "lot " })).rejects.toThrow("cannot be searched for exactly");
    expect(mocks.fail).toHaveBeenCalledOnce();
    expect(mocks.contact).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<OwnMoneyReceiptTables>]>([
    ["no lot", { memberCredit: [] }],
    ["a withdrawn lot", { memberCredit: [lotRow({ outsideSpendConvergedAt: CLAIMED_AT })] }],
    ["a lot of another credit type", { memberCredit: [lotRow({ type: "CANCELLATION" })] }],
    ["a lot of other cents", { memberCredit: [lotRow({ amountCents: 29_999 })] }],
    ["a lot approved for another receipt account", { memberCredit: [lotRow({ approvalRequest: { ownMoneyReceiptAccount: "STRIPE_BANK" } })] }],
    ["a lot with no approval request", { memberCredit: [lotRow({ approvalRequest: null })] }],
  ])("fails the operation for %s, asking Xero nothing", async (_case, tables) => {
    install(tables);
    await expect(run()).rejects.toThrow("This receipt does not match an approved credit of the member's own money for that amount and account.");
    expect(mocks.fail).toHaveBeenCalledWith(claim, expect.any(Error));
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("fails an operation that has no idempotency key", async () => {
    install({ xeroSyncOperation: [{ id: "receipt-op", status: "RUNNING", startedAt: CLAIMED_AT, idempotencyKey: null, createdByMemberId: null }] });
    await expect(run()).rejects.toThrow("This receipt operation has no idempotency key.");
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("stops silently, sending nothing, when its claim was lost before the first Xero call", async () => {
    install({ xeroSyncOperation: [{ id: "receipt-op", status: "PENDING", startedAt: CLAIMED_AT, idempotencyKey: "receipt-key", createdByMemberId: null }] });
    await run();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("stops silently, creating nothing, when its claim is lost during the search", async () => {
    const search = session.xero.accountingApi.getBankTransactions.bind(session.xero.accountingApi);
    session.xero.accountingApi.getBankTransactions = (async (...args: Parameters<typeof search>) => {
      elsewhere("xeroSyncOperation", "receipt-op", { status: "PENDING" });
      return search(...args);
    }) as typeof search;
    await run();
    expect(bankLines()).toHaveLength(0);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it.each([
    ["a search answered without a list", "getBankTransactions", { bankTransactions: undefined }, "Xero answered the receipt search without a list, so nothing was created."],
    ["a search listing a receipt with no id", "getBankTransactions", { bankTransactions: [{ reference: REFERENCE }] }, "Xero returned an unidentified receipt; nothing was created."],
    ["a create answered with no receipt", "createBankTransactions", { bankTransactions: [] }, "Xero did not return the receipt for this credit."],
  ] as const)("fails, recording nothing, on %s", async (_case, call, body, message) => {
    session.xero.accountingApi[call] = (async () => ({ body })) as never;
    await expect(run()).rejects.toThrow(message);
    expect(mocks.fail).toHaveBeenCalledOnce();
    expect(store.tables.xeroObjectLink).toHaveLength(0);
    expect(lot().xeroCashCreditId).toBeNull();
  });

  it.each([
    ["without a list", { bankTransactions: undefined }, "Xero did not return a receipt list; nothing was created."],
    ["naming another receipt", { bankTransactions: [{ bankTransactionID: "another" }] }, "Xero did not identify the requested receipt; nothing was created."],
  ] as const)("fails when Xero answers the read of a saved receipt %s", async (_case, body, message) => {
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, "bank-1")] });
    session.xero.accountingApi.getBankTransaction = (async () => ({ body })) as never;
    await expect(run()).rejects.toThrow(message);
    expect(bankLines()).toHaveLength(0);
  });
});

describe("the overpayment's snapshot row", () => {
  it("adds this lot and bank line to a row a refresh wrote first, then stamps", async () => {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({ xeroCashCredit: [{ id: "refreshed", kind: "OVERPAYMENT", xeroDocumentId: line.overpaymentID, xeroContactId: contactId, appReceiptMemberCreditId: null, xeroBankTransactionId: null }] });
    await run();
    expect(store.tables.xeroCashCredit).toEqual([expect.objectContaining({ id: "refreshed", appReceiptMemberCreditId: "lot", xeroBankTransactionId: line.bankTransactionID })]);
    expect(lot().xeroCashCreditId).toBe("refreshed");
  });

  it("re-reads the row a concurrent refresh inserted first, instead of failing on the unique key", async () => {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({ xeroCashCredit: [{ id: "refreshed", kind: "OVERPAYMENT", xeroDocumentId: line.overpaymentID, xeroContactId: contactId, appReceiptMemberCreditId: null, xeroBankTransactionId: null }] });
    const read = store.client.xeroCashCredit.findUnique;
    store.client.xeroCashCredit.findUnique = vi.fn(read).mockResolvedValueOnce(null);
    await run();
    expect(store.tables.xeroCashCredit).toHaveLength(1);
    expect(lot().xeroCashCreditId).toBe("refreshed");
  });

  it("fails for a retry when the row can be neither inserted nor read", async () => {
    store.client.xeroCashCredit.findUnique = async () => null;
    store.client.xeroCashCredit.create = async () => { throw uniqueViolation(); };
    await expect(run()).rejects.toThrow("The receipt's overpayment could not be recorded; it will be tried again.");
    expect(lot().xeroCashCreditId).toBeNull();
  });

  it("fails on any other insert error, leaving the lot unstamped", async () => {
    const failure = new Error("connection lost");
    store.client.xeroCashCredit.create = async () => { throw failure; };
    await expect(run()).rejects.toBe(failure);
    expect(mocks.fail).toHaveBeenCalledWith(claim, failure);
    expect(lot().xeroCashCreditId).toBeNull();
  });

  it("never moves a posted receipt to the contact of the member who holds the lot now", async () => {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({ xeroObjectLink: [link(OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, line.bankTransactionID), link(OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE, line.overpaymentID)],
      xeroCashCredit: [{ id: "refreshed", kind: "OVERPAYMENT", xeroDocumentId: line.overpaymentID, xeroContactId: "contact-before-merge", appReceiptMemberCreditId: null, xeroBankTransactionId: null }] });
    await run();
    expectPartial(exactly(`Xero overpayment ${line.overpaymentID} is on another Xero contact than the member who holds this credit now (after a merge or a contact change), so the app did not link it: a posted receipt is never moved. Finance needs to resolve the contact in Xero, then retry.`));
    expect(store.tables.xeroCashCredit[0]).toMatchObject({ appReceiptMemberCreditId: null, xeroBankTransactionId: null });
    expect(lot().xeroCashCreditId).toBeNull();
  });

  it("does not link a row the app already recorded for another lot", async () => {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({ xeroCashCredit: [{ id: "taken", kind: "OVERPAYMENT", xeroDocumentId: line.overpaymentID, xeroContactId: contactId, appReceiptMemberCreditId: "other-lot", xeroBankTransactionId: line.bankTransactionID }] });
    await run();
    expectPartial(exactly(`Xero overpayment ${line.overpaymentID} is already recorded in the app for something else, so this credit was not linked to it. Finance needs to check the receipt in Xero.`));
    expect(lot().xeroCashCreditId).toBeNull();
  });
});

describe("the stamp, all or nothing", () => {
  /** A receipt in Xero and its row, ready for the stamp, so each test plays one race against it. */
  function readyToStamp(extraLots: Row[] = []) {
    const line = fake.createReceiveOverpayment("earlier", contactId, "091", 30_000, "2026-07-01", REFERENCE);
    install({
      memberCredit: [lotRow(), ...extraLots],
      xeroCashCredit: [{ id: "doc-row", kind: "OVERPAYMENT", xeroDocumentId: line.overpaymentID, xeroContactId: contactId, appReceiptMemberCreditId: "lot", xeroBankTransactionId: line.bankTransactionID }],
    });
    return line;
  }

  it("refuses to link an overpayment the app already converted to another lot's credit", async () => {
    const line = readyToStamp([{ id: "converted", memberId: "member", amountCents: 12_000, xeroCashCreditId: "doc-row" }]);
    await run();
    expectPartial(exactly(`Xero overpayment ${line.overpaymentID} was already converted to credit in the app, so this credit was not linked to it. The member can use the credit, but a booking's Xero invoice stays short by that amount until finance resolves the failed receipt. Finance must check that the member does not hold the same money twice.`));
    expect(lot().xeroCashCreditId).toBeNull();
  });

  it("ignores a spent-down row on the same document when it counts conversions", async () => {
    readyToStamp([{ id: "reversal", memberId: "member", amountCents: -12_000, xeroCashCreditId: "doc-row" }]);
    await run();
    expect(lot().xeroCashCreditId).toBe("doc-row");
  });

  it("writes nothing when another run took the claim before the stamp's transaction", async () => {
    readyToStamp();
    const recordLink = mocks.upsertLink.getMockImplementation()!;
    // The adopted receipt's links are recorded; then a stale reset hands the row to another run.
    mocks.upsertLink.mockImplementation(async (input: Row) => {
      await recordLink(input);
      if (input.role === OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE) elsewhere("xeroSyncOperation", "receipt-op", { startedAt: new Date("2026-07-01T00:01:00.000Z") });
    });
    await run();
    expect(store.tables.xeroObjectLink).toHaveLength(2);
    expect(lot().xeroCashCreditId).toBeNull();
    expect(mocks.events).toEqual([]);
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("writes nothing when the claim is lost while waiting for the document's key", async () => {
    readyToStamp();
    mocks.lockDocument.mockImplementationOnce(async () => { elsewhere("xeroSyncOperation", "receipt-op", { status: "PENDING" }); });
    await run();
    expect(lot().xeroCashCreditId).toBeNull();
    expect(operation().status).toBe("PENDING");
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("fails for a Retry, stamping nothing, when a merge moved the lot before the owner's key was taken", async () => {
    readyToStamp();
    mocks.lockMember.mockImplementationOnce(async () => { elsewhere("memberCredit", "lot", { memberId: "merged-into" }); });
    await expect(run()).rejects.toThrow("This credit moved to another member while its receipt was being recorded. An officer must press Retry so the receipt is checked under its current owner.");
    expect(lot()).toMatchObject({ memberId: "merged-into", xeroCashCreditId: null });
    expect(mocks.fail).toHaveBeenCalledOnce();
  });

  it("leaves for finance a lot another document backed while the stamp waited", async () => {
    readyToStamp();
    mocks.lockDocument.mockImplementationOnce(async () => { elsewhere("memberCredit", "lot", { xeroCashCreditId: "another-doc" }); });
    await run();
    expectPartial(exactly("This credit is already backed by another Xero document; finance needs to check it."));
    expect(lot().xeroCashCreditId).toBe("another-doc");
  });

  it("completes without a second stamp when another run stamped the same document first", async () => {
    readyToStamp();
    mocks.lockDocument.mockImplementationOnce(async () => { elsewhere("memberCredit", "lot", { xeroCashCreditId: "doc-row" }); });
    await run();
    expect(lot().xeroCashCreditId).toBe("doc-row");
    expect(operation().status).toBe("SUCCEEDED");
  });

  it("undoes the stamp when the completion lands on no claim", async () => {
    readyToStamp();
    mocks.complete.mockResolvedValueOnce(null);
    await run();
    expect(lot().xeroCashCreditId).toBeNull();
    expect(operation().status).toBe("RUNNING");
    expect(mocks.postCommit).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });

  it("runs the completion's post-commit step only after the stamp commits", async () => {
    readyToStamp();
    // The store writes in place, so the stamped lot alone cannot tell "after commit"
    // from "inside the transaction": the open-transaction count can.
    mocks.postCommit.mockImplementation(async () => {
      mocks.events.push(`post-commit, lot stamped: ${String(lot().xeroCashCreditId)}, open transactions: ${store.openTransactions()}`);
    });
    await run();
    expect(mocks.events.at(-1)).toBe("post-commit, lot stamped: doc-row, open transactions: 0");
  });
});

describe("receiptMismatch", () => {
  const read = { bankTransactionId: "bank-1", overpaymentId: "overpayment-1", contactId: "contact-1", type: "RECEIVE-OVERPAYMENT", status: "AUTHORISED",
    cents: 30_000, bankAccountCode: "091", reference: REFERENCE, currencyCode: "NZD" };
  const expected = { contactId: "contact-1", cents: 30_000, bankAccountCode: "091", reference: REFERENCE, currencyCode: "NZD" };

  it("accepts the exact receipt", () => {
    expect(receiptMismatch(read, expected)).toBeNull();
  });

  it.each([
    [{ status: "VOIDED" }, "it has been removed in Xero"],
    [{ status: "DELETED" }, "it has been removed in Xero"],
    [{ type: "SPEND-OVERPAYMENT" }, "it is not a receive overpayment"],
    [{ overpaymentId: "" }, "Xero gave no overpayment for it"],
    [{ contactId: "contact-2" }, "it is on another Xero contact"],
    [{ cents: 29_999 }, "its amount differs"],
    [{ cents: null }, "its amount differs"],
  ] as const)("names why %j is not this receipt", (changes, reason) => {
    expect(receiptMismatch({ ...read, ...changes }, expected)).toBe(reason);
  });
});
