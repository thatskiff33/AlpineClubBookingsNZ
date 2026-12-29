/**
 * Links that carry a single-use or bearer token (`INV-AUTH-015`).
 *
 * Every such link an email carries is built here, on the configured origin
 * (`getAppBaseUrl()`, from `NEXTAUTH_URL`), and reaches a template only as one
 * whole value such as `{{resetUrl}}`. The raw token is never template data, so
 * no template wording, saved "Public URL" or other setting can decide which
 * site receives it:
 *
 * - `buildTokenLink` is the only place a token is joined to a route;
 * - `TOKEN_LINK_TEMPLATES` names each email that carries one, and the value
 *   that holds it, so the registry, the editor and the send path read one list;
 * - the send path does not rewrite the origin of those emails
 *   (`applyEmailMessageSettingsToHtml`'s `rewriteOrigin`), and refuses a saved
 *   body that does not place the link as a value standing on its own.
 *
 * `token-email-sender-census.test.ts` holds every other source file to it.
 */
import { getAppBaseUrl } from "@/lib/app-url";
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";

/** Where the token sits: a `?token=` query value, or the last path segment. */
type TokenPlacement = "query" | "path";

const TOKEN_LINK_ROUTES = {
  "reset-password": { path: "/reset-password", token: "query" },
  "magic-login": { path: "/login/magic", token: "query" },
  "verify-email": { path: "/verify-email", token: "query" },
  "confirm-email-change": { path: "/confirm-email-change", token: "query" },
  nomination: { path: "/nominations/", token: "path" },
  "membership-cancellation": { path: "/membership-cancellation/", token: "path" },
  "family-invite": { path: "/family-invite/", token: "path" },
  "group-join-verify": { path: "/join/verify/", token: "path" },
  "booking-request-verify": { path: "/booking-requests/verify/", token: "path" },
  pay: { path: "/pay/", token: "path" },
  "booking-request-respond": { path: "/booking-requests/respond/", token: "path" },
  "school-attendee-confirm": { path: "/school-bookings/confirm/", token: "path" },
  chores: { path: "/chores/", token: "path" },
} as const satisfies Record<string, { path: string; token: TokenPlacement }>;

export type TokenLinkKind = keyof typeof TOKEN_LINK_ROUTES;

/** The signed calendar file: `/api/booking-calendar/<booking>?token=…&exp=…`. */
const BOOKING_CALENDAR_PATH = "/api/booking-calendar/";

/** Every route a token link is built on: a `TOKEN_LINK_TEMPLATES` row names one. */
export type TokenLinkRoute = TokenLinkKind | "booking-calendar";

/** Every path a token link is built on: `token-email-sender-census.test.ts` reads it. */
export const TOKEN_LINK_PATHS: readonly string[] = [
  ...Object.values(TOKEN_LINK_ROUTES).map((route) => route.path),
  BOOKING_CALENDAR_PATH,
];

/**
 * A token link built on the configured origin, for route `R`. Only this module
 * makes one. `sendEmail` accepts it only under the link key of a
 * `TOKEN_LINK_TEMPLATES` row that names `R`, so a link built for one route
 * cannot be sent in another route's email. The bare `TokenLink` is every
 * route, which no row accepts. Nest the route so intersecting conflicting
 * links reduces only their route witness to `never`, not the branded string.
 */
export type TokenLink<R extends TokenLinkRoute = TokenLinkRoute> = string & {
  readonly __tokenLink: unique symbol;
  readonly __tokenLinkRoute: { readonly route: R };
};

function onAppOrigin<R extends TokenLinkRoute>(pathname: string, search = ""): TokenLink<R> {
  const url = new URL(pathname, getAppBaseUrl());
  url.search = search;
  return url.toString() as TokenLink<R>;
}

/** The link for `kind`, carrying `token`, on the configured origin. */
export function buildTokenLink<R extends TokenLinkKind>(kind: R, token: string): TokenLink<R> {
  const route = TOKEN_LINK_ROUTES[kind];
  const encoded = encodeURIComponent(token);
  return route.token === "query"
    ? onAppOrigin(route.path, `?token=${encoded}`)
    : onAppOrigin(`${route.path}${encoded}`);
}

