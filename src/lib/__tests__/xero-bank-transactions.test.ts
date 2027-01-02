/**
 * #4997 PR 1: the one Xero wrapper for Spend Money, Receive Money and bank
 * transfers, run through the app's own `callXeroApi` against the stateful
 * Xero fake (#4908). It pins what the Stripe fee and payout poster will rely
 * on: the body Xero receives, a replayed key creating nothing twice, a key
 * reused with another date refused, the lock refusal typed only when it is
 * certain, and lookups by exact reference alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-api-usage", async (original) => ({
  ...((await original()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: vi.fn(async () => undefined),
  xeroDailyBudgetAllowsDeferrableCall: vi.fn(async () => true),
}));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { setXeroClientForTests, resetXeroClientForTests } = await import("@/lib/xero-test-client-override");
const { resetXeroRateLimitStateForTests } = await import("@/lib/xero-api-client");
const { getXeroErrorStatusCode } = await import("@/lib/xero-error-shape");
const { markXeroErrorAfterUnansweredTry, responseNamesXeroDocument, responseProvesXeroRefusedCreate } = await import("@/lib/xero-json");
const { BASELINE_XERO_TAX_RENDERING, xeroTaxRenderingOf } = await import("@/lib/xero-tax-rendering");
const UNREGISTERED = xeroTaxRenderingOf({ registered: false });
const {
  createXeroBankTransfer,
  createXeroSpendReceive,
  findXeroBankTransfersByReference,
  findXeroBankTransactionsByReference,
  findXeroSpendReceiveByReference,
  readXeroBankTransactionById,
  XeroBankTransactionReadError,
  XeroPeriodLockedRefusal,
} = await import("@/lib/xero-bank-transactions");
const { isDefiniteXeroPeriodLockRefusal } = await import("@/lib/xero-cash-credit-refusal");
type SpendReceiveInput = import("@/lib/xero-bank-transactions").XeroSpendReceiveInput;
type TransferInput = import("@/lib/xero-bank-transactions").XeroBankTransferInput;

let fake: XeroFake;
let session: ReturnType<typeof xeroTransport>;
let contactId: string;
const write = (idempotencyKey: string) => ({ idempotencyKey, workflow: "test", context: "test" });
const read = { workflow: "test" };

// The issue's worked example: a $3.20 Stripe fee with $0.42 GST inside it.
const fee = (changes: Partial<SpendReceiveInput> = {}): SpendReceiveInput => ({
  kind: "SPEND", contactId, bankAccountCode: "606", date: "2026-11-03", reference: "txn_fee_1 2026-11-03",
  rendering: BASELINE_XERO_TAX_RENDERING,
  lines: [{ description: "Stripe fee", accountCode: "404", amountCents: 320, taxCategory: "SALES_TAX_ON_EXPENSES", mappedTaxType: "INPUT2", taxAmountCents: 42 }],
  ...changes,
});
const payout = (changes: Partial<TransferInput> = {}): TransferInput => ({
  fromBankAccountCode: "606", toBankAccountCode: "090", amountCents: 118_000, date: "2026-11-05", reference: "po_1 2026-11-05", ...changes,
});
const caught = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a rejection"); }, (error: unknown) => error);

beforeEach(() => {
  vi.stubEnv("APP_ENVIRONMENT_ROLE", "non-production");
  fake = new XeroFake();
  session = xeroTransport(fake);
  setXeroClientForTests(session);
  contactId = fake.createContact("contact", "Stripe").contactID;
});
afterEach(() => { resetXeroClientForTests(); resetXeroRateLimitStateForTests(); vi.unstubAllEnvs(); });

it("keeps all receipt evidence but projects only exact Spend/Receive matches", async () => {
  const rows = [
    { bankTransactionID: "wrong", type: "SPEND", reference: "other" },
    { bankTransactionID: "receipt", type: "RECEIVE-OVERPAYMENT", overpaymentID: "overpayment", reference: "same" },
    { bankTransactionID: "removed", type: "RECEIVE", status: "DELETED", reference: "same" },
  ];
  const search = vi.spyOn(session.xero.accountingApi, "getBankTransactions").mockResolvedValue({ body: { bankTransactions: rows } } as never);
  await expect(findXeroBankTransactionsByReference("same ", read)).rejects.toThrow("cannot be searched for exactly");
  expect(search).not.toHaveBeenCalled();
  expect(await findXeroBankTransactionsByReference("same", read)).toMatchObject([
    { bankTransactionId: "wrong", reference: "other" }, { bankTransactionId: "receipt", overpaymentId: "overpayment" },
    { bankTransactionId: "removed", status: "DELETED" },
  ]);
  expect(await findXeroSpendReceiveByReference("same", read)).toMatchObject([{ bankTransactionId: "removed", status: "DELETED" }]);
});

describe("one bank transaction by its id", () => {
  const answer = (body: unknown) => vi.spyOn(session.xero.accountingApi, "getBankTransaction").mockResolvedValue({ body } as never);

  it("reads the document Xero holds, with the overpayment a receive-overpayment carries", async () => {
    answer({ bankTransactions: [{ bankTransactionID: "held", type: "RECEIVE-OVERPAYMENT", overpaymentID: "overpayment", total: 12.5 }] });
    expect(await readXeroBankTransactionById("held", read)).toMatchObject({ bankTransactionId: "held", overpaymentId: "overpayment", totalCents: 1250 });
  });

  it("is null when Xero holds none: a 404, or an empty list", async () => {
    // The fake holds no bank transaction, so its own answer is the 404.
    expect(await readXeroBankTransactionById("absent", read)).toBeNull();
    answer({ bankTransactions: [] });
    expect(await readXeroBankTransactionById("absent", read)).toBeNull();
  });

  it.each([
    ["no list", {}, "missing-list"],
    ["a document with no id", { bankTransactions: [{ reference: "x" }] }, "missing-id"],
    ["another document", { bankTransactions: [{ bankTransactionID: "another" }] }, "wrong-id"],
  ])("never reads %s as Xero holding nothing", async (_label, body, problem) => {
    answer(body);
    const error = await caught(readXeroBankTransactionById("asked", read));
    expect(error).toBeInstanceOf(XeroBankTransactionReadError);
    expect(error).toMatchObject({ problem });
  });

  it("passes on any other failure as Xero gave it", async () => {
    session.failNext({ statusCode: 403, body: { Message: "forbidden" } });
    expect(getXeroErrorStatusCode(await caught(readXeroBankTransactionById("asked", read)))).toBe(403);
  });
});

describe("Spend Money and Receive Money", () => {
  it("sends the fee as Spend Money from the clearing account, with Stripe's own GST on the line", async () => {
    const record = await createXeroSpendReceive(fee(), write("stripe-fee:txn_fee_1:v1:2026-11-03"));
    expect(record).toMatchObject({
      type: "SPEND", status: "AUTHORISED", contactId, bankAccountCode: "606", date: "2026-11-03",
      reference: "txn_fee_1 2026-11-03", totalCents: 320, totalTaxCents: 42, isReconciled: false,
    });
    const [held] = (await session.xero.accountingApi.getBankTransaction(session.tenantId, record.bankTransactionId)).body.bankTransactions!;
    expect(held!.lineItems).toEqual([expect.objectContaining({ accountCode: "404", taxType: "INPUT2", taxAmount: 0.42, unitAmount: 3.2, quantity: 1 })]);
  });

  it("keeps a sent tax amount even where Xero's own rounding would differ, and sends a no-GST line with none", async () => {
    // 15% of $3.21 inclusive rounds to $0.42; Stripe said $0.41, and that is what is claimed.
    const odd = await createXeroSpendReceive(fee({ reference: "txn_fee_2 2026-11-03", lines: [{ ...fee().lines[0], amountCents: 321, taxAmountCents: 41 }] }), write("odd"));
    expect(odd.totalTaxCents).toBe(41);
    const none = await createXeroSpendReceive(fee({ reference: "txn_fee_3 2026-11-03", lines: [{ ...fee().lines[0], mappedTaxType: "NONE", taxAmountCents: 0 }] }), write("none"));
    expect(none).toMatchObject({ totalCents: 320, totalTaxCents: 0 });
  });

  it("sends an unregistered club's document as NoTax, with no tax type or tax on any line", async () => {
    const record = await createXeroSpendReceive(fee({ rendering: UNREGISTERED, lines: [{ ...fee().lines[0], mappedTaxType: null, taxAmountCents: 0 }] }), write("unregistered"));
    expect(record).toMatchObject({ totalCents: 320, totalTaxCents: 0 });
    const [held] = (await session.xero.accountingApi.getBankTransaction(session.tenantId, record.bankTransactionId)).body.bankTransactions!;
    expect(String(held!.lineAmountTypes)).toBe(String(UNREGISTERED.lineAmountTypes));
    expect(held!.lineItems![0]!.taxType).toBeUndefined();
    expect(held!.lineItems![0]!.taxAmount ?? 0).toBe(0);
  });

  it("sends a fee Stripe gave back as Receive Money into the clearing account", async () => {
    const record = await createXeroSpendReceive(fee({ kind: "RECEIVE", reference: "txn_refund_fee 2026-11-04", date: "2026-11-04" }), write("refund"));
    expect(record).toMatchObject({ type: "RECEIVE", bankAccountCode: "606", totalCents: 320 });
  });

  it("creates one document however often the same key and body are sent, including after a lost reply", async () => {
    session.failAfterApply("createBankTransactions", { transportError: "ECONNRESET" });
    await expect(createXeroSpendReceive(fee(), write("key-1"))).rejects.toThrow("ECONNRESET");
    const first = await createXeroSpendReceive(fee(), write("key-1"));
    const again = await createXeroSpendReceive(fee(), write("key-1"));
    expect(again.bankTransactionId).toBe(first.bankTransactionId);
    expect(fake.snapshot().spendReceiveTransactions).toHaveLength(1);
  });

  it("is refused when the same key comes back with other lines, and an unknown tax type writes nothing", async () => {
    await createXeroSpendReceive(fee(), write("key-1"));
    const line = fee().lines[0];
    await expect(createXeroSpendReceive(fee({ lines: [{ ...line, mappedTaxType: "NONE", taxAmountCents: 0 }] }), write("key-1"))).rejects.toThrow(/different parameters/);
    await expect(createXeroSpendReceive(fee({ reference: "txn_fee_9 2026-11-03", lines: [{ ...line, mappedTaxType: "BOGUS" }] }), write("key-2"))).rejects.toThrow();
    expect(fake.snapshot().spendReceiveTransactions).toHaveLength(1);
    expect(await findXeroSpendReceiveByReference("txn_fee_9 2026-11-03", read)).toEqual([]);
  });

  it("is refused, not re-dated, when the same key comes back with another date", async () => {
    await createXeroSpendReceive(fee(), write("key-1"));
    const error = await caught(createXeroSpendReceive(fee({ date: "2026-11-04" }), write("key-1")));
    expect(error).not.toBeInstanceOf(XeroPeriodLockedRefusal);
    expect(String(error)).toMatch(/different parameters/);
    expect(fake.snapshot().spendReceiveTransactions.map((t) => t.date)).toEqual(["2026-11-03"]);
  });

  it("types a lock refusal, creates nothing, and leaves the key free for the next open day", async () => {
    fake.setLockDate("2026-11-03");
    const error = await caught(createXeroSpendReceive(fee(), write("stripe-fee:txn_fee_1:v1:2026-11-03")));
    expect(error).toBeInstanceOf(XeroPeriodLockedRefusal);
    expect(error).toMatchObject({ documentDate: "2026-11-03" });
    expect(fake.snapshot().spendReceiveTransactions).toEqual([]);
    const redated = await createXeroSpendReceive(fee({ date: "2026-11-04" }), write("stripe-fee:txn_fee_1:v1:2026-11-04"));
    expect(redated).toMatchObject({ date: "2026-11-04", reference: "txn_fee_1 2026-11-03" });
  });

  it("does not type a lock-worded refusal that follows a retried 5xx inside the same call", async () => {
    // The first try may have created the document; only the second was refused.
    fake.setLockDate("2026-11-03");
    session.failNext({ statusCode: 503 });
    const error = await caught(createXeroSpendReceive(fee(), write("after-5xx")));
    expect(error).not.toBeInstanceOf(XeroPeriodLockedRefusal);
    expect(isDefiniteXeroPeriodLockRefusal(error)).toBe(false);
  });

  it("refuses a malformed request before anything reaches Xero", async () => {
    const before = fake.snapshot();
    const line = fee().lines[0];
    for (const bad of [
      fee({ lines: [{ ...line, taxAmountCents: 321 }] }),
      fee({ lines: [{ ...line, amountCents: 3.5 }] }),
      fee({ lines: [{ ...line, mappedTaxType: null }] }),
      fee({ rendering: UNREGISTERED, lines: [{ ...line, taxAmountCents: 1 }] }),
      fee({ reference: 'txn "quoted"' }),
      fee({ reference: "txn_fee_1 2026-11-03 " }),
      fee({ reference: "txn_fee_1\n2026-11-03" }),
      fee({ reference: "x".repeat(256) }),
      fee({ date: "2026-11-31" }),
    ]) {
      await expect(createXeroSpendReceive(bad, write("bad"))).rejects.toThrow();
    }
    await expect(createXeroSpendReceive(fee(), write(""))).rejects.toThrow("idempotency key");
    expect(fake.snapshot()).toEqual(before);
  });
});

describe("bank transfers", () => {
  it("transfers the whole payout from the clearing account to the bank on its date", async () => {
    const record = await createXeroBankTransfer(payout(), write("stripe-payout:po_1:v1:2026-11-05"));
    expect(record).toMatchObject({
      fromBankAccountCode: "606", toBankAccountCode: "090", amountCents: 118_000, date: "2026-11-05", reference: "po_1 2026-11-05",
    });
    expect(record.fromBankTransactionId).toBeTruthy();
    expect(record.toBankTransactionId).toBeTruthy();
  });

  it("sends a return the opposite way and replays a repeated key", async () => {
    const back = payout({ fromBankAccountCode: "090", toBankAccountCode: "606", date: "2026-11-07", reference: "po_1 2026-11-07" });
    const first = await createXeroBankTransfer(back, write("return"));
    expect((await createXeroBankTransfer(back, write("return"))).bankTransferId).toBe(first.bankTransferId);
    expect(fake.snapshot().bankTransfers).toHaveLength(1);
  });

  it("types a lock refusal and sends nothing", async () => {
    fake.setLockDate("2026-11-30");
    const error = await caught(createXeroBankTransfer(payout(), write("held")));
    expect(error).toBeInstanceOf(XeroPeriodLockedRefusal);
    expect(fake.snapshot().bankTransfers).toEqual([]);
  });

  it("refuses one account on both sides before calling Xero", async () => {
    await expect(createXeroBankTransfer(payout({ toBankAccountCode: "606" }), write("same"))).rejects.toThrow("two different bank accounts");
    expect(fake.snapshot().bankTransfers).toEqual([]);
  });
});

describe("a lock refusal is typed only when it is certain", () => {
  const lockRefusal = () => JSON.stringify({
    response: { statusCode: 400, headers: {}, body: { Type: "ValidationException", Elements: [{ ValidationErrors: [{ Message: "The document date cannot be on or before the lock date (2026-10-31)" }] }] } },
  });

  it("is certain for Xero's 400 in lock wording", () => {
    expect(isDefiniteXeroPeriodLockRefusal(lockRefusal())).toBe(true);
  });

  it("is not certain once an earlier try in the same call went unanswered", () => {
    expect(isDefiniteXeroPeriodLockRefusal(markXeroErrorAfterUnansweredTry(lockRefusal()))).toBe(false);
  });

  it("is not certain on the wording alone, or for another refusal", () => {
    expect(isDefiniteXeroPeriodLockRefusal(new Error("The document date cannot be on or before the lock date"))).toBe(false);
    expect(isDefiniteXeroPeriodLockRefusal(JSON.stringify({ response: { statusCode: 503 }, body: { Message: "lock date" } }))).toBe(false);
    expect(isDefiniteXeroPeriodLockRefusal(JSON.stringify({
      response: { statusCode: 400, body: { Elements: [{ ValidationErrors: [{ Message: "Account code '404' is not a valid code" }] }] } },
    }))).toBe(false);
  });
});

describe("lookups by exact reference", () => {
  it("finds the Spend or Receive Money and the transfer with that reference, and nothing that merely resembles it", async () => {
    const spent = await createXeroSpendReceive(fee(), write("fee"));
    await createXeroSpendReceive(fee({ reference: "txn_fee_1 2026-11-04" }), write("near"));
    // Another kind of bank transaction sharing the reference is not a fee document.
    fake.createReceiveOverpayment("overpayment", contactId, "606", 320, "2026-11-03", "txn_fee_1 2026-11-03");
    const moved = await createXeroBankTransfer(payout(), write("payout"));
    expect((await findXeroSpendReceiveByReference("txn_fee_1 2026-11-03", read)).map((r) => r.bankTransactionId)).toEqual([spent.bankTransactionId]);
    expect((await findXeroBankTransfersByReference("po_1 2026-11-05", read)).map((r) => r.bankTransferId)).toEqual([moved.bankTransferId]);
    expect(await findXeroBankTransfersByReference("po_1 2026-11-06", read)).toEqual([]);
  });

  it("returns every Spend Money sharing a reference, never picking one", async () => {
    const first = await createXeroSpendReceive(fee(), write("one"));
    const second = await createXeroSpendReceive(fee(), write("two"));
    expect((await findXeroSpendReceiveByReference("txn_fee_1 2026-11-03", read)).map((r) => r.bankTransactionId).sort())
      .toEqual([first.bankTransactionId, second.bankTransactionId].sort());
  });

  it.each(["DELETED", "VOIDED"] as const)("still finds a Spend Money %s in Xero, with that status", async (status) => {
    const spent = await createXeroSpendReceive(fee(), write("fee"));
    fake.removeSpendReceiveTransaction(spent.bankTransactionId, status);
    expect(await findXeroSpendReceiveByReference("txn_fee_1 2026-11-03", read)).toEqual([expect.objectContaining({ bankTransactionId: spent.bankTransactionId, status })]);
  });

  it("still finds a transfer the treasurer deleted in Xero, marked deleted, so it is never taken for one not made", async () => {
    const moved = await createXeroBankTransfer(payout(), write("payout"));
    fake.deleteBankTransfer(moved.bankTransferId);
    expect(await findXeroBankTransfersByReference("po_1 2026-11-05", read)).toEqual([expect.objectContaining({ bankTransferId: moved.bankTransferId, status: "DELETED" })]);
  });
});

describe("a stored reply naming a bank transaction or transfer is not proof of a refusal", () => {
  const named = (body: Record<string, unknown>) => JSON.stringify({ response: { statusCode: 400 }, body });

  it.each([
    ["a bank transaction", { BankTransactions: [{ BankTransactionID: "bank-transaction-1" }] }],
    ["a bank transfer", { BankTransfers: [{ BankTransferID: "bank-transfer-1" }] }],
  ])("a 400 that names %s Xero made is read as raised, never refused", (_label, body) => {
    expect(responseNamesXeroDocument(named(body))).toBe(true);
    expect(responseProvesXeroRefusedCreate(named(body))).toBe(false);
  });

  it("an all-zero id names nothing", () => {
    expect(responseNamesXeroDocument(named({ BankTransfers: [{ BankTransferID: "00000000-0000-0000-0000-000000000000" }] }))).toBe(false);
  });
});
