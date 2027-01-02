/**
 * The in-memory database for old subscription bills and joining fees in the member-money trial run
 * (#4521, Ledger M9 part 4a): the joining fee's own, with transactions that undo what they wrote when
 * they throw, as the trial's always do. `member-money-back-post-subscriptions.realdb.test.ts` proves
 * the same on PostgreSQL, with its locks.
 */
import { JoiningFeeMemoryDb } from "./joining-fee-memory-db";

type Row = Record<string, unknown>;
type Work = (tx: unknown) => Promise<unknown>;

export class SubscriptionHistoryMemoryDb extends JoiningFeeMemoryDb {
  /** How many transactions were opened. */
  opened = 0;
  /** Runs as each transaction opens, as another writer that got there first would. */
  beforeEach: () => void = () => undefined;
  readonly database = {
    ...this.client,
    xeroConnection: { findUnique: async () => ({ tenantId: "tenant-1", expiresAt: new Date("2030-01-01T00:00:00Z") }) },
    $transaction: async (work: Work) => {
      this.opened += 1;
      this.beforeEach();
      const held = Object.entries(this.tables).map(([model, rows]) => [model, rows.map((row): [Row, Row] => [row, { ...row }])] as const);
      this.globalLockHeld = false;
      try {
        return await work(this.database);
      } catch (error) {
        // The rows themselves are put back, not copies: a fixture's own reference stays the row.
        for (const [model, rows] of held) this.tables[model]!.splice(0, Infinity, ...rows.map(([row, was]) => Object.assign(row, was)));
        throw error;
      } finally {
        this.globalLockHeld = false;
      }
    },
  };
}
