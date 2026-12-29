import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreditType } from "@prisma/client";
import { CreditNote, LineAmountTypes } from "xero-node";

/**
 * #4431 (`INV-INT-037`): the worker stamps the one credit it was queued for.
 * The in-memory update honours only the `where` the worker sends, so deleting
 * the `xeroCreditNoteId: null` guard lets a second note id overwrite this row
 * and the mutation test below fails.
 */
const state = vi.hoisted(() => ({
  credits: new Map<string, {
    id: string;
    memberId: string;
    amountCents: number;
    type: string;
    description: string;
    xeroCreditNoteId: string | null;
  }>(),
  links: [] as Array<{ localId: string; xeroObjectId: string; role: string; active: boolean }>,
  operation: {
    id: "op-grant",
    idempotencyKey: "member-credit:credit_12345678:admin-grant-credit-note:2500:hutFeeRefunds:v1",
    createdByMemberId: "admin-approver",
    localId: "credit_12345678",
  },
}));

const mocks = vi.hoisted(() => ({
  findOrCreateXeroContact: vi.fn(async () => "contact-current"),
  createCreditNotes: vi.fn(async (
    _tenantId?: string,
    _body?: { creditNotes: Array<{ lineItems?: Array<Record<string, unknown>> }> },
    _summarizeErrors?: boolean,
    _unitdp?: number,
    _idempotencyKey?: string,
  ) => ({
    body: { creditNotes: [{ creditNoteID: "cn-new", creditNoteNumber: "CN-9" }] },
  })),
  getResolvedAccountMappingWithFallback: vi.fn(async () => ({
    code: "610" as string | null,
    itemCode: null as string | null,
    codeExplicitlyConfigured: true,
    sourceKey: "hutFeeRefunds",
    usingFallback: false,
  })),
  // #5917: the chart a goodwill line's account is classed by, the category mappings and Xero's rates.
  storedChart: vi.fn(async () => null as Array<{ code: string; name: string; type: string; class: string }> | null),
  fetchChart: vi.fn(async () => ({
    accounts: [] as Array<{ code: string; name: string; type: string; class: string }>,
    cache: null,
    tenantId: "tenant-1" as string | null,
  })),
  taxCategoryRows: [] as Array<{ category: string; taxType: string; xeroTenantId: string }>,
  readXeroTaxRates: vi.fn(async () => [] as unknown[]),
  sendingTenantId: "tenant-1",
  completeXeroSyncOperation: vi.fn(async () => ({ id: "op-grant" })),
  failXeroSyncOperation: vi.fn(async () => ({ id: "op-grant" })),
  repairPayloads: [] as unknown[],
  upsertXeroObjectLink: vi.fn(async (link: { localId: string; xeroObjectId: string; role: string }) => {
    const credit = state.credits.get(link.localId);
    if (credit?.xeroCreditNoteId !== link.xeroObjectId) {
      throw new Error("The link was written before the credit was stamped.");
    }
    state.links.push({ ...link, active: true });
  }),
}));

vi.mock("@/lib/xero-tax-anchors", () => import("./support/xero-tax-anchors-baseline"));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    memberCredit: {
      findUnique: async ({ where }: { where: { id: string } }) => state.credits.get(where.id) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; type?: string; amountCents?: number; xeroCreditNoteId?: string | null };
        data: { xeroCreditNoteId: string };
      }) => {
        const row = state.credits.get(where.id);
        if (!row) return { count: 0 };
        if (where.type !== undefined && row.type !== where.type) return { count: 0 };
        if (where.amountCents !== undefined && row.amountCents !== where.amountCents) return { count: 0 };
        if ("xeroCreditNoteId" in where && row.xeroCreditNoteId !== where.xeroCreditNoteId) return { count: 0 };
        row.xeroCreditNoteId = data.xeroCreditNoteId;
        return { count: 1 };
      },
    },
    xeroSyncOperation: {
      findUnique: async () => state.operation,
    },
    xeroObjectLink: {
      findFirst: async ({ where }: { where: { localId: string; role: string; active: boolean } }) =>
        state.links.find(
          (link) => link.localId === where.localId && link.role === where.role && link.active === where.active,
        ) ?? null,
    },
    xeroTaxCategoryMapping: { findMany: async () => mocks.taxCategoryRows },
  },
}));
vi.mock("@/lib/xero-admin-cache", () => ({
  readStoredChartOfAccountsWithTenant: async () => {
    const accounts = await mocks.storedChart();
    return accounts ? { tenantId: "tenant-1", accounts } : null;
  },
}));
vi.mock("@/lib/xero-chart-of-accounts-fetch", () => ({ fetchChartOfAccountsFromXero: mocks.fetchChart }));
vi.mock("@/lib/xero-connection", () => ({ readXeroConnection: async () => ({ tenantId: "tenant-1" }) }));
vi.mock("@/lib/xero-tax-rates", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-tax-rates")),
  readXeroTaxRatesForMappings: mocks.readXeroTaxRates,
}));

