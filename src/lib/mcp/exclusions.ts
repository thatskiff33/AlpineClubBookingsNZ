/**
 * Why a route is not an AI app action (ALP-653, `INV-MCP-006`).
 *
 * Every method of every route in `src/app/api` is either in the catalogue
 * (`catalogue.ts`) or answered here with a reason. `mcp-route-census.test.ts`
 * walks the route files and fails on one that is neither, so a new route
 * cannot become reachable, or stay unreachable, by accident.
 *
 * Every reason is permanent: the route is never an action. ALP-727 retired the
 * staged `not-yet:` reasons once every member route (ALP-797) and every
 * officer area (ALP-724) was decided, so a route nobody has decided about is
 * unclassified, never deferred.
 *
 * A member route that is never an action is listed by its exact method and
 * path (`PERMANENT_ROUTES`), so the reason cannot spread to a neighbour.
 */
import { adminRouteApiPath, STEP_UP_ROUTES, stepUpRouteKey } from "@/lib/step-up-routes";

import { MCP_ACTIONS, mcpActionRouteFile, type McpAction } from "./catalogue";

export const MCP_PERMANENT_EXCLUSION_REASONS = {
  "fresh-proof":
    "Asks the officer to prove who they are again, which only the website can do.",
  "auth-flow":
    "Signing in, and approving, changing or ending an AI app connection, stay on the website.",
  provider: "Called by a payment or accounting provider, not by a person.",
  cron: "Run by the scheduler, not by a person.",
  kiosk: "Belongs to the lodge kiosk and display screens.",
  "needs-browser":
    "Needs the member's browser: card entry, a file, or a link sent to them by email.",
  infrastructure: "Health checks, deploy hooks and test-only helpers.",
  "moves-money":
    "Takes, moves or refunds money, or changes what a booking costs, which the member confirms on the website.",
  declaration:
    "Records the member's own declaration, consent or acknowledgement, which they make themselves on the website.",
  "public-visitor": "A form for visitors who are not signed in; a member's AI app has no use for it.",
  "website-flow": "Serves the website's own screens and steps, not something a member asks for.",
  "access-secrets":
    "Shows or changes lodge door codes, sign or meeting links that let someone in, or other access details, which stay on the website.",
  "site-helper":
    "The website's own AI assistants, page help and AI Diagnostics; the connected AI app answers the question itself.",
  "privacy-posture":
    "Decides who may browse members' names, which an officer chooses on the website, never an AI app.",
  "unread-value":
    "Changes a value an AI app is never shown, such as a guest's allergy needs, so the app would be writing blind.",
  // Officer reasons (ALP-720 onwards).
  "changes-charges":
    "Changes what a member owes or is invoiced, or previews such a change for an officer to confirm, which an officer reviews and confirms on the website.",
  "ends-membership":
    "Decides a request to archive, delete or cancel someone's membership, or undoes an archive, which is decided on the website, never from an app.",
  "sign-in-access":
    "Sends someone a sign-in link or changes who signs in with an email address, which stays on the website.",
  "mass-message": "Emails many members at once, which an officer composes, checks and sends on the website.",
  "privacy-request":
    "Part of answering a person's request for their own data, which a Full Admin does on the website after proving who they are again.",
  "switched-off": "Does nothing but answer that it is switched off.",
  "role-preview":
    "Starts or ends a Full Admin's view-only preview of another role, a website session control an AI app must never start or end.",
  // Finance (ALP-721). Finance setup is a recorded exception to the rule that
  // an officer area's configuration is an action (owner decision, #5305
  // comment 7131138226, item 4).
  "club-setup":
    "Sets up the club's money and its links to other services: the bank account members pay into, fees, tax settings, finance-report, accounting and item-code mappings, Xero contact grouping, integration credentials, the Xero and Stripe connections, the Xero member import and webhook health check, and the analytics, MiroTalk, Google and Alpine Central Server integration settings, which an officer changes on the website.",
  "service-export": "An export another system collects with its own shared key, not something a person asks for.",
  // #5527: the two ways out of a stuck own-money receipt. #5682: undoing finance's mark that an overlap was sorted there.
  "reads-xero-first":
    "Records a member's own-money receipt in Xero again, withdraws that credit, or withdraws finance's mark that a duplicate was sorted in Xero, which a finance officer decides after reading Xero themselves, on the website.",
  // Support & System (ALP-724). The officer gate offers an action by admin
  // area and level (`INV-MCP-009`); these routes admit only a Full Admin.
  "full-admin":
    "A setting only a Full Admin may see or change, such as the club's currency, time zone, or whether the site may send to real people, which stays on the website.",
} as const;

