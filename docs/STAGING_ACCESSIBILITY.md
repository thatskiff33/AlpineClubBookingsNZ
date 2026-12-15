# Staging And Accessibility Verification

This is the non-production target for accessibility and other browser
verification. Use it whenever a release review or manual QA step should not run
against production.

## Target

Default local staging origin:

```text
http://localhost:3001
```

For shared staging, set `NEXTAUTH_URL` in `.env.staging` to the exact HTTPS
origin users will open, for example:

```text
https://staging.example.org
```

Record the actual origin used in the issue or PR that requested verification.
Do not infer a staging host from production DNS guesses.

## Auth Path

- Sign-in path: `/login`
- Seeded admin account after `run --rm seed` (which runs `prisma/seed.ts`):
  the `SEED_ADMIN_EMAIL` value from `.env.staging`.
- Required post-seed action for shared staging: change the seed admin password
  before sharing the environment.

For role-specific checks, create or update test members through `Admin → Members → Members` after signing in as the staging admin. Do not copy production user credentials into staging.

## Start Local Staging

From a clean checkout:

```bash
cp .env.staging.example .env.staging
```

Edit `.env.staging` and replace the placeholder secrets:

```bash
openssl rand -base64 48   # AUTH_SECRET and NEXTAUTH_SECRET
openssl rand -base64 24   # CRON_SECRET
openssl rand -base64 24   # DB_PASSWORD
```

Start the non-production app and database:

```bash
docker compose --env-file .env.staging -p tacbookings-staging \
  -f docker-compose.yml -f docker-compose.staging.yml \
  up -d --build postgres app
```

Apply migrations and seed test data:

```bash
docker compose --env-file .env.staging -p tacbookings-staging \
  -f docker-compose.yml -f docker-compose.staging.yml \
  run --rm migrate

docker compose --env-file .env.staging -p tacbookings-staging \
  -f docker-compose.yml -f docker-compose.staging.yml \
  run --rm seed
```

Verify the target:

```bash
curl -fsS http://localhost:3001/api/health
curl -fsS http://localhost:3001/api/health/ready
```

Stop it when finished:

```bash
docker compose --env-file .env.staging -p tacbookings-staging \
  -f docker-compose.yml -f docker-compose.staging.yml \
  down
```

Add `-v` to the final command only when you intentionally want to delete the staging database volume.

## Accessibility Run

Run checks against the staging origin, not production. The minimum
release-review sweep is:

The repository wrapper requires an explicit non-production target and refuses
to run when it is absent, so an agent must record the check as not run instead
of guessing a host or starting a shared/live server:

```bash
STAGING_APP_URL=http://localhost:3001 pnpm run review:staging:a11y
```

Use that command only after the staging health checks above pass. Without a
configured staging target, rely on the local static/component accessibility
contracts and leave the browser/Lighthouse pass as a named manual follow-up.

```bash
STAGING_BASE_URL=http://localhost:3001

pnpm dlx lighthouse "$STAGING_BASE_URL" --only-categories=accessibility --chrome-flags="--headless"
pnpm dlx lighthouse "$STAGING_BASE_URL/login" --only-categories=accessibility --chrome-flags="--headless"
```

For authenticated pages:

1. Sign in at `/login`.
2. Open each target page manually in the same browser profile.
3. Run Lighthouse or the browser accessibility tool against that staging URL.
4. Record the page URL, user role, tool, result, and any exception in the linked
   issue or PR.

Recommended route set for formal review:

- `/`
- `/login`
- `/book`
- `/dashboard`
- `/bookings`
- `/profile`
- `/admin/dashboard`
- `/admin/bookings`
- `/admin/members`
- `/lodge`
- `/finance`

Only include authenticated routes that the staging test account is allowed to
access. If a page depends on Stripe, Xero, SES, or finance data that is not
configured in staging, record the dependency and use seeded or demo data instead
of production credentials.

### Dialogs at high zoom

