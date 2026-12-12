# Access Roles

Audience: Operator

## What it is

Where you define the **custom admin roles** your club can hand out — each role a
named bundle of permissions across the admin areas. Assigning a role to a member
(from **Admin → Members → Members**) is what gives them their admin access; this page
decides what each role can see and do. Find it at **Admin → Club settings → Access Roles** (`/admin/settings/access-roles`).

Only **Full Admins** see this sidebar entry and can reach the page. Editing a
role takes effect for every member holding it on their next request. See
[`ARCHITECTURE.md`](../ARCHITECTURE.md) (access roles / definitions) for the
underlying model.

## When you'd use it

- You want a committee member to manage bookings but never touch finance or
  member data — create a role with **Edit** on Bookings & Beds and **None**
  elsewhere.
- You're onboarding a treasurer and want a finance-only role.
- A role's remit changed and you need to widen or narrow what it can do.

## Step-by-step

### Create or edit a role

1. Go to **Admin → Club settings → Access Roles**. Each custom role
   shows its name, description, permission summary, and how many members hold it.

   ![Access Roles page listing custom roles with their permission matrix and member counts, plus the protected system roles](../images/admin/admin-access-roles.png)

2. Click **New role** (or the pencil to edit one). Give it a **name** and
   **description**, then set each admin area to **None**, **View**, or **Edit**
   in the permission grid.
3. Save. To remove a role, use the delete action — a role still assigned to
   members can't be removed until those members are moved off it.
4. Assign the role to people on **Admin → Members → Members**; this page only defines it.

### Preview admin as a role

A Full Admin can check what a role sees without changing anyone's roles.

1. In any admin page, choose a role under **Preview as role**.
2. Admin now shows only that role's menu and pages. A bar says which role you
   are previewing and when the preview ends (two hours after you started it).
3. Nothing can be changed during a preview. Saves, bookings, payments and kiosk
   actions are refused with "Preview is view only", including on the member
   and lodge pages, which show a short notice with an **Exit** button.
4. Choose **Exit** to stop. Signing out or signing in again also stops it.

Starting and stopping a preview are recorded in the audit log.

## Settings reference

Each custom role carries a name, a description, and a permission level per admin
area:

| Permission area | Covers |
| --- | --- |
| Admin Overview | The dashboard and cross-area overview |
| Bookings & Beds | Bookings, requests, beds, waitlist, seasons, promos |
| Membership | Members, applications, family links, memberships, inductions, communications |
| Finance | Fees, payments, subscriptions, refunds, Xero, reports |
| Lodge Operations | Hut leaders, rosters, chores, work parties, lodge settings, rooms/beds |
| Content | Page content, site chrome, banners, public images, site style |
| Support & System | Setup, modules, security, audit, health, notifications |

| Level | Meaning |
| --- | --- |
| None | No access to that area |
| View | Read-only |
| Edit | Full read/write |

**Protected system roles** — Full Admin (`ADMIN`), Lodge (`LODGE`), User
(`USER`), and Organisation (`ORG`) — are code-defined, shown for reference, and
can never be edited or deleted here.

**Two-factor**. Each custom role has a choice:

| Choice | Meaning |
| --- | --- |
| Default | Required when the role can edit Finance or Support & System |
| Required | Holders must use an authenticator app or a passkey |
| Not required | This role never makes anyone need one; another role still can |

Full Admin always needs one. See [Login & Security](security.md).

**Areas also decide who is emailed.** Every admin alert belongs to one of these
areas, and a role is only offered — and only ever sent — the alerts for the
areas it can **edit**. Giving a role Bookings edit is therefore what makes
booking-change and exception-request alerts reach it. See
[Recipients](notification-recipients.md) for the alert-to-area table.

**Areas also decide what AI Diagnostics can look up.** Any signed-in administrator
may open AI Diagnostics, but opening it grants nothing by itself: the server re-reads
the administrator's current areas on **every** question and on **every** lookup, and
offers only the tools their areas cover.

- General system evidence — diagnostics readiness, deployment/release, diagnostics
  spend, background-job health, system and security event correlation — needs
  **Support & System** at View.
- Domain diagnostics use their **own** area, not Support & System. Booking evidence
  needs Bookings at View; membership evidence needs Membership; payment, refund and
  Xero evidence needs Finance.
- Evidence that spans the audit trail *and* a business domain needs **both** — for
  example, correlating booking events needs Support & System **and** Bookings.
- A Full Admin holds every area, so they can investigate the whole case.

Where an area is missing, Diagnostics says so and names the permission required. It
never fills the gap from another source, and it never performs an action: it explains
the current state, identifies what is blocking it, and describes what an authorised
administrator would do next. A role change takes effect on the very next lookup, so
removing an area mid-conversation stops the evidence immediately. Full detail in
[`docs/ai-diagnostics/tool-pack-support.md`](../ai-diagnostics/tool-pack-support.md).

**Areas also decide which admin menu someone sees.** The admin sidebar lists
hubs, worked out from each role's areas, never from its name (so custom roles
follow the same rule). A role that edits something gets the hubs holding the
pages it can edit, plus Home if it can view Admin Overview; a role that edits
nothing gets the hubs holding the pages it can view. A hub is then listed only
if its own page would open for you and at least one of its pages is switched on
for you: a switched-off module can leave a hub out (a Membership Officer's only
Lodge page is Lockers, for example). With every module on, the seeded roles
get:

| Role | Hubs in its menu |
| --- | --- |
| Full Admin, Read-only Admin | Every hub |
| Booking Officer | Home, Bookings, Fees & booking rules, Lodge |
| Membership Officer | Home, Members, Lodge, Messages & email |
| Content Manager | Home, Website |
| Treasurer | Home, Fees & booking rules, Finance, Club settings |
| Finance Viewer | Finance |

The Finance Viewer can open the fee console and the finance setup pages in
Club settings, but not the Fees & booking rules or Club settings hub pages, so
those two hubs are left out of its menu; the search finds those pages.

The finance workspace (`/finance`, opened from the top bar's Finance link)
shows the same sidebar as the admin pages.

Someone with more than one role (other than a Full Admin) sees **Show menu
for** at the top of the sidebar. It starts on **All my roles**, every hub any
of their roles gives; choosing one role shows only that role's hubs in that
browser until they choose again or close it. The menus are display only: a page left out of a menu can still
be opened from the search (Ctrl K) or a direct link if the role allows it, and
a page the role cannot open appears in neither. On staff pages (`/admin` and the
`/finance` workspace) the top bar also leaves out Book and My Bookings. An
account whose User Type is **Admin** and that is not also a club member never
sees My Bookings in the top bar: its holder books from their own member login.
An Admin who is also a club member keeps it. **Who's at the lodge** is not in
the top bar for anyone; it is a button under **Open Kiosk** on the member
dashboard's Lodge Kiosk card.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| No Access Roles page on the Club settings hub | You are not a Full Admin | Only Full Admins can manage roles; ask one |
| A page is missing from the admin menu | It belongs to a menu your roles don't give you | Search with Ctrl K, or pick another menu at the top of the sidebar if you have one |
| A role won't delete | Members still hold it | Reassign those members first, then delete |
| A member still can't reach an area | Their role's level for it is None/View, or the change hasn't taken effect | Adjust the role; changes apply on the member's next request |
| A system role can't be edited | It is a protected built-in role | Create a custom role instead |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling guides: [Members](members.md) (where roles are assigned),
  [Committee](committee.md), [Login & Security](security.md),
  [Recipients](notification-recipients.md) (which alerts each area receives).
- Reference: access roles / definitions in [`ARCHITECTURE.md`](../ARCHITECTURE.md).
