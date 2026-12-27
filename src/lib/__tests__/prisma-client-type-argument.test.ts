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

const BUILT = new RegExp(String.raw`\bnew\s+(?:[\w$]+\s*\.\s*)*\w*(?:PrismaClient|\bClient)\s*${TYPE_ARGUMENTS}\(\s*(?:\{\s*(\w+))?`, "g");

/** Each client `source` builds without the written type, as the text found. */
function clientsWithoutType(source: string): string[] {
  if (!source.includes("Client")) return [];
  return [...stripCommentsAndStrings(source).matchAll(BUILT)]
    // A `pg` client has the same short name some suites give Prisma's, and takes no adapter.
    .filter(([text, option]) => text.includes("PrismaClient") || option === "adapter")
    .map(([text]) => text)
    .filter((text) => !new RegExp(String.raw`<[^<>]*\b${CLIENT_OPTIONS_ARGUMENT.replace(".", String.raw`\.`)}>\s*\(`).test(text));
}

describe("Prisma clients are built with their options type written out", () => {
  it("finds a client built without it, however the class is named", () => {
    expect(clientsWithoutType(`db = new PrismaClient({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new SeparatePrismaClient({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new P.PrismaClient({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new Client({ adapter: a });`)).toHaveLength(1);
    expect(clientsWithoutType(`db = new PrismaClient<{ adapter: A }>({ adapter: a });`)).toHaveLength(1);
  });

  it("accepts the written type, a pg client and a comment", () => {
    expect(clientsWithoutType(`db = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: a });`)).toEqual([]);
    expect(clientsWithoutType(`db = new Client<import("@prisma/client").Prisma.PrismaClientOptions>({ adapter: a });`)).toEqual([]);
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
