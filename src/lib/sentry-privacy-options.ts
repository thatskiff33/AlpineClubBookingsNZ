import type * as Sentry from "@sentry/nextjs";
import { BREACHED_PASSWORD_RANGE_URL } from "@/lib/breached-password-endpoint";
import { escapeRegExp } from "@/lib/escape-regexp";
import {
  redactAddressSecrets,
  redactSensitiveJson,
  redactSensitiveText,
} from "@/lib/redact-sensitive-json";

type SentryInitOptions = NonNullable<Parameters<typeof Sentry.init>[0]>;
type SentryBreadcrumb = Parameters<NonNullable<SentryInitOptions["beforeBreadcrumb"]>>[0];
type SentryStreamedSpan = Parameters<NonNullable<SentryInitOptions["beforeSendSpan"]>>[0];
type SentryClient = NonNullable<ReturnType<typeof Sentry.getClient>>;

const DENIED_KEY_PARTS = ["forwarded", "-ip", "remote-", "via", "-user"];
/**
 * Next's client router repeats the page's own address in these request headers,
 * token and all (#5954). `deploy/caddy/log-redaction.caddy` drops the same two,
 * and `sentry-privacy-options.test.ts` checks that it does.
 */
export const ROUTER_ADDRESS_HEADERS = ["next-url", "next-router-state-tree"];

// The breached-password range path (#4610, INV-AUTH-006). Sentry instruments
// native fetch, so its outgoing-request span and fetch breadcrumb would carry
// `https://api.pwnedpasswords.com/range/<prefix>`: five characters of the SHA-1
// of a password someone just chose. Matched without the scheme so `url.full`,
// `http.url`, a span name and free text all hit it.
const RANGE_URL = new URL(BREACHED_PASSWORD_RANGE_URL);
const RANGE_HOST_PATH = `${RANGE_URL.host}${RANGE_URL.pathname}`;
const RANGE_SOURCE = escapeRegExp(RANGE_HOST_PATH);
/** Anything naming the range endpoint. Not global, so `.test` keeps no state. */
const RANGE_PATTERN = new RegExp(RANGE_SOURCE, "i");
const RANGE_WITH_PREFIX = () => new RegExp(`${RANGE_SOURCE}[^\\s"'?#&/]*`, "gi");
const RANGE_FILTERED = `${RANGE_HOST_PATH}[Filtered]`;
/** The service's host on its own, as `url.domain` and `server.address` hold it. */
const RANGE_HOST_PATTERN = new RegExp(`^${escapeRegExp(RANGE_URL.hostname)}$`, "i");
/** A bare path attribute (`url.path`) on a span already known to target the host. */
const RANGE_PATH_WITH_PREFIX = new RegExp(`^${escapeRegExp(RANGE_URL.pathname)}[^?#]*`, "i");
/**
 * Deeper than Sentry ever sends: it cuts event and breadcrumb data to depth 3
 * (`normalizeDepth`), before `beforeSend` and after `beforeBreadcrumb`.
 */
const MAX_WALK_DEPTH = 12;
/**
 * Property slots one walk reads at most. A console breadcrumb carries the raw
 * arguments, which can be a DOM node with React fibre properties or an error
 * holding a whole HTTP response, so the walk needs a hard bound (#4740 review).
 */
const MAX_WALK_SLOTS = 20_000;

/** `text` with every breached-password range prefix replaced by `[Filtered]`. */
export function scrubBreachedPasswordRange(text: string): string {
  return RANGE_PATTERN.test(text) ? text.replace(RANGE_WITH_PREFIX(), RANGE_FILTERED) : text;
}

interface RangeWalk {
  /** A string naming the range endpoint was found. */
  found: boolean;
  /** Such a string is still in place: it sat in a read-only slot. */
  left: boolean;
  /** The walk stopped at MAX_WALK_SLOTS, so it cannot say what the rest holds. */
  capped: boolean;
}

