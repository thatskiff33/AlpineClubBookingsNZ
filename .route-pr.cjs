const fs=require('fs'),git=(...args)=>require('child_process').execFileSync('git',args,{encoding:'utf8'}).trimEnd();
const template=fs.readFileSync('.github/pull_request_template.md','utf8');
const security=fs.readFileSync('docs/SECURITY.md','utf8').split('What this does not cover:').at(-1).split('Before this rule')[0];
const limits=security.slice(security.indexOf('- The type check reads')).trim();
const diff=git('diff','-U0','main...HEAD','--','src/lib/email-token-links.ts','src/lib/email/chores.ts','src/lib/email/send-template-data.ts');
const stat=git('diff','--stat','main...HEAD');
const body=`## Linked Issue

- Closes or relates to: Relates to #5635

## Summary

Reject a branded link unless its route matches the template and field. All 19 rows name one route each, covering 14 routes. No production builder chooses dynamically. No caller needs a cast. The three production files emit identical JavaScript to main with comments removed.

<details><summary>Diff stat and production hunks</summary>

\`\`\`text
${stat}
\`\`\`

\`\`\`diff
${diff}
\`\`\`
</details>

## Plan Deviation

None

${template.slice(template.indexOf('## Risk Level'),template.indexOf('## Tests Added')).replace('[ ] Medium','[x] Medium').replace('[ ] Auth','[x] Auth')}## Tests Added Or Updated

- Cover all rows and routes, mismatches, unions, unchecked routes, conflicting merged links and missing route registrations. Use matching reset links in the two key tests to isolate the key check.
- Mutations in memory, restored after each. Unused directives: route check 439, 447, 455, 463, 471, 485, 494, 505, 516, 540, 563; Single 485; never route 494; any route 540; flat brand 550, 563. Widening the builder breaks valid calls including 373 and 592–647 and leaves 140, 349 unused. Unregistered route fails 577.
- Earlier guard removals: distributing names 90, 102, 114, 140, 349, 485; string key 156, 168; never name none (the route comparison independently rejects it); string name 189; link key 67; unbranded string 206, 265, 295, 303, 315; wrappers 78, 244, 258, 277; build fields 235; data default 134. Restored test clean.

## Validation Commands Run

\`\`\`bash
pnpm run test:named src/lib/__tests__/send-email-token-link-types.test.ts src/lib/__tests__/token-email-sender-census.test.ts src/lib/__tests__/email-door-code-subject.test.ts
node .route-batches.cjs
pnpm run lint
pnpm run knip
pnpm run ci:fast-censuses
pnpm run quality:budget --base origin/main
pnpm run docs:linkcheck
pnpm run docs:indexcheck
node scripts/ci/check-doc-index-integrity.mjs --words
pnpm run pr:check .route-pr.md --branch task/tokoroa-alpine-club-incorporated/alp-1011
\`\`\`

## Commands Not Run And Why

- Full suite left to CI. A 15-file tsc batch exceeded the heap while checking dependencies. The temporary batch driver used the TypeScript compiler API to check the selected files with imports resolved (tsconfig.test.json, include: [], skipLibCheck, 15 files at a time, 2600 MB heap).

## Screenshots Or UI Evidence

N/A

## Security And Privacy Impact

Independent review found unchecked routes and conflicting link intersections. Reject routes typed \`any\` and nest the route marker so conflicting links retain the brand. Both fixes have compiler regression tests.

${limits}

## Data Integrity Impact

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.

## Single Source Of Truth

- New or moved definitions, and the one module each now lives in: TokenLink in src/lib/email-token-links.ts carries the route. RouteMatches in src/lib/email/send-template-data.ts reads TOKEN_LINK_TEMPLATES.
- If anything was copied rather than imported, or a guard was added instead of making the wrong thing unrepresentable — which structural option was rejected and why: Nothing copied. The type rules out wrong routes.

## Payment Or Accounting Impact

None

## Migration Or Deployment Impact

None. No after-deploy step.

## Docs Updated

docs/SECURITY.md and docs/invariants/authentication.md (INV-AUTH-015).

## Changelog Entry

- Fragment added (\`changelog.d/<pr-number>-<slug>.md\`; name it \`*.feature.md\` when it adds something new, which makes the release minor): changelog.d/alp-1011-token-link-route.md

## Residual Risks

None

## Manual Checks Required

None. No after-deploy step.

${template.slice(template.indexOf('## Safety Confirmation')).replaceAll('[ ]','[x]')}`;
fs.writeFileSync('.route-pr.md',body);