vi.mock("@/lib/xero-contacts", () => ({
  findOrCreateXeroContact: mocks.findOrCreateXeroContact,
  retryXeroWriteWithContactRepair: async (input: {
    currentContactId: string;
    buildRequestPayload: (contactId: string) => unknown;
    run: (args: { contactId: string }) => Promise<unknown>;
  }) => {
    mocks.repairPayloads.push(input.buildRequestPayload("contact-repaired"));
    return input.run({ contactId: input.currentContactId });
  },
}));

vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: async () => ({
    xero: { accountingApi: { createCreditNotes: mocks.createCreditNotes } },
    tenantId: mocks.sendingTenantId,
  }),
  callXeroApi: async (fn: () => Promise<unknown>) => fn(),
}));

vi.mock("@/lib/xero-mappings", () => ({
  getResolvedAccountMappingWithFallback: mocks.getResolvedAccountMappingWithFallback,
}));

vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland",
}));

vi.mock("@/lib/xero-provider-dates", () => ({
  xeroDocumentDateForClubToday: (zone: string) => `date-for-${zone}`,
}));

vi.mock("@/lib/xero-sync", () => ({
  completeXeroSyncOperation: mocks.completeXeroSyncOperation,
  failXeroSyncOperation: mocks.failXeroSyncOperation,
  upsertXeroObjectLink: mocks.upsertXeroObjectLink,
}));

import { ADMIN_GRANT_CREDIT_NOTE_ROLE } from "@/lib/admin-grant-credit-note";
import { readAdminGrantCreditNotePayload } from "@/lib/admin-grant-credit-note-payload";
import { createAdminGrantCreditNote } from "@/lib/xero-admin-grant-credit-note";
import { XeroTaxCategoryUnavailableError } from "@/lib/xero-tax-categories";
import { xeroClaim } from "@/lib/__tests__/helpers/xero-claim";

const CREDIT_ID = "credit_12345678";

function seedCredit(overrides: Partial<{
  memberId: string;
  amountCents: number;
  type: string;
  description: string;
  xeroCreditNoteId: string | null;
}> = {}) {
  state.credits.set(CREDIT_ID, {
    id: CREDIT_ID,
    memberId: "member-current",
    amountCents: 2500,
    type: CreditType.ADMIN_ADJUSTMENT,
    description: "Double charge",
    xeroCreditNoteId: null,
    ...overrides,
  });
}

const payload = {
  queueType: "ADMIN_GRANT_CREDIT_NOTE" as const,
  amountCents: 2500,
  mappingKey: "hutFeeRefunds" as const,
  memberCreditId: CREDIT_ID,
};

