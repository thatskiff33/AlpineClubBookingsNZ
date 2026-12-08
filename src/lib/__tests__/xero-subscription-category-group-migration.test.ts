/**
 * #5476 (ALP-731): the category-grouping migration is expand-only. The draining
 * release must keep reading every table it knows exactly as before, so the
 * migration may create its own table and nothing else, and a deleted category
 * must take its mapping with it rather than be refused.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const migrationSql = readFileSync(
  join(
    process.cwd(),
    "prisma/migrations/20270112030000_xero_subscription_category_group/migration.sql",
  ),
  "utf8",
);
const statements = migrationSql
  .split(";")
  .map((statement) => statement.replace(/--.*$/gm, "").trim())
  .filter(Boolean);

describe("Xero subscription-category group migration (#5476)", () => {
  it("creates or alters only its own table, with no data change", () => {
    for (const statement of statements) {
      expect(statement).toMatch(
        /^(CREATE TABLE|CREATE (UNIQUE )?INDEX "\w+" ON|ALTER TABLE) "XeroSubscriptionCategoryGroup"|^CREATE (UNIQUE )?INDEX "XeroSubscriptionCategoryGroup_\w+" ON "XeroSubscriptionCategoryGroup"/,
      );
      expect(statement).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b(?! CASCADE)/);
    }
  });

  it("drops a category's mapping with the category and allows one mapping per category", () => {
    expect(migrationSql).toMatch(
      /FOREIGN KEY \("subscriptionCategoryId"\) REFERENCES "SubscriptionCategory"\("id"\) ON DELETE CASCADE/,
    );
    expect(migrationSql).toContain(
      `CREATE UNIQUE INDEX "XeroSubscriptionCategoryGroup_subscriptionCategoryId_key"`,
    );
  });
});