/**
 * The one walk both filters share (INV-SSOT). It re-enters a node only when
 * it reaches it shallower than before (a cycle is never re-entered, and a
 * shared node first met deep is still searched to full depth), reads own data
 * properties only (an accessor is never invoked), skips binary views (a Buffer
 * or typed array holds no strings), counts an array's slots by index before
 * building any key list, and stops at MAX_WALK_DEPTH and MAX_WALK_SLOTS. With
 * `scrub`, each string naming the range is rewritten in place where its slot is
 * writable; without it, the walk stops at the first such string.
 */
function walkRangeStrings(root: object, scrub: boolean): RangeWalk {
  const result: RangeWalk = { found: false, left: false, capped: false };
  const shallowest = new WeakMap<object, number>();
  let slots = 0;
  const finished = () => result.capped || (result.found && !scrub);
  const visitSlot = (node: object, key: string | number, depth: number): void => {
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (!descriptor || !("value" in descriptor)) return;
    const child: unknown = descriptor.value;
    if (typeof child === "string") {
      if (!RANGE_PATTERN.test(child)) return;
      result.found = true;
      if (!scrub) return;
      // A read-only slot (a frozen node's, or one defined non-writable) is
      // never written, since strict mode would throw.
      if (descriptor.writable) {
        (node as Record<string | number, unknown>)[key] = scrubBreachedPasswordRange(child);
      } else {
        result.left = true;
      }
    } else if (child !== null && typeof child === "object") {
      visit(child, depth + 1);
    }
  };
  const countSlot = (): boolean => {
    if (++slots > MAX_WALK_SLOTS) {
      result.capped = true;
      return false;
    }
    return true;
  };
  const visit = (node: object, depth: number): void => {
    if (depth >= MAX_WALK_DEPTH || ArrayBuffer.isView(node)) return;
    const before = shallowest.get(node);
    if (before !== undefined && before <= depth) return;
    shallowest.set(node, depth);
    if (Array.isArray(node)) {
      // By index, so the cap applies before a huge array builds a key list.
      for (let i = 0; i < node.length; i++) {
        if (finished() || !countSlot()) return;
        visitSlot(node, i, depth);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (finished() || !countSlot()) return;
      visitSlot(node, key, depth);
    }
  };
  visit(root, 0);
  return result;
}

/**
 * Scrubs the range prefix from every string in `value`, in place, and returns
 * it; or returns null, so `beforeSend` drops the event, when it cannot vouch
 * for the result: a string naming the range sits in a read-only slot, or the
 * walk hit its size cap. Used on events, which may hold the URL in an
 * exception message, `extra` or a breadcrumb added before this filter existed.
 */
export function scrubBreachedPasswordRangeDeep<T>(value: T): T | null {
  if (typeof value === "string") return scrubBreachedPasswordRange(value) as T;
  if (value === null || typeof value !== "object") return value;
  const walk = walkRangeStrings(value, true);
  return walk.left || walk.capped ? null : value;
}

/**
 * `beforeBreadcrumb` filter every init calls first: a breadcrumb naming the
 * range endpoint (the fetch breadcrumb's `data.url`, or anywhere else) is
 * dropped, and so is one too large to check in full (fail closed); every other
 * breadcrumb is returned unchanged.
 */
export function dropBreachedPasswordRangeBreadcrumb(
  breadcrumb: SentryBreadcrumb,
): SentryBreadcrumb | null {
  const walk = walkRangeStrings(breadcrumb, false);
  return walk.found || walk.capped ? null : breadcrumb;
}

/**
 * `beforeSendSpan`: the last stop for every streamed span, including spans
 * another instrumentation (Next.js's own fetch span) started, which
 * `ignoreSpans` may not see at start. A span cannot be dropped here, so its
 * name and attribute strings are scrubbed instead.
 */
export function scrubBreachedPasswordRangeSpan(span: SentryStreamedSpan): SentryStreamedSpan {
  const attributes = span.attributes ?? {};
  const targetsService =
    RANGE_PATTERN.test(span.name) ||
    Object.values(attributes).some(
      (value) =>
        typeof value === "string" && (RANGE_PATTERN.test(value) || RANGE_HOST_PATTERN.test(value)),
    );
  span.name = scrubBreachedPasswordRange(span.name);
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string") {
      const scrubbed = scrubBreachedPasswordRange(value);
      span.attributes[key] = targetsService
        ? scrubbed.replace(RANGE_PATH_WITH_PREFIX, `${RANGE_URL.pathname}[Filtered]`)
        : scrubbed;
    } else if (Array.isArray(value)) {
      span.attributes[key] = value.map((item: unknown) =>
        typeof item === "string" ? scrubBreachedPasswordRange(item) : item,
      );
    }
  }
  return span;
}

