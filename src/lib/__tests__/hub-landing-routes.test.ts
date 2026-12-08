/**
 * Each hub other than Home has a landing route whose directory is that hub's
 * prefix and whose page renders that hub (C13 #4810).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ADMIN_HUBS } from "@/lib/admin-hubs";

const ROOT = path.join(process.cwd(), "src/app/(admin)/admin");

describe("hub landing routes", () => {
  it("ties each landing directory to its hub prefix", () => {
    const landings = ADMIN_HUBS.filter((hub) => hub.key !== "dashboard");
    expect(landings.length).toBe(9);
    for (const hub of landings) {
      const source = readFileSync(path.join(ROOT, hub.prefix, "page.tsx"), "utf8");
      expect(source, hub.prefix).toContain(`hubKey="${hub.key}"`);
      expect(source, hub.prefix).toContain(`title: "${hub.label}"`);
    }
  });
});
