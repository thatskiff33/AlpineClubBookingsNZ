import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #4449: the real-PostgreSQL proof that a cancel queued behind a kept
 * bank-transfer settle reads the net the cash supports self-skips without
 * `RUN_CONCURRENCY_RACE_TESTS`, and hosted CI reaches it only because the race
 * harness imports it. Lose that import and the proof silently becomes a no-op
 * while every suite stays green - so the edge is pinned here, as
 * `xero-modification-note-repair-claim-realdb-wiring.test.ts` pins #4259's.
 */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the kept settle's queued-cancel real-database proof stays wired into CI (#4449)", () => {
  it("is imported by the race harness CI runs against a real database", () => {
    const harness = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"),
      "utf8",
    );
    expect(harness).toContain('import "./kept-settle-queued-cancel.realdb.test";');
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/kept-settle-queued-cancel.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("CASE 2:");
    expect(suite).toContain("CASE 1, SETTLE FIRST:");
    expect(suite).toContain("CASE 1, SYNC FIRST:");
    // #5289 B, C, G: the outbound completion and link-only races, on the real sync.
    expect(suite).toContain("LINK-ONLY, SETTLE FIRST:");
    expect(suite).toContain("OUTBOUND FIRST:");
    // ALP-1074: a cancel that beats the correction's change to the locks: its credit, and what tells an officer.
    expect(suite).toContain("CANCEL FIRST, THEN ");
    // #5561: the one case whose cancel credit the booking price does not cap.
    expect(suite).toContain("CANCEL AFTER A VOID, PRICE UNCAPPED:");
    // #5561 (INV-PAY-180): what a note that stops counting leaves above the booking is an officer's alert.
    expect(suite).toContain("(#5561) EXCESS ALERT:");
    expect(suite).toContain("EXCESS ALERT, PRICE COVERS IT:");
    expect(suite).toContain("EXCESS ALERT, RISE BILLED IN XERO (");
    expect(suite).toContain("EXCESS ALERT, ALREADY CANCELLED:");
    expect(suite).toContain("EXCESS ALERT, NEVER PAID:");
    expect(suite).toContain("EXCESS AT THE CANCEL, KEPT BY A POLICY:");
    // ALP-1068: the settle, sync and cancel it drives are shared with the recount's proof, and still the real ones.
    expect(suite).toContain('from "./support/kept-bank-settle-fixture"');
    const fixture = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/support/kept-bank-settle-fixture.ts"), "utf8");
    expect(fixture).toContain("syncFakeXeroCreditNote");
    expect(fixture).toContain("syncInternetBankingPaymentsForPaidInvoice");
    expect(fixture).toContain("cancelBooking(");
  });

  it("imports the recount's proof too, with the cases that decide a cancel's credit (ALP-1068)", () => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain('import "./recounted-refunded-total.realdb.test";');
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/recounted-refunded-total.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain('from "./support/kept-bank-settle-fixture"');
    for (const name of ["ASK", "CANCEL", "CANCEL UNDER A POLICY", "VOID", "SPLIT", "AUDIT, LIVE", "AUDIT, CANCELLED"]) {
      expect(suite).toContain(`MUTATION ${name}:`);
    }
    expect(suite).toContain("ASK FIRST, THEN THE VOID:");
    expect(suite).toContain("VOID FIRST, THEN THE ASK:");
  });

  it("imports the organisation's late transfer proof too, through the real settle and the real closer (ALP-1111)", () => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain('import "./organisation-late-capacity-hand-back.realdb.test";');
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/organisation-late-capacity-hand-back.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain('from "./support/organisation-late-cash"');
    for (const name of ["NO BEDS LEFT", "CLOSED", "TASK ALREADY CLOSED", "CORRECTED, CASH UNREADABLE", "REVIEW $review", "REVIEW, CORRECTED", "REPORT", "CASH UNREADABLE, THE EMAIL", "CASH PARTLY READ", "TWO DELIVERIES AT ONCE"]) {
      expect(suite).toContain(`MUTATION ${name}`);
    }
    expect(suite).toContain("DELIVERED AGAIN:");
    expect(suite).toContain("A MEMBER'S BOOKING is unchanged:");
    const support = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/support/organisation-late-cash.ts"), "utf8");
    expect(support).toContain("syncInternetBankingPaymentsForPaidInvoice(");
    expect(support).toContain("resolveManualRefundTask(");
  });

  it("imports the proof of transfers that arrive after a cancel too (ALP-1117)", () => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain('import "./later-cash-after-cancel.realdb.test";');
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/later-cash-after-cancel.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain('from "./support/organisation-late-cash"');
    for (const name of ["SECOND TRANSFER", "DELIVERED AGAIN", "TWO AT ONCE", "ANOTHER TASK", "FIRST TASK CLOSED", "TASK FROM AN OLDER RELEASE", "CLOSED,", "NOTE SENT", "NOTE VOIDED", "KEPT RECEIPT", "PAID BEFORE THE CANCEL", "DISMISSED FIRST", "CASH FIRST", "STALE SCREEN", "OLDER SERVER", "MORE CASH", "UNREAD, already cancelled", "UNREAD, no beds left"]) {
      expect(suite).toContain(`MUTATION ${name}`);
    }
  });

  it("imports the proof of a transfer after a cancel that had settled an earlier one too (ALP-1131)", () => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain('import "./late-cash-paid-before-cancel.realdb.test";');
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/late-cash-paid-before-cancel.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain('from "./support/organisation-late-cash"');
    for (const name of ["LATER TRANSFER", "THIRD TRANSFER", "NOTE SENT", "UNPROVED", "STICKY", "OLD MONEY", "SHARED INVOICE", "SHARED", "TWO AT ONCE", "LOST EMAIL"]) {
      expect(suite).toContain(`MUTATION ${name}`);
    }
  });

  it("imports the proof of a transfer that never arrived, and of the real one after it, too (ALP-1136)", () => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain('import "./late-cash-never-arrived.realdb.test";');
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/late-cash-never-arrived.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain('from "./support/organisation-late-cash"');
    for (const name of ["MISTAKE THEN REAL", "STILL LISTED", "KEPT SHARE", "UNREADABLE", "CORRECTION", "NO RECEIPT", "OLDER TASK", "PAID BACK", "SETTLED BY HAND", "ANOTHER PAYMENT", "NEW MONEY TOO", "UNREADABLE TWIN", "LOST EMAIL", "REVIEW, %s", "REVIEW TWIN", "REOPEN", "NEWER TASK", "OLDER SERVER", "TWO DELIVERIES"]) {
      expect(suite).toContain(`MUTATION ${name}`);
    }
  });

  it.each([
    ["voided-modification-note-recount", "reconcileXeroCreditNote"],
    ["bank-transfer-floor-corrections", "syncInternetBankingPaymentsForPaidInvoice"],
    ["card-refund-ledger-never-lowered", "reconcileXeroCreditNote"],
  ])("imports #5289's %s proof too", (name, writer) => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain(`import "./${name}.realdb.test";`);
    const suite = readFileSync(resolve(REPO_ROOT, `src/lib/__tests__/${name}.realdb.test.ts`), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain(writer);
  });

  it("imports the kept settle's failed-later card refund proof too (#4449 review, item 1)", () => {
    const harness = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"),
      "utf8",
    );
    expect(harness).toContain('import "./kept-settle-failed-card-refund.realdb.test";');
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/kept-settle-failed-card-refund.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("syncInternetBankingPaymentsForPaidInvoice");
  });

  it("imports the one-floor-alert-per-sync proof too (#4449 verify, low 2)", () => {
    const harness = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"), "utf8");
    expect(harness).toContain('import "./allocation-floor-alert-once.realdb.test";');
    const suite = readFileSync(resolve(REPO_ROOT, "src/lib/__tests__/allocation-floor-alert-once.realdb.test.ts"), "utf8");
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("reconcileXeroCreditNote");
  });
});