export type McpPermanentExclusionReason = keyof typeof MCP_PERMANENT_EXCLUSION_REASONS;

/**
 * Path prefixes that are never actions. A prefix matches itself and anything
 * below it, on the App Router path with its bracketed segments.
 */
const PERMANENT_PREFIXES: ReadonlyArray<{
  readonly reason: Exclude<McpPermanentExclusionReason, "fresh-proof">;
  readonly prefixes: readonly string[];
}> = [
  {
    reason: "auth-flow",
    prefixes: [
      "/api/auth",
      "/api/mcp",
      "/api/member/mcp-grants",
      // An officer's connection must not be able to widen what connections may do.
      "/api/admin/mcp",
      "/api/profile/google",
    ],
  },
  { reason: "provider", prefixes: ["/api/webhooks", "/api/stripe"] },
  { reason: "cron", prefixes: ["/api/cron"] },
  { reason: "kiosk", prefixes: ["/api/lodge", "/api/display"] },
  {
    reason: "needs-browser",
    prefixes: [
      "/api/payments",
      "/api/pay",
      "/api/bookings/[id]/confirm-payment",
      "/api/bookings/[id]/confirm-modification-payment",
      "/api/bookings/[id]/additional-payment-secret",
      "/api/bookings/[id]/additional-payment-observations",
      "/api/images",
      "/api/members/[id]/photo",
      "/api/member/data-export",
      "/api/address-autocomplete",
      "/api/booking-requests/verify",
      "/api/booking-requests/respond",
      "/api/group-bookings/join/verify",
      "/api/members/family/partner-invite",
    ],
  },
  {
    reason: "infrastructure",
    prefixes: [
      "/api/health",
      "/api/deploy",
      "/api/testing",
      "/api/observability",
      "/api/[[...unmatched]]",
    ],
  },
];

/**
 * Single route methods that are never actions, by method and App Router path.
 * Exact, not prefixes: a new method or route beside one of these is not
 * covered by its neighbour's reason and fails the census until decided.
 */