Every dialog built on the shared `DialogContent` caps its height to the viewport
and scrolls inside, because the page behind it is locked (#4967). The command
palette scrolls its own list instead, so its search box stays on screen. Side
sheets (`sheet.tsx`) are separate and not covered. At 400% browser zoom (about
320 × 256 CSS pixels), open a long confirmation, the manual-refund completion
dialog and the admin command palette. Scroll each to its final button or item
and activate it. Scroll back to the top to reach the close button, and check
that dropdowns open fully and dialogs with their own height cap still fit.
Dialogs that keep a fixed header and footer around an inner scrolling body
(`flex max-h-[90vh] flex-col`) are unchanged by #4967, so look at each of
those by hand: the body can get very little height at this size.
`pnpm run test:e2e:a11y-fixture` checks the shared dialog, confirmation and
command palette at 320 × 256 without a database.

## Shared Staging Notes

When promoting this target from local staging to a shared host:

1. Use a non-production domain and set `NEXTAUTH_URL` to that exact origin.
2. Use test-mode Stripe keys only.
3. Use Xero demo org credentials only when a test explicitly needs Xero.
4. Keep `CRON_ENABLED=false` unless the test explicitly needs scheduled jobs.
5. Leave backups disabled (the default) unless the test explicitly covers backup
   behavior; enable and configure them in-app at `/admin/backups` (#2095).
6. Verify `/api/health` and `/api/health/ready` before starting browser checks.
7. Record the staging origin and auth path in the review issue or release notes.

## Automated Axe Findings (2026-07-04)

The automated axe pass over the member flow and key admin pages (#1106) was
resolved as follows: row-select checkboxes and filter selects on
`/admin/members` carry accessible names, the booking wizard's working-bee
select and the booking detail preferred-room select are labelled, the wizard
step indicator and dashboard draft-expiry text meet AA contrast
(`text-gray-600` / `text-amber-700`), `/login` has a screen-reader `h1`,
wizard/profile heading levels descend without jumps, and the top navigation
and admin sidebar `nav` landmarks are labelled ("Primary" / "Admin
sections"). `/admin/bookings` select names and chip contrast were fixed by
the PR #1102 Radix conversion. The full manual pass described above remains
outstanding.

## Manual Staging Pass (2026-07-04)

Run against the local staging compose stack at latest `main` (post-#1123):
axe-core (WCAG 2.1 AA + best-practice) across 17 pages — public (`/`,
`/login`, `/register`, `/forgot-password`, `/booking-requests`), the
two-factor enrolment flow, member (`/dashboard`, `/book`, `/profile`,
`/bookings`), and admin (members, bookings, booking-requests, health,
stuck-states, booking-policies) — plus keyboard spot checks on `/login`.

Fixed in this pass (#1170): public request form guest labels/select
association, invalid `autocomplete` token in the address autocomplete,
theme-switcher inactive-label contrast, `.website-eyebrow` contrast under
themable brand colours, booking-calendar availability-count contrast, a
skip-to-content link on both website layouts (the `/login` form sat 28 tab
stops deep), and a `/forgot-password` h1.

Remaining (moderate/best-practice) — handed to the #1149 deep pass with
full axe data: missing h1 on `/login/enroll` and the admin pages, and
website-footer h3 heading order on sparse pages. Screen-reader (NVDA/
VoiceOver) walkthroughs remain a human task.

## #1149 Deep Pass — Booking Wizard And Admin Members (2026-07-04)

Fixed in this pass (booking wizard, date picker, admin members, plus the
configurable palette):

> **Superseded (2026-07, theme epic #2181).** The blocking contrast gate
> described in the first bullet below no longer exists. The theme moved to a
> **3-seed generated substrate** whose cross-colour contrast is guaranteed by
> construction, so a low-contrast pick is now **adjusted and disclosed**
> (before → after) rather than rejected, and the wizard accepts **hex only** (the
> oklch input path is gone). `getBlockingContrastWarnings` survives only as an
> advisory helper and gates no save. The record below is kept as the point-in-time
> state after #1149.

- **Colour contrast is now enforced, not just warned.** `getBlockingContrastWarnings`
  drives both the `/admin/site-style` API (`400` on a measurable sub-AA pair) and
  the wizard's disabled Save/Finish buttons, so an admin can no longer save a
  theme whose body/nav/button text falls below AA. Both accepted colour formats
  are measured — hex directly, and `oklch()` via an oklch→linear-sRGB conversion
  — because the wizard's value field accepts either, so neither can bypass the
  gate. The shipped default gold moved from `#7a8f6a` (3.55:1 button-on-gold) to
  `#8fa87c` (4.8:1) so first-run setup passes its own gate. A one-time,
  idempotent data migration (#1244,
  `20260705120000_bump_sub_aa_club_theme_gold`) bumps any persisted `ClubTheme`
  colour still holding `#7a8f6a` to `#8fa87c`, so existing installs converge on
  that intermediate compliant default without an admin re-save. The later
  `20260712100000_reseed_untouched_club_theme_teal` correction (#1832) advances
  only an incomplete theme still matching the complete post-#1244 generic sage
  defaults to the current teal defaults; completed, partially customised, and
  Tokoroa themes remain untouched.
- **Booking calendar** day buttons now expose their selected state to screen
  readers (`aria-label` gains ", selected as check-in/check-out/within your
  selected stay" and `aria-pressed` on the check-in/out days); previously only
  the blue highlight conveyed selection.
- **Booking wizard step indicator** is now a `nav > ol` with `aria-current="step"`
  on the active step and a visually-hidden `aria-live="polite"` "Step N of 4"
  region, so screen readers are told when a step auto-advances and its focus
  target unmounts (e.g. after the check-out date is picked). Errors already use
  `role="alert"`; dialogs use Radix (focus trap/restore handled).
- **Admin members table** sortable column headers are now real keyboard-operable
  `<button>`s inside `<th aria-sort>` cells (previously `<th onClick>` — not
  tabbable, no sort state announced).

Verified already-good (no change needed): `/book` and `/admin/members` each have
an `h1`; member filter selects, phone inputs, and row-select checkboxes carry
accessible names. Out of scope for this pass (booking wizard + admin members):
the broader admin-page h1s and footer heading order noted above, and NVDA/
VoiceOver walkthroughs.

## #1242 Static Heading Fixes (2026-07-05)

The two static findings carried over from the passes above were resolved in
code. This closes the static `page-has-heading-one` and `heading-order` axe
items; the live/manual walkthrough remains pending (item 3 below).

### Item 1 — `page-has-heading-one` (DONE, static)

The audit's page list was largely already satisfied in current `main`. Only
`/login/enroll` genuinely lacked a page-level heading. Verified state:

- **`/login/enroll` — added.** `TwoFactorEnrollPanel` used a `<CardTitle>`
  (renders as a `<div>`), so the page had no `<h1>`. Added a screen-reader
  `<h1 className="sr-only">` to both of the panel's mutually exclusive render
  branches (the enrolment card "Set up two-factor authentication" and the
  post-enrolment "Save your recovery codes" card), matching the existing
  `sr-only` `<h1>` pattern on `/login` and `/forgot-password`. Exactly one
  `<h1>` renders in any state; no visual change.
- **Already present, no change** (verified page-level `<h1>` in current `main`):
  `/forgot-password` (sr-only `<h1>` in both branches), `/admin/members`,
  `/admin/bookings`, `/admin/booking-requests`, `/admin/health` (one per
  loading/error/loaded state), `/admin/stuck-states`,
  `/admin/booking-policies/public-requests`.

### Item 2 — `heading-order` on `website-footer` (DONE, static)

The footer section headings (Quick Links, Affiliations) were `<h3>`, an
`h1 -> h3` skip on sparse pages. The markup is admin-editable stored HTML
(starter default + `20260702124500_add_site_content` backfill migration, kept
in sync by a test), not literal JSX, and the historical backfill uses
`ON CONFLICT DO NOTHING`, so editing the starter/migration would neither be
allowed nor change any existing deployment's rows. The fix is therefore a
render-layer normalization in `src/components/website-footer.tsx`:
`demoteFooterHeadings()` rewrites `<h3>` -> `<h2>` at render time and
`FOOTER_HTML_CLASSES` now styles `h2` identically to the old `h3`. Stored
content, the migration, and the sanitiser allowlist are untouched; the footer
now sits at `h2` under the page `h1` with no visual change.

### Item 3 — live keyboard-only walk (DONE, 2026-07-05, #1295)

Keyboard-only walk driven with Playwright against the running staging stack
(`:3101`, rebuilt from current `main`), as `wanda-waitlist` (booking wizard) and
`e2e-admin` (admin members). This exercised the #1149 fixes in a real browser
(they had only been analysed statically). **All three behave correctly; no code
fix was needed.**

- **Booking wizard** (`src/app/(authenticated)/book/**`,
  `src/components/booking-calendar.tsx`):
  - The 31 calendar day cells are native `<button>`s carrying `aria-pressed` and
    a descriptive `aria-label` (e.g. "Sunday, 5 July 2026, 12 of 14 beds free").
    They sit in the natural Tab order (first available day was reached at Tab
    stop 10, right after the Prev/Next-month buttons) and show a visible
    keyboard focus ring (`outline: auto 1px`; `:focus-visible` matches).
  - **Enter** picks the check-in day: `aria-pressed` flips to `true` and the
    calendar's `aria-live="polite"` hint updates "Select check-in date" →
    "Select check-out date". **Space** picks the check-out day and auto-advances
    the wizard.
  - The step indicator's visually-hidden `aria-live="polite"` announcer updates
    on auto-advance ("Step 1 of 4: Select Dates" → "Step 2 of 4: Add Guests"),
    and `aria-current="step"` tracks the active step. Note: on auto-advance the
    old step's focus target unmounts and focus falls back to `<body>` — #1149
    deliberately **announces** the transition via `aria-live` rather than moving
    focus, so this is the accepted design, not a gap.
- **Admin members table** (`src/app/(admin)/admin/membership/members/_components/member-table.tsx`):
  - The six sortable columns render real `<button>`s inside `<th aria-sort>`
    cells. They are keyboard-focusable with a visible focus-visible ring (2px
    `--ring` box-shadow). **Enter** toggles direction
    (`aria-sort` ascending → descending → ascending on Name) and **Space** sorts
    a new column (Email `none` → `ascending`); the arrow `SortIcon` and
    `aria-sort` convey state together.

Out of scope (unchanged): a **screen-reader (NVDA/VoiceOver) walkthrough by a
real assistive-technology user** remains a human manual-QA task. This automated
pass verifies focusability, focus order, the visible focus ring, keyboard
activation, and that the relevant ARIA attributes/live-regions update on
interaction — the legitimate DOM-level proxy — but does not substitute for a
real AT announcement check.

## #2779 Pay-Door Heading Semantics (2026-08-11)

Found while fixing a failing Playwright assertion on the locked-out
pick-up-and-pay journey, and the failure was telling the truth about the page
even though it was not telling the truth about the journey.

`getByRole("heading", { name: "Complete Booking" })` could never match, because
`CardTitle` (`src/components/ui/card.tsx`) renders a plain `<div>` with no role
— the same trap #1242 Item 1 hit on `/login/enroll`. On
`/bookings/[id]` that meant the **pay door itself** carried no heading
semantics: a member navigating by headings found the page `<h1>` "Booking
Details" and then nothing, on the one page a subscription-locked member is sent
to in order to pay for a booking the club saved for them.

Fixed on both payment cards in `src/app/(authenticated)/bookings/[id]/page.tsx`
— the DRAFT "Complete Booking" card and the "Complete Payment" card — with
`<CardTitle headingLevel={2}>`. Originally written as hand-rolled
`role="heading" aria-level={2}`; #2796 moved the mechanism into `CardTitle`
itself and now forbids call sites spelling it out, so both cards were migrated
onto the prop. It emits identical DOM — pinned by
`src/components/ui/__tests__/card-title-heading.test.tsx`, which renders both
forms and compares them — and the convention lives in `docs/ARCHITECTURE.md` →
"Card titles and heading semantics (#2796)". Level 2 sits directly
under the page's single `<h1>`, so there is no skipped level, and the two cards
are mutually exclusive (`DRAFT` is not a payment-owed status) so only one such
heading is ever present. No visual change: an actual `<h2>` would have been
picked up by `.app-theme-scope :is(h1, h2, h3, h4, h5, h6)` in `globals.css` and
restyled onto `--font-heading`, making this one card title look unlike every
other card title on the page.

**Still open, deliberately:** `CardTitle` renders a `<div>` app-wide, so most
cards in the product still have no heading semantics. Changing the primitive
touches every card in ~167 files and would put the wrong level on many of them,
so it is not a fix to make in passing — tracked in #2796, which also records
that this same trap has now been patched per-page three times (#1242,
`roster-editor.tsx`, and this one). Superseded for the member-facing screens
by #4951 below.

## #4951 Member Screen Headings and Tab Titles (2026-11-12)

Static fix. Two gaps a screen-reader user hits on the screens a member reaches
from an email link or their account:

- **No level-1 heading.** Each single-card screen's card title now renders as
  the page's `<h1>` (`headingLevel={1}`) in every render state: loading,
  invalid link, form, success, error. A loading state with no visible title
  carries an sr-only `<h1>`. Covered: `/pay/[token]` (including the "Checking
  your payment..." and redirect-return answer screens), `/reset-password`,
  `/change-password`, `/verify-email`, `/confirm-email-change`, `/login/magic`,
  `/family-invite/[token]`, `/membership-cancellation/[token]`,
  `/lodge-maintenance/[token]`, `/maintenance-report`, `/nominations/[token]`,
  `/notices/[id]`, `/join/[code]`, `/join/verify/[token]`,
  `/school-bookings/confirm/[token]`, `/lodge-instructions`,
  `/hut-leader-instructions` and the `/booking-requests` respond and verify
  screens. Pages that already had an `<h1>` (dashboard, bookings, a single
  booking, the guest-consent screen) give their cards level 2, including the
  shared cards only those pages render (recent news, message board, lodge
  kiosk, additional payment, confirm booking, waitlist offer, refund appeal,
  self-remove and group booking). A notice body is admin-written HTML, so an H1
  an admin puts in it is rendered as an H2 and the notice keeps one level-1
  heading. That is a small size change for that heading only.
- **Identical tab titles.** These routes now set a fixed page title that the
  root template turns into `<Page> | <Club>`: `/pay/[token]`,
  `/reset-password`, `/change-password`, `/verify-email`,
  `/confirm-email-change`, `/login`, `/login/magic`, `/family-invite/[token]`,
  `/membership-cancellation/[token]`, `/nominations/[token]`, `/notices/[id]`,
  `/dashboard`, `/bookings`, `/bookings/[id]`, `/bookings/consent/[guestId]`,
  `/lodge-instructions`, `/school-bookings/confirm/[token]` and the
  `/booking-requests` respond and verify screens. Client pages get theirs from a
  small server `layout.tsx`. Titles never carry a name, amount or token, and
  `/notices/[id]` is a fixed "Notice" so the title needs no second access check.

Pinned by `src/app/(public)/__tests__/single-card-screen-headings.test.tsx`,
`src/app/__tests__/member-token-screen-headings.test.tsx`,
`src/app/__tests__/client-loading-state-headings.test.tsx`, the `/pay` page
suite, and `src/app/__tests__/member-route-titles.test.ts`. The
`card-title-classification-census.test.ts` census keeps the member-facing
roots, and the shared member cards it lists, fully classified and ratchets the
remainder (`docs/ARCHITECTURE.md` -> "Card titles and heading semantics (#2796)").

Not done here, and still true after it:

- The admin and finance card titles, and the member components that several
  kinds of page share (the edit-booking panel, the booking editor and the
  guest-consent card), are swept by area, each sweep lowering the census
  baseline. Superseded by #5216 below.
- These member routes still show the default tab title: `/profile`, `/book`,
  `/induction`, `/maintenance-report`, `/forgot-password`, `/register`,
  `/login/verify`, `/login/enroll` and `/chores/[token]`. Superseded by #5217
  below, which titles them.
- Lodge and hut-leader instruction bodies are admin-written HTML shown as
  written, so an H1 inside one adds a second level-1 heading to that page.
  Superseded by #5218 below.
- The membership application page (`/join/apply`, under `src/app/(website)`)
  is outside the census roots. Its "Application submitted" state has no
  level-1 heading, and the right level depends on whether the page is embedded
  in a CMS page that already has one. Superseded by #5217 below.
- The collapsible profile cards put their level-2 title inside a `<summary>`.
  That is valid HTML, but whether each screen reader lists it in its heading
  list is untested.
- A real screen-reader walkthrough, which stays a human manual-QA task.

## #4949 Action Outcomes Announced (2026-11-14)

Member, payment and sign-in screens showed what had just happened (a declined
card, a wrong sign-in code, a finished cancellation) as a coloured box that
appeared already filled. Some screen-reader and browser pairs skip text inserted
that way, so a blind member could not tell whether the action worked. The rule
that now governs the surfaces below is in `docs/UX_FLOW_MAP.md` ("An outcome is
never a bare styled box"): a failure goes in `FocusedActionError`, a result or
progress line goes in a `StatusRegion` (a `role="status"` region mounted before
the request, one home in `src/components/status-region.tsx`), and a control
that disappears hands focus to the outcome that replaces it.

Surfaces fixed, each with a component test in `src/components/__tests__/`,
`src/lib/__tests__/` or beside its page:

- **Card payments.** `PaymentForm` (decline alert, and a success status that
  takes the focus Pay Now held), `SetupForm` (failed card save) and
  `BookingPaymentWrapper` ("Preparing payment..." status). Both forms own their
  failure, so the `onError` prop is gone and no caller shows the same decline a
  second time.
- **Pay-link page** (`/pay/[token]`). Loading and "Checking your payment..."
  status lines, the card-start and fresh-link failures as alerts, and focus on
  the "new link sent" confirmation and on "Checking your payment..." once the
  card form is gone.
- **Payment buttons.** Switch to internet banking and the guest payment link.
- **Cancel booking.** One frame keeps a status region and an error alert
  mounted across every step. Focus moves to each step's heading, back to
  **Cancel Booking** after "Keep booking" or "Try Again", and to the override
  reason when a cancellation is refused for want of a hosting override. The
  success panel lives in `cancel-booking-success-panel.tsx` with its wording
  unchanged.
- **Sign-in and account.** Forgot, reset and change password, both
  two-factor panels, the five profile cards (delete account, notification
  preferences, Google account, two-factor security, data export) and delete
  booking. Reset-password sets `aria-invalid` on each failing field, names its
  own error first in `aria-describedby` and focuses the first failing field.
  Change password has one form-level error and no field errors.
- **Other public flows.** The contact form, the booking-request reply page,
  and the membership-cancellation, nomination and partner-invite cards. Where the
  reply or confirmation replaces the button that had focus (booking-request
  reply, membership-cancellation and nomination cards), it takes the focus.

Stated limits:

- This is an automated, DOM-level check of roles, text and focus. It was not
  run with a real screen reader (NVDA, JAWS or VoiceOver), which remains a human
  manual-QA task as in the earlier sections.
- The axe scan in the browser tests (#4466) checks a page as it first settles,
  so it does not see text that appears only after an action. These component
  tests are what hold the announcements in place.
- Admin screens were out of scope.
- A status line that is on screen from the moment its screen first renders
  mounts already filled, so the "mounted before it is filled" rule cannot hold
  for it. The pay-link page's "Loading..." and `BookingPaymentWrapper`'s
  "Preparing payment..." carry `role="status"` but are not guaranteed to be read.
  The same holds for the pay-link page's "Checking your payment...": it replaces
  the whole page (a redirect return, #4955, or a card success), so the status
  region is mounted with the text in it and takes the focus.
- Not converted, because they are outside the locations #4949 lists: the
  "Preparing payment..." line in `StripeProvider`; in `AdditionalPaymentCard`, the
  "Loading payment details..." line, the box that reports a failure to load the
  payment form and its own "Payment successful!" panel; the "Payment complete"
  line on the organiser's group settlement; and the pay-link page's final
  "Payment received" card, which replaces the whole page; and the pay-link page's
  "Your payment did not go through" notice after a failed redirect return (#4955),
  which appears with the pay options, not after an action on that page. Each is
  plain text, not a status region.
- Several outcomes are both a live region and the element that takes focus (the
  cancel flow's loading line, the account-deletion confirmation, the fresh-link
  confirmation, "Checking your payment...", the payment success and the
  membership-cancellation and nomination confirmations). Whether a given screen
  reader reads such a line once or twice is untested, so the manual screen-reader
  pass should listen for it.

## #5217 Remaining Member Tab Titles and the Application Confirmation (2026-11-18)

Static fix, finishing the two items #4951 left open.

- **Tab titles.** `/profile`, `/book`, `/induction`, `/maintenance-report`,
  `/forgot-password`, `/register`, `/login/verify`, `/login/enroll` and
  `/chores/[token]` now set a fixed title, the same way as the #4951 routes.
  `/chores/[token]` is "Your chores": it carries neither the guest's name nor
  the token. `/register` only redirects to `/join/apply`, so its title shows
  for no longer than the redirect takes. With these, every page under
  `src/app/(public)`, `src/app/(authenticated)` and `src/app/(website-dynamic)`
  sets its own title, and `src/app/__tests__/member-route-titles.test.ts` now
  fails a new page there that sets none.
- **"Application submitted" on `/join/apply`.** The page's hero holds its
  `<h1>` and stays on screen when the form gives way to the confirmation, so
  the page never lacked a level-1 heading; what was missing was the
  confirmation itself, whose title only looked like a heading. It is now a
  level-2 heading under the page's `<h1>`, on `/join/apply` and on any CMS
  page that embeds the form, so someone who has just applied can jump to it.
  The form component can also draw the hero itself; there the hero goes away
  with the form, and the confirmation is level 1 instead. No visual change.
  Pinned by `src/app/__tests__/join-apply-state-headings.test.tsx`, which
  renders the real page and form together in each state.

Not done here, and still true after it:

- `/chores/[token]` shows only "Loading..." while it fetches, with no level-1
  heading in that state.
- The lodge kiosk screens under `src/app/(lodge)` are not member routes and
  still show the default tab title.
- The "Enter your details" card title on `/join/apply` is still unclassified,
  like the rest of the public website's card titles. Card-title classification
  is tracked in #5216. Superseded by #5216 below.

## #5218 Headings Inside the Lodge Instructions (2026-11-21)

Static fix, finishing the instructions item #4951 left open. An H1 an admin
writes in the lodge instructions is now rendered as an H2, as a notice body's
already is, on `/lodge-instructions`, `/hut-leader-instructions`, the lodge
kiosk's instructions section and the lobby display's rules card, so none of
them gains a second level-1 heading. The demoted heading is drawn at heading-2
size; nothing else changes. Correction: the lobby display had no level-1
heading at all until #5345 gave it one; the other screens each keep their own.
The stored instructions and the admin editor keep the H1 as written. Pinned by
`src/app/__tests__/instruction-screen-headings.test.tsx`, which renders each
screen from a stored document holding an H1. Since #5345 each source those
screens read is pinned too: the three instruction routes
(`/api/lodge-instructions`, `/api/lodge/instructions` and
`/api/lodge/instructions/preview`) and the lobby display state each have a
test that the same stored H1 comes back with no level-1 heading, in
`lodge-instructions.test.ts`, `lodge-instructions-preview-route.test.ts` and
`lodge-display-state.test.ts` under `src/lib/__tests__/`. Superseded by #5345
below, which nests the headings one level lower and pins the levels.

## #5216 Member card titles as headings (2026-11-22)

Static fix, the first of seven pull requests that sweep the card titles #4951
left unclassified. Each swept title is now a level-2 heading under its page's
one level-1 heading, so a screen-reader user can reach it from the heading
list. Nothing looks different: `CardTitle` draws the same element and classes
and adds `role="heading"` and `aria-level="2"`.

- **Swept.** 21 card titles in 14 files, each given `headingLevel={2}`: Stay
  Details, Guests and Payment in `booking-editor.tsx`; the eight cards of the
  Edit Booking panel in `src/components/edit-booking/` (dates, guests, account
  credit, price summary, admin override, admin request, the finished-stay
  correction, and promo codes, which has four titles); the guest-consent card's
  question and its two answers; "Admin tools", "Additional payment
  outstanding" and "Confirm pending guests now" on `/bookings/[id]`; and
  "Enter your details" on `/join/apply`.
- **Census.** `card-title-classification-census.test.ts` now fails an
  unclassified title in those 14 files and under `src/app/(website)/` (and,
  since #5372, anywhere under `src/components/website/`), and
  `UNCLASSIFIED_BASELINE` falls from 252 to 231, the 21 titles swept. All 231
  that remain are on admin and finance screens, still swept by area, each
  sweep lowering the baseline.
- **Outline helper.** `src/lib/__tests__/support/heading-outline.ts` is the one
  definition of the two outline checks: exactly one named level-1 heading, and
  no heading more than one level deeper than the one before it.

Pinned by `src/app/__tests__/booking-detail-card-headings.test.tsx` (the
officer's cards and the guest-consent card's three states on `/bookings/[id]`),
`src/components/edit-booking/__tests__/heading-outline.test.tsx` (the booking
editor and the Edit Booking panel in seven states) and
`src/lib/__tests__/support/heading-outline.test.tsx` (the helper's own six
cases). `src/app/__tests__/join-apply-state-headings.test.tsx` also asserts
that "Enter your details" is level 2 and that no state skips a level.

Stated limits:

- The booking-detail and edit-booking tests render the real cards under a
  hand-written `<h1>Booking Details</h1>`, not the real async `/bookings/[id]`
  page, so they would not notice a second level-1 heading added to that page.
  Since #5372 `issue-2779-draft-pickup-card.test.ts` reads the page's own file
  and fails unless it holds exactly one level-1 heading. It reads that file
  only, not the components the page renders.
- On the public website the census forbids an unclassified title under two
  folders: `src/app/(website)/`, the pages, which hold no card title, and,
  since #5372, `src/components/website/`, the cards those pages draw. A card a
  website page takes from any other folder is forbidden only if that folder is
  one of the member-facing roots or the file is on the census's list.
  Otherwise only the baseline count holds it.
- These are DOM-level checks of roles and levels. A real screen-reader
  walkthrough stays a human manual-QA task, as in the earlier sections.

## #5216 Finance card titles as headings (2026-11-28)

Static fix, the second of the seven card-title sweeps. Every card title on the
Finance screens now says whether it is a heading, so the heading list a
screen-reader user navigates by matches what the screen shows. Nothing looks
different.

- **Swept.** 33 card titles. On `/finance`, the view card, the trend, mix and
  status cards and the ratio explorer's three cards are level 2 under the
  workspace's h1; a KPI card's large figure is not a heading. On Payments,
  Subscriptions and Reports, the summary figures' labels are not headings and
  every other card is level 2; the refund queue's three cards on Payments are
  level 2. On Refunds & Credits, each request card is level 3 inside its "Refund
  Appeals" or "Manual Credit Approvals" section. On Xero Sync, Xero member
  grouping and a Xero record's page, every card is level 2. The compact Xero
  Activity tab on a member's page is not a heading: its tab already names it.
- **Xero Sync's collapsible sections.** Each section's title sat inside its
  toggle button, where a heading role is dropped. The level-2 heading now wraps
  the button, as the ARIA disclosure pattern does, named by the title alone;
  sub-headings such as "Targeted force sync" are level 3 inside their own
  section. The account-mappings sub-headings move from h4 to h3, so they no
  longer skip a level.
- **The `/finance` error screen.** The workspace layout already shows the
  screen's h1, so the error boundary's "Something went wrong" is now an h2
  under it rather than a second h1. `ROUTE_GROUP_BOUNDARIES` records which
  layout owns its h1 (`layoutOwnsH1`), and `route-group-boundaries.test.ts`
  fails if that disagrees with the layout file.
- **Census.** `UNCLASSIFIED_BASELINE` falls from 231 to 198. An unclassified
  title is now refused under `src/app/(admin)/admin/finance/`,
  `src/app/(finance)/`, `src/components/finance/`, the Finance pages' folders
  from before the admin hubs move (each checked against the hub registry), and
  in the four shared refund and Xero activity components.

Pinned by a `heading-outline.test.tsx` beside each screen: `/finance`
(loaded as viewer and manager, empty, no ratio data, loading, error), Payments,
Refunds & Credits, Subscriptions and Xero Sync (each loading, loaded for an
editor and for a view-only officer, empty or not connected, error), and a Xero
record page; Reports and Xero member grouping in their existing page tests.

Stated limits:

- `/finance`'s workspace layout is an async server component, so its tests
  render the real page and boundaries under the layout's h1 written out by
  hand. `route-group-boundaries.test.ts` reads the layout file itself.
- A print-only title (`hidden print:block`) is out of the screen outline because
  it is `display: none` on screen; the tests supply that one Tailwind rule to
  jsdom.
- The Xero Setup wizard places its cards and sections at level 2 beside each
  step's h2 rather than inside it, as its existing "Tax categories" card
  already did. The outline is valid but flatter than the page's layout.
- These are DOM-level checks of roles and levels. A real screen-reader
  walkthrough stays a human manual-QA task.

## #5216 Bookings card titles as headings (2026-11-29)

Static fix, the third of the seven card-title sweeps. Every card title on the
admin Bookings and Fees & booking rules screens now says whether it is a
heading. Nothing looks different.

- **Swept.** 34 card titles. Bed Allocation's four cards; Book on Behalf's
  Select Dates, Add Guests and Booking Summary cards; each request card on all
  four Booking Requests tabs; the Booking Policies hub's link cards and every
  card on its six policy pages, including their "Could not load" and "uses the
  club-wide rules" cards; Age Groups' two cards; the joining, annual membership
  and family billing panels on Fees; each code's card and the add/edit form on
  Promo Codes; and the Member guests card on Bookings Setup. All are level 2
  under the page's h1. The promo redemptions report's stat labels are not
  headings: each is a small label over its figure.
- **Skipped levels.** The Booking Summary's "Guests", and each row's name in
  the Booking Periods and Minimum Stay lists, move from h4 to h3, so none skips
  a level under its level-2 card. The app styles h3 and h4 alike.
- **Promo Codes while loading** had no h1. It now has a visually hidden "Promo
  Codes" h1 until the list arrives.
- **Census.** `UNCLASSIFIED_BASELINE` falls from 198 to 164. An unclassified
  title is now refused under `src/app/(admin)/admin/booking-desk/`,
  `src/app/(admin)/admin/rules/`, `src/components/admin/booking-policies/`,
  `src/components/admin/booking-requests/`, the Bookings and Fees & booking
  rules pages' folders from before the admin hubs move (each checked against
  the hub registry), and in `member-guest-settings-card.tsx`.

Pinned by a `heading-outline.test.tsx` beside each screen: Bed Allocation
(loading, loaded for an editor and a view-only officer, no rooms, error), Book
on Behalf (each step), Booking Requests (each tab with a request for both
kinds of officer, and empty), the Booking Policies hub and its six pages
(loading, loaded for both kinds of officer, failed, a lodge with no
cancellation override), Age Groups, Fees, Promo Codes (including the add form
and the redemptions report) and Bookings Setup.

Stated limits:

- The Bookings Setup hub's link cards are drawn by the shared `AdminHubPage`,
  which eight hub pages use. It is left to a later sweep, so those cards are
  not headings yet.
- Book on Behalf's tests wrap the real calendar and guest form with a shortcut
  button rather than driving the calendar grid; the Booking Policies tests
  swap the lodge-scope picker for a native select. Neither stand-in draws a
  heading.
- These are DOM-level checks of roles and levels. A real screen-reader
  walkthrough stays a human manual-QA task.

## #5216 Membership card titles as headings (2026-11-30)

Static fix, the fourth of the seven card-title sweeps. Every card title on the
admin Membership screens now says whether it is a heading. Nothing looks
different.

- **Swept.** 36 card titles. Committee's three cards; Deletion Requests' two
  queues; each application's card on Applications; Induction's two cards and
  Induction Settings' two; Subscription Lockout's four; all level 2 under the
  page's h1. On Family Groups and Cancellation Requests the tab already draws a
  level 2, so the two queue cards on each, the new-group form and the group
  editor are level 3. The member page's twelve titles, across eleven cards,
  are level 3 under their group. Four titles are not headings: the three counts on the Family Groups
  suggestions tab are figures, and each Member fields card's title is the
  label of its checkbox.
- **Skipped and misplaced levels.** The member page's eight groups were h3
  straight under the h1; each is now an h2, and the Subject access report moves
  from level 2 to level 3 beside the other cards. Sub-headings inside a level-3
  card move from h3 to h4: the committee assignment form and each assignment,
  Seasonal Membership's three booking counts, the family-group editor's two
  sections, and each cancellation request. Committee's role and assignment
  forms move from h2 to h3, so they sit under their card rather than beside
  it. The app styles these levels alike.
- **Missing h1.** Member fields while loading, and the member page while
  loading, when the member is not found and when the read fails, had no h1.
  Each now has a visually hidden one: "Member fields", and the page's registry
  name, "Member".
- **Census.** `UNCLASSIFIED_BASELINE` falls from 164 to 128. An unclassified
  title is now refused under `src/app/(admin)/admin/membership/`,
  `src/components/admin/family-groups/`, the Members hub pages' folders from
  before the admin hubs move (checked both ways against the hub registry: each
  is a moved page's old folder, and every moved page's old folder is listed),
  and in the seven shared committee, family-group, induction and subscription
  cards the census lists.

Pinned by a `heading-outline.test.tsx` beside each screen, each covering
loading, loaded for an editor and a view-only officer, and a failed read:
Committee (and each form open), Induction and Induction Settings (and an empty
register; the register draws the same for both officers, so it has one loaded
case), Subscription Lockout (and an officer with Membership access only,
one with none, and the rule preview open), Deletion Requests and Applications
(and empty), Member fields (and while editing), Family Groups (both tabs,
empty, the new-group form, and the editor loading, open and failed),
Cancellation Requests (both tabs, and empty queues) and the member page (not
found, groups collapsed, every group open for a Full Admin and for a view-only
officer, a single-lodge club, every card's read failed, a seasonal membership
change previewed, the committee form open).

Stated limits:

- Dialogs are not outline-tested, as in the earlier sweeps: a modal dialog
  hides the page behind it and carries its own title. That includes the member
  page's Family Group Editor dialog, where the editor's level-3 title sits
  under the dialog's level-2 title.
- The members list, Merge, Membership Setup, Membership Types, Subscription
  Categories and the induction print sheet hold no card title of their own and
  gain no outline test here. Membership Setup's link cards are drawn by the
  shared `AdminHubPage`, left to a later sweep as the Bookings entry records.
- Three of those untested screens still have no h1 in some states, as before
  this sweep: Membership Types and Subscription Categories while they load,
  and the induction print sheet while it loads and when its read fails.
  `INV-PUB-006` records them as limits. Superseded by the Club settings and
  setup entry below (#5729).
- A collapsed group on the member page puts its one-line preview inside its
  h2, so a screen reader hears the preview as part of the heading's name. That
  is how the group header was built before this sweep; only its level changed.
- These are DOM-level checks of roles and levels. A real screen-reader
  walkthrough stays a human manual-QA task.

## #5216 Website, Messages and System card titles as headings (2026-11-30)

Static fix, the fifth of the seven card-title sweeps. Every card title on the
admin Website, Messages & email and Support & system screens, and on the admin
home, now says whether it is a heading. Nothing looks different.

- **Swept.** 47 card titles. Level 2 under the page's h1: Club Identity's
  three untouched cards, Page Content's two, Mountain Conditions' cache card,
  Image Manager's Directories, Site Style's two, each Site Banners group and
  Site Content section; Communications' two, Member notices' three groups,
  the notice page's Read status, each hub card on Notifications & Email, each
  admin on Recipients, the message board's Retention; the AI assistant's four,
  Backups' four, Issue Reports' Reports, Stuck States' Operator Queue and its
  three refund cards; the dashboard's Handovers this week; and each card of
  the shared hub grid on a hub page. Level 3 one section deeper: each page
  card inside Editable Pages, Mountain Conditions' three cards inside the
  cache card, the dashboard's five Quick Actions under that h2, and the hub
  grid's cards under System Health's Integration readiness h2 (the grid now
  takes its level from its caller). Four titles are not headings: the
  dashboard's four officer key cards are a figure and its label inside a link.
- **Page title.** The notice editor's card is the whole of New notice and the
  notice page, so its title ("New notice", "Edit notice") is the h1, and
  "Notice not found" is the h1 when the notice is missing or fails to load.
- **Misplaced level.** Site Style's wizard step heading ("Colours" and so on)
  moves from h2 to h3, inside the wizard's card beside the h3 previews. The
  app styles these levels alike.
- **Missing h1.** The notice page while it loads, and System Health when its
  read answers with no payload, had no h1. The notice page now has a visually
  hidden one, the page's registry name "Member Notice"; System Health shows its
  usual "System Health" title.
- **Census.** `UNCLASSIFIED_BASELINE` falls from 128 to 81. An unclassified
  title is now refused under `src/app/(admin)/admin/website/`, `messages/`,
  `system/` and `dashboard/`, those hubs' page folders from before the admin
  hubs move (checked both ways against the hub registry), and in the nine
  shared files the census lists.

Pinned by a `heading-outline.test.tsx` in each area's folder: Website (the hub,
Club Identity, Page Content, Mountain Conditions and Image Manager loading,
loaded and failed; Site Banners and Site Style for an editor and a view-only
officer; Site Content), Messages (the Notifications & Email hub, Recipients
with and without roster access, Communications, Member notices, New notice,
the notice page loading, loaded for both officers, missing and failed, the
message board for both officers), System (AI assistant in each key state,
Backups, Issue Reports, Stuck States with and without Finance access, System
Health loading, failed and empty) and the admin home (a Full Admin with a
handover and queue work, and an overview-only officer).

Stated limits:

- Dialogs are not outline-tested, as in the earlier sweeps.
- Email Messages, Booking Messages, Delivery Rules, Audit Log, Background Jobs,
  Email Deliverability, AI Diagnostics, AI Connections, Backups setup and the
  route-error test page hold no card title of their own and gain no outline
  test here. System Health's loaded checks are not outline-tested; its
  readiness section is.
- A heading inside a link: the dashboard's Handovers this week card is one
  link, so its h2 is part of the link's name, as the card was built.
- These are DOM-level checks of roles and levels. A real screen-reader
  walkthrough stays a human manual-QA task.

## #5216 Lodge card titles as headings (2026-12-02)

Static fix, the sixth of the seven card-title sweeps. Every card title on the
admin Lodge hub (`/admin/lodge-ops`), Lobby Display included, now says whether
it is a heading. Nothing looks different.

- **Swept.** 59 card titles. Level 2 under the page's h1: Lodges' form and
  Lodge properties; a lodge's page's Identity, Capacity, school hut leaders,
  Lobby display, Member roster, Central lodge and area cards; each setup
  wizard step and its finish card; Rooms & Beds' three and Allocation
  preferences; Chores' form and each time-of-day group; the Chore Roster's two;
  Hut Leaders' new-assignment form and unassigned nights; Work Parties' form
  and each event; Lockers' three; each Lodge Kiosk account and Add a kiosk
  account; each Lodge Instructions document; the four Lodge Maintenance tabs'
  cards and the newly made sign; the Lobby Display hub's guided-setup card
  and Devices', Layouts', Templates', Reference's and the builder's cards. One
  title is not a heading: the Other lodges list's card, which repeats the
  "Other lodges" h2 just above it.
- **Page title.** A lodge's Central lodge, Member roster and Lobby display
  settings pages are each one card, so its title is the h1.
- **Missing h1.** A lodge's page and its setup wizard while they load or when
  the lodge cannot be read, and the Central lodge and Member roster pages while
  they load or fail, had no h1. Each now has a visually hidden one: the
  registry names "Lodge" and "Lodge Setup", and the card's own title.
- **Misplaced level.** Lodge Maintenance's empty queue ("Nothing to deal with")
  moves from h2 to h3, inside the Reported faults card. Hut Leaders' form step
  h3s were under the page's h1 and now sit under the form's h2.
- **Census.** `UNCLASSIFIED_BASELINE` falls from 81 to 22. An unclassified
  title is now refused under `src/app/(admin)/admin/lodge-ops/`, the Lodge
  hub's page folders from before the admin hubs move (checked both ways against
  the hub registry), and in the eight shared files the census lists.

Pinned by three `heading-outline.test.tsx` files in
`src/app/(admin)/admin/lodge-ops/__tests__/`: Lodges (the list loading, loaded,
failed and with its form open; a lodge's page; the setup wizard step by step
with and without bed allocation, and loading and failed; the three settings
pages in every state), operations (Rooms & Beds, Chores, the Chore Roster, Hut
Leaders, Work Parties, Lockers, the Lodge Kiosk and Lodge Instructions loading,
loaded and failed; each Lodge Maintenance tab) and Lobby Display (the hub with
and without the lead card; Devices, Layouts, Templates, Reference and the
builder loading, loaded and failed).

Stated limits:

- Dialogs and the builder's zone drawer are not outline-tested, as in the
  earlier sweeps.
- Food Orders, Calendar, Display Setup, Display Preview, Print Roster and the
  Display Settings redirect hold no card title and gain no outline test here.
- The Rooms & Beds page is tested through its manager, which owns the page's
  h1; the server page around it only reads the officer's permissions.
- These are DOM-level checks of roles and levels. A real screen-reader
  walkthrough stays a human manual-QA task.

## #5345 Nested Instruction Headings and the Lobby Display's Heading (2026-12-02)

Static fix, the owner's three decisions of 22 Nov 2026 on #5345.

- **Lodge instructions.** Each screen shows a document under a level-2 section
  title, so an author's headings now nest below it: the shallowest heading the
  document uses renders as level 3 and deeper ones follow in step, clamped at
  level 6. A document that starts at Heading 2 skips no level, and a gap the
  author wrote (Heading 1 then Heading 3) stays one gap. The screens are
  `/lodge-instructions`, `/hut-leader-instructions`, the lodge kiosk and the
  lobby display's rules card. The kiosk's "Lodge Instructions" title, before
  only a styled button, is now a level-2 heading with the toggle inside it. The
  reader passes `headingPlacement: "underSectionTitle"` to the shared
  sanitiser; a notice body keeps `"underPageTitle"`, where only an H1 moves (to
  H2). The stored instructions and the admin editor keep what the author wrote.
- **Lobby display.** The lodge name in the header is the wall's one level-1
  heading, on every template and layout, and the rules and chores card titles
  are level 2 beneath it.
- **`/join/apply`.** "Household Members" and "Nominators" are level 3 under the
  "Enter your details" card title, and each "Household Member N" is level 4.

Pinned by `src/app/__tests__/instruction-screen-headings.test.tsx` (one test per
instructions screen; the reader pages' whole outline, and the kiosk and rules
card components' outlines below their section title),
`src/app/(lodge)/lodge/kiosk/__tests__/kiosk-instructions-heading.test.tsx` (the
kiosk page's h1 above the "Lodge Instructions" h2),
`src/app/display/__tests__/display-screen.test.tsx` (one h1, card titles and
instructions under it, for a template and for a layout) and
`src/app/__tests__/join-apply-state-headings.test.tsx`. The three instruction
routes and the lobby display state assert the level-3 and level-4 headings
through `src/lib/__tests__/support/stored-heading-one.ts`, and
`src/lib/__tests__/instruction-heading-styles-census.test.ts` checks that the
three instruction stylesheets style every level the sanitiser emits.

Limits: a display layout's authored body HTML is sanitised without a heading
placement, so an H1 an admin writes there still adds a second level-1 heading
to the wall. The display's loading, pairing and preview-denied screens have no
heading at all.

## #5216 Club settings and setup card titles as headings (2026-12-02)

Static fix, the last of the seven card-title sweeps. Every remaining card title,
on the Club settings and setup screens, now says whether it is a heading, and
`CardTitle` no longer compiles without one. Nothing looks different.

- **Swept.** 22 card titles. Level 2 under the page's h1: Access Roles'
  Editable Roles and Protected System Roles; Export & Import's Export and
  Import; each Modules card; Privacy & Retention's Retention settings; Login &
  Security's Password policy, Email sign-in link, Google sign-in and officer
  two-factor cards; the Integrations hub's Google Analytics card; Setup's
  Lodge settings card; Finance Setup's link cards; the Alpine Central Server
  setup's Connection and Shared data; video meetings setup's Meeting server
  and Host sign-in; and the integration wizard's card, which every setup
  wizard draws. Level 3: Privacy & Retention's dry-run preview groups under
  their h2, and Setup's hub cards and readiness checks under theirs. One
  title is not a heading: the Finance Report Mappings panel's, which repeats
  the accordion heading that opens it.
- **Missing h1.** Modules, Membership types and Subscription categories while
  they load, Export & Import for an officer who is not a Full Admin, and the
  induction print sheet while it loads or fails, had no h1. Each now has a
  visually hidden one with the page's name. This closes the three Membership
  screens the Membership sweep's review left open.
- **Census.** The unclassified count falls from 22 to zero, so
  `UNCLASSIFIED_BASELINE` and the census's lists of swept folders and shared
  files are gone: `headingLevel` is required by the type, and the census fails
  any title, anywhere, that omits it.

Pinned by a `heading-outline.test.tsx` beside each page: Access Roles,
Modules, Privacy & Retention, Login & Security, Setup and Membership types and
Subscription categories loading, loaded and failed; Export & Import for a Full
Admin and for an officer who is not one; Integrations with analytics off and
its card loading, loaded and failed; Finance Setup with the mappings closed,
open and loading or failed, and without finance access; the Alpine Central
Server and video meetings setup pages in each state they render; Google sign-in
setup loading, loaded, failed and verified; and the induction print sheet
loading, failed and loaded (`print-heading-outline.test.tsx`).

Stated limits:

- Dialogs are not outline-tested, as in the earlier sweeps.
- The Google sign-in wizard stands for the integration wizard shell; the
  Stripe, Xero, backups and Lobby Display wizards draw the same card and are
  not outline-tested separately.
- These are DOM-level checks of roles and levels. A real screen-reader
  walkthrough stays a human manual-QA task.