/** The signed `.ics` download for one booking, on the configured origin. */
export function buildBookingCalendarLink(params: {
  bookingId: string;
  token: string;
  expiresAtSeconds: number;
}): TokenLink<"booking-calendar"> {
  return onAppOrigin(
    `${BOOKING_CALENDAR_PATH}${encodeURIComponent(params.bookingId)}`,
    `?token=${encodeURIComponent(params.token)}&exp=${params.expiresAtSeconds}`,
  );
}

/**
 * How a template carries its link:
 * - `required`: the body must place `link`, and on its own;
 * - `optional`: the body may place `link`, and only on its own;
 * - `block`: `link` is a pre-composed, labelled block the sender may leave
 *   empty (`{{ical}}`); the label in front of the address is what keeps it
 *   from being read as part of another address.
 */
type TokenLinkPlacement = "required" | "optional" | "block";

interface TokenLinkTemplate {
  route: TokenLinkRoute;
  link: string;
  placement: TokenLinkPlacement;
}

export const TOKEN_LINK_TEMPLATES = {
  "password-reset": { route: "reset-password", link: "resetUrl", placement: "required" },
  "admin-password-reset": { route: "reset-password", link: "resetUrl", placement: "required" },
  "member-setup-invite": { route: "reset-password", link: "resetUrl", placement: "required" },
  "membership-application-approved": { route: "reset-password", link: "resetUrl", placement: "required" },
  "age-up-invitation": { route: "reset-password", link: "resetUrl", placement: "required" },
  "magic-link-login": { route: "magic-login", link: "loginUrl", placement: "required" },
  "email-verification": { route: "verify-email", link: "verifyUrl", placement: "required" },
  "email-change-verification": { route: "confirm-email-change", link: "verifyUrl", placement: "required" },
  "nomination-request": { route: "nomination", link: "reviewUrl", placement: "required" },
  "membership-cancellation-confirmation": {
    route: "membership-cancellation",
    link: "confirmationUrl",
    placement: "required",
  },
  "partner-invite": { route: "family-invite", link: "claimUrl", placement: "required" },
  "group-booking-join-verification": { route: "group-join-verify", link: "verifyUrl", placement: "required" },
  "booking-request-verification": { route: "booking-request-verify", link: "verifyUrl", placement: "required" },
  "booking-request-approved": { route: "pay", link: "payUrl", placement: "required" },
  "booking-review-approved-payment-link": { route: "pay", link: "payUrl", placement: "required" },
  "split-guest-payment-link": { route: "pay", link: "payUrl", placement: "required" },
  "booking-request-quote": { route: "booking-request-respond", link: "respondUrl", placement: "required" },
  "school-attendee-confirmation": { route: "school-attendee-confirm", link: "confirmUrl", placement: "required" },
  "chore-roster": { route: "chores", link: "choreLink", placement: "optional" },
  "booking-confirmed": { route: "booking-calendar", link: "ical", placement: "block" },
} as const satisfies Partial<Record<EmailAuditTemplateName, TokenLinkTemplate>>;

export type TokenLinkTemplateName = keyof typeof TOKEN_LINK_TEMPLATES;

export function isTokenLinkTemplate(
  templateName: string | null | undefined,
): templateName is TokenLinkTemplateName {
  return Boolean(templateName) && Object.hasOwn(TOKEN_LINK_TEMPLATES, templateName as string);
}

/** The link value a template's body must carry, or `null` when none is required. */
export function requiredTokenLinkValue(templateName: string): string | null {
  if (!isTokenLinkTemplate(templateName)) return null;
  const entry: TokenLinkTemplate = TOKEN_LINK_TEMPLATES[templateName];
  return entry.placement === "required" ? entry.link : null;
}

const LINK_SEPARATOR = /^[ \t\r\n]$/;

const TOKEN_LINK_REFERENCE = (link: string) =>
  new RegExp(String.raw`\{\{\s*${link}\s*\}\}`, "g");

/**
 * Each place `body` puts the template's bare link value next to other text.
 * A link value stands alone when nothing but the start or end of the body, a
 * space, a tab or a line break touches it: anything else can join it to an
 * address of another site. That includes Unicode spaces and invisible
 * characters, which a mail client may not treat as the end of an address. The
 * check reads the body's text (a rich body's validation text, whose tags are
 * already gone), so a tag between the two halves does not hide them.
 */