const PERMANENT_ROUTES: ReadonlyArray<{
  readonly reason: McpPermanentExclusionReason;
  readonly routes: readonly string[];
}> = [
  // Booking edits that can take, move or refund money (ALP-794): the AI app
  // quotes them (`quote_booking_change`) and sends the member to the website.
  {
    reason: "moves-money",
    routes: [
      "PUT /api/bookings/[id]/modify",
      "PUT /api/bookings/[id]/modify-dates",
      "POST /api/bookings/[id]/guests",
      "DELETE /api/bookings/[id]/guests/[guestId]",
      "POST /api/bookings/[id]/confirm-draft",
      "POST /api/bookings/[id]/send-guest-payment-link",
      // ALP-797: joining a group creates the joiner's own booking and takes
      // its payment, and settling an organiser-pays group holds its beds and
      // opens one combined bill.
      "POST /api/group-bookings/[code]/join",
      "POST /api/group-bookings/[code]/settle",
    ],
  },
  {
    reason: "declaration",
    routes: [
      "POST /api/notices/[id]/acknowledge",
      "POST /api/member/onboarding/confirm",
      "POST /api/member/request-deletion",
      // A member guest agreeing to be on someone else's booking (INV-GUEST).
      "POST /api/bookings/[id]/guests/[guestId]/consent",
      // Signing off another member's induction is the signer's own declaration.
      "POST /api/inductions/[id]/sign-off",
      // ALP-795: joining a family group, confirming a partnership and asking
      // for memberships to be cancelled are the member's own decisions.
      "PUT /api/members/family/invitations",
      "PUT /api/members/partner-link",
      "POST /api/member/membership-cancellation-requests",
    ],
  },
  {
    reason: "website-flow",
    routes: [
      "GET /api/profile/post-login-landing",
      "PUT /api/profile/post-login-landing",
      "GET /api/member/onboarding",
      "GET /api/skifield-conditions",
      "GET /api/privacy/replay",
      // The booking wizard's guest promo chips: which of the guests' own codes
      // the booker may use (#3492). An app checks codes with `check_promo_code`.
      "POST /api/promo-codes/guest-codes",
      // The school contact editor (#5245), whose save is fresh-proof: its read
      // loads the version that save checks, and its retry re-sends a failed
      // save to Xero. No action names a school record, and re-running failed
      // Xero work is left to the Finance actions (ALP-721).
      "GET /api/admin/organisations/[id]/contact",
      "POST /api/admin/organisations/[id]/contact/retry",
    ],
  },
  // Door codes and emergency access: never sent to an AI provider.
  { reason: "access-secrets", routes: ["GET /api/lodge-instructions"] },
  { reason: "site-helper", routes: ["POST /api/help/chat"] },
  // Open member search widens the club's privacy (owner decision D-18): text
  // an app read must never be able to talk it into that.
  // A lodge roster's name detail decides how much members see of each other's
  // names, which is the same choice (ALP-722).
  {
    reason: "privacy-posture",
    routes: ["PUT /api/admin/member-guest-settings", "PUT /api/admin/lodges/[id]/roster-settings"],
  },
  // Dietary and allergy needs are never sent to an app (INV-PRIV-022), so an
  // app could only overwrite or clear what the kitchen relies on unseen.
  { reason: "unread-value", routes: ["PATCH /api/admin/bookings/[id]/guest-dietary"] },
  {
    reason: "public-visitor",
    routes: [
      "POST /api/contact",
      "POST /api/applications",
      // ALP-797: the non-member and school booking request forms, their price
      // quote and settings, and a non-member's request to join a group. A
      // member asks for the whole lodge with `request_whole_lodge` instead.
      "POST /api/booking-requests",
      "POST /api/booking-requests/quote",
      "GET /api/booking-requests/settings",
      "POST /api/booking-requests/school",
      "POST /api/group-bookings/[code]/join-request",
    ],
  },
  {
    reason: "needs-browser",
    routes: [
      // The nominee confirms through a link emailed to them, as does each member
      // named in a membership cancellation request.
      "POST /api/applications/nominate",
      "POST /api/member/membership-cancellation-requests/confirm",
      // The chore roster is opened from the link in the roster email.
      "GET /api/chores/[token]",
      "PUT /api/chores/[token]",
      // Message board pictures are files uploaded and shown in the browser.
      "POST /api/club-posts/images",
      "GET /api/club-posts/images/[publicId]",
      // A problem report carries the page it was sent from and a screenshot.
      "POST /api/issue-reports",
      // The maintenance form opened from the lodge's QR code.
      "GET /api/lodge-maintenance/[token]",
      "POST /api/lodge-maintenance/[token]",
      // Files: the invoice, credit note and statement PDFs, and the booking's calendar entry.
      "GET /api/bookings/[id]/invoice",
      "GET /api/bookings/[id]/invoice/credit-notes/[creditNoteId]",
      "GET /api/bookings/[id]/invoice/statement",
      "GET /api/booking-calendar/[id]",
      // A school confirms its attendees through the link emailed to it.
      "POST /api/school-bookings/confirm-attendees",
    ],
  },

  // --- Membership (ALP-720) ------------------------------------------------
  // A member's seasonal membership type sets their subscription and age tier,
  // and their subscription category how they are billed, and so what they
  // owe; approving an application can raise an entrance-fee invoice. Each
  // preview mints the token its save needs, so both stay together.
  {
    reason: "changes-charges",
    routes: [
      // Restores reserved credit after a live Xero check; reviewed on the website.
      "POST /api/admin/members/[id]/credits/corrections/[correctionId]",
      "POST /api/admin/members/[id]/seasonal-membership/preview",
      "PATCH /api/admin/members/[id]/seasonal-membership",
      "POST /api/admin/members/bulk-membership-type/preview",
      "POST /api/admin/members/bulk-membership-type",
      "POST /api/admin/members/bulk-subscription-category/preview",
      "POST /api/admin/members/bulk-subscription-category",
      "POST /api/admin/membership-types/roll-forward",
      "POST /api/admin/members/[id]/joining-fee/preview",
      "POST /api/admin/member-applications/[id]/approval-preview",
      "PUT /api/admin/member-applications/[id]",
    ],
  },
  // Approving archives or deletes the member, or ends their membership and
  // its future bookings. Raising the request is an action: a second officer
  // decides it here, on the website. A Full Admin's unarchive (#5540) is the
  // archive's one reverse edge, decided in one step on the website too.
  {
    reason: "ends-membership",
    routes: [
      "PATCH /api/admin/member-lifecycle-action-requests/[requestId]",
      "POST /api/admin/members/[id]/lifecycle/unarchive",
      "POST /api/admin/membership-cancellation-requests/[requestId]/participants/[participantId]",
    ],
  },
  {
    reason: "sign-in-access",
    routes: [
      "POST /api/admin/members/send-password-reset",
      "POST /api/admin/members/send-setup-invite",
      "POST /api/admin/family-groups/[id]/login-holder",
    ],
  },
  // The recipient count is the compose screen's own preview of the send.
  {
    reason: "mass-message",
    routes: ["GET /api/admin/communications/send", "POST /api/admin/communications/send"],
  },
  // Finds a guest's id for the subject access report, which is fresh-proof.
  { reason: "privacy-request", routes: ["GET /api/admin/members/subject-access/guests"] },
  // The merge's preview, whose merge is fresh-proof; the link dialogs'
  // "whose mailbox would this reach" helper; and the member page's drawn
  // family tree, whose links `get_member` already answers.
  {
    reason: "website-flow",
    routes: [
      "POST /api/admin/members/[id]/merge/preview",
      "GET /api/admin/members/[id]/dependent-email-source",
      "GET /api/admin/members/[id]/family-tree",
    ],
  },
  // Direct deletion answers 405: deletion is a lifecycle request.
  { reason: "switched-off", routes: ["DELETE /api/admin/members/[id]"] },

  // --- Lodge Operations (ALP-722) ------------------------------------------
  // The kiosk's sign-in account, a hut leader's kiosk PIN, and the display
  // screens' officer setup (layouts, templates, devices and their pairing
  // codes, preview links), which belongs with the screens.
  {
    reason: "kiosk",
    routes: [
      "PUT /api/admin/lodge",
      "POST /api/admin/hut-leaders/[id]/pin",
      "POST /api/admin/display/built-ins/restore",
      "GET /api/admin/display/devices",
      "POST /api/admin/display/devices",
      "PATCH /api/admin/display/devices/[id]",
      "POST /api/admin/display/devices/[id]/pairing",
      "POST /api/admin/display/devices/[id]/revoke",
      "GET /api/admin/display/layouts",
      "POST /api/admin/display/layouts",
      "DELETE /api/admin/display/layouts/[id]",
      "GET /api/admin/display/layouts/[id]",
      "PUT /api/admin/display/layouts/[id]",
      "GET /api/admin/display/lodge-config",
      "PUT /api/admin/display/lodge-config",
      "GET /api/admin/display/preview",
      "POST /api/admin/display/preview-grant",
      "GET /api/admin/display/reference/conditions",
      "GET /api/admin/display/templates",
      "POST /api/admin/display/templates",
      "DELETE /api/admin/display/templates/[id]",
      "GET /api/admin/display/templates/[id]",
      "PUT /api/admin/display/templates/[id]",
    ],
  },
  // Door codes and emergency access, never written by an app either; and the
  // links that let someone in: a maintenance QR sign's link, answered only
  // when minted, and a meeting's host link.
  {
    reason: "access-secrets",
    routes: [
      "GET /api/admin/lodge-instructions",
      "PUT /api/admin/lodge-instructions",
      "POST /api/admin/maintenance-reports/tokens",
      "POST /api/calendar/events/[id]/join",
    ],
  },
  // The officer copy of the chore roster is a page made to be printed.
  { reason: "needs-browser", routes: ["GET /api/chores/roster/[date]/print"] },
  // A connection reads only the member's own food orders (ALP-796), so an
  // officer's app could price or tick off another member's order unseen; and
  // the food officer's address the settings save writes is never sent to one.
  {
    reason: "unread-value",
    routes: [
      "PATCH /api/food-orders/[id]/price",
      "POST /api/food-orders/[id]/received",
      "PUT /api/admin/food-orders/settings",
    ],
  },

  // --- Content (ALP-723) ---------------------------------------------------
  // File uploads from the officer's browser: photos into a gallery folder, an
  // image into the page image library, and the site logo.
  {
    reason: "needs-browser",
    routes: [
      "POST /api/admin/image-manager/upload",
      "POST /api/admin/image-library",
      "POST /api/admin/site-style/logo",
    ],
  },

  // --- Finance (ALP-721) ---------------------------------------------------
  // Money that goes through Stripe (owner decision, #5305 comment
  // 7131138226, item 1): marking a booking paid cancels the member's open card
  // checkouts and posts a receipt, and withdrawing an extra payment request
  // cancels a card request and retires its ledger row. Marking a member's
  // subscription paid by hand, or reversing it, emails a receipt and moves
  // their booking prices, so it stays with booking mark-paid (owner decision,
  // #5305 comment 7200981104).
  {
    reason: "moves-money",
    routes: [
      "POST /api/admin/bookings/[id]/mark-paid",
      "POST /api/admin/bookings/[id]/additional-payment/withdraw",
      "POST /api/admin/subscriptions/[id]/manual-payment",
    ],
  },
  // #5527: recording a stuck own-money receipt again, or withdrawing its
  // credit, rests on a finance officer's own reading of the bank line in Xero.
  {
    reason: "reads-xero-first",
    routes: [
      "POST /api/admin/xero/operations/[id]/receipt-recovery",
      "POST /api/admin/members/[id]/credits/[requestId]/withdraw-mark",
    ],
  },
  // Handlers that call `requireRecentAuth` without being on `STEP_UP_ROUTES`
  // (which lists the destructive operations, #4619). A connection never holds
  // a fresh proof (`INV-MCP-005`); the census finds every such handler.
  {
    reason: "fresh-proof",
    routes: [
      "POST /api/admin/opening-credits/preview",
      "POST /api/admin/opening-credits/confirm",
      "POST /api/admin/opening-credits/[id]/reverse",
      "POST /api/admin/bookings/import/preview",
      "POST /api/admin/bookings/import/confirm",
      "POST /api/admin/bookings/import/batches/[id]/reverse",
    ],
  },
  // The finance area also holds the club's setup screens: fees, tax, bank
  // details, accounting mappings, and the connections to Xero, Stripe,
  // Google, MiroTalk, analytics and the Alpine Central Server. Credentials,
  // OAuth hand-offs and mappings that every later invoice follows stay where
  // an officer sees the whole screen. `import-members` is the one-off import
  // that seeds the member list from Xero during setup.
  {
    reason: "club-setup",
    routes: [
      "GET /api/admin/alpine-server/version",
      "POST /api/admin/alpine-server/lodge-links",
      "PUT /api/admin/alpine-server/lodge-links",
      "POST /api/admin/alpine-server/other-lodges/download",
      "POST /api/admin/alpine-server/other-lodges/upload",
      "GET /api/admin/club-tax",
      "PUT /api/admin/club-tax",
      "DELETE /api/admin/club-tax",
      "GET /api/admin/club-gst-number",
      "PUT /api/admin/club-gst-number",
      "GET /api/admin/stripe-fee-tax",
      "PUT /api/admin/stripe-fee-tax",
      "GET /api/admin/fee-configuration",
      "POST /api/admin/fee-configuration",
      "GET /api/admin/integrations/analytics",
      "PUT /api/admin/integrations/analytics",
      "POST /api/admin/integrations/analytics/reconsent",
      "GET /api/admin/integrations/credentials",
      "GET /api/admin/integrations/google/status",
      "POST /api/admin/integrations/google/verify/start",
      "GET /api/admin/integrations/mirotalk",
      "GET /api/admin/integrations/stripe/status",
      "GET /api/admin/integrations/wizard-progress",
      "POST /api/admin/integrations/wizard-progress",
      "GET /api/admin/internet-banking-settings",
      "PUT /api/admin/internet-banking-settings",
      "GET /api/admin/setup/finance-report-mappings",
      "PUT /api/admin/setup/finance-report-mappings",
      "POST /api/admin/setup/finance-report-mappings/backfill",
      "GET /api/admin/xero/account-mappings",
      "PUT /api/admin/xero/account-mappings",
      "GET /api/admin/xero/item-code-mappings",
      "PUT /api/admin/xero/item-code-mappings",
      "GET /api/admin/xero/tax-categories",
      "PUT /api/admin/xero/tax-categories",
      "DELETE /api/admin/xero/tax-categories",
      "GET /api/admin/xero/stripe-postings",
      "PUT /api/admin/xero/stripe-postings",
      "GET /api/admin/xero/chart-of-accounts",
      "GET /api/admin/xero/items",
      "GET /api/admin/xero/contact-groups",
      "GET /api/admin/xero/organisation",
      "GET /api/admin/xero/member-grouping",
      "POST /api/admin/xero/member-grouping",
      "GET /api/admin/xero/connect",
      "GET /api/admin/xero/callback",
      "GET /api/admin/xero/webhook-health",
      "PUT /api/admin/xero/webhook-health",
      "GET /api/admin/xero/webhook/verify-status",
      "POST /api/admin/xero/import-members",
    ],
  },
  // --- Support & System and Admin Overview (ALP-724) ---------------------
  // Handlers that admit only a Full Admin (`requireAdmin({ permission: false
  // })`) although their path sits in the support area.
  {
    reason: "full-admin",
    routes: [
      "PUT /api/admin/club-format",
      "GET /api/admin/club-time-zone",
      "PUT /api/admin/club-time-zone",
      "GET /api/admin/environment-safety",
      "PATCH /api/admin/environment-safety",
    ],
  },
  // AI Diagnostics answers a question with its own model.
  { reason: "site-helper", routes: ["POST /api/admin/ai-diagnostics/ask"] },
  // Configuration bundles are zip files. The export is on the fresh-proof list
  // because it can include door codes. Planning and resealing do not hand the
  // codes out.
  {
    reason: "needs-browser",
    routes: [
      "POST /api/admin/config-transfer/plan",
      "POST /api/admin/config-transfer/reseal",
    ],
  },
  // Reissues a failed email with a fresh link: a member setup invite (a
  // sign-in link, website-only as sending one is), a nomination or a
  // membership cancellation confirmation. One handler serves all three.
  { reason: "sign-in-access", routes: ["POST /api/admin/email-failures/[id]/reissue-token"] },
  // The backup setup wizard's resume cursor, and the sidebar's role-menu
  // cookie (whose other methods answer only 405).
  {
    reason: "website-flow",
    routes: [
      "GET /api/admin/backups/wizard-progress",
      "POST /api/admin/backups/wizard-progress",
      "GET /api/admin/menu-role",
      "POST /api/admin/menu-role",
      "PUT /api/admin/menu-role",
      "PATCH /api/admin/menu-role",
      "DELETE /api/admin/menu-role",
    ],
  },
  // Preview as role (C15, #4812): the Full Admin's start and Exit control
  // for a view-only preview (whose other methods answer only 405).
  {
    reason: "role-preview",
    routes: [
      "GET /api/admin/preview-role",
      "POST /api/admin/preview-role",
      "PUT /api/admin/preview-role",
      "PATCH /api/admin/preview-role",
      "DELETE /api/admin/preview-role",
    ],
  },

  // The bounce mailbox setup card's own read (#5517): the server and user
  // name it edits. Its changes need a fresh proof, and whether the job is
  // reading bounces shows in the health action's background jobs.
  { reason: "website-flow", routes: ["GET /api/admin/email-bounce-mailbox"] },

  // The Retire dialog's own read of the connected Xero organisation (#5233),
  // which only matters beside its retire, fresh-proof through `STEP_UP_ROUTES`.
  { reason: "website-flow", routes: ["GET /api/admin/xero/refund-notes/retire-not-found"] },
  // Answers with a redirect into the old finance dashboard, not with data.
  { reason: "website-flow", routes: ["GET /api/finance/legacy-dashboard/auth"] },
  // The paid-booking import screen's own reads (#5005): the batches and one
  // batch's reversal preview, which only matter beside its confirm and
  // reverse, both fresh-proof above.
  {
    reason: "website-flow",
    routes: ["GET /api/admin/bookings/import/batches", "GET /api/admin/bookings/import/batches/[id]"],
  },
  // Also needs the dashboard's shared bearer key, which no person holds.
  { reason: "service-export", routes: ["GET /api/finance/legacy-dashboard/bookings"] },
];

