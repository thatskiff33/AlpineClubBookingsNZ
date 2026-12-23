import type { ClubModuleSettings, Prisma, PrismaClient } from "@prisma/client";
import type { adminMenuPath } from "@/lib/admin-menu-path";
import { ANTHROPIC_API_KEY_CARD_HEADING } from "@/lib/anthropic-key-slots";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";
import {
  AI_ASSISTANT_DEFAULT_MONTHLY_BUDGET_CENTS,
  AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE,
  AI_DIAGNOSTICS_DEFAULT_MONTHLY_BUDGET_CENTS,
} from "./ai-spend";
import type { FeatureFlags } from "./schema";

export const MODULE_KEYS = [
  "kiosk",
  "chores",
  "financeDashboard",
  "waitlist",
  "xeroIntegration",
  "bedAllocation",
  "internetBankingPayments",
  "addressAutocomplete",
  "groupBookings",
  "lockers",
  "induction",
  "workParties",
  "promoCodes",
  "multiPromoCodes",
  "hutLeaders",
  "communications",
  "memberNotices",
  "eventsCalendar",
  "skifieldConditions",
  "skifieldWhakapapa",
  "twoFactor",
  "magicLink",
  "googleLogin",
  "analytics",
  "lobbyDisplay",
  "aiAssistant",
  "memberGuests",
  "aiDiagnostics",
  "maintenanceReports",
  "memberLodgeRoster",
  "alpineCentralServer",
  "commsPortal",
  "mcpServer",
  "foodOrders",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];
export type ModuleSettingsValues = Record<ModuleKey, boolean>;

/**
 * Prisma `select` for every read of the ClubModuleSettings singleton — the live
 * module columns (derived from MODULE_KEYS) plus the two audit fields. A bare
 * `findUnique({ where })` has no `select`, so Prisma names EVERY column the
 * client knows. This select keeps a retired column out of reads and a write's
 * RETURNING, not out of an INSERT, so it never makes a DROP safe on its own
 * (INV-OPS-005). Any read of ClubModuleSettings must use this select.
 */
export const CLUB_MODULE_SETTINGS_COLUMN_SELECT = {
  ...(Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as Record<
    ModuleKey,
    true
  >),
  updatedAt: true,
  updatedByMemberId: true,
} satisfies Prisma.ClubModuleSettingsSelect;

/** The id of the one ClubModuleSettings row. `module-settings.ts` re-exports it. */
export const CLUB_MODULE_SETTINGS_ID = "default";

/** Exactly the columns the canonical select projects. */
export type ClubModuleSettingsRecord = Pick<
  ClubModuleSettings,
  ModuleKey | "updatedAt" | "updatedByMemberId"
>;

/**
 * What `readClubModuleSettingsRecord` needs from a client. Structural so that
 * Prisma's own delegate and the narrow fakes tests inject both satisfy it, and
 * generic in what `findUnique` resolves to, so a real client yields the full
 * record and a Partial fake yields its Partial — the caller's own type, not a
 * cast.
 */
export interface ClubModuleSettingsReadClient<TRecord> {
  clubModuleSettings: {
    findUnique: (args: {
      where: { id: string };
      select: typeof CLUB_MODULE_SETTINGS_COLUMN_SELECT;
    }) => PromiseLike<TRecord>;
  };
}

/**
 * THE ONE READ of the ClubModuleSettings singleton (#2996; INV-SSOT-001, and
 * the "unrepresentable over policed" preference of INV-SSOT-003). It owns the
 * select, so no caller spells one; the guard in
 * `club-module-settings-select-guard.test.ts` refuses a direct read call
 * anywhere else, which makes the rule exact rather than a threshold. The one
 * path it cannot see is config-transfer's generic `delegateOf(...)` read in
 * `src/lib/config-transfer/categories/club-settings.ts`, which threads the same
 * select through `spec.select` and is pinned by its own contract test.
 *
 * It returns the RAW row — null when the club has never saved the Modules page
 * — and neither normalises nor defaults nor catches. That is deliberate: setup
 * readiness tells never-saved from saved by exactly that null, and the tolerant
 * loaders that map null to the defaults or swallow a read failure sit above
 * this in `module-settings.ts` and `admin-modules.ts`, each with its own
 * documented reason.
 *
 * WHY HERE and not in `module-settings.ts`: this module has no runtime imports,
 * so a caller gains no prisma or logger edge by reaching it; and 65 test files
 * replace `@/lib/module-settings` with a mock factory, every one of which would
 * have needed this export added before `admin-modules` and `lodge-capacity`
 * could call it. Nothing mocks this module with a factory.
 */
