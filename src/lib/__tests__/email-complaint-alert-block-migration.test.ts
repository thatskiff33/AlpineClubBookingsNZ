import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #5568: the expand-only migration that lets the email retry job tell a lifted
 * block, held to the schema it must produce and to its blue-green ledger row.
 * Disk-scanning: run by name.
 */
const MIGRATION = "20270115010000_add_email_complaint_alert_block";
const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

describe("the complaint alert's block migration (#5568)", () => {
  it("MUTATION: adds two nullable columns and one with a constant default, and nothing else", () => {
    const statements = read(`prisma/migrations/${MIGRATION}/migration.sql`)
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join(" ")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    expect(statements).toEqual([
      'ALTER TABLE "EmailLog" ADD COLUMN "reportedSuppressionId" TEXT, ADD COLUMN "reportedBlockLiftCount" INTEGER',
      'ALTER TABLE "EmailSuppression" ADD COLUMN "liftCount" INTEGER NOT NULL DEFAULT 0',
    ]);
  });

  it("matches the schema: nullable, or with the default an old insert takes", () => {
    const schema = read("prisma/schema.prisma");
    expect(schema).toMatch(/^\s*reportedSuppressionId\s+String\?\s*$/m);
    expect(schema).toMatch(/^\s*reportedBlockLiftCount\s+Int\?\s*$/m);
    expect(schema).toMatch(/^\s*liftCount\s+Int\s+@default\(0\)\s*$/m);
  });

  it("has an expand, old-code-compatible ledger row and a timestamp of its own", () => {
    const cells = read("docs/BLUE_GREEN_MIGRATION_SAFETY.tsv")
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([name]) => name === MIGRATION);
    expect(cells?.slice(0, 4)).toEqual([MIGRATION, "expand", "n/a", "yes"]);
    expect(cells?.[4]).toMatch(/OLD-CODE COMPATIBLE/);
    expect(cells?.[4]).toMatch(/LOCK IMPACT/);
    const sameStamp = readdirSync(path.join(process.cwd(), "prisma/migrations")).filter((name) => name.startsWith(MIGRATION.slice(0, 14)));
    expect(sameStamp).toEqual([MIGRATION]);
  });
});
