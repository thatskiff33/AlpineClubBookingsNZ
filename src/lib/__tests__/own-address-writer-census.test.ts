import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * Sekreton ALP-924 (`INV-SSOT`): a client page that changes only the query of
 * its own address writes it through `replaceOwnSearch`
 * (`src/hooks/own-address.ts`), the one writer. A `router.replace` there is a
 * soft navigation that drops the page's `<title>` while it refetches (#5155,
 * `e2e/admin-search-address-title.spec.ts`), and a second native writer is a
 * second copy of the router's history-state rule.
 *
 * So every other address writer in production code is listed here, by file and
 * kind, with the reason it is not that case: `router.replace`, a
 * `history.replaceState` or `pushState`, a `location.search` assignment, a
 * `router.push` whose target carries a query, and, in a file that reads or
 * builds a query, a `router.push` to a computed address (anything but a fixed
 * string; a template literal that interpolates a value counts as computed). A new one fails
 * until someone decides: move it onto `replaceOwnSearch`, or list it with its
 * reason. The reason is required, so a listing is a decision, not a
 * silencing. One entry per line (docs/TESTING.md, "Census tests and the merge
 * hazard").
 *
 * The scan finds the router by its name, so it also requires every
 * `useRouter()` to be bound as `const router`.
 * Disk-scanning: run by name (`pnpm run test:named`).
 */

const ROOT = process.cwd();
const WRITER = "src/hooks/own-address.ts";

type Writer =
  | "router.replace"
  | "router.push with a query"
  | "router.push to a computed address"
  | "history.replaceState"
  | "history.pushState"
  | "location.search assignment";

// `<file> <writer>`: why it is not a page writing only its own query.
const SERVER_READS_SEARCH_PARAMS =
  "its server page renders from searchParams, so a native write would leave that content stale";
const GOES_TO_ANOTHER_PAGE = "goes to another page, not a query change on this one";
const OTHER_ADDRESS_WRITERS: Record<string, string> = {
  "src/app/(admin)/admin/finance/xero/setup/use-xero-wizard-context.ts history.replaceState":
    "removes a one-time return marker without telling the router, read once on mount",
  "src/app/(admin)/admin/membership/members/[id]/merge/page.tsx router.push to a computed address": GOES_TO_ANOTHER_PAGE,
  "src/app/(admin)/admin/membership/members/[id]/merge/page.tsx router.push with a query": GOES_TO_ANOTHER_PAGE,
  "src/app/(admin)/admin/system/email-deliverability/_components/bounce-mailbox-sign-in-fields.tsx history.replaceState":
    "removes the mailbox sign-in result without telling the router, read once on mount",
  "src/app/(authenticated)/book/_hooks/use-booking-wizard.ts router.push to a computed address": GOES_TO_ANOTHER_PAGE,
  "src/app/(authenticated)/book/_hooks/use-booking-wizard.ts router.replace": GOES_TO_ANOTHER_PAGE,
  "src/app/(finance)/finance/_components/finance-dashboard-client.tsx router.replace": `Finance dashboard: ${SERVER_READS_SEARCH_PARAMS} (src/app/(finance)/finance/page.tsx)`,
  "src/app/(admin)/admin/settings/privacy-retention/privacy-retention-client.tsx router.push to a computed address":
    "Privacy & Retention pages its preview: the server page renders from its page and memberCursor keys, and each page is a Back step",
  "src/app/(admin)/admin/membership/members/[id]/page.tsx router.push to a computed address": GOES_TO_ANOTHER_PAGE,
  "src/app/(website-dynamic)/join/[code]/member-group-join-panel.tsx router.push to a computed address": GOES_TO_ANOTHER_PAGE,
  "src/app/display/display-header-clock.tsx location.search assignment":
    "the display's preview-date testing tool reloads on purpose, so the fetch and render path matches a fresh preview open",
  "src/app/(public)/change-password/page.tsx router.push with a query": GOES_TO_ANOTHER_PAGE,
  "src/app/(public)/login/magic/page.tsx history.replaceState":
    "removes the single-use sign-in token from the address and history",
  "src/components/admin-booking-calendar.tsx router.push to a computed address": GOES_TO_ANOTHER_PAGE,
  "src/components/admin/booking-filters.tsx router.replace": `Bookings: ${SERVER_READS_SEARCH_PARAMS} (src/app/(admin)/admin/booking-desk/bookings/page.tsx)`,
  "src/components/profile/profile-form.tsx router.replace": GOES_TO_ANOTHER_PAGE,
  "src/lib/stripe-return.ts history.replaceState":
    "removes Stripe's return parameters without telling the router, read once on mount",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__" || name === "node_modules") continue;
      walk(full, out);
    } else if (/\.[cm]?[jt]sx?$/.test(name) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

let productionSources: Map<string, string> | null = null;

/** Every production file under `src/` but the writer and test support, comments stripped, read once. */
function readProductionSources(): Map<string, string> {
  productionSources ??= new Map(
    walk(path.join(ROOT, "src"))
      .map((file) => path.relative(ROOT, file).split(path.sep).join("/"))
      .filter((file) => file !== WRITER && !file.startsWith("src/test/"))
      .map((file) => [file, stripComments(readFileSync(path.join(ROOT, file), "utf8"))]),
  );
  return productionSources;
}

/** The text of a call's arguments, from just after its `(` to the matching `)`. */
function callArguments(source: string, open: number): string {
  let depth = 1;
  for (let index = open; index < source.length; index++) {
    const char = source[index];
    if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return source.slice(open, index);
  }
  return source.slice(open);
}

/**
 * Whether a `?` appears inside a string or template literal in `code` (a
 * query in the address it builds), not as a ternary. A `${...}` in a template
 * is code again.
 */
function hasQueryInLiteral(code: string): boolean {
  const quotes: string[] = [];
  for (let index = 0; index < code.length; index++) {
    const char = code[index];
    const quote = quotes.at(-1);
    if (quote && quote !== "}") {
      if (char === "\\") index++;
      else if (char === quote) quotes.pop();
      else if (char === "?") return true;
      else if (quote === "`" && char === "$" && code[index + 1] === "{") {
        quotes.push("}");
        index++;
      }
    } else if (char === '"' || char === "'" || char === "`") quotes.push(char);
    else if (quote === "}" && char === "{") quotes.push("}");
    else if (quote === "}" && char === "}") quotes.pop();
  }
  return false;
}

/**
 * Whether a call's first argument is a fixed string: a quoted literal, or a
 * template literal with nothing interpolated. A template that interpolates a
 * value (`${pathname}${suffix}`, or `/x/${id}`) is computed: its address can be
 * this page's own with a new query, so it is no more decidable than a variable.
 */
function startsWithFixedLiteral(args: string): boolean {
  const match = /^\s*(["'`])/.exec(args);
  if (!match) return false;
  const quote = match[1];
  for (let index = match[0].length; index < args.length; index++) {
    const char = args[index];
    if (char === "\\") index++;
    else if (char === quote) return true;
    else if (quote === "`" && char === "$" && args[index + 1] === "{") return false;
  }
  return false;
}

/** The kinds of address writer `source` holds, each once. */
function addressWritersIn(source: string): Writer[] {
  const found = new Set<Writer>();
  if (/\brouter\.replace\s*\(/.test(source)) found.add("router.replace");
  if (/\bhistory\.replaceState\s*\(/.test(source)) found.add("history.replaceState");
  if (/\bhistory\.pushState\s*\(/.test(source)) found.add("history.pushState");
  if (/\blocation\.search\s*=(?!=)/.test(source)) found.add("location.search assignment");
  // A page that reads or builds a query may compute its own address: a target
  // not written as a literal there cannot be told from a query change.
  const readsQuery = /\b(?:useSearchParams|usePathname|URLSearchParams)\b/.test(source);
  for (const push of source.matchAll(/\brouter\.push\s*\(/g)) {
    const args = callArguments(source, push.index + push[0].length);
    if (hasQueryInLiteral(args)) found.add("router.push with a query");
    else if (readsQuery && !startsWithFixedLiteral(args)) found.add("router.push to a computed address");
  }
  return [...found];
}

/** Every `<file> <writer>` in production code outside the one writer, sorted. */
function addressWriters(): string[] {
  return [...readProductionSources()]
    .flatMap(([file, source]) => addressWritersIn(source).map((writer) => `${file} ${writer}`))
    .sort();
}

describe("ALP-924: a page writes its own query only through replaceOwnSearch", () => {
  it("lists every other address writer in production code, and only those", () => {
    expect(
      addressWriters(),
      "a page changing only its own query calls replaceOwnSearch (src/hooks/own-address.ts); any other writer is listed in OTHER_ADDRESS_WRITERS with its reason",
    ).toEqual(Object.keys(OTHER_ADDRESS_WRITERS).sort());
  }, CENSUS_TIMEOUT_MS);

  it("gives every listed writer a reason", () => {
    const unexplained = Object.entries(OTHER_ADDRESS_WRITERS)
      .filter(([, reason]) => reason.trim() === "")
      .map(([entry]) => entry);
    expect(unexplained).toEqual([]);
  });

  it("finds the router by its name: every useRouter() is bound as `const router`", () => {
    const unnamed = [...readProductionSources()]
      .filter(([, source]) => {
        const calls = source.match(/\buseRouter\s*\(\s*\)/g)?.length ?? 0;
        const named = source.match(/\bconst router\s*=\s*useRouter\s*\(\s*\)/g)?.length ?? 0;
        return calls !== named;
      })
      .map(([file]) => file);
    expect(unnamed).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it.each([
    ["router.replace(`/x?${q}`)", ["router.replace"]],
    ['router.push("/login?changed=1")', ["router.push with a query"]],
    ["router.push(adminHref(\"members\"))", []],
    ['router.push(href(id), { scroll: (a(b)) })', []],
    ["router.push(paying ? `/bookings/${id}#payment` : `/bookings/${id}`)", []],
    ["router.push(`${base}?${new URLSearchParams({ a: x ? \"1\" : \"2\" })}`)", ["router.push with a query"]],
    ["const q = useSearchParams(); router.push(pageUrl(true))", ["router.push to a computed address"]],
    ["const q = new URLSearchParams(); router.push(`/x/${id}`)", ["router.push to a computed address"]],
    ["const q = usePathname(); router.push(`${pathname}${suffix}`)", ["router.push to a computed address"]],
    ["const q = usePathname(); router.push(`/members`)", []],
    ["const q = usePathname(); router.push(\"/members\")", []],
    ["router.push(backHref)", []],
    ['window.location.search = params.toString()', ["location.search assignment"]],
    ['if (window.location.search === "") go()', []],
    ['window.history.replaceState(null, "", url)', ["history.replaceState"]],
    ['history.pushState(null, "", url)', ["history.pushState"]],
  ])("recognises the writers in %s", (source, writers) => {
    expect(addressWritersIn(source)).toEqual(writers);
  });
});
