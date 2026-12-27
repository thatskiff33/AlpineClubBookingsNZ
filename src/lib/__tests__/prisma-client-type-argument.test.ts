/**
 * ALP-1209: every Prisma client is built with its options type written out.
 *
 * Leaving it out costs no error and no test failure, only gigabytes: the CI
 * Typecheck job reached its 12 GB limit and died by chance. The reason is told
 * once, on `CLIENT_OPTIONS_ARGUMENT`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

import { CLIENT_OPTIONS_ARGUMENT, TYPE_ARGUMENTS } from "./support/prisma-client-construction";
import { stripCommentsAndStrings } from "./support/strip-comments";

/** Files that build a client another way, each with why it costs nothing. */
const EXEMPT: Readonly<Record<string, string>> = {
  "src/lib/prisma.ts": "cast through `unknown` to the plain client, so nothing is compared",
  "scripts/rehearse-epic-deploy.ts": "builds a class it loads at run time as `any`, so nothing is compared",
};

const BUILT = new RegExp(String.raw`\bnew\s+(?:[\w$]+\s*\.\s*)*([\w$]+)\s*${TYPE_ARGUMENTS}\(\s*(?:\{\s*(\w+))?`, "g");
/** The name a file gives the class: `{ PrismaClient: Name }` on a dynamic import, `PrismaClient as Name` on a static one. */
const RENAMED = /\bPrismaClient\s*(?::|\bas\b)\s*([\w$]+)/g;
/** The written type and nothing beside it: `{ adapter: A } & Prisma.PrismaClientOptions` costs as much as leaving it out. */
const TYPED = new RegExp(
  String.raw`<\s*(?:import\([^)]*\)\s*\.\s*)?${CLIENT_OPTIONS_ARGUMENT.replace(".", String.raw`\.`)}\s*,?\s*>\s*\(`,
);

/** Each client `source` builds without the written type, as the text found. */
function clientsWithoutType(source: string): string[] {
  if (!source.includes("Client") && !source.includes("adapter")) return [];
  const code = stripCommentsAndStrings(source);
  const names = new Set([...code.matchAll(RENAMED)].map(([, name]) => name));
  return [...code.matchAll(BUILT)]
    // By its own name, by the name this file gives it, or by the option only a Prisma client takes.
    .filter(([, name, option]) => name.endsWith("PrismaClient") || names.has(name) || option === "adapter")
    .map(([text]) => text)
    .filter((text) => !TYPED.test(text));
}

describe("Prisma clients are built with their options type written out", () => {
  it("finds a client built without it, however the class is named", () => {
    expect(clientsWithoutType(`db = new PrismaClient({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new SeparatePrismaClient({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new P.PrismaClient({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new Client({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new Prisma({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`const { PrismaClient: Db } = await import("x"); db = new Db(options);`)).toHaveLength(1);
    expect(clientsWithoutType(`import { PrismaClient as Db } from "x"; db = new Db(options);`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new PrismaClient<{ adapter: A }>({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new PrismaClient<{ adapter: A; log: { emit: E; level: L }[] }>({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new PrismaClient<{ adapter: A; omit: { member: { dietaryRequirements: true } } }>({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new PrismaClient<{ adapter: A } & Prisma.PrismaClientOptions>({ adapter: a });`)).toHaveLength(1);
  });

  it("accepts the written type, a pg client and a comment", () => {
    expect(clientsWithoutType(`db = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: a });`)).toEqual([]);
    expect(clientsWithoutType(`db = new Client<import("@prisma/client").Prisma.PrismaClientOptions>({ adapter: a });`)).toEqual([]);
    expect(clientsWithoutType(`db = new PrismaClient<\n  Prisma.PrismaClientOptions,\n>({ adapter: a });`)).toEqual([]);
    expect(clientsWithoutType(`pg = new Client({ connectionString: b }); // new PrismaClient({})`)).toEqual([]);
  });

  it("finds none in the tree", () => {
    const files = execFileSync("git", ["ls-files", "*.ts", "*.mts", "*.tsx"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n")
      .filter(Boolean);
    const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
    const found = files.filter((file) => clientsWithoutType(read(file)).length > 0);
    expect(found.filter((file) => !(file in EXEMPT)), `write new PrismaClient<${CLIENT_OPTIONS_ARGUMENT}>(…)`).toEqual([]);
    // An exemption nothing uses any more is removed.
    expect(Object.keys(EXEMPT).filter((file) => !found.includes(file))).toEqual([]);
  }, CENSUS_TIMEOUT_MS);
});