export function findGluedTokenLinks(body: string, templateName: string): string[] {
  if (!isTokenLinkTemplate(templateName)) return [];
  const entry: TokenLinkTemplate = TOKEN_LINK_TEMPLATES[templateName];
  if (entry.placement === "block") return [];
  const glued: string[] = [];
  for (const match of body.matchAll(TOKEN_LINK_REFERENCE(entry.link))) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const before = start === 0 ? "" : body.charAt(start - 1);
    const after = body.charAt(end);
    if ((before && !LINK_SEPARATOR.test(before)) || (after && !LINK_SEPARATOR.test(after))) {
      const lineStart = body.lastIndexOf("\n", start - 1) + 1;
      const lineEnd = body.indexOf("\n", end);
      glued.push(body.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim());
    }
  }
  return Array.from(new Set(glued));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A saved body written before `INV-AUTH-015` built the link itself, as the old
 * default did: `{{BASE_URL}}/reset-password?token={{token}}`. Only that exact
 * form becomes the link value; every other word the officer wrote is kept. Any
 * other use of `{{token}}` is left for validation to refuse.
 */
export function upgradeLegacyTokenLink(body: string, templateName: string): string {
  if (!body || !isTokenLinkTemplate(templateName)) return body;
  const entry: TokenLinkTemplate = TOKEN_LINK_TEMPLATES[templateName];
  if (entry.placement !== "required" || entry.route === "booking-calendar") return body;
  const route = TOKEN_LINK_ROUTES[entry.route];
  const legacyPrefix = route.token === "query" ? `${route.path}?token=` : route.path;
  const legacy = new RegExp(
    String.raw`\{\{\s*BASE_URL\s*\}\}${escapeRegExp(legacyPrefix)}\{\{\s*token\s*\}\}`,
    "g",
  );
  return body.replace(legacy, `{{${entry.link}}}`);
}

/**
 * A saved override with a body in the old default link form moved to the link
 * value, every other word kept (`upgradeLegacyTokenLink`). The editor shows
 * this and the send path uses it; nothing is stored until the officer saves.
 */
export function upgradeTemplateOverride<
  T extends { templateName: string; bodyText: string | null; bodyHtml?: string | null },
>(override: T): T {
  if (!isTokenLinkTemplate(override.templateName)) return override;
  const upgrade = (body: string | null | undefined) =>
    body == null ? body : upgradeLegacyTokenLink(body, override.templateName);
  return { ...override, bodyText: upgrade(override.bodyText), bodyHtml: upgrade(override.bodyHtml) };
}

/**
 * Why a saved override for a token-link email may not be sent: its link is not
 * standing alone, a required link is missing, or the body still uses the raw
 * `{{token}}`, which no sender supplies. Read from the template validator's
 * result. Only these set an override aside; the template's other rules keep
 * their usual meaning, and the editor flags them.
 */
export function tokenLinkOverrideProblems(
  templateName: string,
  validation: {
    tokenLinksNotAlone: string[];
    missingRequiredTokens: string[];
    unknownTokens: string[];
    disallowedTokens: string[];
  },
): string[] {
  if (!isTokenLinkTemplate(templateName)) return [];
  const requiredLink = requiredTokenLinkValue(templateName);
  const usedTokens = [...validation.unknownTokens, ...validation.disallowedTokens];
  return [
    validation.tokenLinksNotAlone.length > 0 ? "token_link_not_alone" : null,
    requiredLink && validation.missingRequiredTokens.includes(requiredLink) ? "token_link_missing" : null,
    usedTokens.includes("token") ? "raw_token" : null,
  ].filter((problem): problem is string => problem !== null);
}

/** What the admin preview shows for a template's link value. */
export function sampleTokenLinkData(templateName: string): Record<string, string> {
  if (!isTokenLinkTemplate(templateName)) return {};
  const entry: TokenLinkTemplate = TOKEN_LINK_TEMPLATES[templateName];
  if (entry.placement === "block" || entry.route === "booking-calendar") return {};
  const route = TOKEN_LINK_ROUTES[entry.route];
  const url = new URL(
    route.token === "query" ? route.path : `${route.path}sample-token`,
    "https://bookings.example.org",
  );
  if (route.token === "query") url.search = "?token=sample-token";
  return { [entry.link]: url.toString() };
}
