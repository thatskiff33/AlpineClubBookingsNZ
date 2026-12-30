/**
 * The verifier's expected enforcement (`MEMBER_MONEY_DATABASE_SHAPE`) is the
 * migration's, derived here from the file itself (#4513). A changed function
 * body fails this until the constant moves with it, as does a constraint,
 * trigger or unique index added, dropped or moved to another relation. The
 * catalog normalises those definitions' text, so the realdb suite checks the
 * text against a freshly migrated database.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CAPTURE_EVIDENCE_KEYS } from "@/lib/member-money/internal/application-read";
import { MEMBER_MONEY_DATABASE_SHAPE } from "@/lib/member-money/internal/database-shape";
import { MEMBER_MONEY_RELATIONS } from "@/lib/member-money-tables";

const MIGRATION = ["20261127010000_member_money_journal", "20261210080000_member_money_applications", "20261221030000_member_money_export_manifest", "20261222050000_member_money_export_supplementary", "20270105100100_member_money_export_coverage_release", "20270115090000_member_money_group_refund_captures"].map((name) => readFileSync(`prisma/migrations/${name}/migration.sql`, "utf8")).join("\n");

/** Each relation's names, sorted, from `[relation, name]` pairs. */
function namesByRelation(pairs: Iterable<readonly [string, string]>) {
  const names: Record<string, string[]> = Object.fromEntries(MEMBER_MONEY_RELATIONS.map((relation) => [relation, []]));
  for (const [relation, name] of pairs) names[relation]!.push(name);
  return Object.fromEntries(Object.entries(names).map(([relation, list]) => [relation, list.sort()]));
}
const pinnedNames = (pins: Record<string, Record<string, string>>) =>
  Object.fromEntries(Object.entries(pins).map(([relation, digests]) => [relation, Object.keys(digests).sort()]));
/** Each table's primary key index, named as PostgreSQL names it; the constraint test proves each exists. */
const primaryKeys = MEMBER_MONEY_RELATIONS.map((relation) => [relation, `${relation}_pkey`] as const);

describe("member money database shape (#4513)", () => {
  it("holds every member_money_* function's body md5 and settings exactly as the migration writes them", () => {
    const functions = Object.fromEntries(
      [...MIGRATION.matchAll(/CREATE (?:OR REPLACE )?FUNCTION (member_money_\w+)\(([\s\S]*?)AS \$\$([\s\S]*?)\$\$;/g)]
        .map(([, name, header, body]) => {
          const volatility = /\b(IMMUTABLE|STABLE|VOLATILE)\b/.exec(header!)?.[1]?.toLowerCase() ?? "volatile";
          const config = [...header!.matchAll(/\bSET (\w+) = (.+?) $/gm)].map(([, setting, value]) => `${setting}=${value}`);
          return [name, {
            source: createHash("md5").update(body!).digest("hex"),
            volatility,
            securityDefiner: /\bSECURITY DEFINER\b/.test(header!),
            config,
          }];
        }),
    );
    expect(MEMBER_MONEY_DATABASE_SHAPE.functions).toEqual(functions);
  });

  it("reads a line's capture from the same two evidence keys the app writes and reads it by (#4518)", () => {
    const latest = readFileSync("prisma/migrations/20270115090000_member_money_group_refund_captures/migration.sql", "utf8");
    const read = [...new Set([...latest.matchAll(/evidence->>'(\w+)'/g)].map(([, key]) => key))].sort();
    expect(read).toEqual(Object.values(CAPTURE_EVIDENCE_KEYS).sort());
  });

  it("pins every constraint the migration adds, on the relation it adds it to", () => {
    const constraints: (readonly [string, string])[] = [];
    for (const [, table, body] of MIGRATION.matchAll(/CREATE TABLE "(\w+)" \(([\s\S]*?)\n\);/g)) {
      const named = [...body!.matchAll(/CONSTRAINT "(\w+)"/g)].map(([, name]) => name!);
      const names = /PRIMARY KEY/.test(body!) && named.length === 0 ? [`${table}_pkey`] : named;
      constraints.push(...names.map((name) => [table!, name] as const));
    }
    for (const [, table, name] of MIGRATION.matchAll(/ALTER TABLE "(\w+)" ADD CONSTRAINT "(\w+)"/g)) {
      constraints.push([table!, name!]);
    }
    expect(pinnedNames(MEMBER_MONEY_DATABASE_SHAPE.constraints)).toEqual(namesByRelation(constraints));
  });

  it("pins every trigger the migration creates, on the relation it creates it on", () => {
    const triggers = [...MIGRATION.matchAll(/CREATE (?:CONSTRAINT )?TRIGGER (\w+) [\s\S]*? ON "(\w+)"/g)]
      .map(([, name, relation]) => [relation!, name!] as const);
    expect(pinnedNames(MEMBER_MONEY_DATABASE_SHAPE.triggers)).toEqual(namesByRelation(triggers));
  });

  it("pins every unique index the migration creates, primary keys included", () => {
    // An index a later migration drops and re-creates under its own name counts once.
    const indexes = [...new Map([...MIGRATION.matchAll(/CREATE UNIQUE INDEX "(\w+)" ON "(\w+)"/g)]
      .map(([, name, relation]) => [name!, [relation!, name!] as const])).values()];
    expect(pinnedNames(MEMBER_MONEY_DATABASE_SHAPE.uniqueIndexes)).toEqual(namesByRelation([...indexes, ...primaryKeys]));
  });

  it("holds an md5 for every function and the catalog's text for every other definition", () => {
    expect(Object.values(MEMBER_MONEY_DATABASE_SHAPE.functions).filter(({ source }) => !/^[0-9a-f]{32}$/.test(source))).toEqual([]);
    const shapes = {
      constraints: () => /^(PRIMARY KEY|FOREIGN KEY|CHECK) \(/,
      triggers: (relation: string, name: string) =>
        new RegExp(`^CREATE (CONSTRAINT )?TRIGGER ${name} .+ ON public\\."${relation}" .*EXECUTE FUNCTION member_money_\\w+\\(\\)$`),
      uniqueIndexes: (relation: string, name: string) =>
        new RegExp(`^CREATE UNIQUE INDEX "${name}" ON public\\."${relation}" USING btree \\(.+\\)$`),
    };
    const unlike = (Object.keys(shapes) as (keyof typeof shapes)[]).flatMap((kind) =>
      Object.entries<Record<string, string>>(MEMBER_MONEY_DATABASE_SHAPE[kind]).flatMap(([relation, pins]) =>
        Object.entries(pins).filter(([name, text]) => !shapes[kind](relation, name).test(text)).map(([name]) => `${relation}.${name}`)));
    expect(unlike).toEqual([]);
  });
});