export function readClubModuleSettingsRecord(
  db: Pick<PrismaClient, "clubModuleSettings">,
): Promise<ClubModuleSettingsRecord | null>;
export function readClubModuleSettingsRecord<TRecord>(
  db: ClubModuleSettingsReadClient<TRecord>,
): Promise<TRecord>;
export async function readClubModuleSettingsRecord(
  db: Pick<PrismaClient, "clubModuleSettings"> | ClubModuleSettingsReadClient<unknown>,
): Promise<unknown> {
  // Two overloads because Prisma's delegate is generic over its own args and
  // TypeScript cannot unify that with a concrete structural signature — it
  // infers the UNNARROWED row and then rejects the narrowed one the call
  // returns. The real client therefore gets the projection type stated
  // outright, a fake keeps whatever its own findUnique resolves to, and the one
  // place the two meet is this narrowing of the delegate.
  //
  // Written as `client.clubModuleSettings.findUnique(` on purpose: the guard
  // recognises the delegate call by that spelling and asserts this file is the
  // one read it exempts, so a shape it cannot see would fail the self-check.
  const client = db as unknown as ClubModuleSettingsReadClient<unknown>;
  return client.clubModuleSettings.findUnique({
    where: { id: CLUB_MODULE_SETTINGS_ID },
    select: CLUB_MODULE_SETTINGS_COLUMN_SELECT,
  });
}

// Default activation for a club that has not saved its Modules page yet. The
// optional "capability" modules (which require deploy-time setup such as Xero
// credentials, kiosk hardware, or bed inventory) default OFF so a fresh install
// opts into them deliberately. The general-purpose modules default ON so the
// software is fully featured out of the box and each club switches OFF what it
// does not use.
export const DEFAULT_MODULE_SETTINGS: ModuleSettingsValues = {
  kiosk: false,
  chores: false,
  financeDashboard: false,
  waitlist: false,
  xeroIntegration: false,
  bedAllocation: false,
  internetBankingPayments: false,
  addressAutocomplete: false,
  groupBookings: true,
  lockers: true,
  induction: true,
  workParties: true,
  promoCodes: true,
  // Default OFF, and not for the capability-module reason: this is a ROLLOUT
  // SWITCH (#3826, epic #3813). While it is off no booking can hold a second
  // promo code, which is what keeps the previously deployed release — that
  // reads a booking's code as one-to-one — correct through a blue-green
  // cut-over and a rollback. The operator turns it on after cut-over.
  multiPromoCodes: false,
  hutLeaders: true,
  communications: true,
  memberNotices: true,
  eventsCalendar: true,
  skifieldConditions: true,
  // Default OFF, inverting the general ON rule above on purpose: this report
  // reads one ski field's public feed (Whakapapa, Mt Ruapehu), so a club at any
  // other mountain should not start with it. An existing install keeps the
  // value it had, because migration 20261221010000_add_skifield_whakapapa_module
  // copies skifieldConditions onto it (#4932).
  skifieldWhakapapa: false,
  twoFactor: false,
  magicLink: false,
  googleLogin: false,
  analytics: false,
  lobbyDisplay: false,
  aiAssistant: false,
  memberGuests: false,
  aiDiagnostics: false,
  // General-purpose, no deploy-time setup, so it follows the ON default the
  // comment above describes. Turning it ON does NOT open the unauthenticated QR
  // form: that is a separate, default-OFF setting (#2780).
  maintenanceReports: true,
  alpineCentralServer: false,
  // Default OFF, inverting the general ON rule above on purpose: sharing a
  // post from this module publishes member-written content to other clubs.
  // An upgrade must not start doing that because nobody opted out (#2993).
  commsPortal: false,
  // Default OFF, inverting the general ON rule above on purpose: switching it
  // on lets a member connect an AI app that then reads their club data and
  // sends it to that app's provider. A club has to choose that (ALP-653).
  mcpServer: false,
  // Default OFF, inverting the general ON rule above on purpose: switching the
  // roster on shows one member's stay pattern — which lodge, which nights — to
  // every other member who can book that lodge. An upgrade must not start
  // doing that because nobody opted out (#2942).
  memberLodgeRoster: false,
  // Default OFF, inverting the general ON rule above on purpose (fork triyder/AlpineClubBookingsNZ#121,
  // owner decision 14): an order goes to the food officer's email address, and
  // until the committee has entered one in the Food Orders settings there is
  // nobody to send it to.
  foodOrders: false,
};

