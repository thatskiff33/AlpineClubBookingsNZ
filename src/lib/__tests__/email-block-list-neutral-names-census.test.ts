import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { liveDocSurfaces } from "./support/live-doc-surfaces";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * The email block list is service-neutral (#5469): any mail service's bounce
 * or complaint report becomes one neutral event, and Amazon SES is only the
 * first adapter. #5558 removed the last names that called the list, or the id
 * it stores, "SES". This keeps them out of every live surface (source and
 * script comments, the root documents, `docs/`), so they do not come back to
 * mislead once a second mail service is connected (programme #5525).
 *
 * A phrase is matched across line breaks, because wrapped prose and comments
 * split it.
 * Only the phrases that meant the neutral list are refused. Text describing
 * the SES adapter itself ("SES bounce and complaint suppression" through SNS)
 * stays allowed.
 *
 * Not scanned: `changelog.d/`, whose fragments describe a change and so name
 * what it renamed, and `docs/reviews/`, dated review records that were true
 * when written. Disk-scanning: run by name.
 */

/** Whitespace between two words, including a wrap into a comment's `*` or `//`. */
const GAP = String.raw`(?:\s|\*|//|#)+`;
const SES_NAMES_FOR_THE_NEUTRAL_LIST: readonly RegExp[] = [
  /lastSesMessageId/,
  new RegExp(`Active${GAP}SES${GAP}suppressions`, "i"),
  new RegExp(`SES${GAP}suppression${GAP}list`, "i"),
  /\bSES-suppressed\b/i,
];

const NOT_SCANNED = ["changelog.d/", "docs/reviews/"];

function sesNamesIn(text: string): string[] {
  return SES_NAMES_FOR_THE_NEUTRAL_LIST.filter((pattern) => pattern.test(text)).map(String);
}

describe("the email block list keeps service-neutral names (#5558)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  it("recognises each refused phrase, and leaves the SES adapter's own wording alone", () => {
    expect(sesNamesIn("  lastSesMessageId: string | null;")).toHaveLength(1);
    expect(sesNamesIn('title: "Active SES suppressions",')).toHaveLength(1);
    expect(sesNamesIn("not on the SES suppression list.")).toHaveLength(1);
    expect(sesNamesIn("not on the SES suppression\nlist.")).toHaveLength(1);
    expect(sesNamesIn(" * not on the SES suppression\n * list.")).toHaveLength(1);
    expect(sesNamesIn("// not on the SES\n// suppression list.")).toHaveLength(1);
    expect(sesNamesIn("// recipient is SES-suppressed after a bounce")).toHaveLength(1);
    expect(sesNamesIn("If the club relies on SES bounce and complaint suppression")).toEqual([]);
    expect(sesNamesIn("lastProviderMessageId: string | null;")).toEqual([]);
  });

  it("no live surface calls the block list or its stored id SES", () => {
    const offenders = liveDocSurfaces()
      .filter((path) => !NOT_SCANNED.some((prefix) => path.startsWith(prefix)))
      .flatMap((path) => sesNamesIn(readFileSync(join(process.cwd(), path), "utf8")).map((name) => `${path}: ${name}`));
    expect(offenders).toEqual([]);
  });

  it("the schema names the stored message id neutrally, keeping only the old column name in @map", () => {
    const schema = readFileSync(join(process.cwd(), "prisma/schema.prisma"), "utf8");
    const withoutColumnMaps = schema.replace(/@map\("[^"]*"\)/g, "");
    expect(withoutColumnMaps).not.toMatch(/lastSesMessageId/);
    expect(schema).toMatch(/^\s*lastProviderMessageId\s+String\?\s+@map\("lastSesMessageId"\)/m);
  });
});
