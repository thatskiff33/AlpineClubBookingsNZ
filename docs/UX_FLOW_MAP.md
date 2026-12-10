# UX Flow Map

Audience: Developer, Agent, Operator.

Find a screen by area, then follow its journey. Routes identify screens; linked
operator and member guides own detailed tasks, permissions and screenshots.
This map does not redefine booking, payment or membership rules.

## Find an area

- [Public and member screens](#public-and-member-screens)
- [Admin: Home](#admin-home)
- [Admin: Bookings](#admin-bookings)
- [Admin: Fees & booking rules](#admin-fees--booking-rules)
- [Admin: Finance](#admin-finance)
- [Admin: Members](#admin-members)
- [Admin: Lodge](#admin-lodge)
- [Admin: Website](#admin-website)
- [Admin: Messages & email](#admin-messages--email)
- [Admin: Help & system](#admin-help--system)
- [Admin: Club settings](#admin-club-settings)
- [Shared screen patterns](#shared-screen-patterns)

Every admin area in the [coverage matrix](COVERAGE_MATRIX.md) has a screen
section below. Admin screens are grouped by hub, in menu order, and each
`Screen:` gives the hub address; the old address (`/admin/members`) still
opens the page.

The admin [command palette](guides/dashboard.md#find-any-page-fast-command-palette)
(Ctrl or Cmd + K) offers every screen below that is a page in its own right,
grouped by hub, to the admins who may open it. Detail, print, redirect,
testing and template-preview screens are reached from their list instead. A
lodge-scoped screen opened from it starts on the club’s first lodge.
Admin areas require their configured view permission; editing requires the
corresponding edit permission, and some actions require Full Admin. Hidden
modules and lodge scope can further limit what appears.

History links point to an archived snapshot of the previous map. New work
updates the relevant screen and guide; it does not append an issue diary.
The map has a word ceiling enforced by `docs:indexcheck`; detailed
rules belong in the linked references. See the [budget register](invariants/WORD_BUDGETS.md#screen-map).

## Public and member screens

### Home and sign-in

Screen: `/`, `/login`.

Journey: Browse club information, sign in, or follow account recovery. After sign-in, finish any required security or profile steps first. A saved passkey can also be the second step, beside the app or email code. Passkey sign-in opens no second page. The required profile step is the **Confirm member details** pop-up: nothing dismisses it, but its **Log out** is available in every state except while the final confirmation is saving, and leaves the step for the next sign-in.

[Guide](user-guide/your-account.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Membership application

Screen: `/join/apply`.

Journey: Fill in personal details and nominators, submit the application, and follow the emailed nomination and account-setup steps.

[Guide](user-guide/joining-the-club.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Member dashboard

Screen: `/dashboard`.

Journey: Read upcoming stays and account notices, then open a booking or choose Book a Stay. Next Stay, draft and Recent Bookings rows name a booking's lodge once a second lodge is active, and always for a booking at an archived lodge (`INV-CAP-039`). The Lodge Kiosk card offers Open Kiosk and, while the roster module is on, Who's at the lodge. Members see a Work Parties card listing upcoming work parties, when there is at least one; each opens its work party page. The Events card shows a work party once, and only to members.

[Guide](user-guide/README.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Book a Stay

Screen: `/book`.

Journey: Choose lodge and nights, add guests, review the price and rules, then confirm and follow the offered payment step. If a rule blocks the stay, use the available exception-request journey. A refused confirm, draft or waitlist join, or a Continue from the guests step that is stopped, moves the page and focus to the explanation above the steps, with any button that fixes it (or a link down to the Booking Officer request, when one is offered); a full lodge does the same with its waitlist offer. Work survives profile detours and refreshes in the same tab; expired dates are dropped. A Join Work Party visit does not bring back older kept work; once its dates are filled in it is kept itself, so a detour returns to the Join booking, and a Join that fills nothing in leaves the older work for the next visit. Submit, waitlist join, draft save, exception request, sign-out or Start again clears it.

[Guide](user-guide/booking-a-stay.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### My Bookings and booking detail

Screen: `/bookings`, `/bookings/[id]`.

Journey: Find a stay and open its detail. Review lodge, status, guests and amounts before paying, requesting a change or cancelling. Stay Details always names the lodge; list rows do once a second lodge is active, and always for a booking at an archived lodge (`INV-CAP-039`). Pending consent appears on the booking for an eligible invited member. **Download invoice** beside Edit Booking gives the booker and officers the invoice PDF ([Xero's or the app's](user-guide/paying-for-your-stay.md)), and an **Invoice and credits** card under Payment lists each Xero credit note raised against the booking with an app-records summary (also a **Download statement** PDF) and a plain-words line when the invoice in Xero does not show the latest change; a booking that may have more than one invoice asks the booker to contact the club for copies (an officer or admin on someone else's booking is told to check the club's accounts), and a guest on someone else's booking sees none of these.

[Guide](user-guide/changing-or-cancelling-a-booking.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Payment and booking outcome

Screen: Booking detail and its payment action, or an emailed payment link.

Journey: Open the booking, check the lodge it names (`INV-CAP-039`), inspect what is owed and choose an available payment method. Switching an unpaid card booking to internet banking asks for confirmation first, because the member cannot switch back to card. Read the resulting status before leaving; bank payments can remain pending while settlement is checked.

The card form and success message use the intent's server `chargedAmountCents`,
including for non-split bookings. `creditElection` on fresh, reused, already-paid
and the processing, superseded and below-minimum 409 responses explains the amount applied and any balance/price
shortfall. Credit-only completion waits for **Continue**, so both the wizard
and booking page let the member read the outcome before moving on. Recovery
messages disclose credit already applied without promising another card charge.

[Guide](user-guide/paying-for-your-stay.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Guest consent

Screen: Booking detail, including `#consent`, or the emailed response link.

Journey: Read the organiser, lodge, dates, your nights and response deadline. Accept or decline using the available controls; a refusal explains who can act if you cannot.

[Guide](user-guide/being-added-to-a-booking.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Waitlist and offers

Screen: My Bookings and the offered booking.

Journey: Join the waitlist for full nights, open an offer, and accept before its deadline. Check the booking status and any payment action afterward.

[Guide](user-guide/waitlist-and-offers.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Profile and account security

Screen: `/profile`.

Journey: Use the section rail to open personal details, sign-in security, notification preferences or privacy controls. Stage and save the relevant section. Privacy & Data downloads the member's own subject access file. Sign-in security lists saved passkeys and can add or remove one without changing the authenticator-app or email enrolment. A deletion request awaiting review, or an email change awaiting its link, stays shown in its section after a reload until it resolves.

[Guide](user-guide/your-account.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Connect an AI app

Screen: `/connect/authorize`; `/profile`.

[Guide](guides/mcp-server.md)

### Family and household

Screen: Family Group and Partner sections of `/profile`.

Journey: Request to join or create a family group, manage eligible dependants, or declare a partner. Review the relationship and billing implications before submitting.

[Guide](user-guide/managing-your-family.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Who’s at the lodge

Screen: `/lodge-roster`.

Journey: When enabled, open it from the dashboard's Lodge Kiosk card, choose the lodge card and read names and nights for the next 30 nights. Name visibility follows that lodge’s setting; contact and payment details are absent.

[Guide](user-guide/whos-at-the-lodge.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Message board

Screen: `/message-board`.

Journey: When enabled, read recent posts, page to older posts, or compose a message. Review whether sharing with other clubs is available and selected before posting.

[Guide](user-guide/the-message-board.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Work party page

Screen: `/dashboard/work-parties/{id}`.

Journey: Members only. Open a work party from the dashboard's Work Parties card or its calendar entry, read its nights, lodge, discount and description, then choose Join Work Party. That opens Book a Stay with the dates, the lodge and "I am attending a working bee" filled in; choose guests and pay as usual. A finished work party has no Join button.

[Guide](guides/work-parties.md#members-join-a-work-party) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Order food and food orders

Screen: `/food-order` and `/food-orders`.

Journey: When enabled, open Order food from the dashboard, choose the lodge (only those the member may book) and needed-by date, add item lines (description, quantity and type, such as 2 Loaves), then send. Food orders lists your orders. Committee and Lodge Operations admins see every order, and a current hut leader the orders at their lodge; hut leaders at that order's lodge and Lodge Operations edit admins tick items received as they arrive (the order closes on the last) or record its price. The totals panel adds a By year breakdown, earlier years collapsed under Previous years. An emailed link pins its order at the top.

[Guide](guides/food-orders.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Home

### Admin Dashboard — dashboard

Screen: `/admin/dashboard`.

Shows: Attention cards for the officer work queues the sidebar's Needs Attention section lists, with the same numbers; headline statistics; recent bookings and quick-action links. A count that failed to load is named above the cards.

Journey: Scan attention cards, follow a queue, or use a quick action to open its screen. The sidebar's counts refresh on each admin page change, on returning to the tab and after a queue decision, and offer Retry when they fail.

[Guide](guides/dashboard.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Bookings

### Bookings — booking-desk

Screen: `/admin/booking-desk`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Bookings — bookings

Screen: `/admin/booking-desk/bookings`.

Shows: A filterable booking list and calendar with status pills; booking detail holds the stay, party, status and next actions.

Journey: Filter the list, open a booking, and inspect its dates, guests and status before acting.

[Guide](guides/bookings.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Booking Requests — booking-requests

Screen: `/admin/booking-desk/booking-requests`.

Shows: Four request queue tabs, each with its pending count across every page, and request details with their current status and actions. Each queue pages 25 rows with a "Showing 1–25 of 40" total line; pending filters list the oldest first (INV-OPS-020). A deep link to one booking or request pins it above the page when it is elsewhere.

Journey: Open on the first tab with pending work (Approvals when none), open a request, inspect the proposed stay, and use its available actions.

[Guide](guides/booking-requests.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Booking Requests — booking-approvals

Screen: `/admin/booking-desk/booking-approvals`.

Shows: A redirect into the shared request queue’s Approvals tab.

Journey: Follow the redirect into the Approvals tab of Booking Requests.

[Guide](guides/booking-requests.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Booking Requests — booking-change-requests

Screen: `/admin/booking-desk/booking-change-requests`.

Shows: A redirect into the shared request queue’s Changes tab.

Journey: Follow the redirect into the Changes tab of Booking Requests.

[Guide](guides/booking-requests.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Book on Behalf — book

Screen: `/admin/booking-desk/book`.

Shows: The booking wizard with an officer-selected booking owner.

Journey: Choose a member, lodge, dates and guests; review the booking before submitting.

[Guide](guides/book.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Import Paid Bookings — booking-import

Screen: `/admin/booking-desk/booking-import`.

Shows: Import batches and their totals; each batch's page has Reverse batch.

Journey: Upload, map columns, check the preview's totals, then Import.

[Guide](guides/moving-in.md#7-future-bookings-import-prepaid-stays)

### Bed Allocation — bed-allocation

Screen: `/admin/booking-desk/bed-allocation`.

Shows: A lodge-and-night board of guests, rooms, beds and allocation state.

Journey: Choose lodge and nights, inspect guests and beds, preview moves or removals, then apply.

[Guide](guides/bed-allocation.md) · [History](UX_FLOW_HISTORY.md#reviewed-bed-allocation-moves-2595)

### Waitlist — waitlist

Screen: `/admin/booking-desk/waitlist`.

Shows: Queued bookings, offers and their status.

Journey: Inspect queued stays and offers, open the booking, and use the available queue actions.

[Guide](guides/waitlist.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Fees & booking rules

### Fees & booking rules — rules

Screen: `/admin/rules`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Fees — fees

Screen: `/admin/rules/fees`.

Shows: Consolidated fee sections with their own permission requirements.

Journey: Review the relevant fee section; stage changes using its permission controls.

[Guide](guides/fees.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Fees — fee-configuration

Screen: `/admin/rules/fee-configuration`.

Shows: A redirect to the shared fee editor.

Journey: Follow the redirect to the consolidated Fees screen.

[Guide](guides/fees.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Seasons — seasons

Screen: `/admin/rules/seasons`.

Shows: Season date ranges and lodge rates.

Journey: Choose a lodge and season, inspect dates and rates, and stage changes.

[Guide](guides/seasons.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Age Groups — age-tier-settings

Screen: `/admin/rules/age-tier-settings`.

Shows: Age-tier labels, boundaries and guest eligibility settings.

Journey: Review age boundaries and labels before changing how guests are classified.

[Guide](guides/age-tier-settings.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Promo Codes — promo-codes

Screen: `/admin/rules/promo-codes`.

Shows: Promotion codes, validity windows and redemption limits.

Journey: Inspect a promotion’s dates and limits before creating or editing a code.

[Guide](guides/promo-codes.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Booking Policies — booking-policies

Screen: `/admin/rules/booking-policies`.

The Cancellation section includes club-wide reminder and policy-exception hold
timings. Choose Edit, adjust days, then Save or Cancel; existing requests keep
their stamped hold deadlines.

Shows: Booking rules and cancellation-policy settings.

Journey: Review booking rules and cancellation policies before staging a change.

[Guide](guides/booking-policies.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Bookings Setup — bookings-setup

Screen: `/admin/rules/bookings-setup`.

Merged in (#4796): `/admin/setup/booking-rules` redirects here.

Shows: Cards linking to the booking configuration screens, each shown only to an admin who can open it, and the Member guests settings card.

Journey: Open the relevant setup card for policies, seasons, age groups, promo codes, rooms and beds, or booking copy.

[Guide](guides/bookings-setup.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Finance

### Finance — finance

Screen: `/admin/finance`.

Shows: Pages in this hub the officer can already open, each with its queue count. The Finance link in the top bar opens the separate finance workspace (`/finance`).

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Payments — payments

Screen: `/admin/finance/payments`.

Shows: Payment records, statuses and links to related bookings.

Journey: Filter payments, open a record, and inspect its booking and provider status. On **Money to settle**, a refund handed to the treasurer because its card payment is disputed offers **Reduce by lost dispute** when the dispute was lost for part of it: the confirmation states what the refund was, what it is reduced by and what is still owed, and the task stays open for the rest (#4516). The same holds for a booking change's refund held by a dispute; lost money is counted once across a payment's refunds, oldest first, and a row with lost money set against it offers no **Mark paid back** (`INV-PAY-157`). A cancelled imported booking's refund also offers **Give as account credit** (#5005, `INV-PAY-165`).

[Guide](guides/payments.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Internet Banking — internet-banking

Screen: `/admin/finance/internet-banking`.

Shows: Bank-payment instructions and configuration.

Journey: Review bank-payment configuration and the instructions members will see.

[Guide](guides/internet-banking.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Refunds & Credits — refund-requests

Screen: `/admin/finance/refund-requests`.

Shows: Refund requests with booking context and decision controls, paged 25 rows with a total line (INV-OPS-020). A credit approval shows the account the requester chose.

Journey: Open a request, inspect the booking and amounts, then use the permitted decision action.

[Guide](guides/refund-requests.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Subscriptions — subscriptions

Screen: `/admin/finance/subscriptions`.

Shows: Subscription billing records and statuses.

Journey: Filter subscription records and open the member or billing record for details.

[Guide](guides/subscriptions.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Reports — reports

Screen: `/admin/finance/reports`.

Shows: Financial summaries, period filters and exports.

Journey: Choose a report, set the period and filters, then inspect or export the result.

[Guide](guides/reports.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### GST — gst

Screen: `/admin/finance/gst`.

Shows: GST periods, return records, and Stripe fee GST.

Journey: A Full Admin adds, edits or deletes a period and sets Stripe fee GST.

[Guide](guides/gst.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Xero Sync — xero

Screen: `/admin/finance/xero`.

Shows: Connection setup, the health snapshot (including credit used in Xero outside the app), tax category mapping, accounting operations and failure details.

Journey: Inspect connection and operations status; open a failed item to follow its documented recovery.

[Guide](guides/xero.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Xero Unallocated Payments — xero

Screen: `/admin/finance/xero/unallocated-payments`.

Shows: overpayments and prepayments with balance, member and contact link; failures; mismatches (#5204).

Journey: Read the list; finance edit refreshes, or converts one to credit for approval.

[Guide](guides/xero.md#unallocated-payments) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Members

### Members — membership

Screen: `/admin/membership`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Members — members

Screen: `/admin/membership/members`.

Shows: A searchable member list and individual membership records.

Journey: Search, filter or bulk-select members, open a profile, and use its permitted actions. From a profile's Lifecycle & Deletion section, a Full Admin downloads subject access reports (that member, anyone by email, a non-member guest by name) and unarchives an archived member (#5540). Merge preview and execution failures take focus and scroll into view.

[Guide](guides/members.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Applications — member-applications

Screen: `/admin/membership/member-applications`.

Shows: Applications, nomination progress and officer decisions. The list pages 25 rows with a "Showing 1–25 of 40" total line; Pending admin lists the oldest first (INV-OPS-020).

Journey: Review an application and its nominations, then approve or reject. Action failures take focus and scroll into view; successes are announced and brought into view.

[Guide](guides/member-applications.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Cancellation Requests — membership-cancellations

Screen: `/admin/membership/membership-cancellations`.

Merged in (#4796): a Requests tab and a Settings tab (`?tab=settings`); `/admin/membership-cancellation` and `/admin/setup/cancellation` redirect to the Settings tab.

Shows: The membership cancellation and archive review queues, each paged 25 rows with its own total line (INV-OPS-020); on the Settings tab, the cancellation copy and Xero handling.

Journey: Open a cancellation request and review its consequences before deciding it; or open Settings, from here or from Notifications & Email, to change the cancellation wording.

[Guide](guides/membership-cancellations.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Family Groups — family-groups

Screen: `/admin/membership/family-groups`.

Merged in (#4796): a Groups tab and a Suggestions tab (`?tab=suggestions`); `/admin/family-suggestions` redirects to the Suggestions tab.

Shows: Family memberships and billing relationships; on the Suggestions tab, suggested member relationships awaiting review.

Journey: Find a family, open its members, and review billing and relationship changes; or open Suggestions, inspect suggested relationships and decide whether to link them.

[Guide](guides/family-groups.md) · [Suggestions guide](guides/family-suggestions.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Induction — induction

Screen: `/admin/membership/induction`.

Shows: Member induction records and checklist progress.

Journey: Inspect member induction progress and open the relevant checklist.

[Guide](guides/induction.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Deletion Requests — deletion-requests

Screen: `/admin/membership/deletion-requests`.

Shows: Pending account-deletion requests and their review details.

Journey: Inspect a request and its member record before resolving it.

[Guide](guides/deletion-requests.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Committee — committee

Screen: `/admin/membership/committee`.

Shows: Committee roles and assignments, with role and assignment editors.

Journey: Inspect assignments; open Add or Edit Role and save the validated form.

[Guide](guides/committee.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Membership & Members setup — membership-setup

Screen: `/admin/membership/membership-setup`.

Shows: Cards linking to membership configuration.

Journey: Open the appropriate membership configuration card.

[Guide](guides/membership-setup.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Membership Types — membership-types

Screen: `/admin/membership/membership-types`.

Shows: Membership types and their eligibility and billing configuration.

Journey: Inspect a type, its eligibility and subscription settings before saving changes.

[Guide](guides/membership-types.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Member Fields — member-fields

Screen: `/admin/membership/member-fields`.

Shows: The club’s configurable member-field definitions.

Journey: Review the member fields collected by the club before changing their configuration.

[Guide](guides/member-fields.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Subscription Lockout — subscription-lockout

Screen: `/admin/membership/subscription-lockout`.

Shows: Lapsed-subscription rules, notifications, liability rule.

Journey: Review rules; preview a liability rule before saving.

[Guide](guides/subscription-lockout.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Subscription Categories — subscription-categories

Screen: `/admin/membership/subscription-categories`.

Shows: Subscription categories and their fee, the second billing axis alongside membership type.

Journey: Create or edit a category and its flat fee, then assign members from their profile.

[Guide](guides/subscription-categories.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Lodge

### Lodge — lodge-ops

Screen: `/admin/lodge-ops`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Lodges — lodges

Screen: `/admin/lodge-ops/lodges`.

Shows: The lodge list and each lodge’s settings and feature controls.

Journey: Choose a lodge, open its settings, and manage only that lodge’s configuration.

[Guide](guides/lodges.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Rooms & Beds — rooms-beds

Screen: `/admin/lodge-ops/rooms-beds`.

Shows: Lodge-specific rooms and beds, plus allocation preferences.

Journey: Choose a lodge, manage its room and bed inventory, and stage allocation preferences.

[Guide](guides/rooms-beds.md) · [History](UX_FLOW_HISTORY.md#bed-allocation-preferences-2593-relocated-2937)

### Lodge Kiosk — lodge

Screen: `/admin/lodge-ops/lodge`.

Shows: Lodge operational settings and kiosk entry points.

Journey: Inspect lodge operations and open the kiosk or related operational screen.

[Guide](guides/lodge.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Hut Leaders — hut-leaders

Screen: `/admin/lodge-ops/hut-leaders`.

Shows: Lodge-night leadership assignments and coverage.

Journey: Choose lodge and nights, inspect cover, and manage eligible assignments.

[Guide](guides/hut-leaders.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Chore Roster — roster

Screen: `/admin/lodge-ops/roster`.

Shows: A day roster including arrivals, departures and staged chore assignments.

Journey: Choose a lodge and day, inspect arrivals and departures, stage roster edits, then save or cancel.

[Guide](guides/roster.md) · [History](UX_FLOW_HISTORY.md#whole-roster-staged-editing-2586)

### Chores — chores

Screen: `/admin/lodge-ops/chores`.

Shows: The selected lodge’s chore inventory.

Journey: Choose a lodge, inspect its chore list, and stage chore changes.

[Guide](guides/chores.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Work Parties — work-parties

Screen: `/admin/lodge-ops/work-parties`.

Shows: Work-party dates, participation and attendance, and whether each is on the Events Calendar.

Journey: Inspect a work party, its participants and attendance before recording changes. Creating one adds it to the Events Calendar when that module is on; Add to calendar puts an older one there, says so in a status line that takes focus, and goes.

[Guide](guides/work-parties.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Lodge Instructions — lodge-instructions

Screen: `/admin/lodge-ops/lodge-instructions`.

Shows: Lodge instructions and supported content tokens.

Journey: Choose lodge content, preview the instructions, and save staged wording.

[Guide](guides/lodge-instructions.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Lodge Maintenance — maintenance-reports

Screen: `/admin/lodge-ops/maintenance-reports`.

Shows: Lodge faults, their descriptions and resolution state. Pages 25 reports; Open and In progress list the oldest first (INV-OPS-020).

Journey: Filter faults by lodge and status, inspect a report, then record the next action.

[Guide](guides/maintenance-reports.md) · [History](UX_FLOW_HISTORY.md#lodge-maintenance-reports-2780)

### Food Orders — food-orders

Screen: `/admin/lodge-ops/food-orders`.

Shows: The food officer email orders go to and the officer label.

Journey: Edit, change the address or label, then save or cancel.

[Guide](guides/food-orders.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Lobby Display — display

Screen: `/admin/lodge-ops/display`.

Shows: The lobby-display hub, device management, templates, layouts and previews.

Journey: Open Display Devices, Display Builder, Display Layouts, Display Templates or Display Reference from the display hub.

[Guide](guides/display.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Lockers — lockers

Screen: `/admin/lodge-ops/lockers`.

Shows: Lodge-scoped lockers, assignments and availability.

Journey: Choose a lodge, inspect lockers and assignments, and manage the selected locker.

[Guide](guides/lockers.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Events Calendar — calendar

Screen: `/admin/lodge-ops/calendar`.

Shows: Club events and the controls for managing them.

Journey: Choose a date range, inspect events, and open an event to manage it. A work party's entries show to members only and open read-only, with a link to Work Parties, where they are changed.

[Guide](guides/calendar.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Website

### Website — website

Screen: `/admin/website`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Site Appearance & Content — appearance

Screen: `/admin/website/appearance`.

Shows: Theme presets and links to club identity controls. The Club Identity sub-page (`/admin/website/appearance/identity`) also holds **Where members' data is held**, the hosting provider and data location the `{{data-hosting}}` token publishes.

Journey: Choose a preset or open the identity editor; preview before saving.

[Guide](guides/appearance.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Site Style — site-style

Screen: `/admin/website/site-style`.

Shows: Theme settings and their preview.

Journey: Preview the theme settings and save the staged appearance.

[Guide](guides/site-style.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Site Content — site-content

Screen: `/admin/website/site-content`.

Shows: Links to public content editors.

Journey: Open the relevant public-content editor from the hub.

[Guide](guides/site-content.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Page Content — page-content

Screen: `/admin/website/page-content`.

Shows: Editable public pages and supported authoritative tokens.

Journey: Choose a public page, edit supported content and tokens, then preview and save.

[Guide](guides/page-content.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Site Banners — site-banners

Screen: `/admin/website/site-banners`.

Shows: Public banner text and visibility settings.

Journey: Choose banner content and visibility, preview it, then save.

[Guide](guides/site-banners.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Image Manager — image-manager

Screen: `/admin/website/image-manager`.

Shows: Reusable content images and upload controls.

Journey: Browse images, upload an asset, and select it for the intended content.

[Guide](guides/image-manager.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Mountain Conditions — mountain-conditions

Screen: `/admin/website/mountain-conditions`.

Shows: The conditions content displayed on the public site.

Journey: Inspect the public conditions content, stage an update, and publish it.

[Guide](guides/mountain-conditions.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Messages & email

### Messages & email — messages

Screen: `/admin/messages`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Notifications & Email — notifications

Screen: `/admin/messages/notifications`.

Shows: Links to notification, recipient and email configuration.

Journey: Open the relevant notification settings or delivery screen from the hub.

[Guide](guides/notifications.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Communications — communications

Screen: `/admin/messages/communications`.

Shows: Member communication composition and audience selection.

Journey: Choose recipients, choose the kind of message (club notice or club newsletter; a live count shows who it reaches and who is left out) and compose a message; Send to Members opens a confirmation naming the recipient count, audience, kind and subject; confirm to send. Send history pages 25 sends, newest first (INV-OPS-020).

[Guide](guides/communications.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Member notices — notices

Screen: `/admin/messages/notices`.

Shows: Member notices, audiences and visibility controls.

Journey: Choose an audience, compose a notice, and review its visibility before publishing.

[Guide](guides/member-notices.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Message Board — message-board

Screen: `/admin/messages/message-board`.

Shows: Club messages, moderation controls and sharing problems.

Journey: Read club posts and use the moderation actions their role allows.

[Guide](guides/message-board.md) · [History](UX_FLOW_HISTORY.md#club-message-board-2994-epic-2992)

### Email Messages — email-messages

Screen: `/admin/messages/email-messages`.

Shows: Email templates, editable wording and supported tokens.

Journey: Choose a message template, inspect its tokens, and stage wording changes.

[Guide](guides/email-messages.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Booking Messages — booking-messages

Screen: `/admin/messages/booking-messages`.

Shows: Configurable booking-related messages.

Journey: Read the booking message settings, stage the wording, and save.

[Guide](guides/booking-messages.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Delivery Rules — notification-rules

Screen: `/admin/messages/notification-rules`.

Shows: Notification delivery policies and switches.

Journey: Choose a notification, review its delivery rules, and save staged changes.

[Guide](guides/notification-rules.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Recipients — notification-recipients

Screen: `/admin/messages/notification-recipients`.

Shows: Recipient assignments for club notifications.

Journey: Review the officers or addresses receiving each notification.

[Guide](guides/notification-recipients.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Help & system

### Help & system — system

Screen: `/admin/system`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### System Health — health

Screen: `/admin/system/health`.

Merged in (#4796): `/admin/setup/integrations` redirects to its Integration readiness section.

Shows: The provider setup pages (Xero, modules, email deliverability) as readiness cards, then component health and diagnostic results.

Journey: Inspect health checks and follow the documented recovery for a failing component.

[Guide](guides/health.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Issue Reports — issue-reports

Screen: `/admin/system/issue-reports`.

Shows: Reported problems, evidence and triage status.

Journey: Filter reports, open the evidence, and update the report status.

[Guide](guides/issue-reports.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Stuck States — stuck-states

Screen: `/admin/system/stuck-states`.

Shows: Operational incidents and guided repair actions.

Journey: Inspect flagged records and follow each one's documented recovery.
A signal over particular bookings lists them under it (at most 50, then "and N
more"), each linking to the booking; its **Open** link goes to that list, or to
Background Jobs for operations still retrying (#4959). Payment and money check
(#4910) lists need Finance and Membership view; unnamed-guest lists, Membership
view.
A card refund Stripe gave up on is settled on its row, never with a new Stripe
dashboard refund (#4368): **Paid another way**, or **Try the card again** after a
confirm dialog; a row a later Stripe refund covers reads "nothing left owed" and
offers only **Nothing left owed**, whose dialog names that refund. Each is
view-only without Finance edit.

[Guide](guides/stuck-states.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Background Jobs — background-jobs

Screen: `/admin/system/background-jobs`.

Shows: Scheduled jobs and their latest execution results.

Journey: Inspect schedules and recent runs before running an eligible job.

[Guide](guides/background-jobs.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Email Deliverability — email-deliverability

Screen: `/admin/system/email-deliverability`.

Shows: Email delivery results, retry controls, relay bounce-report secrets and the bounce mailbox.

Journey: Filter outcomes and inspect failures before retrying mail. A failed booking confirmation, pre-arrival reminder or guest payment link links to its booking for a fresh copy. Try again warns of possible duplicates.

[Guide](guides/email-deliverability.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Audit Log — audit-log

Screen: `/admin/system/audit-log`.

Shows: Searchable events with actor, category and affected record.

Journey: Filter events, open an entry, and follow the affected record.

[Guide](guides/audit-log.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### AI Diagnostics deployment and operator guide — ai-diagnostics

Screen: `/admin/system/ai-diagnostics`.

Shows: Access, provisioning, deployment and "Where your data goes".

Journey: Inspect diagnostic access and follow the deployment guide to provision it.

[Guide](ai-diagnostics/deployment.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### AI Help Assistant — ai-assistant

Screen: `/admin/system/ai-assistant`.

Shows: Assistant configuration, usage and spending controls.

Journey: Read usage and the spend cap before changing the assistant settings.

[Guide](guides/ai-help.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### AI app connections — ai-connections

Screen: `/admin/system/ai-connections`.

[Guide](guides/mcp-server.md)

### Database Backups — backups

Screen: `/admin/system/backups`.

Shows: Backup configuration, available backups and recovery controls.

Journey: Inspect backup status and follow the documented download or restore procedure.

[Guide](guides/backups.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Testing — testing

Screen: `/admin/system/testing/route-error`.

Shows: A development-only error-boundary probe.

Journey: Developer-only route-error probe; production returns Not Found. It is not an officer journey.

[History](UX_FLOW_HISTORY.md#journey-inventory)

## Admin: Club settings

### Club settings — settings

Screen: `/admin/settings`.

Shows: Pages in this hub the officer can already open, each with its queue count.

Journey: Open a listed page. Not Found while the hubs switch is off.

[History](UX_FLOW_HISTORY.md#journey-inventory)

### Setup — setup

Screen: `/admin/settings/setup`.

Shows: The installation setup hub and configuration cards.

Journey: Open the setup card for the configuration task you need, run a provider test, or update a step. No card links back to Setup itself; each sub-hub returns here by its Setup back link (#4968). Failed provider tests and step or finish actions take focus and scroll into view; finishing setup announces completion.

[Guide](guides/setup.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Modules — modules

Screen: `/admin/settings/modules`.

Shows: Feature switches and their setup prerequisites.

Journey: Review each module’s purpose and prerequisites before enabling or disabling it.

[Guide](guides/modules.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Login & Security — security

Screen: `/admin/settings/security`.

Shows: Sign-in and account-security configuration.

Journey: Inspect authentication controls and use the permitted security settings.

The page also shows the **Officer two-factor** card (policy and grace days; Full Admin saves after confirming
it is them) and, to a Full Admin, who has not set one up. A gated officer is
sent to `/login/enroll`; during grace a banner names the deadline. A Full
Admin resets a lost factor from the member's page.

[Guide](guides/security.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Access Roles — access-roles

Screen: `/admin/settings/access-roles`.

Shows: Role definitions and their permission assignments.

Journey: Inspect a role, review its permissions, then stage and save changes.

[Guide](guides/access-roles.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Personal-data retention schedule — privacy-retention

Screen: `/admin/settings/privacy-retention`.

Shows: Retention settings, eligible-record previews, the count of stay dietary notes the next run clears, and cleanup actions.

Journey: Preview eligible records before running the documented retention action.

[Guide](PRIVACY_RETENTION.md) · [History](UX_FLOW_HISTORY.md#privacy-and-retention-4457)

### Club Time Zone — club-time

Screen: `/admin/settings/club-time`.

Shows: The club timezone and the consequences of changing it.

Journey: Full Admin reviews the club timezone before saving a change.

[Guide](guides/club-time.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Club Currency & Locale — club-format

Screen: `/admin/settings/club-format`.

Shows: The club’s country, currency and related format settings.

Journey: Read the club format; Full Admin can review and change the format.

[Guide](guides/club-format.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Environment Safety — environment

Screen: `/admin/settings/environment`.

Shows: The installation’s declared environment and safety override.

Journey: Full Admin reviews environment identity and the controls for this deployment.

[Guide](guides/environment-role.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Export & Import (config transfer) — config-transfer

Screen: `/admin/settings/config-transfer`.

Shows: Configuration export and import controls.

Journey: Export configuration or inspect an import before applying it.

[Guide](guides/config-transfer.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Integrations — integrations

Screen: `/admin/settings/integrations`.

Shows: Provider connection cards and setup links.

Journey: Inspect provider cards and open the appropriate setup or status screen.

[Guide](guides/integrations.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Integrations — stripe

Screen: `/admin/settings/stripe/setup`.

Shows: The Stripe setup wizard and its verification results.

Journey: Open the setup wizard, review each connection step, and verify status.

[Guide](guides/integrations.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Integrations — google

Screen: `/admin/settings/google/setup`.

Shows: The Google sign-in setup wizard and connection verification.

Journey: Open the setup wizard, verify the sign-in credentials, and review connection status.

[Guide](guides/integrations.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Integrations — alpine-server

Screen: `/admin/settings/alpine-server/setup`.

Shows: Central-server registration and synchronisation status.

Journey: Review the central-server connection and its synchronisation state.

[Guide](guides/integrations.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

### Events Calendar — video-meetings

Screen: `/admin/settings/video-meetings/setup`.

Shows: Calendar-linked video meeting controls.

Journey: Open the linked calendar event and join or manage its video meeting.

[Guide](guides/calendar.md) · [History](UX_FLOW_HISTORY.md#journey-inventory)

## Shared screen patterns

### Admin navigation panels

Screen: every `/admin` page and the `/finance` workspace.

Shows: a sidebar panel for each role held — Admin (the full menu), Bookings,
Membership, Content, Finance or Treasurer — chosen from each role's permission
matrix, never its name. Staff pages drop Book and My Bookings from the top
bar, an Admin account that is not also a club member never sees My Bookings
there, and the sidebar leaves
both dashboards to the top bar. Who's at the lodge is a Lodge Kiosk card button
on `/dashboard`, not a top-bar link.

Journey: open a staff page on the first panel, or use the switcher's buttons
when more than one role gives a panel; the choice is remembered per browser. A
panel only narrows the per-item permission filter, so it never shows a link the
full menu would hide; other pages stay reachable through Ctrl K.

[Guide](guides/access-roles.md)

## Feedback Conventions

One rule for "did that work?" feedback, so the affordance is predictable on
every screen:

- **Toasts (sonner, mounted globally in `app-providers.tsx`)** for simple
  action confirmations and failures — a button was clicked, the action
  succeeded or failed, there is nothing further to read or fix in place
  (e.g. "Invitation sent", "Profile updated", "Banner deleted").
- **Inline `Alert` (`src/components/ui/alert.tsx`)** for persistent page state
  the user must act on in place: validation errors pointing at form fields,
  multi-step flow outcomes that carry next-step content (cancellation
  summaries, nomination confirmations), and long admin forms — pair those with
  the `use-scroll-to-feedback` hook so the banner is brought into view. Use its
  four variants (`info`/`success`/`warning`/`error`), each of which pairs a
  lucide icon with its text so status is never signalled by colour alone, and
  reads the semantic tokens so it adapts to dark mode. Prefer `Alert` over
  hand-rolled coloured banner `<div>`s.
- **Destructive confirmations** use `useConfirm()` from
  `src/components/confirm-dialog.tsx`, never `window.confirm`. Lint enforces
  it (`design-system/no-native-confirm`), with today's calls on a ratchet.
  The prompt names what it acts on and says what will change and what cannot
  be undone (#4973); when the server gains a side effect, the prompt that
  guards it changes in the same PR.

New code follows this rule; existing inline success panels are converted
opportunistically when a file is already being touched.

**An outcome is never a bare styled box (#4949).** A coloured `<div>` that
appears with the text already in it is not announced by every screen reader,
so a blind member can miss a declined card or a wrong sign-in code:

- **A failure** goes in `FocusedActionError`
  (`src/components/focused-action-error.tsx`): mounted empty with its own
  unique `id`, filled when the action fails, and focused. The message and the
  counter that re-fires it when the same failure repeats have one home,
  `useActionFailure` (`src/hooks/use-action-failure.ts`, #4975): `fail`
  records and counts, `clear` empties without counting. The setup wizards use
  it. Four older pages still keep the same pair by hand (Chores, Lockers,
  Lodges and Hut fees); they predate the hook and are unconverted, so new code
  uses the hook rather than a fifth copy.
- **A success or progress message** goes in a `StatusRegion`
  (`src/components/status-region.tsx`): a `role="status"` region mounted
  before the request, `sr-only` while empty, so only its text changes. It is the
  one home of that markup; do not hand-write another. An `Alert` that reports an
  action's outcome sits inside such a region, or its heading takes focus.
- **A form that disappears takes focus somewhere stable.** When an outcome
  replaces the control that had focus, move focus to the outcome, never leaving
  it on `<body>`: give the `StatusRegion` an `outcomeKey` (a counter the success
  path bumps), or give the result panel `tabIndex={-1}` and a ref and call
  `useFocusOnOutcome` (same file). The cancel booking flow is the worked
  example: one frame holds a status region and the error in every step, and
  focus moves to each step's heading, then back to **Cancel Booking**.
- **A field's own error** sets `aria-invalid` and is named first in
  `aria-describedby`, as the form layer below does.

Test a surface with `expectRecoveryAlertToHoldFocus` for a failure and
`expectToHoldFocus` for an outcome (both in `src/lib/__tests__/helpers/focus`),
and assert that the status region is the same element before and after the
action.

## Forms (#4467)

A form is built on the shared form layer: shadcn's Form primitives over
react-hook-form, validated by a zod schema (owner decision, 27 Oct 2026). The
layer decides three things once, so no form has to:

- **Each field's error is tied to its control.** `aria-invalid` is set while
  the field fails, and `aria-describedby` names the error first, then any id
  the caller passes, then the field's example, the order `FieldHint` fixed
  in #2257.
- **A failed submit is listed at the top of the form, and the list takes
  focus.** `FormErrorSummary` is a `role="alert"` that shows each error as a
  link that moves focus to its field. Focus moves only when a submit
  completes, never while the person types. Between submits its text never
  changes: an entry keeps the message it had at the submit and only
  disappears once its field is fixed. The inline message shows the field's
  current state.
- **The browser and the API route check the same rules.** The schema lives in
  `src/lib/forms/<name>-schema.ts`, imports nothing but `zod`, and is imported
  by the route and the form. `shared-form-schema-census.test.ts` fails a
  schema that either side stops using. `src/lib/club-theme-update-schema.ts`
  shares a schema between a route and a page the same way but predates this
  convention, so it sits outside `src/lib/forms/` and the census.

The committee page's **Add / Edit Role** form is the worked example: its
schema module is `src/lib/forms/committee-role-schema.ts`, and its form is
`src/app/(admin)/admin/membership/committee/_components/committee-role-form.tsx`.

### Building a form

1. **Write the schema** in `src/lib/forms/`. Keep each field's rule as a
   constant, and build from them the route's wire schema (or one per route:
   `POST` with its defaults, `PATCH` with every field optional and no
   defaults) and the form's schema. The form's schema takes what the controls
   hold and outputs the payload the route accepts; for example, an empty text
   box becomes `null`. Write each message as the fix ("Enter a role name"),
   because the summary shows it without the field's label.
2. **Parse with it in the route**, and answer a refusal the existing way:
   `{ error: "Invalid input", details: parsed.error.flatten() }` with a 400.
   New routes use this shape; the member routes' bare `fieldErrors` shape
   (`details: parsed.error.flatten().fieldErrors`, with a 422) is also read.
3. **Build the form** with `useZodForm(schema, { defaultValues })` from
   `src/hooks/use-zod-form.ts`. It also turns off react-hook-form's own
   focus-the-first-error, which would take focus back from the summary.
   Render `<Form {...form}>`, then a `<form noValidate>` with
   `<FormErrorSummary />` before the fields. Each field is a `FormField`
   whose `render` returns a `FormItem` holding `FormLabel`, `FormControl`
   around exactly one primitive (`Input`, `Textarea`, `Checkbox`…), then
   `FormMessage` and, for an example, `FormDescription`. Pass any further
   description id, such as a view-only reason, as `aria-describedby` on
   `FormControl`, not on the control: the control's own would replace the
   error's.
4. **Map the route's answer back.** In the `handleSubmit` callback, call
   `applyServerValidationErrors(form, response.status, body)` on a refusal.
   It acts only on a 400 or 422 whose `details` is zod's `flatten()` shape,
   read by `readValidationDetails`, the one reader of that shape. Field
   messages go on their fields; form-level ones, and any for a key the form
   does not render, show unlinked in the summary. It returns `false` for
   anything else (a 403, a 500, a 400 with no zod `details`): show the
   route's `error` as before, through the page's `role="alert"` banner and
   `useActionAttention`. Call it before the
   callback returns, because the summary takes focus when the submit
   completes.

A staged settings section keeps `useSectionEditState` and every rule in
[`ARCHITECTURE.md`](ARCHITECTURE.md#adminmember-layer) when it adopts the
layer.

## Error and loading screens per area (#4467)

When a page fails, the person stays in the area they were using. Every route
group has its own `error.tsx`, rendered **inside** that group's layout, so an
officer keeps the admin sidebar and a member keeps the member navigation; only
the failed page is replaced. All of them are the one shared screen,
`src/components/route-error.tsx`:

- **Something went wrong**, with focus moved to that heading so a keyboard or
  screen-reader user hears it.
- **Try again** re-fetches the page from the server and re-renders it (Next's
  `retry`), so a passing fault recovers without a reload and the URL is kept.
- A link back to the area's own landing page, not the browser's previous page,
  which may be the page that failed, another site, or nothing on a kiosk.
- The error is reported to Sentry with its digest and the area, like the root
  screen. The message and stack are never shown; a server error shows only
  **Error ID** (the digest), which matches the server log line.

| Area | Boundary | "Back" goes to | Loading state while a page streams in |
| --- | --- | --- | --- |
| Admin (`/admin/*`) | `(admin)/error.tsx` | `/admin` | Per page only: bookings, dashboard, members |
| Member area (dashboard, bookings, profile, …) | `(authenticated)/error.tsx` | `/dashboard` | Per page only: dashboard, bookings, book, booking detail, consent |
| Finance (`/finance`) | `(finance)/finance/error.tsx` | `/finance` | `(finance)/finance/loading.tsx` |
| Lodge kiosk (`/lodge/*`) | `(lodge)/error.tsx` | `/lodge/kiosk` | None: the kiosk and roster fetch their own data on the client (hardening review F36: "do not add there") |
| Sign-in, registration, recovery and token pages | `(public)/error.tsx` | `/` | None |
| Public website | `(website)/error.tsx`, `(website-dynamic)/error.tsx` | `/` | None |

Every loading state is the shared `src/components/route-loading.tsx`: a polite
`status` region with a visually hidden label ("Loading bookings…") and skeleton
blocks hidden from assistive technology, in the theme's tokens for light and
dark.

Only finance has a loading state for its whole area (`(finance)/finance`, its
one page). The other six route groups have none at their root, on purpose,
because a group-level `loading.tsx` changes what the server does, not only what
the person sees while waiting:

- **It starts the response before any page has decided anything**, so a page's
  own "not found" or redirect arrives as a 200 instead of a 404 or 307 (Next's
  `loading.md`, "Status codes").
- **It makes every dynamic page in the group prefetchable** (Next's
  `prefetching.md`): a page is prefetched as its link scrolls into view only
  when it has a loading boundary.

Each group's reason, recorded in `src/lib/route-group-boundaries.ts`:

- **Admin**: every sidebar link would prefetch its page, each one running the
  admin layout's guard and database loads on every admin page view; the
  page-level not-found and redirect answers would become 200s; and every admin
  end-to-end spec would meet the streaming double-render flake. Bookings,
  dashboard and members keep their own placeholders.
- **Member area**: pages decide 404s themselves (an out-of-audience notice must
  be a real 404). The slow member pages keep their own placeholders.
- **Lodge kiosk**: the kiosk and roster fetch their data on the client, so a
  placeholder would never show on a fresh load, and the roster's redirect to the
  kiosk would become a client-side one (hardening review F36: "do not add
  there").
- **Sign-in, registration and recovery**: `/login`, `/login/verify`,
  `/login/enroll`, `/register` and `/membership-cancellation/[token]` redirect
  from the page.
- **Public website, both groups**: forbidden by
  `scripts/ci/check-website-render-modes.mjs` (#2352, #2434), because a missing
  page would become a soft 404 that the page store then keeps.

`src/lib/__tests__/route-group-boundaries.test.ts` holds the tree to those
answers: it fails if a new route group arrives without an error screen and a
loading decision, or if a group with a reason gains a `loading.tsx` (anywhere
in the group, except the admin and member areas, whose per-page ones stay).

### A list or total that fails to load (#4961)

The screens above cover a whole page failing. A page that loads its own list
on the client can also fail on one read while the page itself is fine. That
failure is said in place, never shown as the list's empty state:

- The shared `src/components/admin/admin-load-error.tsx` replaces the empty
  state: a heading such as **Payments could not be loaded**, the reason, and
  **Try again**, which re-runs that read. It is an error alert
  (`role="alert"`), so a screen reader announces it. **Try again** keeps
  keyboard focus while it runs, and a polite status says it is trying again
  and, if it fails again, that the list still could not be loaded.
- The previous query's rows and totals are cleared, and summary figures are
  not drawn while the error shows, so no `$0.00` or zero count reads as a real
  answer.
- **Payments**: a refused filter (a 400 or 422) keeps its field message under
  **More filters** and also says above the table to check the filters, so the
  reason is visible with that panel closed. Any other failure is told above
  the table only, and clears an older field message.
- **Hut Leaders**: when the unassigned-nights check fails, the page says the
  nights could not be checked, because no amber card means every night is
  covered. While the assignments could not be loaded, the Confirm step says
  its overlap check is unavailable.
- **Subscriptions** and **Communications** send history follow the same rule.

Stated limits of the rule as built in #4961:

- Hut Leaders' per-month calendar overlay (red and covered nights) stays
  silent when its own read fails. The amber card, or its "could not be
  checked" error, is the page's statement about coverage.
- While the Hut Leaders assignments could not be loaded, the overlap check in
  the Confirm step has nothing to compare, so the step says it is unavailable.
  The server still refuses an overlap when the assignment is made.
- A 200 reply whose body is not the expected shape is the route's contract,
  not a load failure, and is out of scope. So are other admin pages, which join
  the rule when they adopt the shared component.

The rule is `INV-SSOT-007` in
[`invariants/single-source-of-truth.md`](invariants/single-source-of-truth.md#inv-ssot-007).

## Back-link convention (admin drill-down leaves) (#2046)

Admin hubs (`/admin/settings/setup`, `/admin/lodge-ops/display`, `/admin/website/appearance`, …) open a
landing page of cards; each card drills into a **leaf** page. Every admin
drill-down leaf must render the shared `BackLink`
(`src/components/admin/back-link.tsx`) to its parent so a user — especially on a
kiosk/touch screen where there may be no browser history — always has a
predictable way back:

- **Static-hub leaves** (the common case) link to their fixed parent hub, e.g.
  the Lobby Display leaves (`devices`, `layouts`, `templates`, `reference`,
  `setup`) return to `/admin/lodge-ops/display` and `preview` returns to
  `/admin/lodge-ops/display/templates`.
- **Dynamic-parent leaves** (the documented exception) sit under a parent that is
  itself a record or a caller-provided origin rather than a fixed hub — the
  per-lodge `/admin/lodge-ops/lodges/[id]/*` sub-pages, the member detail/merge pages, and
  the Xero record drill-down. `BackLink` already takes an arbitrary `href`/`label`,
  so these pass the resolved dynamic route (e.g. `/admin/lodge-ops/lodges/${id}` or a
  sanitised `returnTo`) — no separate component is needed. Ad-hoc `ArrowLeft`
  buttons/links are normalised onto `BackLink` so the affordance looks and behaves
  the same everywhere.

The rule is frozen by two enforcement suites. Statically renderable leaves (the
static-hub ones plus the async Xero record page) are asserted in
`src/lib/__tests__/admin-leaf-back-links.test.tsx`; the client-gated dynamic
leaves (lodge config/setup and member detail/merge, which fetch on mount) are
asserted in the companion RTL suite
`src/lib/__tests__/admin-drilldown-back-links-client.test.tsx`. When you add a
new admin leaf, add its `BackLink` **and** extend whichever suite fits its render
model, so a leaf that loses its back link fails the build.


## Related links

- [Coverage matrix](COVERAGE_MATRIX.md)
- [Member guide](user-guide/README.md)
- [Developer index](contributors/README.md)
- [Archived issue history](UX_FLOW_HISTORY.md)