/**
 * Every exact `METHOD /api/path` a permanent exclusion names. The census checks each against a real route file and method, so an
 * entry left behind by a moved or deleted route fails instead of lingering.
 */
export const MCP_EXACT_EXCLUDED_ROUTES: readonly string[] = [
  ...PERMANENT_ROUTES.flatMap((rule) => rule.routes),
];

function underPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

const STEP_UP_ROUTE_KEYS: ReadonlySet<string> = new Set(
  STEP_UP_ROUTES.map((route) => stepUpRouteKey(route.file, route.method)),
);

/**
 * The reason this route method can never be an action, or null. Fresh-proof
 * routes come from `STEP_UP_ROUTES` itself, whatever the club's officer
 * sign-in setting says: the list is never copied here.
 */
export function mcpPermanentExclusion(
  file: string,
  method: string,
): McpPermanentExclusionReason | null {
  if (STEP_UP_ROUTE_KEYS.has(stepUpRouteKey(file, method))) return "fresh-proof";
  const path = adminRouteApiPath(file);
  for (const rule of PERMANENT_PREFIXES) {
    if (rule.prefixes.some((prefix) => underPrefix(path, prefix))) return rule.reason;
  }
  const route = `${method} ${path}`;
  for (const rule of PERMANENT_ROUTES) {
    if (rule.routes.includes(route)) return rule.reason;
  }
  return null;
}

const ACTIONS_BY_ROUTE: ReadonlyMap<string, McpAction> = new Map(
  MCP_ACTIONS.map((action) => [stepUpRouteKey(mcpActionRouteFile(action), action.method), action]),
);

export type McpRouteClassification =
  | { readonly kind: "action"; readonly action: McpAction }
  | { readonly kind: "excluded"; readonly reason: McpPermanentExclusionReason }
  | { readonly kind: "unclassified" };

/** Where one route method stands. `unclassified` fails the census. */
export function classifyMcpRoute(file: string, method: string): McpRouteClassification {
  const permanent = mcpPermanentExclusion(file, method);
  if (permanent) return { kind: "excluded", reason: permanent };

  const action = ACTIONS_BY_ROUTE.get(stepUpRouteKey(file, method));
  if (action) return { kind: "action", action };

  return { kind: "unclassified" };
}
