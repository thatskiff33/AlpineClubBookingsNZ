/**
 * #5724: a refund note recorded after an earlier note for the same debt, with
 * the real recorder, journal reads and manifest writer over the in-memory
 * journal. Only a LIVE earlier cover makes it `ALREADY_COVERED`; once that cover
 * is released it covers the debt at the next generation.
 * `refund-note-manifest-race.realdb.test.ts` proves both on PostgreSQL.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import type { MemberMoneyMemoryDb as MemoryDb } from "./support/member-money-memory-db";

const held = vi.hoisted(() => ({ db: null as unknown as MemoryDb }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: (run: (tx: Prisma.TransactionClient) => unknown) => run(held.db.tx) } }));

import { recordRefundNoteManifest } from "@/lib/member-money/doors";
import { memberMoneyEventKeys } from "@/lib/member-money/internal/keys";
import { releaseExportCoverage } from "@/lib/member-money/internal/store";
import { hutFeeRefundLine } from "@/lib/xero-hut-fee-line-codes";
import { BASELINE_XERO_TAX_RENDERING } from "@/lib/xero-tax-rendering";
import { MemberMoneyMemoryDb } from "./support/member-money-memory-db";

const OWED = 5_000;
const DEBT = memberMoneyEventKeys.refundObligation("refund-request", "request");

const record = (note: string) => recordRefundNoteManifest({
  paymentId: "payment", bookingId: "booking", creditNoteId: `cn-${note}`,
  source: {
    kind: "BUILT", legacyKey: `note-${note}`, door: { refundRequestId: "request" }, taxRendering: BASELINE_XERO_TAX_RENDERING,
    lines: [hutFeeRefundLine("Refund - Booking", OWED, { code: "200", itemCode: null, codeExplicitlyConfigured: false }, BASELINE_XERO_TAX_RENDERING)],
  },
});

const manifest = (note: string) => held.db.rows("memberMoneyExportManifest", { legacyKey: `note-${note}` })[0]!;
const coverOf = (note: string) => held.db.rows("memberMoneyExportCoverage", { manifestId: manifest(note).id });
const liveCover = () => held.db.rows("memberMoneyExportCoverage", { chargeIdentity: DEBT, manifest: { release: { is: null } } });

describe("a second refund note for a debt an earlier note covered (#5724)", () => {
  beforeEach(async () => {
    held.db = new MemberMoneyMemoryDb();
    held.db.seed("memberMoneyEvent", { id: "event", eventKey: DEBT });
    held.db.seed("memberMoneyJournal", { id: "journal", eventId: "event" });
    held.db.seed("memberMoneyObligation", { id: "debt", journalId: "journal", obligationKey: DEBT, kind: "REFUND", faceCents: OWED });
    await record("a");
    expect(coverOf("a")).toMatchObject([{ chargeIdentity: DEBT, coveredCents: OWED, coverageGeneration: 0 }]);
  });

  it("covers the debt at the next generation once the first note's cover is released", async () => {
    await releaseExportCoverage(held.db.tx, manifest("a").id as string, "VOIDED");

    await record("b");

    expect(manifest("b")).toMatchObject({ outcome: "COVERED", reason: null });
    expect(coverOf("b")).toMatchObject([{ chargeIdentity: DEBT, coveredCents: OWED, coverageGeneration: 1 }]);
    expect(liveCover()).toEqual(coverOf("b"));
  });

  it("is ALREADY_COVERED, with no cover of its own, while the first note's cover stands", async () => {
    await record("b");

    expect(manifest("b")).toMatchObject({ outcome: "CONFLICT", reason: "ALREADY_COVERED" });
    expect(coverOf("b")).toEqual([]);
    expect(liveCover()).toEqual(coverOf("a"));
  });
});
