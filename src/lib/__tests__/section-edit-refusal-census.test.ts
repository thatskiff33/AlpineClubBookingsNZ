// Every admin page, panel and helper reads a refused reply through the shared
// helpers (#5347, `INV-SSOT-001`).
//
// `src/hooks/use-section-edit-state.ts` owns the reading of a refused reply:
// `saveRefusalFromResponse` / `saveRefusalFromBody` for a save,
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
//    does not start by handing that reply to a shared helper, or its body to
//    `wordedForbiddenRefusal`, whose `null` (a bare 403) the file then answers
//    in its own words. The helper's answer may be thrown, returned, kept in a
//    constant that is read, or passed on (`setError(saveErrorMessage(await
//    saveRefusalFromResponse(res, copy), copy))`). One called and dropped,
//    kept and never read, or handed straight to `console` is not delegation.
//    What a kept answer is then read for is not checked;
//  - `reason`: `ADMIN_FORBIDDEN_SAVE_REASON` named anywhere but its own
//    definition, an import or a prop's default; a write outside the hook words
//    its failure with `saveErrorMessage`;
//  - `generic`: `apiRefusalFromResponse`, `apiErrorMessageFromResponse`,
//    `apiErrorMessageFromBody` or `formatValidationErrorResponse` on a path a
//    403 can reach, which shows a bare 403 as the word "Forbidden";
//  - `raw`: a reply's `.error` shown as it arrived, where the code around it
//    says the reply failed (`!res.ok`, or a 403 test).
//
// A reading under another status (`res.status === 409`), after the 403 has
// already left, or under the reply's own code or field (`data.code ===
// SOME_CODE`, `data.keptPending`) is not a site: the route wrote that sentence
// for that answer. A list read worded by `adminLoadErrorMessage`
// (`src/lib/admin-query-error.ts`), which hands a 403 to
// `wordedForbiddenRefusal` itself, is not one either.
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
    // Each admin root is seen to hold both kinds of file, so neither half of
    // the census can go quiet because its files stopped being found.
    const discovered = new Set<string>();
    let adopters = 0;
    for (const file of trackedSources()) {
      const { adopter, sites: found } = scanRefusals(file, fs.readFileSync(file, "utf8"));
      if (adopter) adopters++;
      const root = adminRoots.find(prefix => file.startsWith(prefix));
      if (root) discovered.add(`${root} ${adopter ? "hook card" : "other"}`);
      sites.push(...found);
    }
    expect(adopters).toBeGreaterThanOrEqual(30);
    expect([...discovered].sort()).toEqual(adminRoots.flatMap(root => [`${root} hook card`, `${root} other`]).sort());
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
    const hookCard = `import {useSectionEditState as edit} from 'hook'; edit(); ${refusal}
      apiRefusalFromResponse(res); setError(ADMIN_FORBIDDEN_SAVE_REASON)`;
    const sites = scan(hookCard, outside);
    expect(sites.map(site => site.rule)).toEqual(["status", "generic", "reason"]);
    expect(differences(sites, { [outside]: sites.map(site => site.key) })).toHaveLength(6);
    // Under an admin root the admin rules read the card too: each site is still reported once, strictly.
    expect(scan(hookCard).map(site => [site.rule, site.strict]))
      .toEqual([["status", true], ["generic", true], ["reason", true]]);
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
    "if (res.status === 403) return wordedForbiddenRefusal(await other.json())?.message ?? copy",
    "if (res.status === 403) throw new ApiRefusalError(wordedForbiddenRefusal(null)?.message ?? copy)",
    "const stale = await other.json(); if (res.status === 403) throw saveRefusalFromBody(res.status, stale, copy)",
    "if (err.status === 403) return wordedForbiddenRefusal(other.body)?.message ?? copy",
    "switch(res.status) { case 403: case 401: fail(); break; default: throw await saveRefusalFromResponse(res) }",
    "if (res.status === 403) { const refusal = await saveRefusalFromResponse(res, copy); setForbidden(true); return }",
    "if (res.status === 403) { console.error(await saveRefusalFromResponse(res, copy)); setForbidden(true); return }",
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
    ["generic", "if (!res.ok) throw new Error(formatValidationErrorResponse(data).join('\\n'))"],
    ["generic", "const body = await res.json(); if (!body.ok) setError(apiErrorMessageFromBody(body, copy))"],
    ["generic", "if (!body.items) skip(); else setError(apiErrorMessageFromBody(body, copy))"],
    ["generic", "const body = await res.json(); if (!body.items) throw new ApiRefusalError(apiErrorMessageFromBody(body, copy))"],
    ["generic", "fetch(url).then(async (response) => { const body = await response.json(); if (!body.items) throw new ApiRefusalError(apiErrorMessageFromBody(body, copy)) })"],
    ["generic", "const onReply = async (response) => { const body = await response.json(); if (!body.items) throw new ApiRefusalError(apiErrorMessageFromBody(body, copy)) }; fetch(url).then(onReply)"],
    ["generic", "async function policyFrom(response) { const body = await readApiObjectOrNull(response); if (!body?.policy) throw new ApiRefusalError(apiErrorMessageFromBody(body, copy)) } const res = await fetch(url); await policyFrom(res)"],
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
    ["raw", "if (!res.ok) setError(`Not saved: ${data.error}`)"],
    ["raw", "if (!res.ok) setError('Not saved: ' + data.error)"],
    ["raw", "if (!res.ok) throw data.error"],
    ["raw", "if (!res.ok) return data.error"],
    ["raw", "const data = await res.json(); const text = data.error; if (!res.ok) setError(text ?? copy)"],
    ["raw", "const { error } = await res.json(); if (!res.ok) setError(error ?? copy)"],
    ["raw", "const { error: text } = await res.json(); if (!res.ok) throw new Error(text)"],
    ["raw", "const data = await res.json(); if (!res.ok) { if (err.code === CODE) setError(data.error) }"],
    ["raw", "const data = await res.json(); if (!res.ok) { if (data.ok) setError(data.error) }"],
    ["raw", "const data = await res.json(); if (!res.ok) throw new Error(data.keptPending ? copy : data.error)"],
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
    "async function policyFrom(response) { const body = await readApiObjectOrNull(response); if (!body?.policy) throw new ApiRefusalError(apiErrorMessageFromBody(body, fallback)) } if (!res.ok) throw await saveRefusalFromResponse(res); await policyFrom(res)",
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
    "switch(res.status) { case 403: case 401: throw await saveRefusalFromResponse(res) }",
    "if (res.status === 403) { setError(saveErrorMessage(await saveRefusalFromResponse(res, copy), copy)); return }",
    "if (res.status === 403) { const refusal = await saveRefusalFromResponse(res, copy); setError(refusal.message); return }",
    "if (res.status === 403) { const { message } = await saveRefusalFromResponse(res, copy); setError(message); return }",
    "if (res.status === 403) throw new Failure(saveErrorMessage(await saveRefusalFromResponse(res, copy), copy))",
    "const body = await res.json(); if (res.status === 403) throw saveRefusalFromBody(res.status, body, copy)",
    "if (!res.ok) setError(data.error || data.reason ? copy : other)",
    "const { error } = useActionFailure(); if (!res.ok) setError(error ?? copy)",
    "const data = await res.json(); const text = data.error; if (res.ok) show(text ?? copy)",
    "const data = await res.json(); if (!res.ok) throw new Error(data.keptPending ? `${data.error} Still pending.` : copy)",
    "if (response.status === 422) throw new Error(formatValidationErrorResponse(data).join('\\n'))",
  ])("allows delegation and unrelated syntax: %s", text => expect(scan(text)).toEqual([]));

  it("still reads the wording a 403 branch reaches, or leaves standing", () => {
    expect(scan("if (res.status === 403) setError(data.error ?? copy)").map(site => site.rule)).toEqual(["status", "raw"]);
    expect(scan(`${refusal} if (!res.ok) setError(await apiErrorMessageFromResponse(res, copy))`).map(site => site.rule))
      .toEqual(["status", "generic"]);
  });

  it("reports a shared reason kept in a constant once where it is kept and once where it is used", () => {
    expect(scan("const reason = ADMIN_FORBIDDEN_SAVE_REASON; setError(reason)").map(site => site.key))
      .toEqual(["reason: reason = ADMIN_FORBIDDEN_SAVE_REASON", "reason: setError(reason)"]);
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