describe("createAdminGrantCreditNote (#4431)", () => {
  beforeEach(() => {
    state.credits.clear();
    state.links.length = 0;
    state.operation = {
      id: "op-grant",
      idempotencyKey: "member-credit:credit_12345678:admin-grant-credit-note:2500:hutFeeRefunds:v1",
      createdByMemberId: "admin-approver",
      localId: CREDIT_ID,
    };
    vi.clearAllMocks();
    mocks.repairPayloads.length = 0;
    seedCredit();
  });

  it("raises one note for the credit's current member, stamps that row, then records the link", async () => {
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload });

    expect(mocks.findOrCreateXeroContact).toHaveBeenCalledWith("member-current", {
      createdByMemberId: "admin-approver",
    });
    expect(mocks.getResolvedAccountMappingWithFallback).toHaveBeenCalledWith("hutFeeRefunds", expect.anything(), { throwOnReadError: false });
    expect(mocks.createCreditNotes).toHaveBeenCalledTimes(1);
    const [tenantId, body, summarizeErrors, unitdp, idempotencyKey] = mocks.createCreditNotes.mock.calls[0];
    expect(tenantId).toBe("tenant-1");
    expect(summarizeErrors).toBeUndefined();
    expect(unitdp).toBeUndefined();
    expect(idempotencyKey).toBe(state.operation.idempotencyKey);
    expect(body).toEqual({
      creditNotes: [{
        type: CreditNote.TypeEnum.ACCRECCREDIT,
        contact: { contactID: "contact-current" },
        date: "date-for-Pacific/Auckland",
        lineAmountTypes: LineAmountTypes.Inclusive,
        lineItems: [{
          description: "Account credit granted: Double charge",
          quantity: 1,
          unitAmount: 25,
          taxType: "OUTPUT2",
          accountCode: "610",
        }],
        reference: "Admin credit credit_1",
        status: CreditNote.StatusEnum.AUTHORISED,
      }],
    });
    expect(state.credits.get(CREDIT_ID)?.xeroCreditNoteId).toBe("cn-new");
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(expect.objectContaining({
      localModel: "MemberCredit",
      localId: CREDIT_ID,
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: "cn-new",
      role: ADMIN_GRANT_CREDIT_NOTE_ROLE,
    }));
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      xeroClaim("op-grant"),
      expect.objectContaining({ xeroObjectId: "cn-new" }),
    );
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();

    mocks.createCreditNotes.mockClear();
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload });
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(state.credits.get(CREDIT_ID)?.xeroCreditNoteId).toBe("cn-new");
  });

  it("keeps the queue fields on the payload a contact repair stores", async () => {
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload });
    expect(readAdminGrantCreditNotePayload(mocks.repairPayloads[0])).toEqual(payload);
  });

  it("uses the mapping the payload names, including a Goodwill key whose account falls back", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce({
      code: "200",
      itemCode: "HUT",
      codeExplicitlyConfigured: false,
      sourceKey: "hutFeeRefunds",
      usingFallback: true,
    });
    await createAdminGrantCreditNote({
      syncOperation: xeroClaim("op-grant"),
      payload: { ...payload, mappingKey: "goodwillWriteOffs" },
    });
    expect(mocks.getResolvedAccountMappingWithFallback).toHaveBeenCalledWith("goodwillWriteOffs", expect.anything(), { throwOnReadError: true });
    const note = mocks.createCreditNotes.mock.calls[0]?.[1]?.creditNotes[0];
    const line = note?.lineItems?.[0];
    expect(line).toEqual(expect.objectContaining({ itemCode: "HUT", taxType: "OUTPUT2" }));
    expect(line?.accountCode).toBeUndefined();
  });

  it("fails a credit that is not a positive admin adjustment for the payload amount, before calling Xero", async () => {
    seedCredit({ type: CreditType.CANCELLATION_REFUND });
    await expect(
      createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload }),
    ).rejects.toThrow(/positive admin adjustment/);
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(state.credits.get(CREDIT_ID)?.xeroCreditNoteId).toBeNull();
  });

  it("MUTATION: a credit given a different note id while this one was being made is not overwritten", async () => {
    mocks.createCreditNotes.mockImplementationOnce(async () => {
      seedCredit({ xeroCreditNoteId: "cn-existing" });
      return { body: { creditNotes: [{ creditNoteID: "cn-new", creditNoteNumber: "CN-1" }] } };
    });
    await expect(
      createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload }),
    ).rejects.toThrow(/different Xero credit note/);
    expect(state.credits.get(CREDIT_ID)?.xeroCreditNoteId).toBe("cn-existing");
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.upsertXeroObjectLink).not.toHaveBeenCalled();
    expect(mocks.failXeroSyncOperation).toHaveBeenCalled();
  });

  it("MUTATION (ALP-1198): a credit that already names its note, whose link was never written, has the link finished and no second note made", async () => {
    seedCredit({ xeroCreditNoteId: "cn-new" });
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload });
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(state.credits.get(CREDIT_ID)?.xeroCreditNoteId).toBe("cn-new");
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(expect.objectContaining({ xeroObjectId: "cn-new" }));
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalled();
  });
});

