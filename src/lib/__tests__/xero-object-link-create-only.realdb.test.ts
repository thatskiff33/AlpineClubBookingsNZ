/**
 * Real-PostgreSQL proof of #5721's create-only link write (`createOnly` on
 * `XeroObjectLinkInput`), the one a replayed booking invoice uses for its card
 * payment's `INVOICE_PAYMENT` link.
 *
 * A link the inbound sync wrote first, with its status and payment type, keeps
 * that metadata; one it retired stays retired (#4531); none recorded, the row
 * is written with its URL organisation-agnostic (#2314); two writers at once
 * leave one row and raise nothing inside their transactions. A write without
 * `createOnly` still replaces the metadata and sets the row active, as every
 * existing caller relies on.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-5721-`
 * links (no foreign key, so no other fixture).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-5721-";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let xeroSync: typeof import("@/lib/xero-sync");

const KEY = { localModel: "Payment", localId: `${PREFIX}payment`, xeroObjectType: "PAYMENT", xeroObjectId: `${PREFIX}xero-payment`, role: "INVOICE_PAYMENT" };
const REPLAYED = { ...KEY, metadata: { invoiceId: `${PREFIX}invoice`, amountCents: 18_000 }, createOnly: true };
const INBOUND = { invoiceId: `${PREFIX}invoice`, amountCents: 18_000, status: "AUTHORISED", paymentType: "ACCRECPAYMENT" };

const stored = () => prisma.xeroObjectLink.findMany({ where: { localId: KEY.localId }, select: { active: true, metadata: true, xeroObjectUrl: true } });

(RUN ? describe : describe.skip)("a create-only Xero link write keeps a row already recorded - real PostgreSQL (#5721)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Create-only Xero link write (#5721)");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    xeroSync = await import("@/lib/xero-sync");
  });

  beforeEach(async () => {
    await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
  });

  afterAll(async () => {
    if (prisma) await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
  });

  it("writes the row where none is recorded, its URL stripped of the organisation's short code", async () => {
    const { buildXeroInvoiceUrl } = await import("@/lib/xero-links");
    await xeroSync.upsertXeroObjectLink({ ...REPLAYED, xeroObjectUrl: buildXeroInvoiceUrl("inv-1", { shortCode: "!aBc12" }) });
    expect(await stored()).toEqual([{ active: true, metadata: REPLAYED.metadata, xeroObjectUrl: buildXeroInvoiceUrl("inv-1") }]);
  });

  it("keeps the metadata a link the inbound sync wrote first carries, and a retired link stays retired", async () => {
    await xeroSync.upsertXeroObjectLink({ ...KEY, metadata: INBOUND });
    await xeroSync.upsertXeroObjectLink(REPLAYED);
    expect(await stored()).toEqual([expect.objectContaining({ active: true, metadata: INBOUND })]);

    await prisma.xeroObjectLink.updateMany({ where: KEY, data: { active: false } });
    await xeroSync.upsertXeroObjectLink(REPLAYED);
    expect(await stored()).toEqual([expect.objectContaining({ active: false, metadata: INBOUND })]);
  });

  it("two create-only writers at once, each in its own transaction, leave one row and raise nothing", async () => {
    const write = () => prisma.$transaction((tx) => xeroSync.upsertXeroObjectLink(REPLAYED, { store: tx }));
    await expect(Promise.all([write(), write(), write()])).resolves.toHaveLength(3);
    expect(await stored()).toHaveLength(1);
  });

  it("a write without createOnly still replaces the metadata and sets the row active (every existing caller)", async () => {
    await xeroSync.upsertXeroObjectLink({ ...KEY, metadata: INBOUND, active: false });
    await xeroSync.upsertXeroObjectLink({ ...REPLAYED, createOnly: undefined });
    expect(await stored()).toEqual([expect.objectContaining({ active: true, metadata: REPLAYED.metadata })]);
  });

  it("refuses a create-only write of a single-active link, which would have to retire other rows", async () => {
    await expect(xeroSync.upsertXeroObjectLink({ ...KEY, xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE", createOnly: true })).rejects.toThrow(/create-only/);
    expect(await stored()).toEqual([]);
  });
});
