// Every admin page, panel and helper reads a refused reply through the shared
// helpers (#5347, `INV-SSOT-001`).
//
// `src/hooks/use-section-edit-state.ts` owns the one reading of a refused
// reply: `saveRefusalFromResponse` / `saveRefusalFromBody` for a save,
// `loadRefusalFromResponse` / `loadRefusalFromBody` for a load. A worded 403
// ("Confirm it's you before continuing.") keeps its own sentence, a bare or
// unreadable 403 becomes the shared reason (or the card's view-forbidden
// sentence on a load), and every other status follows one rule. A file that
// maps a 403 itself overwrites the worded refusal, and nothing else notices:
// the screen still shows a sentence. This census does.
//
// It reads every tracked file under the two admin roots, whether or not it
// calls `useSectionEditState`, and reports five kinds of site
// (`support/admin-refusal-scan.ts`):
//
//  - `constructor`: `ForbiddenSaveError` named outside the hook, anywhere in
//    `src`;
//  - `status`: a 403 test (equality either way round, a named constant, a
//    `case`, a status list's `.includes` or a `Set`'s `.has`) whose 403 branch
//    does not start by handing the reply to a shared helper, or to
//    `wordedForbiddenRefusal` with the file's own copy as the fallback;
//  - `reason`: `ADMIN_FORBIDDEN_SAVE_REASON` used as the answer to a failure;
//    a write outside the hook words its failure with `saveErrorMessage`;
//  - `generic`: `apiRefusalFromResponse`, `apiErrorMessageFromResponse` or
//    `apiErrorMessageFromBody` on a path a 403 can reach, which shows a bare
//    403 as the word "Forbidden";
//  - `raw`: a failed reply's `.error` shown as it arrived.
//
// A reading under another status (`res.status === 409`), after the 403 has
// already left, or under the reply's own code (`data.code === SOME_CODE`) is
// not a site: the route wrote that sentence for that answer.
//
// The sites that existed when the census was widened are listed, one by one,
// in `support/admin-refusal-pending.ts`. The comparison is exact: a new site,
// a second copy of a listed one, and an entry whose site has gone all fail.
// Each area's migration removes its own entries; the list is never refreshed
// from a scan, and the last migration deletes it and requires no site. No
// entry excuses `ForbiddenSaveError`, or a `status`, `reason` or
// `apiRefusalFromResponse` site in a file that calls `useSectionEditState`:
// those were already refused before the list existed.
//
// It reads the tree from disk, so `pnpm run test:related` cannot reach it — run
// it by name (`pnpm run test:named`) when an admin file's error handling
// changes.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { AST_CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { pending } from "./support/admin-refusal-pending";
import { adminRoots, differences, scanRefusals, type Site } from "./support/admin-refusal-scan";

const HOOK = "src/hooks/use-section-edit-state.ts";

function trackedSources(): string[] {
  const listing = execFileSync("git", ["ls-files", "-z", "src"], {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return listing
    .split("\0")
    .filter(Boolean)
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) => !file.includes("__tests__/") && !/\.test\.tsx?$/.test(file))
    .filter((file) => file !== HOOK)
    .sort();
}

const card = "src/components/admin/card.tsx";
const outside = "src/components/member/card.tsx";
const scan = (text: string, file = card) => scanRefusals(file, text).sites;
const refusal = "if (res.status === 403) setError(copy);";

