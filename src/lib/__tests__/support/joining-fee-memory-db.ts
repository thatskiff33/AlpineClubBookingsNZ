/**
 * The in-memory journal with the writes a joining fee's own tables need (ALP-1394): its row and its
 * Xero links are updated, where a journal row never is, so `MemberMoneyMemoryDb` has no such method.
 * `client` stands for both the global client and a transaction: one at a time, and nothing rolls back.
 * `joining-fee-ledger.realdb.test.ts` proves the locks, races and rollbacks.
 */
import { MemberMoneyMemoryDb } from "./member-money-memory-db";
import type { WhereInput } from "./prisma-where";

type Row = Record<string, unknown>;

export class JoiningFeeMemoryDb extends MemberMoneyMemoryDb {
  readonly client = {
    ...this.tx,
    memberJoiningFeeCharge: { ...this.tx.memberJoiningFeeCharge, ...this.updates("memberJoiningFeeCharge") },
    xeroObjectLink: { ...this.tx.xeroObjectLink, ...this.updates("xeroObjectLink"), upsert: async (args: { create: Row; update: Row; where: { localModel_localId_xeroObjectType_xeroObjectId_role: Row } }) => {
      const [held] = this.rows("xeroObjectLink", args.where.localModel_localId_xeroObjectType_xeroObjectId_role);
      if (held) return Object.assign(held, args.update);
      return this.seed("xeroObjectLink", { id: `link-${this.tables.xeroObjectLink!.length + 1}`, ...args.create })[0];
    } },
    /** The link funnel's metadata merge (`mergeXeroObjectLinkMetadata`), as its one statement writes it; `xero-object-link-metadata-merge` is proved on PostgreSQL. */
    $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (!sql.join("?").includes('UPDATE "XeroObjectLink"')) return this.tx.$executeRaw(sql, ...values);
      const [removed, overlay, replacement, id] = values as [string[], string, string, string];
      const [link] = this.rows("xeroObjectLink", { id });
      const held = link!.metadata;
      link!.metadata = held !== null && typeof held === "object" && !Array.isArray(held)
        ? { ...Object.fromEntries(Object.entries(held).filter(([key]) => !removed.includes(key))), ...(JSON.parse(overlay) as Row) } : JSON.parse(replacement);
      return 1;
    },
    $transaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => run(this.client),
  };

  private updates(model: string) {
    const write = ({ where, data }: { where: WhereInput; data: Row }) => {
      const rows = this.rows(model, where);
      for (const row of rows) Object.assign(row, data);
      return rows;
    };
    return {
      update: async (args: { where: WhereInput; data: Row }) => {
        const [row] = write(args);
        if (!row) throw new Error(`memory db: no ${model} to update`);
        return row;
      },
      updateMany: async (args: { where: WhereInput; data: Row }) => ({ count: write(args).length }),
    };
  }
}