/** The browser's own name, as a request header or a span attribute. */
const USER_AGENT_KEY = /user[-_]agent/i;

/** What Sentry asks of the log redactor (`RedactionOptions`). */
const SENTRY_REDACTION = { blankTextBeforeJson: true };

/** `text` with every secret the log redactor knows blanked out. */
export function redactTokensInText(text: string): string {
  return redactSensitiveText(text, SENTRY_REDACTION);
}

/** An address's query on a span or a breadcrumb, recorded without its `?`. */
const QUERY_ATTRIBUTE = "url.query";

/**
 * `redactTokensInText` for a query recorded without its `?`. An OAuth `code` or
 * `state` that opens it is an ordinary word to the log redactor, so the address
 * rules read it again with the `?` put back.
 */
function redactTokensInQueryText(query: string): string {
  return redactAddressSecrets(`?${redactTokensInText(query)}`).slice(1);
}

/** The text at `key` of a span's attributes or a breadcrumb's data, redacted. */
function redactTokensAt(key: string, text: string): string {
  return key === QUERY_ATTRIBUTE ? redactTokensInQueryText(text) : redactTokensInText(text);
}

/**
 * `redactSensitiveJson`, with `redactTokensInText` on every string it kept. That
 * second pass judges what the first one made into text: a bigint's digits, an
 * error's name, and the numbers in JSON that follows redacted text.
 */
export function redactTokensInJson(value: unknown): unknown {
  const redactStrings = (node: unknown): unknown => {
    if (typeof node === "string") return redactTokensInText(node);
    if (Array.isArray(node)) return node.map(redactStrings);
    if (node === null || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, item]) => [
        key,
        typeof item === "string" ? redactTokensAt(key, item) : redactStrings(item),
      ]),
    );
  };
  return redactStrings(redactSensitiveJson(value, SENTRY_REDACTION));
}

/** `redactTokensInJson` for an event's `query_string`, an object or a string. */
export function redactTokensInQuery(query: unknown): unknown {
  const redacted = redactTokensInJson(query);
  return typeof redacted === "string" ? redactTokensInQueryText(redacted) : redacted;
}

/**
 * `redactTokensInJson` for an event's request headers, except the browser's own
 * name: the redactor reads the date in Firefox's as a phone number.
 */
export function redactTokensInHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted = redactTokensInJson(headers) as Record<string, string>;
  for (const [key, value] of Object.entries(headers)) {
    if (USER_AGENT_KEY.test(key)) redacted[key] = value;
  }
  return redacted;
}

/**
 * The shared `beforeSendSpan`. Spans never pass through `beforeSend`, and
 * Next's root span carries the raw request URL, so an emailed link's token,
 * live until its button is pressed (`INV-AUTH-017`), is blanked out here. The
 * browser's own name is left alone, as in `redactTokensInHeaders`.
 */
function scrubSpan(span: SentryStreamedSpan): SentryStreamedSpan {
  const scrubbed = scrubBreachedPasswordRangeSpan(span);
  scrubbed.name = redactTokensInText(scrubbed.name);
  for (const [key, value] of Object.entries(scrubbed.attributes ?? {})) {
    if (USER_AGENT_KEY.test(key)) continue;
    if (typeof value === "string") {
      scrubbed.attributes[key] = redactTokensAt(key, value);
    } else if (Array.isArray(value)) {
      scrubbed.attributes[key] = value.map((item: unknown) =>
        typeof item === "string" ? redactTokensInText(item) : item,
      );
    }
  }
  return scrubbed;
}

