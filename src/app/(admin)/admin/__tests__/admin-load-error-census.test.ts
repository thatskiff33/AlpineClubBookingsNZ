import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #4961 (`INV-SSOT-007`): an admin read that fails says so through the one
 * shared `AdminLoadError`, and never renders as its own empty state.
 *
 * The behaviour is proven per page by `admin-list-load-failure.test.tsx`. This
 * census keeps the wiring from drifting: every site below imports the shared
 * component, each empty state sits behind its page's load-error gate, and a
 * page that starts using the component must be added here with its gate, so
 * the list is the code's and not a memory of it. Disk-scanning: run by name
 * (`pnpm run test:named`).
 */
const ROOT = process.cwd();
const COMPONENT_SPECIFIER = "@/components/admin/admin-load-error";
const IMPORTS_COMPONENT = /import\s*\{[^}]*\bAdminLoadError\b[^}]*\}\s*from\s*["']@\/components\/admin\/admin-load-error["']/;

/**
 * Each page that renders `AdminLoadError`, with the empty-state markers its
 * load-error gate must precede. `gate` is the expression the JSX branches on;
 * `empty` is text (or an expression) only the "no rows" branch renders.
 */
const SITES: ReadonlyArray<{ file: string; guards: ReadonlyArray<{ gate: string; empty: string }> }> = [
  {
    file: "src/app/(admin)/admin/finance/payments/page.tsx",
    guards: [{ gate: "loadError ? (", empty: 'title="No payments found"' }],
  },
  {
    file: "src/app/(admin)/admin/finance/subscriptions/page.tsx",
    guards: [{ gate: "loadError ? (", empty: "No subscriptions found" }],
  },
  {
    file: "src/app/(admin)/admin/lodge-ops/hut-leaders/page.tsx",
    guards: [
      { gate: "assignmentsLoadError ? (", empty: "assignments yet." },
      // The amber card's absence means "every night is covered", so its
      // condition itself must exclude the failed check.
      { gate: "!unassignedLoadError && unassignedDates.length > 0", empty: "unassignedDates.length > 0" },
    ],
  },
  {
    // #4964 moved the Send History card, and so its failed-load branch, out of
    // the page into its own component.
    file: "src/app/(admin)/admin/messages/communications/_components/send-history-card.tsx",
    guards: [{ gate: "loadError ? (", empty: "No bulk communications sent yet." }],
  },
  {
    // #5361: a failed page read is said in place of the rows.
    file: "src/components/admin/maintenance/maintenance-queue-section.tsx",
    guards: [{ gate: "queuePage.loadError ? (", empty: 'title="Nothing to deal with"' }],
  },
  {
    // #5361 (PR #5658 review): the other officer queues say a failed page read
    // the same way, with the same Try again.
    file: "src/components/admin/booking-requests/booking-approvals-panel.tsx",
    guards: [{ gate: "queuePage.loadError ? (", empty: "booking reviews found." }],
  },
  {
    file: "src/components/admin/booking-requests/booking-change-requests-panel.tsx",
    guards: [{ gate: "loadError ? (", empty: "booking change requests found." }],
  },
  {
    file: "src/components/admin/booking-requests/public-booking-requests-panel.tsx",
    guards: [{ gate: "queuePage.loadError ? (", empty: "No booking requests found for this filter." }],
  },
  {
    file: "src/components/admin/booking-requests/policy-exception-requests-panel.tsx",
    guards: [{ gate: "queuePage.loadError ? (", empty: "exception requests." }],
  },
  {
    file: "src/app/(admin)/admin/finance/refund-requests/page.tsx",
    guards: [{ gate: "loadError ? (", empty: "refund appeals or credit approvals found." }],
  },
  {
    file: "src/app/(admin)/admin/membership/member-applications/page.tsx",
    guards: [{ gate: "loadError ? (", empty: "No applications match this filter." }],
  },
  {
    // Two queues on one page, each behind its own hook's error. The gate is
    // the negated error in the condition that shows the rows or the empty line.
    file: "src/app/(admin)/admin/membership/deletion-requests/deletion-requests-client.tsx",
    guards: [
      {
        gate: "!requestsPage.loadError && !loading",
        empty: "!requestsPage.loadError && !loading && shownData && shownData.requests.length === 0",
      },
      {
        gate: "!queuePage.loadError && !loading",
        empty: "!queuePage.loadError && !loading && shownData && shownData.requests.length === 0",
      },
    ],
  },
  {
    // The two queues each say their own failed read, from their own hook.
    file: "src/app/(admin)/admin/membership/membership-cancellations/page.tsx",
    guards: [
      {
        gate: "!archivePage.loadError && !archiveLoading",
        empty: "!archivePage.loadError && !archiveLoading && shownArchive?.requests.length === 0",
      },
      {
        gate: "!cancellationPage.loadError && !loading",
        empty: "!cancellationPage.loadError && !loading && shownData?.requests.length === 0",
      },
    ],
  },
  {
    file: "src/app/(admin)/admin/system/ai-connections/ai-connections-client.tsx",
    guards: [{ gate: "queuePage.loadError ? (", empty: "No AI apps are connected." }],
  },
];

/** How far before its empty state a gate may sit and still be the same JSX branch chain. */
const GATE_WINDOW = 600;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(name) && !/\.(?:test|spec)\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function code(file: string): string {
  return stripComments(readFileSync(path.join(ROOT, file), "utf8"));
}

describe("#4961: admin pages that load data render AdminLoadError, never the empty state, on failure", () => {
  it("the site list is exactly the set of files importing the shared component", () => {
    const importers = walk(path.join(ROOT, "src"))
      .map((full) => path.relative(ROOT, full).split(path.sep).join("/"))
      .filter((file) => file !== "src/components/admin/admin-load-error.tsx")
      .filter((file) => code(file).includes(COMPONENT_SPECIFIER))
      .sort();
    expect(
      importers,
      "A file imports AdminLoadError but is not a SITE here (add it with its gate), or a SITE stopped importing it.",
    ).toEqual(SITES.map((site) => site.file).sort());
  }, CENSUS_TIMEOUT_MS);

  for (const site of SITES) {
    describe(site.file, () => {
      const source = code(site.file);

      it("imports and renders the shared component", () => {
        expect(source).toMatch(IMPORTS_COMPONENT);
        expect(source).toContain("<AdminLoadError");
      });

      for (const { gate, empty } of site.guards) {
        it(`checks \`${gate}\` before rendering \`${empty}\``, () => {
          const emptyAt = source.indexOf(empty);
          expect(emptyAt, `${site.file} no longer renders "${empty}"; update this census with the page`).toBeGreaterThan(-1);
          expect(source.indexOf(empty, emptyAt + 1), `"${empty}" must be unique in ${site.file}`).toBe(-1);
          const gateAt = source.lastIndexOf(gate, emptyAt);
          expect(gateAt, `${site.file} renders "${empty}" without first checking \`${gate}\``).toBeGreaterThan(-1);
          expect(
            emptyAt - gateAt,
            `\`${gate}\` sits ${emptyAt - gateAt} characters before "${empty}" in ${site.file}, past the ${GATE_WINDOW} the census allows for one branch chain. Move the gate closer to the empty state, or shorten what sits between them (the AdminLoadError props on one line, a shorter comment); do not widen the window.`,
          ).toBeLessThanOrEqual(GATE_WINDOW);
        });
      }
    });
  }
});
