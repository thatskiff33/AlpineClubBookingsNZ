/**
 * An in-memory transaction client for the member's-own-money receipt paths
 * (#5527): the worker that records the receipt in Xero
 * (`xero-own-money-overpayment.ts`) and the officer's recovery of a failed one
 * (`own-money-receipt-recovery.ts`). Unit tests run those modules against it and
 * assert on the rows they leave, so the money coverage the realdb suites give
 * is also proved without a database.
 *
 * What it models: the five tables those modules touch, `where` through the
 * shared `prisma-where.ts` evaluator (so a guarded `updateMany` misses exactly
 * as PostgreSQL's would), and `$transaction` as all or nothing: a callback that
 * throws leaves every table as it was. The one relation read is a lot's
 * `xeroCashCredit`, resolved through its foreign key; a lot's `approvalRequest`
 * is carried on the row and does NOT follow `approvalRequestId`: after a write
 * clears the id (a withdrawal), a read through that relation still sees the
 * request, which PostgreSQL would not, so no test may lean on it. `select` is
 * not applied: a reader gets the whole row.
 *
 * What it does not model: locks, isolation between concurrent transactions and
 * the unique keys other than `XeroCashCredit.xeroDocumentId`. The realdb suites
 * (`xero-own-money-receipt.realdb.test.ts`) prove those against PostgreSQL. A
 * test plays a concurrent writer with `committedElsewhere`, from a stand-in it
 * hands the module (a lock helper or a Xero call): that write is another
 * transaction's, so it survives a rollback of the one in progress.
 */
import { Prisma } from "@prisma/client";
import { matchesWhere, type WhereInput } from "./prisma-where";

type Row = Record<string, unknown>;

export interface OwnMoneyReceiptTables {
  xeroSyncOperation: Row[];
  memberCredit: Row[];
  xeroObjectLink: Row[];
  xeroCashCredit: Row[];
  auditLog: Row[];
}

type Model = keyof OwnMoneyReceiptTables;
type Args = { where?: WhereInput; data?: Row };

/** The error PostgreSQL's unique index gives through Prisma, as `isPrismaUniqueConstraintError` reads it. */
export function uniqueViolation(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });
}

export function createOwnMoneyReceiptStore(seed: Partial<OwnMoneyReceiptTables> = {}) {
  const tables: OwnMoneyReceiptTables = {
    xeroSyncOperation: [], memberCredit: [], xeroObjectLink: [], xeroCashCredit: [], auditLog: [], ...seed,
  };
  let nextId = 1;
  /** The tables as each open transaction found them, innermost last: what a rollback restores. */
  const snapshots: OwnMoneyReceiptTables[] = [];
  const rows = (model: Model) => tables[model];
  const matching = (model: Model, where?: WhereInput) => rows(model).filter((row) => matchesWhere(row, where));
  /** A lot read with its backing document, as Prisma resolves the relation. */
  const withRelations = (model: Model, row: Row | undefined): Row | null => {
    if (!row) return null;
    if (model !== "memberCredit") return { ...row };
    const document = row.xeroCashCreditId ? tables.xeroCashCredit.find((cash) => cash.id === row.xeroCashCreditId) : undefined;
    return { ...row, xeroCashCredit: document ? { ...document } : null };
  };

  const delegate = (model: Model) => ({
    findUnique: async ({ where }: Args) => withRelations(model, matching(model, where)[0]),
    findUniqueOrThrow: async ({ where }: Args) => {
      const row = withRelations(model, matching(model, where)[0]);
      if (!row) throw new Error(`own-money store: no ${model} matches ${JSON.stringify(where)}`);
      return row;
    },
    findFirst: async ({ where }: Args) => withRelations(model, matching(model, where)[0]),
    findMany: async ({ where }: Args) => matching(model, where).map((row) => withRelations(model, row)),
    count: async ({ where }: Args) => matching(model, where).length,
    updateMany: async ({ where, data }: Args) => {
      const hit = matching(model, where);
      for (const row of hit) Object.assign(row, data);
      return { count: hit.length };
    },
    create: async ({ data }: Args) => {
      if (model === "xeroCashCredit" && tables.xeroCashCredit.some((row) => row.xeroDocumentId === data?.xeroDocumentId)) throw uniqueViolation();
      const row = { id: `${model}-${nextId++}`, ...data };
      rows(model).push(row);
      return { ...row };
    },
  });

  const client = {
    xeroSyncOperation: delegate("xeroSyncOperation"),
    memberCredit: delegate("memberCredit"),
    xeroObjectLink: delegate("xeroObjectLink"),
    xeroCashCredit: delegate("xeroCashCredit"),
    auditLog: delegate("auditLog"),
    /** All or nothing: a callback that throws puts every table back as it was before the transaction. */
    $transaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => {
      const before = structuredClone(tables);
      snapshots.push(before);
      try {
        return await run(client);
      } catch (error) {
        for (const model of Object.keys(tables) as Model[]) tables[model].splice(0, tables[model].length, ...before[model]);
        throw error;
      } finally {
        snapshots.pop();
      }
    },
  };
  /** A write another transaction committed: applied now, and kept whatever the open transaction does next. */
  const committedElsewhere = (write: (state: OwnMoneyReceiptTables) => void) => {
    write(tables);
    for (const snapshot of snapshots) write(snapshot);
  };
  /** How many transactions are open now: a stand-in asserts 0 to prove its call ran outside any transaction. */
  const openTransactions = () => snapshots.length;
  return { tables, client, committedElsewhere, openTransactions };
}