/**
 * The admin menu's wording (`adminMenuPath`), passed to a bullet that tells the
 * reader where to go. This module is loaded early (the club's defaults import
 * it) and is on the browser's import graph, so it names the function by type
 * only and never reads the hub registry itself: whoever resolves the bullets
 * supplies the real one, and a bullet cannot write the direction by hand.
 */
export type ModuleMenuPath = typeof adminMenuPath;

/**
 * One dependency bullet on a module card. A plain string for the many bullets
 * that carry no amount and no direction; a function of the club's format for the
 * few that render an amount (#3565, INV-CONFIG-006), because this module is on
 * the browser's import graph and cannot read the persisted format for itself;
 * and a function of the admin menu's wording for a bullet that points at an
 * admin page (ALP-896). A reader that shows the bullets resolves them through
 * `resolveModuleDependencies` with the format and the menu wording it holds.
 */
export type ModuleDependency = string | ((format: ClubFormat, menu: ModuleMenuPath) => string);

export interface ModuleDefinition {
  key: ModuleKey;
  label: string;
  description: string;
  dependencies: ModuleDependency[];
}

/** The module's dependency bullets as text, every amount in the club's format and every direction in the menu's wording. */
export function resolveModuleDependencies(
  definition: ModuleDefinition,
  format: ClubFormat,
  menu: ModuleMenuPath,
): string[] {
  return definition.dependencies.map((dependency) =>
    typeof dependency === "function" ? dependency(format, menu) : dependency,
  );
}