/**
 * `beforeSendSpan` is not the last writer. As it flushes a trace, the SDK writes
 * the root span's current name on the spans it captured earlier and in the
 * envelope's header, and Next's error page renames the root to
 * `METHOD <raw address>` as it ends. Each init calls this once, so both are
 * redacted on the way out.
 */
export function redactSentSegmentNames(client: SentryClient | undefined): void {
  client?.on("beforeEnvelope", ([header, items]) => {
    const trace = "trace" in header ? (header.trace as { transaction?: unknown } | undefined) : undefined;
    if (typeof trace?.transaction === "string") {
      trace.transaction = redactTokensInText(trace.transaction);
    }
    for (const [itemHeader, payload] of items) {
      if (itemHeader.type !== "span") continue;
      for (const { attributes } of (payload as SentSpans).items) {
        const segment = attributes?.["sentry.segment.name"];
        if (typeof segment?.value === "string") segment.value = redactTokensInText(segment.value);
      }
    }
  });
}

/** The part of a sent span container that `redactSentSegmentNames` reads. */
interface SentSpans {
  items: { attributes?: Record<string, { value: unknown }> }[];
}

/** A span name pattern, or attribute patterns that must all match (Sentry `ignoreSpans`). */
type RangeIgnoreSpan = RegExp | { attributes: Record<string, RegExp> };

/** Spans naming the range endpoint are never recorded (`ignoreSpans`). */
export const BREACHED_PASSWORD_RANGE_IGNORE_SPANS: RangeIgnoreSpan[] = [
  // Static-lifecycle fetch span names and Next.js's `fetch GET <url>` span.
  RANGE_PATTERN,
  { attributes: { "url.full": RANGE_PATTERN } },
  { attributes: { "http.url": RANGE_PATTERN } },
  { attributes: { "url.domain": RANGE_HOST_PATTERN } },
  { attributes: { "server.address": RANGE_HOST_PATTERN } },
  { attributes: { "net.peer.name": RANGE_HOST_PATTERN } },
];

/**
 * The privacy half of every `Sentry.init` (server, edge and browser), defined
 * once so the three cannot drift (INV-INT-005, INV-PRIV-011).
 *
 * Sentry 11 replaced `sendDefaultPii` with `dataCollection`, and LEAVING IT
 * UNSET NOW COLLECTS MORE than v10 did: the client IP on events, cookies,
 * unscrubbed headers, and whole request and response bodies on spans. Spans
 * never pass through `beforeSend`, so the app's redactor would not see a login
 * body there (#3892 review). This is Sentry's documented v10 baseline
 * (MIGRATION.md, "If you want to keep the v10 default behavior"), with the
 * stack-trace default v10 had.
 */
export const SENTRY_PRIVACY_INIT_OPTIONS = {
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: {
      request: { deny: [...DENIED_KEY_PARTS, ...ROUTER_ADDRESS_HEADERS] },
      response: { deny: DENIED_KEY_PARTS },
    },
    httpBodies: [],
    urlQueryParams: { deny: DENIED_KEY_PARTS },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    graphQL: { document: false, variables: false },
  },
  // v11 turned this on by default; captureMessage call sites would gain
  // synthetic stack traces and new issue groups.
  attachStacktrace: false,
  // #4610, #5954: no span carries the breached-password range prefix or a token.
  // Breadcrumbs and events are filtered for the prefix by each init's
  // beforeBreadcrumb and beforeSend, which call
  // dropBreachedPasswordRangeBreadcrumb and scrubBreachedPasswordRangeDeep.
  ignoreSpans: BREACHED_PASSWORD_RANGE_IGNORE_SPANS,
  beforeSendSpan: scrubSpan,
  // Set, so SENTRY_TRACE_LIFECYCLE=static cannot make the SDK skip beforeSendSpan.
  traceLifecycle: "stream",
} satisfies Partial<SentryInitOptions>;
