# Playwright E2E Suite

Browser end-to-end tests for the **Critical** journeys in
[`END_TO_END_TEST_MATRIX.md`](END_TO_END_TEST_MATRIX.md), driven against the
staging Docker Compose stack (`docker-compose.staging.yml`, compose project
`tacbookings-staging`) seeded with the base seed (`prisma/seed.ts`) followed by
the demo seed (`prisma/demo-seed.ts`).

## What is covered

| Spec | Matrix row | Journey |
| --- | --- | --- |
| `e2e/booking-create-rate-isolation.spec.ts` | Booking-create retry isolation (#2599, Medium) | Provider-independent real-route proof: unauthenticated attempt/retry probes stop at the auth boundary only after the production `bookingCreate` limiter runs, and read-only snapshots prove each exact synthetic-IP key advanced in the shared PostgreSQL `RateLimitCounter` store rather than the in-process fallback. Run before the waitlist and whole-lodge specs on the same prepared isolated stack. |
| `e2e/shared-network-sign-out.spec.ts` | Shared-network sign-in budget (#4917) | From a private synthetic address, a signed-in member spends the address sign-in budget with credential POSTs until one answers 429 with `ADDRESS_THROTTLED` and `Retry-After`. Log out still ends the session, and a password sign-in from that address shows the network wait. A retry takes a fresh address |
| `e2e/passkey-second-factor.spec.ts` | Passkey as a second sign-in step (#4617); officer sign-in (#4620) | Profile saves a passkey through a virtual authenticator (CDP `WebAuthn.addVirtualAuthenticator`, ctap2, internal transport, user verification, resident key, automatic presence). On a fresh database Pip's sign-in enrols the authenticator app, which proves nothing, so **Add passkey** opens "Confirm it's you" and the spec answers it by hand with Pip's app code: exactly one replay of the registration start. Sign out, then password and "Use your passkey", then the confirm dialog uses the same passkey. A second test turns the club-wide `twoFactor` module off for its own run (an `afterEach` with fresh contexts turns it back on, the stack's baseline, and deletes the account): a dedicated Treasurer in grace adds a passkey with a password sign-in, is then challenged for that passkey alone at sign-in, and "Confirm it's you" offers the passkey and no code or password field. The authenticator is attached before registration. A third journey uses its own address (`10.50.61.46`): register on the profile, sign out, and **Sign in with a passkey**, with the same authenticator flags, and land past `/login` without `/login/verify` |
| `e2e/officer-sign-in.spec.ts` | Officer sign-in (#4620, Critical) | A member signs in and opens the dashboard, bookings and profile with no "Confirm it's you" dialog and no request to `/api/auth/reauth`, and a listed admin route answers them by role. A stale stored E2E_ADMIN sign-in resets a dedicated officer's factors: the dialog opens, **Cancel** leaves the refused first attempt as the only request, and answering by hand sends one proof and exactly one replay; the officer's old session has ended and their next sign-in goes to set-up with the app or a passkey only. A dedicated member on an emailed code is made a Treasurer one day into grace and sees the grace banner and the profile security card; with grace over every page sends them to set-up, and after a fresh emailed-code sign-in they add the app and reach the admin dashboard. Dedicated accounts are created and deleted per attempt (`e2e/helpers/officer-fixtures.ts`, `E2E_DATABASE_URL`) |
| `e2e/two-factor-login.spec.ts` | Global two-factor enforcement (Critical) | Forced TOTP enrollment on first login, recovery codes, protected-route gating for unverified sessions, wrong-code rejection, TOTP re-login, single-use recovery codes; successful product actions must render the Payments heading or the protected **Confirm member details** dialog with its **Save and continue** or **Confirm details are correct** control (#4246) |
| `e2e/two-factor-email.spec.ts` | Global two-factor enforcement — email method (Critical) | Forced **email-code** enrollment on first login (send → capture the emailed code from the mailpit SMTP capture → enroll → recovery codes), then an email-code re-login that rejects a wrong code and accepts the emailed one. The code is read back over mailpit's HTTP API (`e2e/helpers/mailpit.ts`); no live mail provider is used. Enrollment Continue and accepted verification must render the member dashboard |
| `e2e/two-factor-navigation.spec.ts` | Two-factor completion navigation (#4060, High) | Dedicated `USER` + `LODGE` and actual `LODGE`-only accounts drive enrollment Continue and valid TOTP verification in a fresh context directly. Assert the protected member dashboard or lodge kiosk without corrective navigation, fixed sleeps or URL-only completion. Each attempt recreates and finally removes its own synthetic accounts through the explicit `E2E_DATABASE_URL` isolated-stack contract; shared personas are untouched |
| `e2e/booking.spec.ts` | Create booking with capacity lock (Critical) | Member books a bed through `/book` (confirm-details gate → dates → guests → review → payment step) with the booker **pre-selected by default** (#1680); while payment is owed the booking holds **no** bed (issue #737 — only committed money reserves capacity); the same member cannot hold the same lodge night twice; the booker can also opt out (remove themselves) and continue with another guest to a priced review |
| `e2e/booking-wizard-work.spec.ts` | Booking wizard keeps work in the tab (#4950, Low) | Member picks dates and types a non-member guest on `/book`, follows **Open Family Group in your profile**, opens `/book` again and then refreshes: the notice, the step and the guest come back each time. **Start again** clears it and a further refresh restores nothing. Books nothing, so retries need no reset |
| `e2e/adult-member-hosting.spec.ts` | Adult-member hosting enforcement and same-owner coverage (#2569, #2576; High) | Three serial journeys: the operator card saves and states the consequence and qualifying-host dimensions independently; an enforcing club refuses a booking with no qualifying adult-member cover and persists no live booking; and another booking on the same account supplies cover, after which member cancellation of that source is refused while an officer can acknowledge the exact stranded bookings and nights, give a private reason, cancel, and verify the resulting incident and audit evidence. The spec restores the shared club-wide hosting policy to **Disabled** in `afterAll` and cancels every booking it creates. |
| `e2e/locked-out-pickup-and-pay.spec.ts` | Locked-out pick-up-and-pay (#2779, Critical) | The journey the owner ruled the `HARD_BLOCK` payment-path asymmetry exists to serve (11 Aug 2026). The club is put into **Stop them booking** with the Xero module on — both snapshotted and restored in `afterAll`, because the lockout is inert while Xero is off and the mode gates every other spec's bookings. `lyle-lockedout@demo.alpineclub.test` is refused their own booking with 403 `SUBSCRIPTION_REQUIRED`; the admin then saves a **priced** on-behalf draft for them; the member's dashboard shows it labelled "Saved for you by the club" with a **Review & pay** control, and the booking page states both the pay control and the 72-hour deletion deadline; finally `create-payment-intent` admits that same still-unpaid member and the booking moves to `PAYMENT_PENDING`; the member's own draft list carries it at the price the admin quoted. The closing card charge is Stripe-gated and skips without test-mode keys. The pay step itself runs in BOTH modes and proves the admission in both, but the response it asserts is provider-shaped: 200 with a `clientSecret` where genuine test-mode keys are configured, and — where they are not, which is every fork's CI, since GitHub never hands a fork's `pull_request` run the repository secrets (#2820) — the post-admission provider failure (500, with the booking already moved to `PAYMENT_PENDING`, because the pay transaction commits before Stripe is called). Any refusal shape still fails the test. Window base index 28 (attempts 28 / 44 / 60), asserted disjoint from every other spec by `src/lib/__tests__/e2e-stay-window-disjointness.test.ts`. |
| `e2e/stripe-payment.spec.ts` | Stripe payment success/failure (Critical) | In-wizard step-4 card payment with Stripe test cards: `4242…` confirms the booking and the paid booking occupies its beds; `4000 0000 0000 0002` declines and leaves it payable. **Skips unless genuine Stripe test-mode keys are configured** |
| `e2e/admin-roles.spec.ts` | Role boundaries (High) | One persona per bundled access role (ADMIN_READONLY, ADMIN_BOOKINGS, ADMIN_MEMBERSHIP, ADMIN_CONTENT, FINANCE_USER, FINANCE_ADMIN, LODGE). Each asserts an in-area page renders and an out-of-area page is blocked (redirect), per the authoritative matrix in `src/lib/admin-permissions.ts` and the `/finance` (finance-auth) and `/lodge` (kiosk) gates |
| `e2e/public-skip-link.spec.ts` | No matrix row — keyboard skip link on the public pages (Sekreton ALP-910, Low) | Anonymous and read-only. On the home page (the public website chrome) and the sign-in page (the public layout), the first Tab focuses "Skip to main content" and Enter puts keyboard focus on the page's one `main#main-content`, so the next Tab starts in the content. The staff layouts are held to the same rule in `e2e/admin-roles.spec.ts`; both specs use `e2e/helpers/skip-link.ts`. |
| `e2e/admin-hubs.spec.ts` | Admin hubs (#4814, High) | **Runs while `ADMIN_HUBS_LIVE` is true**, as it is since C18 (#4815). Every static, menu-listed page that has moved answers 307 from its old URL to its hub URL with `?hub=1` kept and no second admin redirect (one test per page, generated from `ADMIN_PAGES`), a tripwire per hub other than Home fails if the hub has no moved page, and each retired page's URL, and each alias it is listed under, lands on `retiredAdminPageHref` in one hop. Each seeded admin persona and the Full Admin see exactly their row of the drawn-hub table `admin-menu-role.test.ts` pins (the role's hubs less any whose root it cannot open, so the Finance Viewer sees Finance alone), compared by each link's accessible name so a count badge reads as "Home 25 waiting", and the `/finance` workspace draws the same menu (Full Admin, Finance Viewer); the Treasurer is given Content Manager for one test (removed in `finally`), switches between the two menus, and the palette still finds Payments while the Content Manager menu shows. A Full Admin previews as Content Manager on Club Identity: the menu narrows, a `PUT /api/admin/club-identity` is refused with 403 **Preview is view only** (its empty body would be a 400, so a missed refusal writes nothing), the club names section's Edit is disabled, and Exit restores the full menu and Edit. For each persona, every command palette entry (its `href` read from cmdk's `data-value`) answers 200 with no redirect, the persona's hand-written must-offer pages are each listed once and its must-refuse pages are not found by search, a search matching nothing shows **No matching admin pages.** in a live region beside an empty listbox, never inside it (`CommandList`'s `empty`; axe `aria-required-children`), and choosing one lands on `adminUrl(id)` (`adminSettledUrl(id)` for a self-moving list, flake invariant 9) and waits for the page's title and heading; a retired page's old name opens its merged page's tab. Every other spec asks the registry for the admin addresses it expects, through `adminUrl(id)` (`adminSettledUrl(id)` for Payments and Subscriptions, which rewrite their own query; or `adminUrlPattern(adminHref(…))` with a query) for a page URL and `adminHrefPattern(adminHref(…))` or `a[href^="${adminHref(…)}"]` for a link (`e2e/helpers/admin-url.ts`), so none names an admin path by hand. `src/lib/__tests__/admin-url-census.test.ts` enforces this for every `toHaveURL`, `waitForURL`, `[href…]` selector, `toHaveAttribute("href", …)` and matcher on `expect(<x>.url())`, and refuses a bare `adminUrl(id)` wait on a self-moving list; indirect forms such as `new URL(page.url()).pathname` or a URL held in a variable are not scanned. Their first run with the hubs on was C18's (#4815) |
| `e2e/admin-hubs-off-state.spec.ts` | Admin hubs, switch off (#4814) | **Skipped while `ADMIN_HUBS_LIVE` is true** (since C18 #4815); kept so a rollback to `false` runs it again. For each hub but Home, the first moved static page the Full Admin can open with no module switched on (chosen from `ADMIN_PAGES`) renders at its old URL with a 200 and no redirect, and its hub URL answers 307 back to the old URL with `?hub=1` kept |
| `e2e/waitlist.spec.ts` | Waitlist / force-confirm / offer (High) | Member is refused a seeded-full night and joins the waitlist (WAITLISTED); admin force-confirms it off the waitlist (overbook branch) through `/admin/waitlist`; member accepts a seeded, non-expired offer through the offer card; the admin waitlist surfaces offer + expiry state |
| `e2e/double-bed-sharing.spec.ts` | Partner relationship and reviewed bed-allocation removal (#1742, #2594, High) | Partner declaration/admission and shared-double placement. S4 previews then applies removal through the production `POST`/`PUT /api/admin/bed-allocation/allocations/removal` boundary and proves the surviving second occupant is promoted to primary. This is the production-stack shared-double consequence proof; stale refresh and permission affordances remain in focused component/route suites. |
| `e2e/bed-allocation.spec.ts` | Admin bed allocation, reviewed moves, booking confirmation, and reviewed removal (#2252, #2366, #2594, #2595, High) | Approves and allocates the seeded Ken booking, then proves every move entry point uses the reviewed confirmation seam. A pointer drop opens the dialog without writing, switches to **This person on this booking**, shows the exact changing/unchanged/total counts and approval consequence, and sends the typed scope plus preview digest only after confirmation while preserving the original lodge nights. A keyboard drop opens the same dialog, Cancel writes nothing and restores focus, and the chip menu can confirm a current-bed person-scope all-noop without changing placement or approval. The reviewed-removal journey opens the shared dialog from Reset, the chip menu, a pointer drop to the unallocated bucket, and booking detail; applies an approved person-wide removal with auto-allocation enabled; proves no replacement; and restores the exact guest-nights and approvals. Retry cleanup repairs a killed worker's placement and approval state through product APIs. |
| `e2e/internet-banking.spec.ts` | Internet Banking settlement (Critical) | With Xero **absent**, a card PAYMENT_PENDING booking is switched to Internet Banking; the detail page shows the Internet Banking card with a `BOOKING-…` reference and does not crash (the Xero invoice is queued but never sent while disconnected). Toggles the Xero + Internet Banking modules on for its run and restores them |
| `e2e/membership-application.spec.ts` | Membership application (High) | Public application submit; both nominators agree through the real `/nominations/<token>` pages; admin approves; the applicant then exists as a member |
| `e2e/additional-payment-chase.spec.ts` | Outstanding additional payment (#2350, High) | The officer loop for money still owed after a booking change: the bookings list filtered to **Additional Payment: Still owing** marks the booking **Partly paid** with the amount due (its status chip still reading Paid); the booking page's **Additional payment outstanding** panel names the amount and reports nobody has been chased yet; **Resend payment request email** sends and the message is captured from mailpit; a second click inside the hour is refused instead of sending. The owing booking is **seeded** (`ADDITIONAL_OWED_BOOKING_ID`) rather than raised through an admin edit, because raising a real one mints a Stripe PaymentIntent and this journey must run whether or not Stripe test-mode keys are configured |
| `e2e/admin-reports.spec.ts` | Base Reports stay-night reporting (#2368, Medium) | Selects the seeded CONFIRMED booking's three historical stay nights even though the row was created when the current demo seed ran; verifies its full $135 Booked Revenue allocation and booking-level Net Collected, its one distinct guest/current status, and the deliberate 0% occupancy because utilisation remains PAID/COMPLETED-only. The browser then drives the From/To controls and verifies the Booked Revenue, Net Collected, Outstanding Additions, and Booked Revenue by Day labels. |
| `e2e/member-guest-consent.spec.ts` | Member-guest consent (#2307, Critical) | A cross-family add persists PENDING; the target answers **Yes** on the booking page's `#consent` card and the guest list badge flips to Consented; on a second booking she answers **No** on an unpaid stay and the booker's guest list no longer names her. Plus the delegate route's privacy edge — a signed-in non-delegate, including the booker, gets one neutral page from `/bookings/consent/<guestId>` with no booking facts on it, indistinguishable from a fabricated id. Toggles the `memberGuests` module on for its run and restores it; books its own stay windows per attempt, because a PENDING row holds a person-night and a retry on the same nights would be refused by the member-night guard |
| `e2e/member-guest-find.spec.ts` | Member-guest finder + privacy (#2308, High) | One journey per find mode — exact email (the shipped default) and the name type-ahead a club has deliberately switched on — plus a module-off assertion that the surface is simply absent. Its browser assertions run LAST in the serial file, so a navigation failure cannot skip the privacy ones |
| `e2e/multi-lodge/member-guest-edit-path.spec.ts` | Member-guest edit path + admin parity (#2309, High) | Adding a member guest while EDITING a booking, in the multi-lodge project because the edit path reaches capacity and pricing through lodge-scoped code. A member opens an existing booking, asserts the Guests card header carries the signed-off two-button shape (`+ Add Member Guest` then `+ Add Non-Member Guest`, and no generic `+ Add Guest`), finds a cross-family member by exact email, sees the honest pre-save promise ("will be emailed when you save this change, and their bed is held until they answer") on the new row, saves, and the consent request lands in mailpit. Then a **Booking Officer** — the #1376 persona, deliberately, because the exact-email box has to work for a role with no membership access — does the same on another booking and gets the other rule: the admin sentence inside the opened finder states the member is added immediately and told, and the ADDED notice arrives rather than a consent request |
| `e2e/policy-exception-approval.spec.ts` | Booking-policy exception request → approve → execute (#2526, Critical) | A club-wide two-night minimum refuses a one-night stay, the member asks, and the officer's approval EXECUTES the reviewed proposal: the queue screen shows the request age and the rule it breaks, an unconfirmed approve and a reason-less refusal are both refused, a stale `expectedVersion` loses the guarded claim (409), and a NO_HOLD request the lodge can no longer fit stays REQUESTED with its conflict recorded and nothing created |
| `e2e/member-policy-exception-requests.spec.ts` | Member-facing booking-policy exception lifecycle (#2562, Critical) | The member's own half of the workflow, driven by clicking rather than by API. A club-wide two-night minimum is created for the run; a stay that MEETS it still books through to the payment step with no exception step (the regression guard); re-booking a night the member already holds is refused for a reason no officer can waive and offers **no** request action at all; a one-night stay is refused and the review step offers **Request Booking Officer approval**, which names the rule, echoes the exact proposal, says plainly that no beds are held and that approval is discretionary, refuses to submit without an explanation, and then shows the proposal the SERVER froze. **My booking-rule requests** on My Bookings then tracks it (pending → replaced → refused → approved), a duplicate create is refused with the replace-it-instead remedy, **Replace with a corrected request** returns to the wizard carrying `?replaceRequest=` and supersedes the original, and **Withdraw** closes one in two clicks. An officer decides on their own screen, typing BOTH note fields, and the internal note appears in neither the member's rendered page nor their API payload. The approval leaves a real booking the member's row links to. Finally the same section is asserted at a 390x844 viewport, and the edit-panel half raises a request whose capacity sentence is the modification path's own |
| `e2e/multi-lodge/policy-exception-second-lodge.spec.ts` | Same workflow, second lodge (#2526, Critical) | A rule configured for lodge B only, an exception raised there, and an approval whose booking must land AT lodge B: the queue reports the lodge the proposal was FROZEN against, and the created booking is present in lodge B's calendar and absent from the club default's — the lodge leak a missing `lodgeId` would cause, from both sides |
| `e2e/analytics-consent.spec.ts` | Google Analytics consent + safe routes (#2573, Critical) | The one guarantee no unit test can make: whether anything actually LEFT for Google. Every request to `googletagmanager.com`, `google-analytics.com` and `analytics.google.com` is recorded from before the first navigation (on `request`, not `requestfinished` — a blocked request is still a request that left), and the expected count before the visitor clicks **Accept** is zero. Anonymous throughout, with the `analytics` module toggled on for the run and restored, and the measurement id saved and cleared through `PUT /api/admin/integrations/analytics`. Six journeys: the **hard cutover** state every club is in straight after the upgrade — module on, no measurement id saved, so nothing loads and no banner or footer link appears; **banner enabled**, where nothing at all reaches Google before Accept and only the saved id's loader is fetched after it; **decline**, which loads nothing and is honoured on reload; an **excluded route** (`/login`) with the banner OFF, i.e. the most permissive configuration there is, which must still load nothing; a **soft navigation off the public website** — the header's own "Log In" link, clicked rather than `page.goto()` — after which the runtime is unmounted and Google's per-id kill switch must read `true`, because unmounting a script element cannot unload a library the browser already executed (this journey serves a local gtag stub, so it needs no live Google loader); and **banner disabled**, where the tag loads unasked but the footer's **Analytics preferences** control still opts the visitor out and that opt-out survives a reload (the owner's clarification 1). Uses a deliberately fake `G-E2E0TEST00`, so no real property is touched. Every assertion is about whether a request was made and what URL it carried, never about Google's response, and what Google serves for an unknown id is not the spec's to control (run 44464520408: the loader answered 200 and no `page_view` hit arrived). The soft-navigation journey therefore serves a local gtag stub and fulfils its collection requests locally: it proves the app sets `ga-disable-<id>` and sends no gtag events after leaving the public site, not that Google's own library honours the switch. Elsewhere, a `page_location` check on any collect request is conditional and is NOT the proof of URL sanitisation: `analytics-route-policy.test.ts` and `analytics-consent.test.tsx` own that |
| `e2e/unmatched-url-status.spec.ts` | No matrix row — regression guard for #2405 (Medium) | The status LINE for URLs nothing serves, which only a running server can show. Anonymous throughout, because these are the shapes a crawler or a scanner asks for. Unmatched website URLs (`/definitely-missing`, `/wp-admin/setup-config.php`, `/.env`, `/admin/nope`, and since ALP-912 `/lodge/definitely-missing` and `/finance/definitely-missing`, which pin the lodge and finance groups' own not-found files as not drawn) must each answer **404** *and* still render the club's own seeded `/404` CMS screen — pinned on the level-1 heading plus the seeded header text, since that page emits the same words as an `h2` as well and the hardcoded emergency fallback would otherwise satisfy a looser assertion. The framework-internal addresses `/_error`, `/_not-found` and `/_next/data/x/index.json` must answer **404** and show the level-1 "Page Not Found" heading; nothing more is pinned for them (Sekreton ALP-929, the `NotFound` docblock in `src/app/not-found.tsx`). `/about` must still be **200**. Unmatched `/api` URLs — bare `/api` and `/api/` included — must answer a JSON 404 rather than ~23KB of HTML, with `POST` answered identically and `HEAD` carrying GET's `content-type`. `/api/health` must be untouched. Depends on `SEED_THEME_COMPLETE=1`: without it the layout's holding screen answers every URL with 200 |
| `e2e/lodge-main-landmark.spec.ts` | No matrix row - one main landmark on the lodge kiosk and roster wizard (Sekreton ALP-912, Low) | Signed in as the lodge persona. The kiosk's week view and day view each draw exactly one `main`, with the day view's `header` and `footer` outside it; the roster wizard draws one `main` after its `header`. The shared axe pass does not run the best-practice rule `landmark-one-main`, so this spec counts the landmark directly. |
| `e2e/asset-url-404.spec.ts` | No matrix row — regression guard for #2404 (High) | The CSP on the static-asset URL shapes, which only a running server can show. Anonymous throughout — these are the addresses scanners and stale browser tabs ask for. A MISSING asset (`/foo.png`, `/favicon.ico`, `/logo.png`, `/wp-content/uploads/x.jpg`, `/branding/definitely-missing.png`, `/_next/static/chunks/nope.js`) must answer **404 with an empty body, no `content-type`**, the app's security headers, and a policy from the app rather than the edge — either the terminal route's own `default-src 'none'` or the proxy's nonced page policy, since #2404 closed this from both directions and `src/proxy.ts` now runs on image-extension URLs. `/_next/static/…` is the one shape the proxy still skips, so the exact `default-src 'none'` is pinned on it. Never the ~29KB HTML 404 page, which shipped inline scripts with no nonce and no CSP header at all. A REAL asset must still be served: `/branding/favicon.example.ico` and a `/_next/static/chunks/*.js` URL taken from a live page render both 200 with their bytes, which is the assertion that catches an `afterFiles` -> `beforeFiles` slip turning every image in the app into a 404 — and the `public/` one now also carries `nosniff`, `X-Frame-Options` and a nonced policy, which is the runtime check that running middleware on static assets disturbs nothing. An ADMIN-UPLOADED image must also still be served: the spec uploads a 1x1 PNG through `/api/admin/image-manager/upload` (the uploads directory is a container volume the seeds never populate), fetches it back **anonymously** at `/api/images/uploaded/<file>` and asserts 200 with the same bytes and `image/png` — the guard against an asset rule swallowing every uploaded picture in the app — while a missing one still gets that route's own JSON 404. `/_next/staticfoo`, `/_next/imagemap`, `/_next/image/x`, `/apiary` and `/api-docs` must carry a nonced policy (the bare-prefix exclusions anchored in #2404 and #2420). `/definitely-missing` must still render the club's own 404 screen, fully nonced — nothing here may blank a human-plausible mistyped address. Asset-shaped `/api` URLs are probed on two axes. Ones no handler claims (`/api/does-not-exist.png`, `/api/definitely-missing.jpg`, `/api/nope/deeper.webp`) must answer the frozen JSON 404; ones a real handler DOES claim (`/api/chores/zzz.svg` is `[token]`'s, `/api/admin/lockers/zzz.png` is `[id]`'s) must answer as that handler does and must never be diverted to the empty asset 404. Both are sent **with `RSC: 1` and a query string** and must carry neither `x-nextjs-rewritten-path` nor `x-nextjs-rewritten-query` — that request shape is the only one in which either header can be set, so without it the assertion cannot fail, and their presence in one module state and not the other is #2405's module-state oracle. Mixed case is pinned separately and the other way round: `/API/x.png` and `/API/images/uploaded/<file>` must render the club's own nonced 404 page rather than reach an `/api` handler, which is what proves the `(?!api/)` lookahead excludes the namespace case-insensitively instead of leaving a seam |
| `e2e/print-dark-mode.spec.ts` | No matrix row — regression guard for #2146 (Medium) | Renders `/admin/reports` and `/finance` as the Full Admin with the app in **dark** mode, then flips the page to print media (`emulateMedia({ media: "print", colorScheme: "dark" })`) and asserts the computed ink is dark on a light surface — the blank-looking export in #2146 was near-white text on a forced-white card. Also asserts dark mode really is applied on screen first (so the check cannot pass vacuously), that `.dark` is still on `<html>` while printing (print wins *despite* the theme, not by switching it off), and that the printed colours are identical with and without the theme class. The only browser coverage of print/theme interaction; every other guard is a source-text parser |
| `e2e/raw-css-secret-reflection.spec.ts` | No matrix row - regression guard for #2981 (Critical) | The one thing no source scan and no jsdom test can answer: whether a typed secret becomes visible to a CSS selector in a real browser. Rule and mechanism are in [`SECURITY.md`](SECURITY.md) -> "Secret entry on pages that carry Raw CSS". The spec saves real administrator Raw CSS through `PUT /api/admin/site-style` — a control rule plus the full `[value^="..."]` prefix ladder for a known kiosk PIN, both derived from the PIN so they cannot drift from it — opens the anonymous hut-leader instructions page (`?a=` only has to be PRESENT for the PIN form to render, so no assignment is seeded and seed drift cannot break it), and after every keystroke — and after paste, a real mid-string edit with the caret two from the end, the rerender a refused submit causes, and a clear — asserts all four layers at once: the `value` property holds the typed prefix, `getAttribute("value")` is `null`, not one of the ten oracle selectors matches, and the computed `outline-color` is still the control rule's. The control rule is what stops the whole spec passing vacuously on a page the Raw CSS never reached; the computed-style check is secondary, because Chromium was measured lagging a keystroke behind the attribute it was leaking. It also asserts the field is `type="password"` by default (#3460) and exercises the Show PIN / Hide PIN toggle: a `type="button"` that never submits, `text` only while shown, and the same four-layer check across a Backspace and a retyped digit while shown. Restores the club's original `rawCss` in `afterAll` and reports rather than swallows a failed restore |

Not covered by browser tests (by design):

- **Waitlist offer creation + expiry** — run only by the in-process scheduler
  (`src/lib/cron-waitlist.ts` via `instrumentation.node.ts`); `CRON_ENABLED` is
  off in staging and there is **no** HTTP waitlist-cron endpoint, so these are not
  browser-reachable. The offer/expiry *state* is asserted via the admin UI on the
  seeded (expired) offer; the transitions themselves are unit-tested
  (`src/lib/__tests__/waitlist.test.ts`).
- **Webhook signature classes** (Stripe/Xero/SES valid/duplicate/malformed/
  oversized/wrong-signature) — covered by targeted route tests (issue #1133), not
  browser flows.
- **The email delivery of nomination links** — outbound mail is captured by the
  local mailpit container (no live provider), but the membership spec drives the
  confirmation pages using seeded tokens rather than parsing the captured email
  (see below). Only the email-code two-factor spec reads a captured message back.
- **The AI help assistant LLM path** (`POST /api/help/chat`, #2211) — answering a
  free-text question requires a live paid Anthropic API key, which is never
  configured in CI or staging (no key ⇒ the route returns a structured
  `not_configured` fallback), and calling a real paid model from a browser test
  would be non-deterministic and cost money. The entire path — gate order,
  surface downgrade, budget cap, metering, and the SDK error taxonomy — is
  instead covered by jsdom-mocked Vitest suites
  (`src/app/api/help/chat/__tests__/route.test.ts`,
  `src/lib/__tests__/anthropic-client.test.ts`,
  `src/lib/__tests__/ai-assistant-usage.test.ts`) with the SDK and provider
  mocked, which is the deliberate substitute for browser coverage here.

Not covered yet, but tracked for addition (issue #1373 — restored to this list
so the gaps are not silently implied as covered):

- **Stripe refund, cancellation-with-refund, saved card, and member credit** —
  `e2e/stripe-payment.spec.ts` covers only test-mode payment success + decline;
  the refund/credit money outcomes stay Vitest/service-tested until the
  cancellation-with-refund browser spec lands.
- **Admin approve → bed allocation** — the `bedAllocation` module is enabled on
  the staging stack, but the approve-then-allocate journey has no browser spec
  yet.
- **Access-role management** (create → edit → assign a role definition) — the
  role *boundary* matrix is covered by `e2e/admin-roles.spec.ts`, but role
  *management* is not yet browser-tested (deferred from #1134).

## Accessibility and mobile checks (#4466)

Every journey imports `test` from
[`e2e/helpers/accessibility.ts`](../e2e/helpers/accessibility.ts). ESLint refuses
imports of the base Playwright `test` in specs and setup files. The shared
fixture instruments the default page, manually created browser contexts and
popups, including contexts kept by `beforeAll` hooks.

Axe audits each visited HTTP(S) page before every locator action or explicit
navigation, and again before close and at test teardown. Audits are tracked per
page so concurrent actions cannot skip another page, and same-URL wizard steps
are audited again after their content changes. These checkpoints let
the journey's assertions settle streaming content first; no fixed sleeps or
`networkidle` waits are added. Before each audit the fixture lets running
finite CSS transitions and animations finish (capped at two seconds; infinite
ones such as spinners are ignored), so a toast fading in or an overlay fading
out is measured at its settled colours, and waits (with the same cap) for the
`<title>` Next streams in after an in-app navigation. A toast can also start
to fade after that wait, while axe is measuring, so for the length of each
audit the fixture switches toast fades off
([invariant 13](#13-a-toast-fades-on-its-own-clock-so-the-audit-holds-it-still-sekreton-alp-904)).
The title wait cannot see a
`router.refresh()` still on its way: if the title is present when the audit
starts and the refresh then replaces it, axe reports `document-title`. A step
that refreshes before the next audit waits for the refresh's own server-rendered
outcome and then `toHaveTitle`, as `membership-application.spec.ts` does after
"Agree to Nominate" (#5407). Results are collected until teardown so a failure
does not interrupt the journey's cleanup. Serious and critical violations tagged
`wcag2a`, `wcag2aa` or `wcag22aa` fail the test. The `axe-report` JSON attachment
holds, for each failing page, only the violations that failed it, or an audit
execution error; the failure message lists each failing node on its own line
as `<url> (audited before <trigger> at <line>) <rule> (<impact>): <selector>`
(no ` at <line>` when the audit has no caller line), and an audit error as
`<url> (audited before …) axe error: <first line of the error>`. A second attachment, `axe-full-result`, holds
everything axe returned for those pages. Its "needs review" (`incomplete`)
entries never fail a test, so read `axe-report` first: a node listed only under
`incomplete`, such as one whose background axe found "overlapped", is not the
cause (ALP-920). Each entry, and the failure message, says where its audit was raised
(`raisedBy`): the action it ran before (a locator action, a navigation,
`page close`, `context close` or `teardown`) and the first spec or helper line
under `e2e/` or `scripts/e2e-contracts/` that took it, so a report raised in a
`beforeAll` names that hook's line rather than only the test it fails. A
test's own page is audited as Playwright closes its context, so its report says
`context close` with no line; `teardown` names a page still open in a context
kept between tests. This is automated page coverage, not proof of complete WCAG conformance.

The sole list of rule exceptions is
[`accessibility-allowlist.ts`](../e2e/helpers/accessibility-allowlist.ts), initially
empty. Frames from Stripe's own origins are not audited at all
([invariant 14](#14-a-payment-providers-frame-is-not-the-clubs-to-fix-sekreton-alp-1045)).
Review an actual report before adding an exact pathname/rule pair with a
reason and follow-up issue URL (or explicit `TODO(issue)` placeholder). Never
turn off a rule globally. Fix small, clear violations in the same change.

The `mobile` project uses Pixel 7 and selects only `member-notices.spec.ts`,
`booking.spec.ts` and `stripe-payment.spec.ts`. It runs after desktop Chromium
and before `pre-setup`, once in shard 1 (or on an unsharded local run). The booking
journey resets its pending window; Stripe uses separate mobile stay windows for
each attempt. Stripe retains its test-mode credential prerequisite and loud skip
when keys are absent. Neither project uses live provider credentials.

For a small, database-free test of the fixture, run
`pnpm run test:e2e:a11y-fixture` from the repository root. The axe specs serve
synthetic pages through Playwright routing and check both clean pages and
expected axe failures with attached reports.
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` may select a preinstalled browser for
this contract test.

The required `Playwright E2E` check runs this suite on every push to `main` or
an `epic/**` branch and on every pull request that `scripts/ci/e2e-scope.mjs`
marks as needing the browser suite, as its own step before shard 1, in about
40 seconds; a failure there fails the check. A local run is still worth doing
before pushing any change to `e2e/helpers/accessibility.ts`, its allowlist or
the Playwright config, for faster feedback: broken instrumentation would leave
the journeys green.

`toast-audit.pw.ts` in the same suite mounts the app's real toaster on a local
Vite page and raises or dismisses a toast at the moment the audit has finished
waiting for movement. Run the suite before changing how the fixture handles
toasts, `src/components/ui/sonner.tsx` or the `sonner` version. CI runs it
with the rest of the suite, and
`src/components/ui/__tests__/e2e-toast-selector.test.tsx` guards the two facts
about the library the fixture relies on in the unit suite.

The dialog-viewport spec (#4967) is different. It starts a local Vite server on
127.0.0.1 and mounts the real shared dialog, confirmation, `Select` and command
palette with the app's `globals.css`, then checks at 320 × 256 that their
buttons, close button, search box and last items stay reachable. Run it
locally before changing `src/components/ui/dialog.tsx`, `command.tsx`,
`select.tsx`, `src/components/confirm-dialog.tsx` or `src/app/globals.css`.
It is part of the same contract suite, so `Playwright E2E` runs it too;
`dialog-viewport-cap.test.tsx` guards the same cap in the unit suite.

Run real journeys against a prepared local stack via
`E2E_PRESERVE_AUTH_STATE=1 pnpm run test:e2e:run --project=mobile --no-deps` (setup storage states must
already exist). CI discovers mobile through the existing Playwright config.

## Running locally

```bash
cp .env.staging.example .env.staging   # once; adjust ports if taken
pnpm run test:e2e                       # prepare stack + run suite
```

`pnpm run test:e2e` (via `scripts/e2e-stack.sh`) does the following:

1. Starts the staging compose Postgres (host port `STAGING_POSTGRES_PORT`,
   default 5433 — **never** the production 5432).
2. Drops and recreates the `public` schema, then runs `prisma migrate deploy`,
   the explicitly opted-in demo seed, and the create-if-missing base seed, so
   every run starts from a known state without placing non-demo members in the
   database before the destructive demo seed guard runs. It then enables the
   modules the E2E journeys need (`e2e/setup/enable-e2e-modules.ts`) — a fresh
   database defaults these off:
   `twoFactor` (two-factor enforcement), `waitlist` (`/admin/waitlist`,
   force-confirm, waitlist-confirm), `kiosk` + `chores` (`/lodge/*` and the
   roster, for the LODGE role boundary), `financeDashboard` (`/finance`, for
   the finance role boundaries), and `bedAllocation` (`/admin/bed-allocation`,
   `/admin/rooms-beds`, for the bed-allocation board). `internetBankingPayments`
   and `xeroIntegration` stay off; the internet-banking spec toggles them on for
   its own run (via
   `PUT /api/admin/modules`) and restores them, so the rest of the suite keeps
   the default card-payment flow.
3. Builds (unless `E2E_SKIP_APP_BUILD=1`) and starts the staging app on
   `STAGING_HTTP_PORT` (default 3001), waiting for `/api/health/ready`. The
   port listens on `127.0.0.1` only unless `STAGING_HTTP_BIND` says otherwise;
   Playwright runs on the same machine, so the suite never needs it. The app
   depends on the **mailpit** SMTP capture container, so it starts alongside the
   app (see "Email capture" below).
4. Runs `playwright test` with `E2E_BASE_URL` pointed at the staging app and
   `E2E_MAILPIT_URL` pointed at the mailpit HTTP API.

Other entry points:

```bash
pnpm run test:e2e:prepare   # stack + fresh database only
pnpm run test:e2e:run       # suite only (stack already prepared)
pnpm run test:e2e:run --ui               # Playwright UI mode
pnpm run test:e2e:run e2e/booking.spec.ts # one spec
pnpm run test:e2e:down      # stop the stack and delete its volumes
```

A rebuild reuses the previous build's `.next/cache` (a BuildKit cache mount),
so the second `pnpm run test:e2e` builds faster than the first.

Failures keep a trace and a screenshot. A video is kept for a failure locally;
in CI only the retry is recorded (`on-first-retry`), because recording every
test to keep a few cost encoding time on every passing one.

First-time setup: `pnpm exec playwright install chromium` — the same command CI runs (see "How CI installs the browser" below).
The HTML report lands in `playwright-report/`; traces and screenshots for
failures land in `test-results/`.

The suite is serial (one worker) on purpose: specs assert on lodge capacity
and share seeded personas, so they must not interleave.

## Multi-lodge project (issue #1568)

A small `multi-lodge` Playwright project — a **blocking** CI check since #1655
(launched advisory in #1623) — covers the
cross-lodge behaviours the default single-lodge suite cannot exercise: the
`/book` lodge-selection step and per-lodge availability isolation, a
capacity-holding booking at lodge B not consuming lodge A's capacity, a kiosk
bound to lodge B never seeing lodge A's roster, the cross-lodge waitlist
offer → confirm happy path, and a booking-policy exception raised at lodge B
being decided and EXECUTED there rather than at the club's default lodge.

It is opt-in and gated on `E2E_MULTI_LODGE=1`, so the default suite is entirely
unaffected:

- **Seed:** with `E2E_MULTI_LODGE=1`, the prepare step runs
  `e2e/setup/seed-second-lodge.ts` after the base seed to provision a second
  active lodge ("Second Lodge (E2E)") with its own rooms/beds and Winter/Summer
  seasons (mirroring lodge A's rates), bind the demo LODGE kiosk persona to it,
  and seed the roster/capacity/cross-lodge-offer fixtures. Multi-lodge is a
  core capability, not a module flag, so seeding the second lodge is the only
  precondition — no module needs enabling.
- **Project:** the `multi-lodge` Playwright project is only added to
  `playwright.config.ts` when `E2E_MULTI_LODGE=1`, and the default `chromium`
  project always ignores `e2e/multi-lodge/`, so the default suite's project and
  spec list are byte-identical (verify with `pnpm exec playwright test --list`).

Run it locally (uses the same staging stack; keep off ports 5432/3001 in use):

```bash
E2E_MULTI_LODGE=1 pnpm run test:e2e:prepare              # stack + second lodge
E2E_MULTI_LODGE=1 pnpm run test:e2e:run --project=multi-lodge
```

This project is a **coverage aid, not a substitute** for the manual two-lodge
staging matrix in `docs/multi-lodge/test-plan.md`, which remains the hard gate
before enabling multi-lodge in production.

## Environment

Configuration comes from `.env.staging` (override the path with
`E2E_ENV_FILE`). Keep placeholder provider keys — the suite never needs live
providers, and `scripts/e2e-stack.sh` refuses to run if it sees `sk_live`/
`pk_live` Stripe keys.

- `E2E_BASE_URL` — target app (default `http://localhost:$STAGING_HTTP_PORT`).
- `E2E_MAILPIT_URL` — mailpit HTTP API for reading captured mail (default
  `http://localhost:$MAILPIT_HTTP_PORT`, i.e. `http://localhost:8025`).
- `E2E_DEMO_PASSWORD` — only if the demo seed ran with a custom
  `DEMO_SEED_PASSWORD`.
- Personas: the suite signs in as `alice@demo.alpineclub.test` (PAID
  subscription; books and pays), `bob@demo.alpineclub.test` (drives TOTP
  two-factor enrollment), `evan@demo.alpineclub.test` (drives email-code
  two-factor enrollment) and `pip-passkey@demo.alpineclub.test` (enrols a
  passkey). TOTP secrets and recovery codes captured during
  enrollment are stored under `e2e/.auth/` (gitignored) and cleared at the
  start of each run; the email-code persona needs no stored secret because its
  code is read live from mailpit each time.
- Stay dates are computed relative to today (Monday–Wednesday windows at least
  three weeks out). Since #2117 the E2E DB's booking **seasons are also
  relative**: `e2e/setup/relativize-seasons.ts` (run by `scripts/e2e-stack.sh`
  after the base seed) re-dates them to the broad Winter/Summer bands defined in
  `SEEDED_SEASONS` (`prisma/e2e-fixtures.ts`), which always bracket the seeded
  fixtures and the stay-window horizon. Likewise **every seeded booking date is
  relative** (`DEMO_BOOKING_WINDOWS` / the window fixtures in
  `prisma/e2e-fixtures.ts`), so nothing rots red as wall-clock advances and the
  seasons never need manual extension. Seeded windows slide a weekday per run
  date while a stay window's Monday holds for a week, so `stayWindow` skips
  every Monday whose nights a seeded booking holds (`SEEDED_BOOKING_WINDOWS`,
  #4002); a new seeded booking window must be added to that list. Seed Booking
  data in both seed scripts ends with `seededBookingDates(checkIn, checkOut)`,
  which rejects a pair missing from the canonical list, including demo second-lodge
  windows. The fixture-night census checks that final spread so inline dates,
  renamed windows and later overrides cannot bypass it (#4004). The linked-move
  hosting case uses `linkedMoveStayWindows` to reserve both Thursday/Friday
  pairs against seeded nights and season gaps for every retry. The
  production first-run seed (`prisma/seed.ts`) keeps its fixed real-world season
  dates — only the demo/E2E database is relativized.

## Seeded fixtures and personas

The demo seed (`prisma/demo-seed.ts`) writes deterministic E2E fixtures behind
its explicit local demo-only guard (`ALLOW_DEMO_SEED=1`, non-production,
local `DATABASE_URL`, and no non-demo member emails), shared with the specs through
`e2e/helpers/fixtures.ts` so seed data and assertions never drift:

- **Scoped-role personas** — one member per bundled access role
  (`readonly-admin@`, `booking-officer@`, `membership-officer@`,
  `content-manager@`, `finance-viewer@`, `treasurer@`, `lodge-user@`
  `demo.alpineclub.test`), each seeded with a single `MemberAccessRole` row via
  `ensureMemberAccessRoles`. `admin-roles.spec.ts` derives its expectations
  straight from `src/lib/admin-permissions.ts`, not hand-written rules.
- **`e2e-admin@demo.alpineclub.test`** — a full ADMIN with the demo password.
  The base seed admin forces a password change and uses an unknown password, so
  it cannot drive logins; this persona approves applications and toggles modules.
- **Waitlist fixtures** — a September window filled to capacity (lodge capacity
  is 20, from `config/club.example.json`) so a fresh booking there is refused,
  plus a ready-to-accept `WAITLIST_OFFERED` booking. Both are owned by
  **`wanda-waitlist@demo.alpineclub.test`**, a member seeded PAID with a
  **complete, self-confirmed profile** so she can create a booking through the
  API without the member-details gate. (alice is intentionally left with an
  unconfirmed profile so `booking.spec.ts` keeps exercising that gate, #1124.)
- **Exception-request members** (`EXCEPTION_REQUESTERS`, ALP-1097, and
  `EXCEPTION_APPROVAL_REQUESTERS`, ALP-1106): two lists of three members seeded
  like `wanda-waitlist@`, one member per Playwright attempt of
  `member-policy-exception-requests.spec.ts` and of
  `policy-exception-approval.spec.ts`. No other spec signs in as them.
- **`lyle-lockedout@demo.alpineclub.test`** (#2779) — a member with the same
  complete, self-confirmed profile as `wanda-waitlist@` but an **UNPAID**
  current-season subscription, and a `xeroContactId` so the create route reaches
  the subscription gate rather than refusing them earlier with
  `XERO_CONTACT_REQUIRED`. Nobody else logs in as them or asserts on their
  bookings, so `locked-out-pickup-and-pay.spec.ts` can switch the club's lockout
  mode and the Xero module on for its own run.
- **Internet-banking fixture** — a card (Stripe) `PAYMENT_PENDING` booking owned
  by the complete-profile `wanda-waitlist@` member, far enough out to clear the
  internet-banking lead-time cutoff.
- **Membership application** — a `PENDING_NOMINATORS` application whose two
  nomination tokens have **known raw values**. `src/lib/action-tokens` hashes
  tokens with a plain SHA-256 (no secret), so the seed stores
  `sha256(<known token>)` and the spec drives `/nominations/<token>` directly —
  the email that would normally carry the link is unconfigured on staging. Both
  seeded nominators (`wanda-waitlist@`, `nadia@`) have complete, confirmed
  profiles so the onboarding modal never blocks their nomination pages.

The shared `loginPersona` and `signIn` helpers wait for a visible two-factor
challenge or the rendered authenticated layout before continuing. A destination
URL alone can appear before a delayed `/login/verify` redirect (#4020). The
completion signal is the navigation brand mark for member/admin/finance pages,
or the kiosk root for lodge accounts; both render after their layout's sign-in
gate. After completing a challenge, the helper navigates to the returned
destination through the server gate before checking that rendered signal;
client navigation after the cookie change can leave an empty streamed shell.
`loginPersona` preserves scoped-role landing pages, while `signIn` also
checks Alice's `/admin/dashboard` destination. Forced password changes, a return
to login, and pages without either authenticated signal fail the helper.

Because these fixtures (and the two-factor enrollment) mutate seeded state, the
suite is designed to run against a **fresh** prepare each time; re-running
`test:e2e:run` without a preceding `test:e2e:prepare` is not supported.

## Browser system dependencies

Playwright's Chromium needs the usual Linux browser libraries. On a host that
is missing one (commonly `libasound.so.2`, which surfaces as
`error while loading shared libraries: libasound.so.2`), install them with
`pnpm exec playwright install-deps chromium` (needs root), or, without root, extract
the package and point the loader at it:

```bash
apt-get download libasound2t64 && dpkg -x libasound2t64*.deb extracted
LD_LIBRARY_PATH="$PWD/extracted/usr/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH" \
  pnpm run test:e2e:run
```

### How CI installs the browser

Both E2E jobs get their browser from the composite action
`.github/actions/playwright-browsers`, and the order it works in is the point:

1. **Restore `~/.cache/ms-playwright`**, keyed on the resolved `@playwright/test`
   version and the runner's Ubuntu release, so a version bump or a runner-image
   move misses the cache and nothing else does. Playwright downloads a build per
   Ubuntu release, so a cache from another release would hand over the wrong one.
2. **`pnpm exec playwright install chromium`** — run even on a cache hit, where it is a
   ~2s no-op that verifies the restored tree and re-downloads anything partial.
3. **Launch the browser and render a page** (`launch-check.mjs`). A browser that
   launches and lays out a page has every system library it needs.
4. **Only if that check fails**, run `pnpm exec playwright install-deps chromium` and
   re-check.

CI used to run `npx playwright install --with-deps chromium` on every run
instead. It was measured at 9m15s on one run (job 32304150140, 19 Aug 2026)
against a ~25s norm, and the split is why the order above changed: the browser
downloads took **ten seconds**, and the rest was `apt-get update` plus seven and
a half minutes of unpacking X fonts and libraries that the runner image
already ships. That apt step is also the one that fails outright
when the runners' preinstalled third-party apt sources serve invalid clearsigned
metadata (#1634), so the retry loop that was there to survive it was retrying a
nine-minute step. Now apt is the recovery path, not the default one, and a
future runner image that genuinely drops a library still repairs itself
unattended — it just costs those nine minutes when it happens rather than always.

No spec takes a pixel snapshot, so the fonts the old command installed cannot
move an assertion.

## Enabling the Stripe payment specs

The Payment Element requires a genuine Stripe **test-mode** account; the
payment specs skip (loudly) when the keys look like placeholders and refuse to
run at all against `sk_live`/`pk_live` keys (both `scripts/e2e-stack.sh` and
`e2e/helpers/stripe.ts` guard this).

Two env vars carry the keys, and they flow into the stack differently:

| Var | Kind | How it flows |
| --- | --- | --- |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (`pk_test_…`) | Build arg | `docker-compose.yml` passes it as a Docker build `arg`; Next.js **inlines** it at build time, so the app image must be **rebuilt** when it changes. |
| `STRIPE_SECRET_KEY` (`sk_test_…`) | Runtime env | Passed to the `app` container at runtime; picked up on restart, no rebuild needed. |

- **Locally**: put both real test-mode keys in `.env.staging`, then run
  `pnpm run test:e2e` (not `test:e2e:prepare` with `E2E_SKIP_APP_BUILD=1`) so the
  app image is rebuilt with the new publishable key. `e2e-stack.sh` parses
  `.env.staging` and exports both vars, so the Playwright process also sees them
  and stops skipping.
- **CI**: provide `STRIPE_TEST_SECRET_KEY` and `STRIPE_TEST_PUBLISHABLE_KEY`
  repository secrets; `.github/workflows/e2e.yml` maps them onto the two vars
  above. The workflow refuses live keys. **Never commit real keys anywhere.**

## Email capture (mailpit)

The staging stack runs a **mailpit** SMTP capture container
(`docker-compose.staging.yml`, image `ghcr.io/axllent/mailpit`) so the email-code
two-factor spec can enroll and re-login for real: the app relays every outbound
message to mailpit and the spec reads the emitted code back over mailpit's HTTP
API. No live mail provider is ever contacted — mailpit accepts any SMTP
credentials and forwards nothing.

The wiring is entirely non-production and lives only in the staging override and
the E2E env files:

- The staging app sends into a **declared local capture mailbox** rather than to
  SES: the three provider flags resolve to `USE_AWS_SES=false`,
  `USE_SMTP_RELAY=false`, `USE_LOCAL_CAPTURE=true`, and the relay itself is
  `EMAIL_SERVER_HOST=mailpit` / `EMAIL_SERVER_PORT=1025` with dummy
  `EMAIL_SERVER_USER` / `EMAIL_SERVER_PASSWORD` (see `.env.staging.example` and
  the CI env writer in `.github/workflows/e2e.yml`). All four `EMAIL_SERVER_*`
  vars must be present and exactly one provider flag may be true, or
  `resolveEmailDeliveryConfig` returns `invalid`.

  **The three flags are hard-coded in `docker-compose.staging.yml`**, not read
  from the env file, for the same reason `APP_ENVIRONMENT_ROLE` is: a stray value
  in whatever env file this stack is handed must not be able to point an
  accessibility or browser run at a real provider. The lines in
  `.env.staging.example` are documentation of what the stack resolves to, and are
  overridden. `EMAIL_SERVER_*` and `EMAIL_FROM` still come from the env file,
  through the base file's shared `x-app-environment` anchor.

  **A variable must be NAMED in a compose file to reach the container at all.**
  `--env-file` feeds Compose *interpolation* only; it injects nothing. #3035's
  first cut set `USE_LOCAL_CAPTURE=true` in `.env.staging.example` and in both CI
  heredocs while no compose file named it, so the container saw two false flags
  and no capture declaration — mode `invalid`, transport `unresolved`, every send
  suppressed as a *normal* outcome at info level with no error anywhere, and five
  mail-reading specs failing on an empty mailbox.
  `env-delivery-census.test.ts` now asserts the RENDERED environment of every app
  service in every stack, which is the only check that can see this.

  **`USE_LOCAL_CAPTURE`, not `USE_SMTP_RELAY`, and the difference is
  load-bearing** (ENV-SAFETY 2, #3035; `INV-CONFIG-004`). The staging stack
  declares `APP_ENVIRONMENT_ROLE=non-production`, and a non-production
  installation SUPPRESSES every send rather than contacting a provider — that is
  the whole point of epic #2986. An ordinary SMTP relay counts as a live provider
  however it is configured, so a stack relaying to mailpit as
  `USE_SMTP_RELAY=true` would capture nothing at all and every mail-reading spec
  would fail with an empty mailbox and no explanation.
  `USE_LOCAL_CAPTURE=true` declares that this transport is a sink which forwards
  nothing, and such a copy is then allowed to transmit into it. Nothing is
  inferred from the host name. `email-delivery-boundary-census.test.ts` fails any
  tracked stack that points at mailpit without declaring it.
- mailpit's HTTP API is published to the host on `MAILPIT_HTTP_PORT`
  (default 8025). `scripts/e2e-stack.sh` exports `E2E_MAILPIT_URL` so the
  Playwright process can reach it; `e2e/helpers/mailpit.ts` reads and clears
  captured mail there. Change `MAILPIT_HTTP_PORT` if 8025 is taken.
- The `app` service `depends_on` mailpit, so `up --wait app` brings mailpit up
  with the app and `test:e2e:down` tears it (and its data) back down.

The `two-factor` module is already enabled for the run by
`e2e/setup/enable-e2e-modules.ts`; the email-code path needs no extra module.

## CI

`.github/workflows/e2e.yml` runs the suite on PRs and pushes to `main`. It is a
**blocking gate** — a red E2E job fails the workflow (promoted from advisory in
#1315 after a stable green window on `main`). Check the failing shard's log and
its `playwright-report-<run>-shard-<n>` artifact when it goes red.

Staging pulls PostgreSQL from `mirror.gcr.io/library/postgres` and
Mailpit from the publisher's `ghcr.io/axllent/mailpit`. Forks use the same
public images without secrets. CI also pulls PostgreSQL before job steps:
two services in `migration-drift`, one each in `advisory-lock-races`,
`data-migration-verification` and every shard of `realdb-all`.

The app image build pulls nothing from Docker Hub either (Sekreton ALP-940,
ALP-1005).
`scripts/ci/ci-images.mjs` writes `$RUNNER_TEMP/Dockerfile.ci`, the production
`Dockerfile` with only its two Node `FROM` lines moved to
`mirror.gcr.io/library/node` at the same digest, and gives Buildx a
pinned BuildKit image on `mirror.gcr.io`. The `E2E app image` job, the rollover
proof and the image security gate build from that file; the publish job and
production still build from `Dockerfile`. The step's log names each reference
in full (the `CI app image base` and `CI BuildKit image` lines). The script refuses a
Dockerfile shape it does not recognise, so a new stage or a `COPY --from=<image>`
needs the script and its test extended first.

The registry change is for availability only; the digest pins the content.
Before a bump, use `docker buildx imagetools inspect <repository>:<new-tag>`
at each source. Compare the top-level index digest (not the `linux/amd64`
child digest) with the reviewed upstream pin, then inspect `<repository>@<digest>`
to confirm it is available. If they differ or the lookup fails, stop. Do not
fall back to a tag or another registry. Keep the staging and CI PostgreSQL
pins in step with `docker-compose.yml`; production still uses its original source.

### How a run is laid out (#4397)

A run used to take ~29 minutes: each of the two E2E jobs built the app image
(~10 min), ran the demo seed (~5 min) and then the suite on one worker
(~12 min). Now:

| Job | What it does |
| --- | --- |
| `E2E app image` | builds the image once and uploads it (`docker save`, zstd) as a run artifact. Its `next build` skips Next's own type check (the `SKIP_BUILD_TYPECHECK` build argument, #5675), because the required `Typecheck` and `Production build` jobs check the same types ([below](#the-test-image-skips-nexts-type-check-5675)). Nothing is carried between runs but the Docker layer cache, which is exported after the upload and only on a push (to `main` or an `epic/**` branch; #5675): the matrix shards wait for this whole job to end, so on a pull request no step follows the upload |
| `E2E seeded database` | in parallel: migrates, runs the single-lodge seeds and dumps the result with its club day (`scripts/e2e-stack.sh snapshot`). It holds **no secrets**: the dump is downloadable from a public repository, so Stripe test credentials are seeded on each runner after the restore |
| `Playwright E2E` | **required check.** First runs the accessibility fixture contract (`pnpm run test:e2e:a11y-fixture`, about 40 seconds, while it would otherwise wait for the artifacts; [why](#accessibility-and-mobile-checks-4466)), then runs shard 1 itself (`E2E_SHARD=1/4`, with `mobile` and `pre-setup`), then requires `E2E shard (2/4)`, `(3/4)` and `(4/4)` to pass (`scripts/ci/require-test-shards.mjs --from 2`, the gate `verify` uses for the unit shards; its wait: [CONTRIBUTING.md](../CONTRIBUTING.md#branch-protection)) |
| `E2E shard (2/4)` to `(4/4)` | the other three quarters of the `chromium` spec files, each on its own stack (four shards since #5671) |
| `E2E multi-lodge` | **required check.** Runs the `multi-lodge` project itself, on the restored database plus the second-lodge seed |

Every browser job runs one composite action, `.github/actions/e2e-run`: load the image, restore the dump (`E2E_DB_SNAPSHOT`, which also sets the snapshot's club day), prepare, run, summarise flaky tests ([Flaky tests in CI](#flaky-tests-in-ci)), report, tear down. The two required jobs may not use `needs:`: GitHub counts a skipped required check as passing. So they start at once and wait in a step for this run's two artifacts (`scripts/ci/wait-for-run-artifacts.mjs`), failing at once if the image or database job fails. They do not idle: an earlier layout had them only poll, which held two runners for the whole run and, under the account's concurrent-job cap, left shards queued for 25 minutes.

**Read the two required jobs' times with that wait in mind** (#5671). They
start with the image build and wait for it inside their run step, so their job
time includes the build: about 10 minutes of a 21-minute `Playwright E2E` and
of a 17-minute `E2E multi-lodge` in the runs of 2 Dec 2026. The shard matrix
starts only once the image exists. Compare each job's end with `E2E app
image`'s end: in the newest of those runs shard 1's own slice ended before
shards 2 and 3, and across ten runs `E2E multi-lodge` ended 2 to 8 minutes
after the image, well before the slowest shard. The slowest single-lodge
shard sets when the run ends.

Each shard has its own stack and database, so `workers: 1` still means nothing
interleaves on a database. Every shard runs `setup`. `pre-setup` runs only in
shard 1, after that shard's `chromium` slice. Playwright's own `--shard` is not
used: it keeps the `setup` → `chromium` → `pre-setup` dependency chain whole,
which put all 203 tests in shard 1. `scripts/ci/e2e-spec-shard.mjs` deals the
spec files itself instead, applied as the project's `testMatch`: longest first,
each to the shard with the least time so far, using the measured seconds in
`scripts/ci/e2e-spec-durations.mjs` (shard 1 starts charged for `pre-setup`;
the recorder skips `mobile` lines, so their time lands in the `pre-setup`
figure and, once the file is next refreshed, shard 1 is charged for its phone
pass too). A
spec with no measurement is dealt as the median, so a new spec needs no entry.
`scripts/ci/e2e-spec-census.test.ts` loads this config with each browser
job's env and arguments from `e2e.yml` and proves every spec under `e2e/` runs
exactly once per run (the `mobile` pass once more, in one job).
When the shards drift apart, refresh the measurements from a green run:

```bash
gh run view <run-id> --repo thatskiff33/AlpineClubBookingsNZ --log > e2e.log
node scripts/ci/record-e2e-spec-durations.mjs e2e.log "E2E run <run-id> on main, <date>"
```
**A spec must not depend on state another spec file leaves behind**: a shard
never sees the other shards' files.

**Pull requests that cannot move the suite skip it.** Every E2E job's first step
is `scripts/ci/e2e-scope.mjs`. When every changed file is docs, a unit test or
an agent note (an allowlist; anything else runs the suite), the heavy steps
skip, the jobs pass, and so do the required checks. Pushes always run the suite.
The skip is a step condition, never a job-level `if:`, so each required check
still reports a real result (`CONTRIBUTING.md` → "Branch protection").

Locally nothing changes: `pnpm run test:e2e` prepares, seeds and runs the whole
suite on one stack. To reproduce one CI shard, set `E2E_SHARD=2/4` on the run.

**Re-run all jobs, not just the failed ones.** A partial re-run reuses the
first attempt's seeded database and its club day, and its artifacts expire
after a day; a fresh run reseeds for today.

Note on scope: `main` is branch-protected and `Playwright E2E` is one of the
required status checks, so a red E2E run hard-blocks a (non-admin) merge.
Because `enforce_admins` is off and no review approval is required, an admin
merge can still occasionally land `main` red, so compare against `main`'s own
latest CI before assuming an unrelated failure is yours.

The Stripe payment specs remain an environment dependency: they run only when
the `STRIPE_TEST_SECRET_KEY` / `STRIPE_TEST_PUBLISHABLE_KEY` repository secrets
hold genuine Stripe **test-mode** keys, and otherwise `test.skip` cleanly (they
are also retry-scoped to absorb the datacenter-IP Link/hCaptcha flake). So a
green E2E run does not imply Stripe E2E coverage ran unless those secrets are set.
One exception, added in #2820: the pay-step test in
`e2e/locked-out-pickup-and-pay.spec.ts` does **not** skip — it runs in both
modes and asserts the provider-shaped response (200 with a `clientSecret` when
genuine test-mode keys are configured, and the post-admission provider failure
when they are not), because the admission it proves is what #2779 turns on and
needs no provider.

The same workflow also runs a separate **`E2E multi-lodge`** job (the
`multi-lodge` project, above), and it too is a required status check: launched
advisory in #1623 and promoted to blocking in #1655 (the #1315 precedent) after
its observation window — the one observed flake class was root-caused and fixed
test-side in #1650, and the job's first functional run caught a real product
bug (#1628). A red run blocks a (non-admin) merge exactly like `Playwright
E2E`; check its log and its `playwright-report-<run>-multi-lodge` artifact when
it goes red. It stays a separate job so the second-lodge seed never reaches
the single-lodge stack the main suite asserts on.

### The test image skips Next's type check (#5675)

The `E2E app image` job's `next build` does not run Next's own type check. Both of its builds (the one that loads the image, and the push-only rebuild that exports the layer cache) pass `SKIP_BUILD_TYPECHECK=1`. The `Dockerfile` declares that build argument empty and directly before the build step, so every layer before it has the same cache key whether the argument is set or not. `next.config.ts` sets `typescript.ignoreBuildErrors` only for the exact value `1`, which makes Next log "Skipping validation of types" (`build/type-check.js` in the installed `next`).

This change adds one difference between the test image's build and the shipped image's. Others already existed: the test image's builds pass no `GIT_COMMIT_SHA` or `KNOWLEDGE_BUNDLE_OBSERVED_AT`, which the publish build does, so the test image carries the placeholder knowledge bundle. The published image, the image security gate, `e2e-rollover-proof.yml`, `Production build` and any other Docker build, which passes no `--build-arg SKIP_BUILD_TYPECHECK`, leave it unset and still type check. A type error no longer fails the `E2E app image` job. It still fails `Typecheck` (`next typegen`, then `tsc` on the app, test and e2e projects) and `Production build` (a full `next build`), both of which `verify` requires, so it still blocks the merge. The skip changes no compiled code: the check produces none, and Next still validates `tsconfig.json` and writes `next-env.d.ts`. The resolved config Next writes into the build output does record `ignoreBuildErrors: true`, which nothing reads after the build.

"The same types" has two conditions, and both are pinned:

- The Docker build context leaves some paths out (`.dockerignore`: `e2e`, `playwright.config.ts`, `scripts/e2e-contracts`). A file in the app project that needed one of them would type check in the full checkout of `Typecheck` and `Production build` and fail only in an image build, which is where #4466 broke. `src/lib/__tests__/typecheck-project-coverage.test.ts` reads `.dockerignore` and fails if any tracked file in the app project's program, imported or not, lies under an excluded path.
- `Production build` shows from its own build log that the check was not skipped and that it finished. Its `Build` step pipes `pnpm run build` through `tee` and runs `scripts/ci/check-build-type-checked.sh`, which fails if the log says "Skipping validation of types" or never says "Finished TypeScript in". Tests cannot see a condition on production mode, because Vitest runs with `NODE_ENV=test` and `next build` does not, so the log is the check. The log does not show that the check read the app: Next prints "Finished TypeScript in" even when it is given no files. `next.config.ts` is therefore pinned to name `ignoreBuildErrors` once and `tsconfigPath` not at all, outside comments.

Limits. Next loads `.env.production.local`, `.env.local`, `.env.production` and `.env` before it evaluates `next.config.ts`, and a variable already in the shell wins over them. A `SKIP_BUILD_TYPECHECK=1` in one of those files, or exported in a shell, would skip the check in a `pnpm run build` run on that machine. A Docker build never reads those files (`.dockerignore` excludes `.env` and `.env.*`), and the `Dockerfile` argument comes only from `--build-arg`. Nothing in the repository sets it outside `e2e.yml` (pinned in `scripts/ci/e2e-image-skips-typecheck.test.ts`), and it is in no settings list. A club that builds on its own server keeps its type check unless it sets the variable itself.

What was measured on 4 Dec 2026 (runs 47169678957 and 47174826889, on a throwaway branch since deleted), to decide whether any cache is worth carrying. Fourteen builds: twelve on three runners, then two on a fourth.

- Three runners, four builds each of the `Dockerfile`'s build stage: cold, whole cache, whole cache after a two-file edit, and the type checker's build file only. No cache made a build faster. Compile was 104 to 138 s and type check 88 to 119 s (measured, 4 Dec 2026).
- One runner, two builds: cold 94 s compile and 79 s type check; same commit with the whole cache 92 s and 84 s (measured, 4 Dec 2026). After the first build the cache held 1.7 GB of Turbopack data and a 1.7 MB type checker build file. The build file was byte-identical after both builds (7,804 files, none changed), so the second type check had nothing new to check and took as long.
- Each build spent about 22 s writing to the filesystem cache (measured, 4 Dec 2026).
- Runners differed by about 30 per cent for the same commit (compile 92 to 138 s, measured, 4 Dec 2026), more than any cache effect looked for.
- Across all fourteen builds, with or without a cache, the type check took 79 to 119 s (measured, 4 Dec 2026). The four cold builds took 90, 117, 111 and 79 s. The measurement's own summary of the `next build` step is rounded, not measured: about 220 s of the image job, roughly 95 to 140 s of compile and 80 to 120 s of type check.

In real CI runs the type check took 17 to 67 s in the seven runs that had a type checker build file, and 88 and 126 s in the two that did not (the measurement gives no dates for these). So neither cache made any build faster in the test, but the test did not reproduce that gap: it rebuilt the whole build stage on a fresh builder each time, which CI does not always do, and which difference matters is not found. In the like-for-like test the cache did not repay its restore: restore and seed took 81 to 90 s a run on 2 Dec 2026 (the whole 3.5 GB cache). The exception is the run of #5687 on 3 Dec 2026, where restore and seed took 36 s and the compile 53 s, the one run in the earlier measurements that suggested the cache pays. The 3.5 GB carry is gone, and the carry of the type checker's build file (`.tsbuildinfo`, with `scripts/ci/next-build-cache.sh`) went in this change too: with no type check in the image build, it has nothing to speed up. The decision to skip the check does not rest on the cache figures. It rests on the same types being checked by two required jobs.

The expected saving on every browser-test run is the type check's own time, between 17 s (the shortest of the seven real runs that had a build file) and 119 s (the longest of the fourteen builds). That whole range is an estimate until runs after this change measure it. The job's log must show "Skipping validation of types" and "Finished TypeScript config validation in" (not "Finished TypeScript in"), and `Production build`'s log must still show "Finished TypeScript in", which its own step now enforces (that the check was not skipped and finished, not that it read the app). `scripts/ci/e2e-image-skips-typecheck.test.ts` pins both directions: the two builds set the argument with identical arguments, the `Dockerfile`'s default is empty and directly before the build, no other workflow, script or settings file sets it, and the required jobs still type check, with the guard's shell run against sample logs. `src/lib/__tests__/next-config-skip-typecheck.test.ts` pins `next.config.ts` for each value.

## Harness stability (keep-alive socket race)

Playwright's `apiRequestContext` reuses pooled keep-alive sockets. The Next.js
standalone server (`node server.js`) defaults to Node's 5-second
`keepAliveTimeout`, which is *shorter* than the gaps a spec's setup leaves
between API requests. The server would close an idle socket, the client would
reuse it for the next request, and the connection reset surfaced as an
intermittent `apiRequestContext.<verb>: socket hang up` (typically the
`PUT /api/admin/modules` in `e2e/helpers/modules.ts`) — a ~19% flake on `main`,
never a product bug. Two harness-side settings remove it:

- **Server side:** `docker-compose.staging.yml` sets `KEEP_ALIVE_TIMEOUT=65000`
  on the `app` service. The standalone `server.js` reads this env var (ms) and
  raises `http.Server#keepAliveTimeout` to 65s, so the server never closes a
  keep-alive socket before the client is done with it. Staging/E2E-scoped only;
  the production compose environment is unchanged.
- **Playwright side:** `playwright.config.ts` sets `retries: process.env.CI ? 2
  : 0` — a backstop for any residual transport-level reset in CI, with no
  retries locally so real failures surface immediately. Those retries are only
  worth having if every spec is retry-idempotent; see "Flake invariants" below.

A second, unrelated transport race lives in the **mock-Xero harness** (#2302).
Its endpoints are the app calling *itself* over the loopback origin
(`XERO_MOCK_INTERNAL_ORIGIN`, `http://127.0.0.1:3000` in CI) in place of
api.xero.com, and on a loaded runner that hop intermittently returns
`ECONNREFUSED`. Nothing downstream retried it: the organisation read threw, the
connected-org summary degraded to a null name and negative-cached it for 60
seconds, and the wizard's post-OAuth refresh is a one-shot mount effect — so one
refused socket pinned `/admin/xero/setup` on "Confirming the organisation name…"
and `xero-setup-wizard.spec.ts` could only time out. `fetchMockLoopback`
(`src/lib/xero-mock-endpoint.ts`) now retries **transport** failures on those
self-calls (three attempts, short backoff); any HTTP status the handler returns
is still surfaced unchanged, and the whole module stays production-inert.

That fixed the *harness*. The **product** side of the same dead end was fixed
separately in **#2394**: the wizard step now shows why the organisation read
failed and offers a manual **Try again**, so a real Xero blip costs an operator
one click instead of a stuck page. A spec that wants to assert the failure path
should therefore look for that explanation, not for an indefinite
"Confirming the organisation name…".

## Flaky tests in CI

Every browser job (all single-lodge shards, multi-lodge and the rollover proof)
adds **Flaky Playwright tests** to its GitHub job summary. The table lists each
test that passed only after a retry: spec, full title, project, failed attempts
and total attempts. Each also emits a warning annotation. A clean run says
**No flaky tests**.

The policy is **warn on any flaky test, with no failure threshold**. Retries and
the required `Playwright E2E` test verdict stay unchanged. Once Playwright has
run, missing, unreadable or malformed JSON fails the reporting step; absence of
evidence is not a clean run. A job that failed before Playwright started skips
the step. The CI-only JSON reporter writes `.artifacts/playwright-results.json`,
separate from the HTML report and test attachments. That path is one constant,
`PLAYWRIGHT_RESULTS_FILE` in `scripts/ci/playwright-results-file.mjs`: the
config writes to it and the summariser reads it by default, so neither workflow
step names the path. Playwright loads the config and its imports as CommonJS,
which cannot run `import.meta`, so the config never imports a CLI entry such as
the summariser; `playwright-config-loading.test.ts` checks this. Rollover `--list` probes use only the list reporter and are
not summarised.

When a test appears, inspect the HTML report and retained retry evidence, then
file it (`AGENTS.md` → "Change discipline") with its spec, project and run link. Check the Flake invariants
below and investigate a real intermittent product defect as well; a retry
passing is not a reason to ignore the failure. No cross-run history is kept.

## Flake invariants — read before writing a spec (issue #2302)

Five specs flaked on `main` over the last week of July 2026
(`waitlist`, `xero-setup-wizard`, `stripe-payment`, `bed-allocation`,
plus the `#21` cross-lodge case). **Every one of them shared one of the first
two mechanisms below**, and in four of the five a *single* transient failure was
turned into three by the retry policy. Neither mechanism is a "timing" problem,
so neither is fixed by a longer timeout, an extra retry, or a `waitForTimeout`.
The third invariant — no fixed dates — is the standing rule that stops a further
class from joining them; invariants 4–7 were learned from later flakes.

### 1. Retries re-run against the database the failed attempt left behind

`playwright.config.ts` sets `retries: 2` in CI, and a retry of a
`test.describe.configure({ mode: "serial" })` group re-runs **the whole group**.
The suite seeds ONCE per run (`scripts/e2e-stack.sh`) — there is no reseed
between attempts. So a spec that permanently mutates state on its way to an
assertion fails its retries *deterministically*, on a different assertion than
the one that really broke:

| Spec | Attempt 0 left behind | Retries then failed with |
| --- | --- | --- |
| `waitlist.spec.ts` | Wanda's booking on the seeded-full window | `BOOKING_MEMBER_NIGHT_CONFLICT` instead of `CAPACITY_EXCEEDED` |
| `xero-setup-wizard.spec.ts` | the wizard's persisted step cursor on step 3 | the step-1 heading never appears |
| `stripe-payment.spec.ts` | the persona booked onto its stay window | the wizard never reaches "Booking Summary" |
| `bed-allocation.spec.ts` | the seeded booking already approved | "Ken King" no longer in the pending-review list |

Four rules follow, and a new spec must satisfy all four:

- **Keep serial groups as narrow as the real dependency.** Only tests that
  genuinely hand state to the next one belong in a `mode: "serial"` describe;
  everything else stays an independent test so its failure retries *it* and
  never drags a mutating predecessor back through a dirty database.
  `waitlist.spec.ts` is the worked example — a two-test serial describe plus two
  standalone tests, where the file used to be serial end to end.
- **Make setup idempotent, in a hook that re-runs on every attempt.** A retry
  restarts the worker, so `beforeAll`/`beforeEach` run again — that is where the
  reset belongs. Use the shared primitives in
  [`e2e/helpers/reset.ts`](../e2e/helpers/reset.ts)
  (`cancelMemberBookingsOnDate`, `deactivateMinimumStayPolicies`,
  `cancelOpenExceptionRequests`, `resetXeroSetupWizard`); they drive the product's
  own admin API, so no spec needs direct database access and no test-only
  endpoint is added. A clean first attempt is a no-op. The one exception is
  state no admin route can rewind: `resetSeededMembershipApplication` and
  `resetSeededMappingApplication`
  ([`membership-application-reset.ts`](../e2e/helpers/membership-application-reset.ts))
  put the seeded membership applications back through `E2E_DATABASE_URL`, as
  the pre-setup project does (#5407). Nothing Playwright loads may import a
  `server-only` module, the seed writers included: Playwright's loader has no
  `react-server` condition, so one such import fails every spec that reaches
  it at load (`e2e-server-only-reach-census.test.ts`).

  `bed-allocation.spec.ts` now carries that repair in its serial setup (#2594,
  #2595):
  the first journey approves or allocates only when the retry database still
  needs that step, so it restores Ken's approved full-stay placement after a
  killed removal or move worker. The reviewed-move journey restores Ken to the
  original bed and re-approves exactly the allocations that were approved on
  entry; the staged-removal journey recreates and approves the exact removed
  guest-nights in `finally`. The settings teardown always restores the demo
  seed's enabled default rather than trusting a dirty retry snapshot.

  **A per-member SLOT is state too.** A member may hold only one open
  booking-policy exception request at a time, so a leftover one is refused as a
  duplicate (409 `OPEN_EXCEPTION_REQUEST`) on the next attempt.
  `cancelOpenExceptionRequests` closes both flavours and verifies the slot is free.
  Use it rather than a local loop: the member's own read answers the member DTO,
  whose `status` is the member's word (`pending`, `pending-capacity-conflict`, ...)
  and NOT the Prisma enum, so a copied `status === "REQUESTED"` check matches
  nothing and cleans up nothing while reporting success — the shared helper keys on
  the DTO's own `canWithdraw` instead. Two specs carried that copied check before
  #2562 unified the read.

  **A per-member daily BUDGET is state that no reset gives back.** A member may
  send five booking-policy exception requests in 24 hours, refused sends
  included, and one full run of `member-policy-exception-requests.spec.ts` sends
  all five. A retry signed in as the same member is therefore refused with a 429
  part way, once an earlier attempt has sent anything (ALP-1097).
  `policy-exception-approval.spec.ts` sends two, so only its third attempt ran
  out (ALP-1106): count the sends of all three attempts, not of one. Seed one
  member per attempt and pick it with `personaForAttempt(members,
  testInfo.retry)`, as both specs do from their own list; never raise or bypass
  the product's limit.

  **Configuration a spec stands up counts as state too.** A spec that creates a
  booking rule in order to break it must take that rule back down, or its own
  retry cannot create it again: a second ACTIVE minimum-stay policy sharing a
  (scope, name) pair is refused with 409 `POLICY_NAME_CONFLICT` (#2363), and the
  policy DELETE requires the row's `version` in the body — a bodyless call is a
  500 that silently leaves the rule active. `deactivateMinimumStayPolicies` does
  both correctly and verifies the names are free again; give each attempt its own
  policy NAME as well, so a reset that cannot clean still cannot wedge the retry.
- **Give each attempt its own booking dates.** `stayWindowForAttempt(index,
  testInfo.retry)` (`e2e/helpers/stay-dates.ts`) maps attempt 0/1/2 onto three
  disjoint bands of Mondays, so a retry can never collide with the booking its
  own previous attempt created. Attempt 0 is byte-identical to `stayWindow(index)`.
  Prefer this to `stayWindow(index)` in any test that creates a booking. Keep
  base indices unique per spec, as before.

  **It is unusable in two shapes, and then the reset is the tool instead:** a
  window held in a `const` at module scope has no `testInfo` to read `retry`
  from, and a test that must act on the window a PREVIOUS test booked has to keep
  that window rather than take its own. `booking.spec.ts` (test 2 re-books test
  1's window to prove the member-night lock) and `admin-override-dates.spec.ts`
  (later tests shift the booking test 1 made) are both, so each clears its
  leftover in an idempotent group `beforeAll` via `cancelMemberBookingsOnDate`
  instead — including, for the override spec, every date the booking is moved
  through.

  **Per-attempt windows fix a RETRY, never a re-RUN (#2625).** Attempt 0 draws the
  same window every time, and the past bands are derived from the RUN DATE — so a
  spec that creates a booking and leaves it behind still fails the second time it
  is run against one seeded database, and can wedge the NEXT DAY's run too,
  because the bands slide a day while the leftover stays on its absolute date.
  Both were observed on a real staging stack:
  `admin-retroactive-booking.spec.ts` was the last date-based spec with no reset,
  and a booking left by the previous day's run was found sitting on the current
  day's attempt-0 nights and had to be cancelled through the app before the suite
  would pass. A spec that creates a booking needs BOTH halves — its own window per
  attempt *and* an idempotent `beforeAll` sweep.

  Sweep every check-in that can hold one of this run's nights, not just the
  attempt's own: a two-night stay checking in on `c` occupies nights `c` and
  `c + 1`, so it collides with the window at offset `o` (nights `o`, `o + 1`)
  exactly when `c` is `o - 1`, `o` or `o + 1`. `pastStayLeftoverCheckIns()`
  (`e2e/helpers/stay-dates.ts`) derives that contiguous band straight from
  `PAST_RETRY_OFFSETS_DAYS`, so it cannot drift from the windows it protects, and
  it stops short of Alice's seeded DRAFT booking — a sweep wide enough to clear
  seeded fixtures would trade one dirty database for another.

  Those retry bands cost calendar navigation: a spec reaches its dates by
  clicking the wizard calendar's "Next ›" one month at a time, bounded by
  `MAX_MONTH_HOPS` in `e2e/helpers/booking.ts`. Base 0–15 × attempt 0–2 needs
  at most 16 hops (measured over a year of run dates) and the bound is 24, so nothing in range can run
  out — and if a future base or stride does, `selectCalendarDay` now fails on the
  month it could not reach rather than timing out on a day button.

  The walk itself is `walkCalendarToMonth` in
  [`e2e/helpers/calendar-navigation.ts`](../e2e/helpers/calendar-navigation.ts),
  shared by the forward walk and the retroactive spec's backwards ones. Use it
  rather than a local loop: a hop count is not a time bound, and only the shared
  walk bounds the per-hop click. See "5. A bounded loop with an unbounded click in
  it is not bounded" below for the 90-second timeout that cost.
- **Give each retryable booking-create spec attempt its own client-IP bucket.**
  `POST /api/bookings` is protected by the real 20-per-hour `bookingCreate`
  limiter before authentication. The serial suite therefore must not let an
  unrelated retry spend the shared runner-IP budget that a later spec needs.
  `E2E_BOOKING_CREATE_CENSUS`
  (`e2e/helpers/booking-create-client-ip.ts`) is the closed census. Ordinary
  journey/setup entries are classified `isolated-setup` and must use
  `bookingCreateIsolation(key, testInfo.retry)`: repeated booking-create calls
  in one logical test attempt share one `10.240.0.0/16` bucket, while different
  registered tests and retry numbers cannot collide. A spec whose purpose is
  exercising the limiter is classified `intentional-limiter` and must use the
  separate typed `bookingCreateLimiterProbe`; using either allocator with the
  other classification fails both at typecheck and in the structural contract.
  Use `postBookingCreate` for a direct `APIRequestContext` create, or use
  `withBookingCreateClientIp` around exactly the browser action that emits the
  create.

  **A browser create passes two halves, never a bare function (#2610).** The
  third argument is `{ trigger, waitForOutcome }`: `trigger` fires exactly the
  gesture that emits the create, and `waitForOutcome` awaits that journey's OWN
  authoritative outcome — server-rendered content on the booking-detail page a
  navigating create reaches, the wizard step a payment-owing create reveals, or
  the refusal card a policy-refused create renders. The interception is
  installed across both halves and removed only after `waitForOutcome` resolves.

  **For a navigating create the URL is not enough on its own.** The
  booking-detail route has a `loading.tsx` boundary, so `router.push` commits
  with the skeleton and Next pushes the address while the detail RSC GET is
  still in flight. `toHaveURL` is therefore satisfied *before* the navigation
  completes, and holding only to it tears interception down inside the very
  window this helper exists to keep open. Assert something the server actually
  rendered — the `Booking Details` heading, or the persisted date the
  retroactive spec checks — after the URL.

  The reason is that `page.unroute` is not free: Playwright implements it by
  recomputing Chromium's *global* Fetch interception patterns, so a teardown
  that overlaps a navigation the trigger just started is a race by construction
  — the client-side `router.push` the create issues, and the RSC GET that
  follows it within a few milliseconds, are both in flight while the patterns
  are being rewritten. Waiting for a genuinely authoritative outcome first keeps
  teardown outside that window. Treat this as harness hygiene and the hosted A/B
  for #2610, **not** as a proven diagnosis: the stall has never reproduced
  locally.

  Do not invent a generic "some page rendered" wait to satisfy the shape — an
  outcome that is not this journey's own is worse than none, because it passes
  while proving nothing. The structural contract enforces the *shape* only; it
  cannot tell whether what you awaited was authoritative, so that judgement is
  yours and a reviewer's. Seven of the fourteen browser census entries reach the
  helper through a shared wrapper that embeds the wait for them —
  `confirmBookingToPaymentStep` waits for the payment step and
  `bookThroughWizard` waits for the exception-request offer — so those specs
  assert the outcome once, inside the hold, rather than twice. Holding the route
  longer also widens the "exactly one matching request" guard to cover the
  outcome window, so a second create that used to slip through after teardown
  now fails loudly.

  Both paths are structurally tied to the census. The same contract
  inventories direct request calls, aliases, and a bare browser/global
  `fetch("/api/bookings", { method: "POST" })`; default-GET fetches remain
  outside the create census. Never put this header on a whole browser/admin
  context: login,
  availability and policy requests must keep their own client identity. The
  login helper's `10.99.0.0/16` and whole-lodge submission worlds'
  `10.77.1.0/24` remain separate and unchanged. This is isolation, not a bypass:
  every create still traverses production rate limiting and the suite never
  resets or mocks its storage. The fast #2599 unit contract reproduces
  the old exhausted runner bucket through the shipped `bookingCreate`
  configuration, client-IP resolver, and in-process fallback counter. Runtime
  acceptance belongs to `booking-create-rate-isolation.spec.ts`: it sends
  attempt, retry-1, and retry-2 probes through the real route, then proves each
  exact counter advanced in shared PostgreSQL. Run these two commands in order
  on the **same already-prepared isolated stack**, with no `prepare` between
  them, so the later real waitlist and whole-lodge create paths follow those
  staged retry dimensions:

  ```bash
  scripts/e2e-stack.sh run e2e/booking-create-rate-isolation.spec.ts --project=chromium --workers=1
  E2E_PRESERVE_AUTH_STATE=1 scripts/e2e-stack.sh run e2e/waitlist.spec.ts e2e/whole-lodge-request.spec.ts --grep "placement then admin force-confirm|acknowledgement is byte-identical" --project=chromium --workers=1
  ```

  The first command requires no Stripe credentials: all three probes are
  deliberately unauthenticated and must return 401 after rate limiting. The
  second command explicitly preserves only the gitignored browser/TOTP files
  created by the first command; the database and its limiter counters are
  already preserved because neither command prepares or resets the stack. It
  runs the retry-sensitive real-path anchors rather than unrelated scenarios in
  those large files. It fails on any cross-spec 429 because waitlist pins 409
  then 201, while the whole-lodge setup requires a successful confirmed held-
  world booking create before its three privacy-safe request submissions.
  Neither command resets, bypasses, mocks, nor increases the limiter.
- **Restore shared state in `afterAll`, never at the end of the test body.**
  `xero-setup-wizard-completion.spec.ts` used to disconnect Xero and rewind the
  wizard on its last line; when it failed earlier it stranded the sibling spec on
  a connected, step-3 wizard.

### 2. A streaming route renders the same text twice for a beat

Every route segment with a `loading.tsx` (`/book`, `/bookings`,
`/bookings/[id]`, `/bookings/consent/[guestId]`, `/dashboard`,
`/admin/booking-desk/bookings`, `/admin/dashboard`,
`/admin/membership/members`, `/finance`), and every route beneath one, is a
React streaming (Suspense) boundary. During the reveal the content exists
**twice** — once in a `hidden` streamed template and once live — so a bare
`getByText("…")` resolves to two elements and strict mode fails the assertion
outright (`resolved to 2 elements … unexpected value "hidden"`). This is what
broke `waitlist.spec.ts`'s offer card, and `#21` before it in
`multi-lodge/member-cross-lodge.spec.ts`.

React does not reveal the streamed content the moment it arrives. It queues the
reveal, usually until about 300 ms after the page's first frame or its previous
reveal, and the client can draw its own copy while the queue waits. In that gap
the page is visible and usable and the server's copy is still in the document, so
a text search fails at once rather than retrying. The gap is usually missed,
which is why one of these reads as a flake. Holding React's reveal back by three
seconds makes it certain: on `/book`, `getByText("Select Your Dates")` then failed
six loads out of six and `getByRole("heading", …)` passed all six (Sekreton
ALP-1217).

- **Prefer `getByRole`.** The streamed template is `hidden`, i.e.
  `display: none`, so it is out of the accessibility tree and `getByRole` cannot
  match it. `getByText` has no such protection, and neither has `getByTestId`, a
  CSS locator or an `#id` locator: `adult-member-hosting.spec.ts` read
  `#hosting-coverage-incidents` on `/admin/bookings` and resolved to two
  elements (Sekreton ALP-1044).
- **To wait for the `/book` wizard, use `datesStepHeading(page)`** from
  `e2e/helpers/booking.ts`. It is the one place that heading is named.
- **If text or a test ID is the only handle, add `.filter({ visible: true })`** so the
  assertion converges on the revealed node instead of the template.
- **Assert "it is gone" on the UNFILTERED locator** (`toHaveCount(0)`), so "gone"
  means gone from the DOM rather than merely hidden in a template.

Scoping by test ID does not exclude a hidden ancestor. The booking-history
reconciliation verdict (#4704) uses `HydratedOnly`, shared with the officer
additional-payment panel, so retained server markup contains a loading message
and only the hydrated page mounts the verdict. Its original E2E locator stays
strict. The hydration regression constructs both copies and checks the whole
DOM for one verdict, refreshed reasons and withheld access; it does not prove
what triggered a particular full-app CI failure.

### 3. Fixed dates

Nothing in a spec may hardcode a calendar date. Stay windows come from
`stayWindow` / `stayWindowForAttempt`, seeded fixtures and seasons are relative
(`prisma/e2e-fixtures.ts`, issue #2117), and prose dates are derived with
`lodgeNightLabel` / `calendarDayLabel`. A hardcoded date produces an assertion
that can only pass in the week it was written.

### 3a. The runner's day is not the club's day (issue #3221)

Deriving a date *relatively* is only half of it. **Relative to what?** The
Playwright process runs on the CI runner, whose zone is UTC. The app runs in the
compose stack and derives its civil date through `club-time` from
`ClubTimeSettings.timeZone`, which the E2E seed fills from `TZ=Pacific/Auckland`.
For roughly the last twelve hours of every UTC day those two are on different
days — and on the last day of a month, different **months**.

So a spec never asks the machine what day it is:

```ts
// WRONG — the runner's calendar. Reads 31 August while the club is on 1 September.
const d = new Date();
const today = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

// RIGHT — the club's calendar, anchored once for this prepared E2E stack.
import { relDateOnly, shiftDateOnly } from "./helpers/fixtures";
const today = relDateOnly(0);
const inAFortnight = shiftDateOnly(today, 14);
```

`scripts/e2e-stack.sh prepare` captures the club date before seeding and saves
it in an ignored `.artifacts/e2e-fixture-date-*` file. Its separate `run` command
passes that date as `E2E_FIXTURE_TODAY_NZ` to Playwright. This keeps the seed and
specs on the same relative date even if the job crosses club midnight; a
Monday-aligned fixture would otherwise move a whole week (#3702). A direct
import without that environment variable still reads the current club date.

`E2E_TODAY_NZ` / `relDateOnly` (in `prisma/e2e-fixtures.ts`, re-exported by
`e2e/helpers/fixtures.ts`) is the one fixture date authority. Its fallback
clock read uses `Intl` with an explicit zone. `shiftDateOnly` is the only
date arithmetic. `src/lib/__tests__/e2e-club-day-census.test.ts` sweeps `e2e/`
and fails a second one; `docs/TESTING.md` → "The browser suite's clock
discipline" is the full rule, and
`.github/workflows/e2e-rollover-proof.yml` is how it is proved at a real
boundary.

This is what made `Playwright E2E` red on `main` at 2026-08-31T14:30Z — three
attempts, three different target days, green on the same commit that morning —
and it is the fifth clock-rollover incident in this repository.

### 4. A pointer drag that resolves one row off

`DndContext` resolves the drop with `closestCenter`, and the rect it centres is
**not** the dragged element's. When a `DragOverlay` is rendered, `@dnd-kit/core`
uses the overlay's own measured child instead
(`draggingNodeRect = dragOverlay.rect ?? activeNodeRect`) and keeps re-measuring
it through a `ResizeObserver` for as long as the drag is live. A floating card
that grows once it has something to say therefore *moves the drop target* mid-drag,
downwards, by half of however much it grew.

Measured on the bed board (issue #2595, 1280x720 Desktop Chrome): chip 104.6px
tall, drag card 138px, target cell 57px. The card contributes
`(138 - 104.6) / 2 = 16.7px` of downward bias and the spec's own one-pixel cursor
clamp another 8.8px, against a 28.5px half-cell tolerance — 3px of margin. Any
environment that renders the same sentence one line taller spends that margin and
the drop lands on the row **below** the one the preview named. Forcing the card
22px taller locally reproduced it exactly, one row every time; the hosted runner
did the same on its own, dropping on `A3` while the spec aimed at `A2` on all
three attempts of run 31196057937.

The failure does not look like a geometry failure. The drag is live, the overlay
is up, and only the bed name in it is wrong, so a `hasText`-filtered locator
matches nothing and times out.

- **Keep the overlay's measured child the size of the dragged element.** On the
  bed board the `DragOverlay` child is a `h-full w-full` frame — which
  `DragOverlay` sizes from the chip's rect — and the readable card is absolutely
  positioned inside it. Collisions then follow the chip, and the preview copy can
  be any length. A spec that aims the dragged element's centre at a cell is only
  correct while this holds.
- **Never aim a pointer drag at a rect you did not measure.** If a spec computes a
  grab offset from element A, `closestCenter` must be centring element A.
- **Measure the handle, the dragged element and the target cell immediately before
  every drag.** Never hoist one measurement out of a loop or share it between two
  scenarios in the same test — a restored placement between two drags re-renders
  the rows.
- **Wait for a cancelled drag to tear down before starting the next one.** The
  overlay is mounted only while a drag is live, so asserting it is hidden is both
  the honest check that the cancel worked and the settle point that leaves the
  board static enough to measure.
- **Do not read a lagging collision as the cause.** `closestCenter` publishes a
  render or effect cycle behind the pointer, but `expect(...).toBeVisible()`
  polls, so pure lag resolves itself well inside the timeout. A locator that
  never matches across the full 15s means the collision settled on the wrong
  droppable, which is a geometry bug.
- **Assert the destination by name inside the preview filter.** `hasText` on the
  room/bed label is what turns a one-row overshoot into a failure instead of a
  pass on a neighbouring bed.

### 5. A bounded loop with an unbounded click in it is not bounded (issue #2626)

`playwright.config.ts` sets no `actionTimeout`, and Playwright's default is **0 —
no timeout, wait until the test itself is killed**. So the hop count on a calendar
walk bounds the number of clicks, not the time: if the nav control never becomes
actionable, hop 0's single `click()` consumes the whole 90 s budget, and the
walk's own arrival assertion is never reached. The reported error is then
`locator.click: Target page, context or browser has been closed`, which reads as a
browser crash and says nothing about the calendar — and in a serial group the
tests after it never run at all.

`admin-retroactive-booking.spec.ts` did exactly this. Measured on a real staging
stack, the three-hop loop completed **zero** hops: `getByRole('button', { name:
/Prev/ })` matched nothing, because the **"Confirm member details" onboarding gate
was still open** over the page. A Radix modal puts the rest of the document behind
an overlay *and* marks it `aria-hidden`, so the calendar is out of the
accessibility tree entirely — while `getByText("Select Your Dates")` still reports
visible, because Playwright's visibility check is not occlusion-aware. The
pre-flight assertion passed and hid the problem.

Two rules follow:

- **Use `completeMemberDetailsGateIfShown`; never hand-roll the gate.** The spec
  carried a private two-branch copy that knew only "Confirm details are correct"
  and "Confirm and finish", and sampled them in the same tick the dialog title
  appeared. The demo-seed members are missing a date of birth and a postal
  address, so the gate actually opens on its **profile** step — "Save and
  continue", which the copy had no branch for — and the shared helper exists
  precisely because the title and the current step do not mount in the same
  commit. A lossy copy of a hardened helper is a latent version of every bug that
  helper was hardened against.
- **Walk the calendar through `walkCalendarToMonth`**
  (`e2e/helpers/calendar-navigation.ts`). It asserts the nav control is present
  and enabled *before* each click, bounds the click, and asserts arrival — so an
  unreachable calendar fails in ~15 s naming the control, the direction and the
  target month (and pointing at the modal as the usual cause) instead of timing
  out on a day button or on a closed page. It returns the hop count, which is what
  makes "how many hops did it really do?" answerable at all. Bound the **day
  click** you make on arrival with the same exported `CALENDAR_CLICK_TIMEOUT_MS`:
  arrival being asserted means the month is right, but a day that resolves and is
  not actionable — disabled as past, out of season, availability still loading —
  is an unbounded click all over again.

  **It takes no `direction` — it reads the month the calendar is showing and
  decides for itself (#3221).** It used to be told, by a caller that computed the
  direction from the date it *believed* the calendar had opened on, and a caller
  can only get that right by guessing the club's day (see 3a above). The argument
  is gone rather than corrected. What went with it — the old assertion that the
  caller's expectation was right — is now `maxHops`: pass the number of boundaries
  you really expect to cross, because a loose bound silently absorbs a walk that
  had no business hopping at all.

Note how this one hid: it **passes in hosted CI**. The full suite runs
`admin-override-dates.spec.ts` first, and that spec's `bookSelfToReviewStep`
completes Alice's onboarding through the shared helper, so by the time the
retroactive spec's member test runs the gate is gone. Running one spec on its own
— exactly what you do while working on it — leaves the gate outstanding. **A spec
must pass run on its own, not only in file order.**

### 6. Leaving the page does not stop the writes it started (issue #4014)

A full navigation, such as the Xero Connect step's OAuth round-trip, keeps the
old document alive until the new page's response arrives, and every `fetch`
it has in flight keeps going. A write the spec did not wait for can therefore
land in the middle of the round-trip it set off, or after it.

`xero-setup-wizard.spec.ts` hit both halves of this in E2E run 37830486574:

- **The spec's own save.** On the Replace-credentials path, "Both credentials
  stored" and an enabled Continue are on screen before the click. So the spec
  reached Connect while the save's second write was still queued. That write
  committed after the OAuth callback, and a credential write resets the Xero
  connection by design, so the page came back Not Connected.
- **The wizard's resume cursor.** The shell saved "credentials" and then
  "connect" as two independent writes. The browser held both behind a socket
  pool that the admin sidebar's prefetches had filled, and the server committed
  the older one second. So the page came back on Credentials; the timestamps
  point to a socket pool the sidebar's prefetches had filled, an inference
  rather than a reproduction. `useWizardCursor` now sends cursor writes one at a
  time, newest next, all as keepalive requests, and sends a still-waiting write
  as the page is left. Even so, the new page can read the cursor before that
  last write commits, which is why the spec still waits.

The trace's request timings hid both. A request's wait for a free socket is
not part of its HAR duration. The server's own timestamps gave the real order:
the row's `updatedAt`, the credential's `setAt` and the `Date` header.

Two rules follow:

- **Assert on what your action changed, not on standing state.** Wait for the
  message only this save writes (`Credentials saved`) before moving on.
- **Before leaving the page, wait for the writes the next page reads** —
  any request whose result the next page loads, not only the cursor. Both
  wizard specs await `wizardCursorSave` (`e2e/helpers/wizard-cursor.ts`)
  before pressing Connect, because the post-OAuth page resumes on the stored
  step.

### 7. A spec must not consume a seeded precondition another spec asserts (issue #5160)

Each CI shard has its own database, but spec files are dealt to shards by
duration, so adding one spec can move two others into the same shard and
change their order. `two-factor-login.spec.ts` asserts that Bob has never
enrolled a second factor. `passkey-second-factor.spec.ts` signed Bob in, which
enrolled him, and when a reshuffle ran it first the TOTP spec failed all three
attempts.

If a spec asserts a seeded starting state, no other spec may change it. A spec
that needs the same starting state gets its own seeded persona or creates its
own account (`two-factor-navigation.spec.ts`), and the persona's comment in
`e2e/helpers/personas.ts` says which spec owns it. The passkey spec now signs
in as Pip (`PASSKEY_ENROLLEE`). Test this by running the two specs in both
orders against one fresh seed.

### 8. The request after an admin write can beat the cache clear (issue #5205)

An admin write route clears the public caches with `revalidatePath` and
`revalidateTag`. In a Route Handler, Next applies those as the response
finishes, not before it is sent. A spec that sends its next request in the same
instant can still be answered from the stored copy. On this repository's CI the
specs nearly always lost that race and passed; on a faster runner
`static-cms-pages`, `analytics-consent` and `raw-css-secret-reflection` failed
on changes that touched none of them.

A spec that asserts "the public site shows what the admin just saved" polls for
it, never on the first request and never after a sleep. The three specs above
share one 10-second bound in `e2e/helpers/public-cache.ts`. For a stored CMS
page that the spec warmed just before the write, a pass inside it is still the
write clearing the store, because the page could not age out in under 300
seconds. For a page served from the tagged layout caches it only waits for the
change: those entries live 15 seconds from their last rebuild, which a spec
does not control, so the unit tier pins those invalidations.
`club-identity-smoke.spec.ts` keeps its own, longer wait for the same reason.

### 9. The axe audit reads the page you are leaving (issue #5155)

The accessibility fixture (`e2e/helpers/accessibility.ts`) audits a page just
before the next navigation or click and again at teardown. A spec that asserts
only the URL can leave while the page is still changing, and the audit then
reports a state the settled page does not have. In CI run 43464799024 it
reported `document-title` on the Members page in every attempt, although the
fixture already waits up to 2 seconds for a title (`settleTitle`) before it
scans. That is the observed symptom. The likely cause, inferred from the code,
is that the page replaced its URL with the URL it was already on at mount, and
that soft navigation dropped the `<title>`. A browser probe (below) shows the
title going blank on two real address moves; it has not been run against that
same-URL replace. No admin list makes that no-op replace any more: Members
and the other lists that keep their filters in the address share
`useAdminListUrlSync`, which replaces only when the address shown differs
(#5295).

A page can still move itself for a real reason, and that move drops the title
the same way. Booking Requests opened from a bare link writes `?tab=approvals`
at mount and, when another tab has pending work, replaces to that tab once its
counts load (#4969). `e2e/whole-lodge-request.spec.ts` opened it bare in a
`beforeAll` warm-up, waited for the heading alone and closed the page. In CI
runs 48558800821, 48596410481, 49060210283 and 49066491172 the file's first
test, which opens no page, failed `document-title` on that page and passed on
its retry. The fixture keeps reports until the next test's teardown, so an
audit that fails as a `beforeAll` page closes lands on the first test; its
report now names the hook's line and `page close`.

`e2e/admin-search-address-title.spec.ts` watches the title with a
MutationObserver from before the first script, opens Booking Requests bare and
holds the pending counts until the page has written `?tab=approvals`, so the
two moves stay apart. Written with `router.replace` (Next 16.5.0), each move was
a soft navigation: the `<title>` element left the document at the first move
(to `tab=approvals`) and a non-empty title returned. In runs the ALP-903
implementer made in its sandbox, on production builds with retries off, the
title was seen empty after the `tab=approvals` move in 5 of 5 runs on a build of
commit `ae49b43410`, and in 86 of 90 (three batches of 30) on a build whose
application code is main's at `b6937f8ff5`; after the `tab=changes` move, in 4
of 5 and 88 of 90. The removal at `tab=approvals` happened in all 60 runs that
recorded it.

Since Sekreton ALP-924 a page that changes only its own query writes it with
`replaceOwnSearch` (`src/hooks/own-address.ts`), a native
`history.replaceState` that Next applies to its router without fetching the
page, and `own-address-writer-census.test.ts` lists every other address writer
with its reason. The spec now requires no navigation request (an `rsc: 1`
request that is not a prefetch), no blank title and no removal across both
moves. `e2e/admin-own-address-history.spec.ts` wraps `history.replaceState`
and `pushState` before hydration, as Sentry's history breadcrumbs do in
production, opens Payments and Booking Requests by a full load, and requires
the page's own write to pass that wrapper, each written entry to keep Next's
`__NA` marker, Back and Forward (via the Admin Dashboard) to restore it
in the same document with its address and selected tab, Next's route
announcer to stay silent through the page's own moves, and focus to stay on
the tab it was on. A page that moves itself still settles after the first
assertion can pass: open it on a named tab, or wait for the address it settles
on, before the three assertions below. For Payments and Subscriptions, which
write a default query into their own address on a bare load, that wait is
`expect(page).toHaveURL(adminSettledUrl(id))` (`e2e/helpers/admin-url.ts`).
On a production build of `3469cb99b2` (Chromium, one worker,
`--repeat-each=30 --retries=0`) both specs passed 30 of 30 runs per test,
with none flaky. With `replaceOwnSearch`'s earlier patch check restored (from
`b9ca984b77`), the Payments test failed at its `__NA` poll and the Booking
Requests test passed, so only the Payments test guards a write made before
hydration finishes (lane runs, 16 Dec 2026).

Since #5683, a page whose URL changes while axe runs has that audit discarded
(`auditSettledUrl`, `e2e/helpers/audit-settled-url.ts`), and the settled
destination is audited again, title wait included, at most
`NAVIGATED_DURING_SCAN_RETRIES` times. A page still moving after that
fails with "page kept navigating during the audit" and the URLs it passed.

Before a spec leaves a page, assert three things: the URL, the page's own
content in place of the loading skeleton (no `[data-route-loading]` left, and a
heading or table only the loaded page has), and a non-empty title with
`toHaveTitle(/\S/)`. `e2e/admin-roles.spec.ts` does this for every page it
navigates to. A title check alone is not enough: it does not show that the
page has finished loading its content.

The analytics soft-navigation test also needs a deterministic boundary before
its request-count snapshot. It serves a local gtag loader stub that replays
queued events and handles later events, sending one collect request per event
unless `ga-disable-<id>` is true. Collection requests are fulfilled locally.
Wait for the stub's home-page `page_view` and all recorded requests to settle;
record URLs when requests begin. A live Google loader returning 200 does not
guarantee a hit will arrive (run 44464520408). Neither a quiet-period timeout
nor the live service is a reliable readiness signal.

### 10. An authenticator code is accepted once (issue #5610)

The app refuses an authenticator code for a step at or before the last one it
accepted for that member, and the suite runs on real time, so two sign-ins
inside one 30-second step cannot both use "the current code". Every code a
spec expects to be accepted comes from `acceptableTotpCode(secret)` in
`e2e/helpers/auth.ts`, never from otpauth directly (`wrongTotpCode`, which
must be refused, is the one deliberate exception): it uses the current step
when that is past the last one used, otherwise the next step once, and when
that is used too it waits (a bounded poll on the clock, at most one period)
for the step after. It records the step per secret under
`e2e/.auth/totp-steps/` before the code is submitted, so a retry never reuses
an accepted code. The record is safe without a lock only because one sign-in
runs at a time (`workers: 1`); raising the worker count needs a cross-process
lock around it. The cost is real time: a persona signed in three times within
half a minute waits for the third.

### 11. A stored admin sign-in is stale, and only an officer confirms it (issue #4620)

Officer sign-in is on. Every route in `STEP_UP_ROUTES`
(`src/lib/step-up-routes.ts`) refuses a session whose last proof is more than
five minutes old with a typed 403, and a page that calls it through
`fetchWithRecentAuth` opens "Confirm it's you" and sends the request once more
after the proof. The admin sign-in `auth.setup.ts` stores is older than that
for nearly every spec. Adding or removing a sign-in factor asks the same of
every member who already holds an app or a passkey.

- **A browser flow** that clicks into a listed route opts in with
  `answerConfirmItsYou(page, email)` from `e2e/helpers/auth.ts`, right after
  the admin page is created. It answers the dialog with the stored
  authenticator code whenever it opens, for the rest of the test, and does
  nothing if it never opens.
- **A direct request** (`page.request`, a context's `request`, or
  `playwright.request.newContext`) calls `proveRecentAuth(target, email)` just
  before the listed call. It accepts a page or a request context, so the module
  helper (`setModuleSettings`, `overrideModules`) and `resetXeroSetupWizard`
  prove for themselves. A proof younger than a fifth of `RECENT_AUTH_WINDOW_MS`
  (one minute of five) is reused, so at least four fifths of the window remain
  when it returns; a test that runs longer calls it again.
  A spec that waits for the listed request's response proves first, so the
  response it waits for is not the refusal. So does a browser flow that waits
  on an event after the click (`waitForEvent`, `waitForResponse`,
  `waitForURL`): an event wait never runs the `answerConfirmItsYou` handler.
- **Officers only.** Both helpers refuse any email outside the closed
  `CONFIRM_ITS_YOU_OFFICERS` set (E2E_ADMIN and the Membership Officer).
  Never install one for a member: a member never sees the dialog on member
  pages (only before changing a factor they hold), and
  `officer-sign-in.spec.ts` asserts that on the member's own pages (no dialog,
  no request to `/api/auth/reauth`). A helper on a member page would hide that
  regression.
- **Private address buckets.** `/api/auth/reauth` shares the two-factor
  limiter (10 a client address in 10 minutes). Both helpers send the proof from
  a private address for this test attempt (`10.241.0.0/16`, from the test id
  and worker index, so a retry gets a fresh one). A spec that answers the
  dialog by hand calls `routeReauthPrivately(page)`, which routes only the
  dialog's requests; the booking-create isolation census refuses a blanket
  `setExtraHTTPHeaders` outside `submitLoginForm`.
- **A first sign-in proves nothing for a factor change.** A sign-in that
  enrols the app writes no proof time, and a password writes one only when no
  stronger factor is owed. A spec that relies on a fresh sign-in being a proof
  checks how it signed in (the passkey spec reads `twoFactorEnabled` before
  signing Pip in) rather than assuming.
- **Testing the dialog itself** is done by hand, without the helpers. The
  stored admin sign-in can still be inside its five minutes when a spec runs
  soon after the setup project, so `officer-sign-in.spec.ts` waits until the
  session's `lastAuthenticatedAt` (from `/api/auth/session`) is past the window
  before it acts. It usually returns at once.
- **Officer states on their own accounts.** Grace, expired grace, a reset and
  a passkey-only officer are reached on accounts the spec creates per attempt
  and deletes (`e2e/helpers/officer-fixtures.ts`), never on a seeded persona
  another spec signs in. Only the account, its roles and its grace stamp are
  written to the database; factors come through the product's own screens,
  because the two-factor secret census pins every writer of those columns.

### 12. A session refresh can restore the cookie after it was cleared

`/login` redirects a visitor who still has a session. Once a passkey-only
officer saves a passkey, the next session read records that the passkey is
now owed and that the password no longer counts as the proof. The read that
sends the updated cookie is `GET /api/auth/session`: its handler runs
`refreshSessionToken` and re-signs the session cookie onto the response.
`SessionProvider` (`src/components/app-providers-client.tsx`) sends that GET
when it has no client session yet, and again when the tab becomes visible.
The profile's `router.refresh()` after the save does not send it. A
server-component `auth()` drops `Set-Cookie`; `src/lib/session-refresh.ts`
notes that a bare `auth()` never saves the token until the session endpoint
re-encodes it. Passkey registration does not call `updateSession`
(`src/lib/auth.ts`). The proxy's only `Set-Cookie` writers are the signed-in
hint and the family-invite return address, and neither is this session. The
refresh is the product doing what it should. The harness has to be anonymous
before it reads the sign-in form.

`submitLoginForm` used to clear cookies and then `goto("/login")`. The
accessibility fixture scans the current page *before* `goto` navigates, and
under load that scan lasts long enough for the refresh to apply `Set-Cookie`
in the gap. The login request then carries the restored session, the server
redirects to the passkey challenge, and `#email` is not on the page. The wait
for it had no timeout of its own, so the failure was the test budget:
`waiting for locator('#email')` until 180s, on all three attempts of E2E run
48008889029 and on the retries of run 48021894078. One attempt of the second
run got through the form, then called the confirm hook before hydration, and
`window.__PW_CONFIRM__.open` was not assigned yet (`confirm dialog is not
mounted`). The details dialog and the grace stamp were already settled; this
is the refresh overlapping the scan.

- **Leave the app, then clear cookies, then open `/login`.** `submitLoginForm`
  does this. The blank page has no session refresh left to run, and the scan
  on the way to `/login` finds a non-http URL and returns, so nothing can
  `Set-Cookie` between the clear and the login request. The hop stays on the
  same page, so a virtual authenticator attached to it remains. The email
  wait is 15s and names the URL it landed on. It says the visit was redirected
  only when that URL is an http page other than `/login`.
- **Wait until the confirm host has attached `open`.** The host is in the root
  layout and assigns the hook in an effect, after hydration. The URL and the
  absence of the details dialog both pass on a streaming shell.
  `passkey-second-factor.spec.ts` waits for the function with
  `page.waitForFunction` inside the open, so a navigation that replaces the
  page retries the wait, and still asserts that confirming with the passkey
  is what lets the officer through.

### 13. A toast fades on its own clock, so the audit holds it still (Sekreton ALP-904)

A toast does not wait for the spec. It fades in when the response it reports
lands, fades out four seconds later, and fades when a newer toast covers it.
In CI run 49077925161 (chromium, 13 Dec 2026) `e2e/booking.spec.ts` "member
books a bed through /book and the booking owes payment" failed its audit of
`/book` and passed on its retry: axe reported `color-contrast` on the "Details
confirmed" toast at 3.96:1, `#43865c` on `#e1fae9`, and the toast carried
`data-removed="true"`.

Those are not the toast's colours. The settled success toast's title is
`#166534` on `#dcfce7`, 6.49:1, and every rich-colour toast's title text clears
4.5:1 on its tint in both themes (measured in Chromium on the app's toaster
with `globals.css`, 14 Dec 2026). The table covers title text only, not
descriptions, action or cancel buttons, `toast.loading` or default toasts; the
audit still checks those whenever they are on screen:

| Toast | Light theme | Dark theme |
| --- | --- | --- |
| Success | 6.49:1 | 7.59:1 |
| Error | 6.80:1 | 7.09:1 |
| Warning | 6.38:1 | 7.48:1 |
| Info | 7.15:1 | 7.37:1 |

`#43865c` is what axe reports for the success title when the toast is at about
0.78 opacity: axe read it part-way through its exit fade. The fixture's wait
for running animations (`settleAnimations`) cannot prevent that. It waits for
what is moving when it looks, and this fade began after it looked. A check for
leaving toasts before the scan has the same gap, and a helper that waits for
its own toast to go covers only that helper and adds four seconds to each call.

So the fixture holds toasts still while it audits. `analyzeSettledPage` in
`e2e/helpers/accessibility.ts` adds a stylesheet for the length of the audit
that sets `transition: none` and `animation: none` on each toast
(`TOAST_SELECTOR`, `[data-sonner-toast]`) and its direct children, the rule
the toast library itself applies under `prefers-reduced-motion`. A toast that
arrives during the audit shows its settled colours at once and is audited; one
that leaves or is covered is invisible at once, and axe skips it. The library
unmounts a toast on a timer, not when its fade ends, so the toast stays on the
page exactly as long as before. A settled toast with unreadable text still
fails the audit.

For a spec this means:

- Do not wait for a toast to leave before the next action, and do not add a
  wait or a retry for a contrast failure on a toast. With the hold in place
  such a report is the toast's own colours: fix the pair it uses, in
  `src/components/ui/sonner.tsx`.
- Only toasts are held. Any other element that starts to fade on a timer of
  its own, after the fixture has looked for movement, can still be measured
  mid-fade.

The proof is in the fixture's contract suite (`pnpm run test:e2e:a11y-fixture`,
which `Playwright E2E` runs before shard 1; see
[Accessibility and mobile checks](#accessibility-and-mobile-checks-4466)).
`accessibility.pw.ts` starts each of the three fades on a synthetic toast
straight after the fixture's look for movement, and keeps a control that an
unreadable settled toast is still reported. `toast-audit.pw.ts` does the same
to the app's real toaster for a toast arriving and leaving: without the hold
48 of 50 runs failed with the `color-contrast` report above, and with it 50 of
50 passed (14 Dec 2026); a rerun on 15 Dec gave 50 of 50 failed and 50 of 50
passed. Its covered-toast test proves only that the
library still fades a covered toast's parts, not the toast: on the real
toaster the newer toast overlaps the older one, so axe files the older text as
"incomplete" rather than measuring it, and only the synthetic toast fails
without the hold's direct-children clause. On a local
stack the journey itself did not reproduce the CI failure: with the member's
details reset before each run, so that every run raised "Details confirmed",
`booking.spec.ts:59` (chromium, no retries) passed 36 of 36 without the hold
and 36 of 36 with it. The race is real but rare on a quiet machine, which is
why the contract suite forces it instead.

### 14. A payment provider's frame is not the club's to fix (Sekreton ALP-1045)

On 21 Dec 2026 `e2e/multi-lodge/member-guest-edit-path.spec.ts` failed its
audit of `/bookings/<id>` with `frame-title` on
`<iframe src="https://m.stripe.network/inner.html#…">` and passed on its retry
(CI job 156305174776 on PR #5927; 1 of the last 16 multi-lodge runs). Stripe.js injects that metrics frame with
no title; whether it is on the page when axe looks depends on how fast
Stripe.js loaded.

The club cannot title a frame Stripe adds, so `analyzeSettledPage` excludes
`PROVIDER_FRAME_SELECTOR`
([`provider-frames.ts`](../e2e/helpers/provider-frames.ts)): iframes whose
`src` starts with `https://m.stripe.network/` or `https://js.stripe.com/`. Axe
then checks neither the frame element nor anything inside it.
`e2e-provider-frames.test.ts` refuses any origin that is not Stripe's, and the
fixture's contract suite proves an untitled frame the app renders still fails.
Never add the app's own frames here: title them.

### What is deliberately NOT the fix

Bumping `retries`, widening a `toBeVisible` timeout, `page.waitForTimeout`, or
relaxing an assertion so the polluted state also passes. Each hides the
mechanism and leaves the next author to rediscover it.

## Safety

- The stack is the isolated `tacbookings-staging` compose project with its own
  Postgres volume. The scripts never touch port 5432 or the production compose
  project.
- No live providers: Stripe stays in test mode; email is delivered to the local
  mailpit capture container (SES/SMTP relay to a live host stays unconfigured, so
  no real mailbox is ever contacted); Xero and cron stay disabled.