/**
 * #5917 (owner, 20 Dec 2026): a grant's own note coded to an expense Goodwill &
 * Write-Offs account carries the Sales tax on expenses rate; on an income
 * account, or under any other mapping, it is the note it always was.
 */
describe("createAdminGrantCreditNote: a goodwill line on an expense account (#5917)", () => {
  const CHART = [
    { code: "404", name: "Goodwill", type: "OTHERINCOME", class: "REVENUE" },
    { code: "610", name: "Refunds", type: "REVENUE", class: "REVENUE" },
    { code: "6100", name: "Goodwill Written Off", type: "OVERHEADS", class: "EXPENSE" },
  ];
  const mapped = (code: string, sourceKey = "goodwillWriteOffs", usingFallback = false) => ({
    code,
    itemCode: null,
    codeExplicitlyConfigured: true,
    sourceKey,
    usingFallback,
  });
  const goodwillPayload = { ...payload, mappingKey: "goodwillWriteOffs" as const };
  const sentLine = () => mocks.createCreditNotes.mock.calls[0]?.[1]?.creditNotes[0]?.lineItems?.[0];
  const mapExpenses = (expenses = true) => {
    mocks.taxCategoryRows = [{ category: "SALES_TAX_ON_EXPENSES", taxType: "EXPCODE", xeroTenantId: "tenant-1" }];
    mocks.readXeroTaxRates.mockResolvedValue([
      { taxType: "EXPCODE", name: "GST on Expenses", rateBasisPoints: 1500, active: true, revenue: false, expenses },
    ]);
  };

  beforeEach(() => {
    state.credits.clear();
    state.links.length = 0;
    vi.clearAllMocks();
    seedCredit();
    mocks.sendingTenantId = "tenant-1";
    mocks.taxCategoryRows = [];
    mocks.readXeroTaxRates.mockResolvedValue([]);
    mocks.storedChart.mockResolvedValue(CHART);
    mocks.fetchChart.mockResolvedValue({ accounts: CHART, cache: null, tenantId: "tenant-1" });
  });

  it("MUTATION: carries the Sales tax on expenses rate on an expense goodwill account", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("6100"));
    mapExpenses();
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload });
    expect(sentLine()).toEqual({
      description: "Account credit granted: Double charge",
      quantity: 1,
      unitAmount: 25,
      taxType: "EXPCODE",
      accountCode: "6100",
    });
  });

  it("applies to goodwill falling back to an expense Hut Fee Refunds account", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("6100", "hutFeeRefunds", true));
    mapExpenses();
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload });
    expect(sentLine()).toEqual(expect.objectContaining({ taxType: "EXPCODE", accountCode: "6100" }));
  });

  it("keeps sales tax on income on an income goodwill account, reading no tax category", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("404"));
    mapExpenses();
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload });
    expect(sentLine()).toEqual(expect.objectContaining({ taxType: "OUTPUT2", accountCode: "404" }));
    expect(mocks.readXeroTaxRates).not.toHaveBeenCalled();
  });

  it("MUTATION: leaves a refund or age-up grant on an expense account exactly as it was, reading no chart", async () => {
    // Refund lines on an expense account are out of #5917's scope (owner, 20 Dec 2026).
    for (const mappingKey of ["hutFeeRefunds", "ageUpCredit"] as const) {
      vi.clearAllMocks();
      state.links.length = 0;
      seedCredit();
      mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("6100", mappingKey));
      await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: { ...payload, mappingKey } });
      expect(sentLine()).toEqual(expect.objectContaining({ taxType: "OUTPUT2", accountCode: "6100" }));
      expect(mocks.storedChart).not.toHaveBeenCalled();
    }
  });

  it("MUTATION: refuses before the contact lookup or any write while Sales tax on expenses is unmapped", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("6100"));
    await expect(
      createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload }),
    ).rejects.toBeInstanceOf(XeroTaxCategoryUnavailableError);
    expect(mocks.findOrCreateXeroContact).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(state.credits.get(CREDIT_ID)?.xeroCreditNoteId).toBeNull();
  });

  it("MUTATION: leaves its row RUNNING on a wait the outbox holds, so the row goes back to PENDING, not FAILED", async () => {
    // The outbox gives a RUNNING row back under its claim (`xeroOutboxWaitOf`);
    // a row this handler had failed would stay FAILED until an officer retried it.
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("6100"));
    const { xeroOutboxWaitOf } = await import("@/lib/xero-tax-category-hold");
    const error = await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload }).catch(
      (caught: unknown) => caught,
    );
    expect(xeroOutboxWaitOf(error)).not.toBeNull();
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("still fails its own row on an error that is not a wait", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("7777"));
    await expect(
      createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload }),
    ).rejects.toThrow(/does not list account 7777 with a class/);
    expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: reads a goodwill mapping loudly, and only a goodwill one, so a failed read is never coded as income", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("404"));
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload });
    expect(mocks.getResolvedAccountMappingWithFallback).toHaveBeenLastCalledWith("goodwillWriteOffs", expect.anything(), {
      throwOnReadError: true,
    });
    vi.clearAllMocks();
    state.links.length = 0;
    seedCredit();
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload });
    expect(mocks.getResolvedAccountMappingWithFallback).toHaveBeenLastCalledWith("hutFeeRefunds", expect.anything(), {
      throwOnReadError: false,
    });
  });

  it("MUTATION: sends nothing when the chart that classed the account belongs to another organisation", async () => {
    // An income line reads no category, so only the chart's organisation can catch the reconnect.
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("404"));
    mocks.sendingTenantId = "tenant-2";
    await expect(
      createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload }),
    ).rejects.toThrow(/reconnected to a different organisation after the goodwill line's account was classed/);
    expect(mocks.findOrCreateXeroContact).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
  });

  it("refuses, writing nothing, an account the chart cannot class, after asking Xero once", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("7777"));
    await expect(
      createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload }),
    ).rejects.toThrow(/does not list account 7777 with a class/);
    expect(mocks.fetchChart).toHaveBeenCalledTimes(1);
    expect(mocks.findOrCreateXeroContact).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
  });

  it("MUTATION: sends nothing when Xero is reconnected to another organisation after the rate was judged (#5368)", async () => {
    mocks.getResolvedAccountMappingWithFallback.mockResolvedValueOnce(mapped("6100"));
    mapExpenses();
    mocks.sendingTenantId = "tenant-2";
    const error = await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload }).catch(
      (caught: unknown) => caught,
    );
    expect((error as XeroTaxCategoryUnavailableError).reason).toBe("rates-other-organisation");
    expect(mocks.findOrCreateXeroContact).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
  });

  it("finishes a note already created on a replay without classing anything", async () => {
    seedCredit({ xeroCreditNoteId: "cn-new" });
    state.links.push({ localId: CREDIT_ID, xeroObjectId: "cn-new", role: ADMIN_GRANT_CREDIT_NOTE_ROLE, active: true });
    await createAdminGrantCreditNote({ syncOperation: xeroClaim("op-grant"), payload: goodwillPayload });
    expect(mocks.getResolvedAccountMappingWithFallback).not.toHaveBeenCalled();
    expect(mocks.storedChart).not.toHaveBeenCalled();
    expect(mocks.createCreditNotes).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalled();
  });
});