export const MODULE_DEFINITIONS: Record<ModuleKey, ModuleDefinition> = {
  kiosk: {
    key: "kiosk",
    label: "Lodge kiosk",
    description: "Guest arrival, departure, and lodge access screens.",
    dependencies: [],
  },
  chores: {
    key: "chores",
    label: "Chores and roster",
    description: "Roster generation, chore templates, and guest chore tracking.",
    dependencies: [],
  },
  financeDashboard: {
    key: "financeDashboard",
    label: "Finance dashboard",
    description: "Finance reports, sync diagnostics, and finance-only dashboards.",
    dependencies: [
      "Finance access levels and finance data sync are configured separately.",
    ],
  },
  waitlist: {
    key: "waitlist",
    label: "Waitlist",
    description: "Waitlist booking state, admin queue, and offer handling.",
    dependencies: [],
  },
  xeroIntegration: {
    key: "xeroIntegration",
    label: "Xero integration",
    description: "Operational Xero linking, sync actions, and reconciliation tools.",
    dependencies: [
      "Xero OAuth credentials, tenant tokens, and account mappings are configured outside this table.",
    ],
  },
  bedAllocation: {
    key: "bedAllocation",
    label: "Bed allocation",
    description: "Room and bed setup plus admin guest-to-bed allocation.",
    dependencies: [
      "Room and bed inventory is configured separately.",
      "When on, each lodge's capacity is its active bed count; set a lower per-lodge capacity on the lodge page to cap sleeping below the installed beds.",
      // #2286 review M11: turning the module off does NOT release a custodian
      // bed hold, and it must not — the bed is physically occupied whatever a
      // feature flag says. State it here so an admin turning the module off is
      // not surprised by capacity that stays reduced, and knows the way back.
      "Turning this off does not release a bed already held for a hut leader: that bed is genuinely occupied, so it keeps counting. Release it with the Release bed button on Hut Leaders, which stays available while this module is off.",
    ],
  },
  internetBankingPayments: {
    key: "internetBankingPayments",
    label: "Internet Banking payments",
    description: "Member Internet Banking payment option backed by Xero invoices.",
    dependencies: [
      "Operational Xero must be active before invoices can be issued.",
    ],
  },
  addressAutocomplete: {
    key: "addressAutocomplete",
    label: "Address autocomplete",
    description:
      "Optional Addy-powered suggestions for address fields. Manual address entry remains available.",
    dependencies: [
      "ADDY_API_KEY and ADDY_API_SECRET must be configured server-side before suggestions can load.",
    ],
  },
  groupBookings: {
    key: "groupBookings",
    label: "Group bookings",
    description:
      "Organisers open a booking as a group and share a join code so members and guests can add themselves.",
    dependencies: [
      "Organiser-paid settlement also requires Xero integration and Internet Banking payments.",
    ],
  },
  lockers: {
    key: "lockers",
    label: "Lockers",
    description:
      "Record physical lockers and allocate them to members; allocations show on the member dashboard.",
    dependencies: [],
  },
  induction: {
    key: "induction",
    label: "Lodge induction",
    description:
      "New-member and hut-leader induction checklists, assigned signers, and single-Pass sign-off.",
    dependencies: [
      "When off, inductions are no longer auto-created for newly approved members.",
    ],
  },
  workParties: {
    key: "workParties",
    label: "Work parties",
    description:
      "Organised volunteer working bees and the booking discounts they grant.",
    dependencies: [],
  },
  promoCodes: {
    key: "promoCodes",
    label: "Promo codes",
    description:
      "Discount codes members can apply to bookings, plus admin management.",
    dependencies: [],
  },
  multiPromoCodes: {
    key: "multiPromoCodes",
    label: "Several promo codes on one booking",
    description:
      "Let one booking carry more than one promo code, so members sharing a group booking can each use their own free nights. While this is off, a booking holds at most one code.",
    dependencies: [
      // Stated because the switch exists for the upgrade, not as a club
      // preference, and an admin reading this card is the person who flips it.
      "Turn this on only after the upgrade that introduced it has fully cut over. While it is off, the previous release can still be rolled back to safely.",
      "Needs the Promo codes module.",
    ],
  },
  hutLeaders: {
    key: "hutLeaders",
    label: "Hut leaders",
    description:
      "Daily hut-leader assignments, kiosk access, and auto-assignment. Roster generation stays under the Chores module.",
    dependencies: [],
  },
  communications: {
    key: "communications",
    label: "Communications",
    description:
      "Admin bulk email to members. Does not affect transactional notifications.",
    dependencies: [],
  },
  memberNotices: {
    key: "memberNotices",
    label: "Member notices",
    description:
      "Committee-authored news notices targeted to member audiences, shown on the member dashboard with per-member read tracking.",
    dependencies: [],
  },
  eventsCalendar: {
    key: "eventsCalendar",
    label: "Events calendar",
    description:
      "Club events calendar for meetings, working bees, and social events, with recurring events and optional video-meeting links.",
    dependencies: [
      // Stated because turning the module off is the ONLY thing that removes
      // the calendar: it has no credential or inventory prerequisite, so an
      // admin reading this card needs to know what the switch actually hides.
      "When off, the member and admin calendar pages and the calendar API return Not Found, and the dashboard Events card disappears. Existing events are kept and reappear when it is switched back on.",
      "Video meetings on an event need a separately hosted MiroTalk service; the calendar itself works without one.",
    ],
  },
  skifieldConditions: {
    key: "skifieldConditions",
    label: "Ski-field conditions",
    description:
      "Snow.nz ski-field condition widgets for any New Zealand ski field, placed on a public page with the {{skifield-conditions:<id>}} token.",
    dependencies: [],
  },
  skifieldWhakapapa: {
    key: "skifieldWhakapapa",
    label: "Whakapapa (Mt Ruapehu) conditions report",
    description:
      "Whakapapa-specific: the live Mt Ruapehu mountain and road status panel, its {{skifield-whakapapa}} token, and the admin Mountain Conditions cache page.",
    dependencies: [
      "Only useful to a club whose lodge is at Whakapapa. When off, the panel, its feed and the admin Mountain Conditions page return Not Found.",
    ],
  },
  twoFactor: {
    key: "twoFactor",
    label: "Two-factor authentication",
    description:
      "Require members and admins to verify an authenticator app, email code, or recovery code after password login.",
    dependencies: [
      "Transactional email delivery should be configured before enabling email one-time codes.",
    ],
  },
  magicLink: {
    key: "magicLink",
    label: "Email sign-in link",
    description:
      "Let members request a single-use email link to sign in without typing their password. Additive to password login, never a replacement, and only for existing verified members.",
    dependencies: [
      "Transactional email delivery must be configured so sign-in links can be sent.",
      "The link expiry (default 15 minutes) is set on the Login & Security page.",
    ],
  },
  googleLogin: {
    key: "googleLogin",
    label: "Google sign-in",
    description:
      "Let members sign in with their linked Google account. Additive to password login, never a replacement. A member links their own Google account from their profile while signed in — no account is ever created from Google, and unlinked Google accounts are refused.",
    dependencies: [
      (_format, menu) =>
        `Your club's Google Cloud OAuth credentials are entered and verified in-app on the Google sign-in setup page (${menu("google-setup")}) — no environment variables or restart. The module stays locked until a real Google sign-in round-trip verifies.`,
    ],
  },
  analytics: {
    key: "analytics",
    label: "Google Analytics",
    description:
      "GA4 tracking on the public website, with configurable visitor consent settings. Never runs on admin pages, signed-in member pages, or any page whose address carries a token, PIN or personal identifier.",
    dependencies: [
      // #2573: the measurement ID moved into the database and the environment
      // variable was removed from runtime, so this no longer names one.
      (_format, menu) =>
        `Complete the Google Analytics setup under ${menu("integrations")} after enabling this module. Analytics stays off until a valid GA4 measurement ID is saved there.`,
    ],
  },
  lobbyDisplay: {
    key: "lobbyDisplay",
    label: "Lobby TV display",
    description:
      "Read-only paired lobby screens showing per-lodge arrivals, departures, chores, and lodge information.",
    dependencies: [
      "Display devices are paired from the lodge admin pages once the module is on.",
    ],
  },
  aiAssistant: {
    key: "aiAssistant",
    label: "AI help assistant",
    description:
      "Free-text help questions answered by a paid AI model, grounded in each page's help content. Curated page help works without it.",
    dependencies: [
      (_format, menu) =>
        `Enter your Anthropic API key under ${menu("integrations")} before the assistant can answer.`,
      // The default renders through the canonical money formatter in the
      // club's configured currency (#3354, INV-CONFIG-001) — never a literal.
      (format) =>
        `A monthly spend cap (default ${formatCents(AI_ASSISTANT_DEFAULT_MONTHLY_BUDGET_CENTS, format)}) hard-stops AI answers for the rest of the month once reached; adjust it on the AI assistant settings.`,
    ],
  },
  memberGuests: {
    key: "memberGuests",
    label: "Add another member as a guest",
    // MG1 (#2306) shipped this switch with a "Not available yet" prefix because
    // it genuinely gated nothing. MG2 (#2307) is the release that makes it real,
    // so that copy is gone — leaving it would be a worse lie than shipping it
    // was. What replaces it is the one thing an admin needs before flipping it:
    // that turning this on lets members reach OTHER households, and that the
    // other member is asked first by default.
    description:
      "Lets a member add another club member, outside their own family group, as a guest on their booking — when they first book it and when they edit it later. By default the other member is emailed and asked first, and a bed is held for them until they answer or the request lapses.",
    dependencies: [
      // The MG2 honesty gate ("not ready to turn on yet") lived here while the
      // accept screen was held for the owner's mockup sign-off. That screen —
      // the booking-page consent card and the delegate page — ships in the same
      // release as this bullet's deletion, so the module is now genuinely
      // usable end to end.
      //
      // MG4 (#2309) adds the fourth bullet. The first three describe what
      // happens when a MEMBER adds somebody; the fourth is the half an admin is
      // most likely to be surprised by, because it changes what THEIR OWN
      // actions do — an officer's add, a booking copy and an approved booking
      // request all start emailing people the moment this switch goes on.
      "The other member is asked before they are added, unless you change that on the member-guest settings. Set how long a request waits there too.",
      "A member who has been asked but has not answered yet holds a bed, and is deliberately left off the kiosk arrivals list, the chore roster and the arrival emails until they accept.",
      "Finding another member is by exact email address unless you switch on name search — which makes your membership list browsable to any member. It ships off.",
      "It also covers what YOUR staff do: adding a member guest on somebody's booking, copying a booking, and approving a booking request with a member linked to a place all email that member to say so. Those emails are not optional, and nobody is asked first on an admin path.",
    ],
  },
  maintenanceReports: {
    key: "maintenanceReports",
    label: "Maintenance reports",
    description:
      "Members report a physical fault at the lodge from a card on their dashboard, and the report lands in a queue for whoever holds Lodge Operations. Optionally, a printed QR code in the lodge opens the same form without signing in.",
    dependencies: [
      // Stated because the module switch is NOT what opens the public door, and
      // an admin reading this card is the person most likely to assume it is.
      (_format, menu) =>
        `The QR code that lets somebody report a fault WITHOUT signing in is off until you switch it on under ${menu("maintenance-reports")}, and each lodge needs its own code generated on that lodge's page.`,
      "The questions the form asks are yours to edit, reorder and retire; five plain-English ones are set up for you.",
      "Photos attached to a report are deleted automatically after the number of days you set (30 by default); the report itself is kept.",
    ],
  },
  aiDiagnostics: {
    key: "aiDiagnostics",
    label: "AI Diagnostics",
    // PLAIN ENGLISH, NAMING EVERY PREREQUISITE (ALP-947). The card used to say
    // "retrieve bounded, permission-scoped operational evidence" and list only two
    // of the four things that have to be true before it answers anything.
    description:
      "Lets an administrator ask, from the Help button, why a booking, member, payment or job is in the state it is in. It reads the system and explains; it never changes anything. It is separate from the AI help assistant: it has its own Anthropic key and its own monthly budget.",
    dependencies: [
      // Stated because turning the switch on does NOT by itself enable anything
      // that spends money: the steps below are what make it answer.
      // The key card is on the AI Diagnostics page, which answers Not Found while
      // the module is off — so the module goes on first (ALP-908).
      (_format, menu) =>
        `Switch the module on first: its setup page, ${menu("ai-diagnostics")}, does not exist while it is off. Switching on asks you to tick that you understand questions send excerpts of club data to Anthropic.`,
      (_format, menu) =>
        `Then save a dedicated Anthropic API key in ${menu("ai-diagnostics", { within: [ANTHROPIC_API_KEY_CARD_HEADING] })}. It must be a different key from the AI help assistant's; the two are never shared. Only a Full Admin can save it.`,
      (format) =>
        `Then set a monthly budget above zero on the same page. It starts at ${formatCents(AI_DIAGNOSTICS_DEFAULT_MONTHLY_BUDGET_CENTS, format)}, which stops every paid question until you raise it. Changing it needs ${AI_DIAGNOSTICS_BUDGET_EDITOR_PHRASE}.`,
      // No setup step (ALP-944): the deploy makes the role. Stated so nobody
      // goes looking for one, and so they know where its state is shown.
      (_format, menu) =>
        `Nothing to set up for record lookups: they use a separate read-only database login that every deploy creates or repairs for you. Whether it is working is shown in ${menu("ai-diagnostics")}; questions are still answered while it is not.`,
      "When all of that is done, the status on that page reads Ready to use, and questions are asked from the Help button on any admin screen. An administrator is only given answers drawn from the areas they already have access to.",
    ],
  },
  alpineCentralServer: {
    key: "alpineCentralServer",
    label: "Alpine Central Server",
    description:
      "Connect this club to the Alpine Central Server (ServerNZ) to upload and download data shared across clubs — starting with the Other Clubs registry. SHARES DATA OUTSIDE THIS CLUB: your lodges' names, locations, bed counts and booking-officer contact details are sent to the central server and redistributed to every other connected club. The booking-officer email is the committee role's shared address, never a member's personal one, and a member's phone is shared only if your club already publishes it on your own committee page. Nothing is sent until you also enable an item on the setup page.",
    dependencies: [
      (_format, menu) =>
        `Request a connection and obtain an API key from the central server, then enter it under ${menu("alpine-server-setup")}.`,
    ],
  },
  commsPortal: {
    key: "commsPortal",
    label: "Message board",
    description:
      "A member-written message board for the club. Posts stay inside this club unless a member chooses to share one with every other connected club.",
    dependencies: [
      // Stated because the module is useful on its own and an admin reading
      // this card should not think it needs the central server to work.
      "The board works with no central-server connection: posts are club-only unless a member ticks 'share with all clubs'.",
      "Sharing a post with other clubs additionally needs the Alpine Central Server module switched on and connected.",
      "When off, the member board and its admin screens return Not Found. Existing posts are kept and reappear when it is switched back on.",
    ],
  },
  mcpServer: {
    key: "mcpServer",
    label: "AI app connections (MCP)",
    description:
      "Let a signed-in person connect an approved AI app, such as Claude or ChatGPT, to their own account. The app acts as that person, with that person's permissions only. SENDS DATA OUTSIDE THE CLUB: whatever the person asks about is sent to the AI app's provider. Off unless you turn it on.",
    dependencies: [
      (_format, menu) =>
        `Choose who may connect, the most a connection may do, and which apps are approved under ${menu("ai-connections")}. Connections start view-only.`,
      "An officer's connection can read other members' details, so officers have their own switch, off by default. Cover this in the club's privacy notice before switching it on.",
      "Actions that need a fresh sign-in proof stay on the website, and card details are never entered through an AI app.",
      "When off, the connection endpoints and screens return Not Found and every connected app stops working. Existing connections are kept and work again when it is switched back on.",
    ],
  },
  memberLodgeRoster: {
    key: "memberLodgeRoster",
    label: "Member lodge roster",
    description:
      "Let a signed-in member see who else is staying, for the next 30 nights, at a lodge they can already book. Names and nights only — no contact details, no prices and no booking information. SHOWS MEMBERS TO EACH OTHER: a member's name and the nights they are staying become visible to every other member with access to that lodge, and there is no way for an individual to hide themselves. Off unless you turn it on.",
    dependencies: [
      (_format, menu) =>
        `Choose how much of a name is shown for each lodge under ${menu("lodges", { within: ["the lodge", "Member roster"] })}. The default shows full names.`,
      "A booking that includes a child never names anyone in it: it shows a family or group label instead, at every setting.",
      "Nights under a whole-lodge hold are shown as \"Reserved for a private booking\", without naming or counting the party. The booking calendar still shows them as full.",
      "When off, the roster page returns Not Found and no roster data is read.",
    ],
  },
  // Fork triyder/AlpineClubBookingsNZ#121.
  foodOrders: {
    key: "foodOrders",
    label: "Food orders",
    description:
      "Members order food for a lodge stay from a card on their dashboard. Each order is emailed to your food officer, and a hut leader or Lodge Operations admin marks it received when it arrives. The price can be recorded for the club's history; nothing is charged.",
    dependencies: [
      (_format, menu) =>
        `Enter the food officer's email address under ${menu("food-orders")} before members can order. Until then the order page says ordering is not set up.`,
      "Hut leaders at that lodge and Lodge Operations edit admins tick items received as they arrive (the order closes on the last) and record its price. The price is a record only: it is never charged, invoiced or sent to Xero.",
      "When off, the order and history pages and their APIs return Not Found, and the dashboard card and settings page are hidden. Existing orders are kept.",
    ],
  },
};

export function getEffectiveModuleFlags(
  settings: ModuleSettingsValues,
): FeatureFlags {
  // Modules are controlled solely by the admin Modules page.
  return Object.fromEntries(
    MODULE_KEYS.map((key) => [key, settings[key]]),
  ) as FeatureFlags;
}