describe("section-edit refusal census (#5347)", () => {
  it("keeps only reviewed sites until each area migrates, then retires the pending list", () => {
    const sites: Site[] = [];
    const nonAdopters = new Set<string>();
    let adopters = 0;
    for (const file of trackedSources()) {
      const { adopter, sites: found } = scanRefusals(file, fs.readFileSync(file, "utf8"));
      if (adopter) adopters++;
      for (const root of adminRoots) {
        if (!adopter && file.startsWith(root)) nonAdopters.add(root);
      }
      sites.push(...found);
    }
    expect(adopters).toBeGreaterThanOrEqual(30);
    expect(nonAdopters.size).toBe(2);
    expect(differences(sites, pending), "INV-SSOT-001: remove migrated sites, never refresh the list").toEqual([]);
  }, AST_CENSUS_TIMEOUT_MS);

  it.each(adminRoots.flatMap(root => [root + "page.tsx", root + "use-load.ts"]))(
    "includes non-adopter %s", file => {
      expect(scan("// note\n" + refusal, file)).toMatchObject([{ file, line: 2, rule: "status" }]);
    },
  );

  it("retains the global ban and hook rules even outside admin", () => {
    expect(scan(refusal, outside)).toEqual([]);
    expect(scan("throw new ForbiddenSaveError()", outside)[0].strict).toBe(true);
    const sites = scan(`import {useSectionEditState as edit} from 'hook'; edit(); ${refusal}
      apiRefusalFromResponse(res); setError(ADMIN_FORBIDDEN_SAVE_REASON)`, outside);
    expect(sites.map(site => site.rule)).toEqual(["status", "generic", "reason"]);
    expect(differences(sites, { [outside]: sites.map(site => site.key) })).toHaveLength(6);
  });

  it.each([
    "const denied = 403 as const; const code = denied; if ((code) == res.status) fail()",
    "if (403 !== res.status) return; fail()",
    "switch(res.status) { case 403: fail(); break; }",
    "if ([401, 403].includes(res.status)) fail()",
    "const codes = [403] as const; codes.includes(status)",
    "new Set([403]).has(res.status)",
    "const codes = new Set([403]); codes.has(res.status)",
    `${refusal} throw await saveRefusalFromResponse(res)`,
    "if (res.status === 403) fail(); else throw await saveRefusalFromResponse(res)",
    "if (res.status !== 403) throw await saveRefusalFromResponse(res)",
    "if (res.status === 403 && !wordedForbiddenRefusal(body)) setForbidden(true)",
    "if (res.status === 403) throw await saveRefusalFromResponse(other)",
    "if (res.status === 403) { saveRefusalFromResponse(res); fail() }",
    "function f(saveRefusalFromResponse) { if (res.status === 403) throw saveRefusalFromResponse(res) }",
  ])("rejects local status handling: %s", text => {
    expect(scan(text)).toMatchObject([{ rule: "status" }]);
  });

  it.each([
    ["generic", "throw await apiRefusalFromResponse(res, copy)"],
    ["generic", "import {apiErrorMessageFromResponse as read} from 'api'; const msg = await read(res); setError(msg)"],
    ["generic", "if (!res.ok) setError(apiErrorMessageFromBody(body, copy))"],
    ["generic", "if (!res.ok || !body?.ready) throw new Error(apiErrorMessageFromBody(body, copy))"],
    ["generic", "if (other.status === 422) setError(await apiErrorMessageFromResponse(res, copy))"],
    ["generic", "if (!first.ok) return; if (!second.ok) setError(apiErrorMessageFromBody(secondBody, copy))"],
    ["generic", "const text = await apiErrorMessageFromResponse(res, copy); setMessage({ kind: 'error', text })"],
    ["generic", "if (res.ok) next().then(async (res) => setError(await apiErrorMessageFromResponse(res, copy)))"],
    ["generic", "if (!first.ok) return; setError(await apiErrorMessageFromResponse(second, copy))"],
    ["generic", "if (res.status === 409 || !res.ok) setError(await apiErrorMessageFromResponse(res, copy))"],
    ["reason", "setError(ADMIN_FORBIDDEN_SAVE_REASON)"],
    ["reason", "import {ADMIN_FORBIDDEN_SAVE_REASON as denied} from 'view'; setError(denied)"],
    ["raw", "if (!res.ok) throw new Error(data?.error ?? copy)"],
    ["raw", "if (!res.ok) setError(body.error || copy)"],
    ["raw", "const data = await res.json(); if (!res.ok) setError(data.error)"],
    ["raw", "if (!res.ok) setError(typeof data.error === 'string' ? data.error : copy)"],
    ["raw", "if (!res.ok) setError((data && data.error) || copy)"],
    ["raw", "if (!res.ok) setError(data.error ? data.error : copy)"],
    ["raw", "if (!res.ok) setErrors((current) => ({ ...current, [id]: data.error || copy }))"],
    ["raw", "if (!res.ok) setMessage({ kind: 'error', text: data.error })"],
  ])("rejects %s wording: %s", (rule, text) => {
    expect(scan(text)).toMatchObject([{ rule }]);
  });

  it.each([
    "if (freshRes.status === 403) {\n\n throw await saveRefusalFromResponse(freshRes, copy) }",
    "if (res.status === 403) throw await loadRefusalFromResponse(res, copy)",
    "if (res.status !== 403) fail(); else throw saveRefusalFromBody(res.status, body, copy)",
    "switch(res.status) { case 403: throw loadRefusalFromBody(res.status, body, copy) }",
    "const msg = response.status === 403 ? wordedForbiddenRefusal(body)?.message ?? copy : apiErrorMessageFromBody(body, other)",
    "if (err instanceof XeroRequestError && err.status === 403) return wordedForbiddenRefusal(err.body)?.message ?? partial",
    "const code = 403; function f(code) { if (res.status === code) fail() }",
    "// status === 403\nconst label = <p>ForbiddenSaveError 403</p>; if (count === 403) fail()",
    "const msg = 'status === 403'; const state = form.error; toast.error(copy)",
    "if (!body?.policy) throw new ApiRefusalError(apiErrorMessageFromBody(body, fallback))",
    "if (response.status === 422) setError(apiErrorMessageFromBody(payload, fallback))",
    "if (!res.ok) { const msg = apiErrorMessageFromBody(payload, ''); if (res.status === 503 && msg) throw new Error(msg); throw saveRefusalFromBody(res.status, payload) }",
    "if (!res.ok) { const msg = apiErrorMessageFromBody(payload, ''); if (res.status === 503 && msg === EXPECTED) throw new Error(EXPECTED); throw saveRefusalFromBody(res.status, payload) }",
    "if (!res.ok) { const details = body.error.details; setFields(details) }",
    "setError(section.error ?? copy); if (!valid) setError(result.error || copy)",
    "import {ADMIN_FORBIDDEN_SAVE_REASON} from 'view'; const {reason = ADMIN_FORBIDDEN_SAVE_REASON} = props",
    "const parsed = parseInput(value); if (!parsed.ok) setError(parsed.error)",
    "if (!res.ok) { if (data.code === CODE) setError(typeof data.error === 'string' ? data.error : copy) }",
    "if (!res.ok && apiErrorCodeFromBody(data) === CODE) setError(data.error || copy)",
    "if (!res.ok) { if (typeof data.error === 'string') log(); setFields(data.error.details) }",
    "if (res.status === 409) setErrors((current) => ({ ...current, [id]: data.error || copy }))",
    "if (res?.status === 403) throw await saveRefusalFromResponse(res); if (!res.ok) setError(await apiErrorMessageFromResponse(res))",
    "export const ADMIN_FORBIDDEN_SAVE_REASON = 'copy'; function View({children = ADMIN_FORBIDDEN_SAVE_REASON}) {}",
    "import {apiErrorMessageFromResponse} from 'api'; function f(apiErrorMessageFromResponse) { return apiErrorMessageFromResponse(res) }",
  ])("allows delegation and unrelated syntax: %s", text => expect(scan(text)).toEqual([]));

  it("still reads the wording a 403 branch reaches, or leaves standing", () => {
    expect(scan("if (res.status === 403) setError(data.error ?? copy)").map(site => site.rule)).toEqual(["status", "raw"]);
    expect(scan(`${refusal} if (!res.ok) setError(await apiErrorMessageFromResponse(res, copy))`).map(site => site.rule))
      .toEqual(["status", "generic"]);
  });

  it("compares site multiplicity and syntax, not line numbers or whole files", () => {
    const [site] = scan(refusal);
    const baseline = { [card]: [site.key] };
    expect(differences(scan("\n" + refusal.replace(" === ", "===")), baseline)).toEqual([]);
    expect(differences(scan(refusal.replace("403", "/* denied */ 403 // code\n")), baseline)).toEqual([]);
    expect(differences([site], { [outside]: [site.key] })).toHaveLength(2);
    expect(differences([site], {})).toEqual([expect.stringContaining(`${card}:1`)]);
    expect(differences([site, site], baseline)).toHaveLength(1);
    expect(differences([], baseline)).toEqual([expect.stringContaining("stale")]);
    expect(differences([site], { [card]: [site.key, site.key] })).toHaveLength(1);
    expect(differences(scan(refusal.replace("res", "other")), baseline)).toHaveLength(2);
  });
});
