import { readFileSync } from "node:fs";
import path from "node:path";
import * as Sentry from "@sentry/nextjs";
import { describe, expect, it, vi } from "vitest";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { SENTRY_INIT_FILES } from "@/lib/__tests__/helpers/sentry-init-files";
import {
  BREACHED_PASSWORD_RANGE_URL,
  isBreachedPasswordRangeUrl,
} from "@/lib/breached-password-endpoint";
import { redactSensitiveQueryParams } from "@/lib/redact-sensitive-json";
import {
  dropBreachedPasswordRangeBreadcrumb,
  redactTokensInJson,
  redactTokensInQuery,
  redactTokensInText,
  ROUTER_ADDRESS_HEADERS,
  scrubBreachedPasswordRange,
  scrubBreachedPasswordRangeDeep,
  scrubBreachedPasswordRangeSpan,
  SENTRY_PRIVACY_INIT_OPTIONS,
} from "@/lib/sentry-privacy-options";
import { TOKEN_QUERY_KEYS } from "@/lib/token-bearing-url";

const ROOT = path.resolve(__dirname, "../../..");

it("ships both automatic Replay rates at zero without a recording integration", () => {
  const source = readFileSync(path.join(ROOT, "src/instrumentation-client.ts"), "utf8");
  expect(source).toMatch(/replaysSessionSampleRate:\s*0,/);
  expect(source).toMatch(/replaysOnErrorSampleRate:\s*0,/);
  expect(source).not.toMatch(/Sentry\.replayIntegration\(/);
});

describe("Sentry 11 collects no more than v10 did (#3892, INV-INT-005, INV-PRIV-011)", () => {
  it("keeps the v10 data-collection baseline", () => {
    const { dataCollection, attachStacktrace } = SENTRY_PRIVACY_INIT_OPTIONS;
    expect(dataCollection.userInfo).toBe(false);
    expect(dataCollection.cookies).toBe(false);
    expect(dataCollection.httpBodies).toEqual([]);
    expect(dataCollection.databaseQueryData).toBe(false);
    expect(dataCollection.queues).toBe(false);
    expect(dataCollection.genAI).toEqual({ inputs: false, outputs: false });
    expect(dataCollection.graphQL).toEqual({ document: false, variables: false });
    for (const list of [
      dataCollection.httpHeaders.request.deny,
      dataCollection.httpHeaders.response.deny,
      dataCollection.urlQueryParams.deny,
    ]) {
      expect(list).toEqual(expect.arrayContaining(["forwarded", "-ip", "remote-", "via", "-user"]));
    }
    expect(attachStacktrace).toBe(false);
  });

  // Next's client router sends the page's own address in both (#5954).
  it("never collects the router headers that repeat the page's address", () => {
    const { request } = SENTRY_PRIVACY_INIT_OPTIONS.dataCollection.httpHeaders;
    expect(request.deny).toEqual(expect.arrayContaining(["next-url", "next-router-state-tree"]));
  });

  it.each(SENTRY_INIT_FILES)("%s spreads the options as the first thing its Sentry.init sets", (file) => {
    const source = readFileSync(path.join(ROOT, file), "utf8");
    expect(source).toMatch(
      /import \{[^}]*\bSENTRY_PRIVACY_INIT_OPTIONS,?[^}]*\} from "@\/lib\/sentry-privacy-options";/,
    );
    expect(source).toMatch(/Sentry\.init\(\{\n(?:\s*\/\/[^\n]*\n)*\s*\.\.\.SENTRY_PRIVACY_INIT_OPTIONS,\n/);
    expect(source).not.toMatch(/\bdataCollection\s*:/);
    expect(source).not.toMatch(/\bsendDefaultPii\b/);
    // Nothing later in the init may restore a v11 default the spread turned off.
    expect(source).not.toMatch(/\battachStacktrace\s*:/);
    // An integration-level `include` overrides dataCollection (MIGRATION.md, RequestData).
    expect(source).not.toMatch(/\b(?:requestDataIntegration|httpClientIntegration)\s*\(/);
  });
});

// #4610 (INV-AUTH-006): the breached-password lookup's outgoing fetch would put
// `<range URL><5-character SHA-1 prefix>` on a Sentry span and breadcrumb.
describe("Sentry never carries the breached-password range prefix (#4610)", () => {
  const PREFIX = "21BD1";
  const RANGE = `${BREACHED_PASSWORD_RANGE_URL}${PREFIX}`;
  const host = new URL(BREACHED_PASSWORD_RANGE_URL).hostname;
  const ignoreSpans = SENTRY_PRIVACY_INIT_OPTIONS.ignoreSpans;
  type Span = Parameters<typeof scrubBreachedPasswordRangeSpan>[0];
  const span = (name: string, attributes: Record<string, unknown>): Span =>
    ({
      trace_id: "t",
      span_id: "s",
      name,
      start_timestamp: 0,
      status: "ok",
      is_segment: false,
      attributes,
    }) as Span;

  // Sentry's own matcher semantics (core `shouldIgnoreSpan`): a bare pattern
  // tests the name; an object's attribute patterns must all match.
  const matches = (pattern: unknown, value: string) =>
    pattern instanceof RegExp ? pattern.test(value) : value.includes(String(pattern));
  const ignored = (name: string, attributes: Record<string, string>) =>
    ignoreSpans.some((entry) =>
      entry instanceof RegExp
        ? matches(entry, name)
        : Object.entries(entry.attributes).every(
            ([key, pattern]) => key in attributes && matches(pattern, attributes[key]),
          ),
    );

  it("keys every filter on the exported endpoint constant", () => {
    expect(scrubBreachedPasswordRange(RANGE)).not.toContain(PREFIX);
    expect(scrubBreachedPasswordRange(RANGE)).toContain(new URL(BREACHED_PASSWORD_RANGE_URL).host);
  });

  it("drops the fetch span by name, url.full, http.url or host, and keeps others", () => {
    expect(ignored(`GET ${RANGE}`, {})).toBe(true);
    expect(ignored(`fetch GET ${RANGE}`, {})).toBe(true);
    expect(ignored(`GET ${host}`, { "url.full": RANGE })).toBe(true);
    expect(ignored("fetch", { "http.url": RANGE })).toBe(true);
    expect(ignored(`GET ${host}`, { "server.address": host, "url.path": `/range/${PREFIX}` })).toBe(true);
    expect(ignored("GET api.stripe.com", { "url.full": "https://api.stripe.com/v1/charges", "server.address": "api.stripe.com" })).toBe(false);
    expect(ignored("GET /range/ABCDE", { "url.full": "https://example.test/range/ABCDE" })).toBe(false);
  });

  it("scrubs a span that reaches beforeSendSpan, and leaves other spans untouched", () => {
    const leaky = scrubBreachedPasswordRangeSpan(
      span(`fetch GET ${RANGE}`, {
        "http.url": RANGE,
        "url.domain": host,
        "url.path": `/range/${PREFIX}`,
        "tags": [RANGE, 1],
      }),
    );
    expect(JSON.stringify(leaky)).not.toContain(PREFIX);
    expect(leaky.attributes["url.domain"]).toBe(host);

    const other = span("GET https://api.stripe.com/v1/range/ABCDE", {
      "url.full": "https://api.stripe.com/v1/range/ABCDE",
      "url.path": "/range/ABCDE",
    });
    const before = JSON.stringify(other);
    expect(JSON.stringify(scrubBreachedPasswordRangeSpan(other))).toBe(before);
    const sent = SENTRY_PRIVACY_INIT_OPTIONS.beforeSendSpan(span(`GET ${RANGE}`, { "url.path": `/range/${PREFIX}`, "url.domain": host }));
    expect(JSON.stringify(sent)).not.toContain(PREFIX);
  });

  it("drops a fetch breadcrumb to the range, and returns others unchanged", () => {
    expect(
      dropBreachedPasswordRangeBreadcrumb({
        category: "http",
        type: "http",
        data: { method: "GET", url: RANGE, status_code: 200 },
      }),
    ).toBeNull();
    expect(dropBreachedPasswordRangeBreadcrumb({ category: "console", message: `fetch failed ${RANGE}` })).toBeNull();
    const other = { category: "http", type: "http", data: { method: "GET", url: "https://api.stripe.com/v1" } };
    expect(dropBreachedPasswordRangeBreadcrumb(other)).toBe(other);
  });

  // #4740 review: console breadcrumbs carry raw arguments, so the walk is
  // bounded, visits each node once and never runs an accessor.
  it("checks a cyclic, many-key breadcrumb in one pass over each node", () => {
    const node: Record<string, unknown> = {};
    for (let i = 0; i < 12; i++) node[`k${i}`] = node;
    const start = process.hrtime.bigint();
    const breadcrumb = { category: "console", data: { arguments: [node, { inner: node }] } };
    expect(dropBreachedPasswordRangeBreadcrumb(breadcrumb)).toBe(breadcrumb);
    expect(scrubBreachedPasswordRangeDeep({ extra: node })).toEqual({ extra: node });
    // Without a visited set this is 12^11 slot reads.
    expect(realElapsedMs(start)).toBeLessThan(1000);
    node.text = `fetch failed for ${RANGE}`;
    expect(dropBreachedPasswordRangeBreadcrumb(breadcrumb)).toBeNull();
  });

  it("skips binary views and caps a huge array by index, both quickly", () => {
    const start = process.hrtime.bigint();
    const buffer = { category: "console", data: { arguments: [new Uint8Array(20_000_000)] } };
    expect(dropBreachedPasswordRangeBreadcrumb(buffer)).toBe(buffer);
    const huge = new Array<number>(5_000_000).fill(0);
    expect(dropBreachedPasswordRangeBreadcrumb({ category: "console", data: { arguments: [huge] } })).toBeNull();
    // Object.keys on either would build millions of keys before the cap applied.
    expect(realElapsedMs(start)).toBeLessThan(1000);
  });

  it("searches a shared node to full depth when it is reached shallower later", () => {
    const shared = { req: { url: RANGE } };
    let deep: Record<string, unknown> = { x: shared };
    for (let i = 0; i < 8; i++) deep = { next: deep };
    // From the root, `shared` is reached first at depth 11, where its children
    // sit at the depth limit and are not entered, and then again at depth 2.
    const breadcrumb = { category: "fetch", data: { a: deep, x: shared } };
    expect(dropBreachedPasswordRangeBreadcrumb(breadcrumb)).toBeNull();
    expect(scrubBreachedPasswordRangeDeep({ extra: { a: deep, x: shared } })?.extra.x.req.url).not.toContain(PREFIX);
  });

  it("never invokes a getter while checking or scrubbing", () => {
    const getter = vi.fn(() => {
      throw new Error("getter ran");
    });
    const withGetter = () => Object.defineProperty({ plain: "ok" }, "url", { get: getter, enumerable: true });
    const breadcrumb = { category: "console", data: { arguments: [withGetter()] } };
    expect(dropBreachedPasswordRangeBreadcrumb(breadcrumb)).toBe(breadcrumb);
    expect(() => scrubBreachedPasswordRangeDeep({ extra: withGetter() })).not.toThrow();
    expect(getter).not.toHaveBeenCalled();
  });

  it("drops a breadcrumb too large to check in full (fail closed)", () => {
    const wide = Array.from({ length: 30_000 }, (_, i) => `line ${i}`);
    expect(dropBreachedPasswordRangeBreadcrumb({ category: "console", data: { arguments: [wide] } })).toBeNull();
    const nested: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) {
      nested[`n${i}`] = Object.fromEntries(Array.from({ length: 200 }, (_, j) => [`v${j}`, j]));
    }
    expect(dropBreachedPasswordRangeBreadcrumb({ category: "console", data: { arguments: [nested] } })).toBeNull();
    // Below the cap, the same shape passes.
    const small = { category: "console", data: { arguments: [wide.slice(0, 100)] } };
    expect(dropBreachedPasswordRangeBreadcrumb(small)).toBe(small);
  });

  it("scrubs an event deep, cycles included, and leaves other strings alone", () => {
    const event: Record<string, unknown> = {
      message: "unrelated",
      exception: { values: [{ type: "TypeError", value: `fetch failed for ${RANGE}` }] },
      extra: { nested: { list: [`see ${RANGE}?x=1`] } },
    };
    event.self = event;
    const scrubbed = scrubBreachedPasswordRangeDeep(event);
    expect(scrubbed).toBe(event);
    expect(JSON.stringify({ ...event, self: undefined })).not.toContain(PREFIX);
    expect(event.message).toBe("unrelated");
  });

  it("walks into the children of a frozen node, and scrubs the writable ones", () => {
    const inner = { value: `fetch failed for ${RANGE}` };
    const list = [`see ${RANGE}`];
    const event = Object.freeze({ extra: inner, exception: Object.freeze([list]), note: "unrelated" });
    expect(scrubBreachedPasswordRangeDeep(event)).toBe(event);
    expect(inner.value).not.toContain(PREFIX);
    expect(list[0]).not.toContain(PREFIX);
  });

  // #4740 review: a string naming the range in a slot the scrub cannot write
  // would reach Sentry, so beforeSend drops the whole event instead.
  it.each([
    ["a frozen object", () => Object.freeze({ frozenText: RANGE })],
    ["a frozen array", () => ({ list: Object.freeze([`see ${RANGE}`]) })],
    [
      "a non-writable property",
      () => Object.defineProperty({}, "value", { value: RANGE, writable: false, enumerable: true }),
    ],
  ])("returns null for an event with the range in %s", (_label, build) => {
    expect(scrubBreachedPasswordRangeDeep({ extra: build() })).toBeNull();
  });

  it("returns null for an event too large to scrub in full", () => {
    const wide = Array.from({ length: 30_000 }, (_, i) => `line ${i}`);
    expect(scrubBreachedPasswordRangeDeep({ extra: { wide } })).toBeNull();
    // A frozen node with nothing naming the range is fine.
    const frozen = { extra: Object.freeze({ list: Object.freeze(["unrelated"]) }) };
    expect(scrubBreachedPasswordRangeDeep(frozen)).toBe(frozen);
  });

  it("never writes a read-only array index, scrubs the rest, and drops the event", () => {
    const list: unknown[] = [RANGE, `see ${RANGE}`, { value: RANGE }];
    Object.defineProperty(list, 0, { value: RANGE, writable: false, enumerable: true, configurable: false });
    expect(scrubBreachedPasswordRangeDeep({ list })).toBeNull();
    expect(list[0]).toBe(RANGE);
    expect(list[1]).not.toContain(PREFIX);
    expect(JSON.stringify(list[2])).not.toContain(PREFIX);
  });

  it("ignores the range request in the Node fetch integration, and no other request", () => {
    // The URL the integration passes: `getAbsoluteUrl(request.origin, request.path)`.
    expect(isBreachedPasswordRangeUrl(RANGE)).toBe(true);
    expect(isBreachedPasswordRangeUrl(BREACHED_PASSWORD_RANGE_URL)).toBe(true);
    expect(isBreachedPasswordRangeUrl(`https://${host}/`)).toBe(false);
    expect(isBreachedPasswordRangeUrl(`http://${host}/range/${PREFIX}`)).toBe(false);
    expect(isBreachedPasswordRangeUrl(`https://example.test/range/${PREFIX}`)).toBe(false);
    expect(isBreachedPasswordRangeUrl(`https://example.test/?next=${RANGE}`)).toBe(false);
    expect(isBreachedPasswordRangeUrl("https://api.stripe.com/v1/charges")).toBe(false);
  });

  it("replaces the server init's default NodeFetch integration with the ignoring one", () => {
    // The server init takes its integrations from one builder (#5262).
    const init = readFileSync(path.join(ROOT, "sentry.server.config.ts"), "utf8");
    expect(init).toMatch(/\n  integrations: buildServerSentryIntegrations,\n/);
    const source = readFileSync(path.join(ROOT, "src/lib/sentry-server-integrations.ts"), "utf8");
    expect(source).toMatch(
      /\n\s*Sentry\.nativeNodeFetchIntegration\(\{ ignoreOutgoingRequests: isBreachedPasswordRangeUrl \}\),\n/,
    );
    // One instance only: a second would be dropped or override this one.
    expect(source.match(/nativeNodeFetchIntegration\(/g)).toHaveLength(1);
    // The integration's name, so core's filterDuplicates swaps out the default.
    expect(Sentry.nativeNodeFetchIntegration().name).toBe("NodeFetch");
  });

  it.each(SENTRY_INIT_FILES)("%s runs the breadcrumb and event filters", (file) => {
    const source = readFileSync(path.join(ROOT, file), "utf8");
    expect(source).toMatch(/beforeBreadcrumb\(breadcrumb\) \{\n(?:\s*\/\/[^\n]*\n)*\s*const kept = dropBreachedPasswordRangeBreadcrumb\(breadcrumb\);/);
    expect(source).toMatch(/return scrubBreachedPasswordRangeDeep\(event\);\n\s*\},/);
    // A later key would replace the shared span filters.
    expect(source).not.toMatch(/\b(?:ignoreSpans|beforeSendSpan)\s*:/);
  });
});

// Spans never pass through `beforeSend`, and Next's root span carries the raw
// request URL. An emailed link's token is live until its button is pressed.
describe("no span carries an emailed link's token (INV-AUTH-017)", () => {
  const TOKEN = "a1b2c3d4".repeat(8);
  const PATH_LINK = `/booking-requests/verify/${TOKEN}`;
  type Span = Parameters<typeof SENTRY_PRIVACY_INIT_OPTIONS.beforeSendSpan>[0];
  const sent = (name: string, attributes: Record<string, unknown>) =>
    SENTRY_PRIVACY_INIT_OPTIONS.beforeSendSpan({ name, attributes } as unknown as Span);

  it.each([
    ["http.target", `/login/magic?token=${TOKEN}`],
    ["http.target", `/verify-email?token=${TOKEN}`],
    ["http.target", `/confirm-email-change?token=${TOKEN}`],
    ["http.target", PATH_LINK],
    ["url.full", `https://club.test${PATH_LINK}`],
    ["url.path", PATH_LINK],
    ["url.path", `/api${PATH_LINK}`],
    ["url.query", `?token=${TOKEN}`],
    // The SDK records a query without its `?`.
    ["url.query", `previewGrant=${TOKEN}`],
    ["http.target", `/verify-email?token=${TOKEN}&x=[1]`],
    ["url.full", `https://club.test${PATH_LINK}#{}`],
  ])("scrubs %s %s", (key, value) => {
    const span = sent("GET /page", { [key]: value });
    expect(JSON.stringify(span)).not.toContain(TOKEN);
    expect(span.attributes[key]).toContain("[REDACTED]");
  });

  // On its own `code` or `state` is an ordinary word, so the key says it is a query.
  it.each(TOKEN_QUERY_KEYS)("scrubs a query that %s opens, recorded without its ?", (key) => {
    const query = `${key}=${TOKEN}&page=2`;
    const redacted = `${key}=[REDACTED]&page=2`;
    expect(sent("GET /page", { "url.query": query }).attributes["url.query"]).toBe(redacted);
    expect(redactTokensInJson({ data: { "url.query": query } })).toEqual({ data: { "url.query": redacted } });
    expect(redactTokensInQuery(query)).toBe(redacted);
  });

  it("still hides the rest of such a query by the log's rules", () => {
    const query = `code=${TOKEN}&q=jane@example.test`;
    expect(redactTokensInQuery(query)).toBe("[REDACTED]");
    expect(sent("GET /page", { "url.query": query }).attributes["url.query"]).toBe("[REDACTED]");
  });

  it("leaves those words alone in an ordinary query and outside one", () => {
    const query = "status=PAID&postcode=1&statement=2";
    expect(sent("GET /page", { "url.query": query }).attributes["url.query"]).toBe(query);
    expect(redactTokensInQuery(query)).toBe(query);
    const prose = "state=CONFIRMED failed with code=P2002";
    expect(sent(prose, { "db.query.summary": prose })).toMatchObject({
      name: prose,
      attributes: { "db.query.summary": prose },
    });
  });

  it("scrubs the span name and header lists", () => {
    const span = sent(`GET ${PATH_LINK}`, {
      "http.request.header.referer": [`https://club.test/verify-email?token=${TOKEN}`, 1],
    });
    expect(JSON.stringify(span)).not.toContain(TOKEN);
    expect(span.attributes["http.request.header.referer"]).toHaveLength(2);
  });

  it("leaves ordinary spans as they were", () => {
    const ordinary = {
      "http.target": "/admin/bookings?from=2026-07-01&status=PAID",
      "url.full": "https://club.test/bookings/cmf3k2x9a0001l208h3v7q2zz",
      "http.route": "/booking-requests/verify/[token]",
      "db.query.text": 'SELECT "id" FROM "Booking" WHERE "lodgeId" = $1',
      "sentry.op": "http.server",
      "http.response.status_code": 200,
      "http.request.header.accept": ["text/html"],
      // The redactor reads `20100101` as a phone number.
      "user_agent.original": "Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0",
    };
    const span = sent("GET /booking-requests/verify/[token]", { ...ordinary });
    expect(span.name).toBe("GET /booking-requests/verify/[token]");
    expect(span.attributes).toEqual(ordinary);
  });

  it.each(ROUTER_ADDRESS_HEADERS)("Caddy's log filter drops %s as well", (header) => {
    const filter = readFileSync(path.join(ROOT, "deploy/caddy/log-redaction.caddy"), "utf8");
    expect(filter.toLowerCase()).toMatch(new RegExp(`^\\s*request>headers>${header} delete$`, "m"));
  });

  it("redactTokensInJson redacts by field name too, and keeps the rest as it was", () => {
    const url = `/verify-email?token=${TOKEN}&x=[1]`;
    expect(redactTokensInJson({ password: "hunter2", list: [url, 3, null, true], at: "/bookings?x=[1]" })).toEqual({
      password: "[REDACTED]",
      list: ["/verify-email?token=[REDACTED]&x=[1]", 3, null, true],
      at: "/bookings?x=[1]",
    });
    expect(redactTokensInJson(redactTokensInJson(url))).toBe("/verify-email?token=[REDACTED]&x=[1]");
  });

  // A redirect to the page that holds the button carries the unspent token.
  it("Caddy's log filter treats a response's Location as it treats the address", () => {
    const filter = readFileSync(path.join(ROOT, "deploy/caddy/log-redaction.caddy"), "utf8");
    const rule = (field: string) =>
      filter.split("\n").flatMap((line) => {
        const start = `\t${field} regexp `;
        return line.startsWith(start) ? [line.slice(start.length)] : [];
      });
    expect(rule("request>uri")).toEqual([expect.stringContaining("token|state|code")]);
    expect(rule("resp_headers>Location")).toEqual(rule("request>uri"));
  });

  it("redacts what comes before a bracket", () => {
    expect(redactTokensInText(`/verify-email?token=${TOKEN}&x=[1]`)).toBe("/verify-email?token=[REDACTED]&x=[1]");
    expect(redactTokensInText(`/verify-email?token=${TOKEN}`)).toBe("/verify-email?token=[REDACTED]");
    expect(redactTokensInText(` /verify-email?token=${TOKEN}&x=[1]\n`)).not.toContain(TOKEN);
    // The rest of that text is still judged when its address was already redacted.
    expect(redactTokensInText(`Bearer ${TOKEN} /pay/${TOKEN} [1]`)).toBe("Bearer [REDACTED] /pay/[REDACTED] [1]");
    expect(redactTokensInText("/dashboard?x=[1]")).toBe("/dashboard?x=[1]");
    expect(redactTokensInText("[1]")).toBe("[1]");
  });

  // The words around an address can name its owner, so Sentry never gets them
  // (ALP-1095). Stored failure messages keep them.
  it.each(["jane@example.test", "jane%40example.test", "0211234567"])(
    "sends none of the text before JSON when it holds %s",
    (value) => {
      const text = `Mail to Jane Doe ${value} failed {"status":400}`;
      const sent = '[REDACTED]{"status":400}';
      expect(redactTokensInText(text)).toBe(sent);
      expect(redactTokensInJson({ note: text, cause: new Error(text) })).toMatchObject({
        note: sent,
        cause: { message: sent },
      });
      // `beforeSend` puts a query through this one first.
      expect(redactTokensInJson(redactSensitiveQueryParams(text))).toBe(sent);
      expect(redactTokensInJson(redactSensitiveQueryParams({ q: text }))).toEqual({ q: sent });
    },
  );

  it("sends the rest of a line whose text before JSON held a token", () => {
    const json = `{"path":"/node_modules/@scope/pkg","ids":[${"1000,".repeat(80)}1]}`;
    expect(redactTokensInJson({ note: `Bearer ${TOKEN} failed ${json}` })).toEqual({
      note: `Bearer [REDACTED] failed ${json}`,
    });
    // An address beside what an earlier pass redacted still costs the whole line.
    expect(redactTokensInText('/pay/[REDACTED] jane@example.test {"a":1}')).toBe("[REDACTED]");
  });

  it.each([`/pay/${TOKEN}`, `Bearer ${TOKEN}`])("sends nothing of a line with %s and an address before its JSON", (secret) => {
    expect(redactTokensInJson(`${secret} sent to jane@example.test {"to":"Jane Doe"}`)).toBe("[REDACTED]");
  });

  // As for text without JSON: the words around what the line still holds go too.
  it.each([
    ["an address in a value", '{"note":"jane@example.test"}'],
    ["an address inside a longer value", '{"a":{"note":"sent to jane@example.test today"}}'],
    ["a phone number under a sensitive key", '{"phone":64211234567}'],
    ["a phone number in JSON inside the JSON", '{"m":"{\\"n\\":64211234567}"}'],
  ])("sends nothing of a line redacted before whose JSON still holds %s", (_what, json) => {
    expect(redactTokensInText(`/pay/[REDACTED] for Jane Doe ${json}`)).toBe("[REDACTED]");
  });

  it("judges a redacted line with long JSON without stalling", () => {
    const line = `/pay/[REDACTED] ${JSON.stringify(Array(2000).fill({ id: 1, c: "abc".repeat(20) }))}`;
    const started = process.hrtime.bigint();
    expect(redactTokensInText(line)).toBe(line);
    expect(realElapsedMs(started)).toBeLessThan(2_000);
  });

  it("sends nothing of a redacted line whose JSON names a person in a key", () => {
    expect(redactTokensInJson(`/pay/${TOKEN} for Jane Doe {"jane@example.test":1}`)).toBe("[REDACTED]");
  });

  it("sends the rest of a line when only a line inside it, or its last value, is hidden", () => {
    const inner = JSON.stringify(`Bearer ${TOKEN} failed {"at":1782864000000}`);
    expect(redactTokensInJson(`Sync failed {"m":${inner},"Message":"Due date is required"}`)).toBe(
      'Sync failed {"m":"[REDACTED]","Message":"Due date is required"}',
    );
    expect(redactTokensInJson(`GET /pay/${TOKEN} failed, token: ["x"]`)).toBe(
      'GET /pay/[REDACTED] failed, token: "[REDACTED]"',
    );
  });

  it("redactTokensInJson judges what the first pass turned into text", () => {
    const error = new Error("failed");
    error.name = `Bearer ${TOKEN}`;
    expect(
      redactTokensInJson({
        error,
        count: BigInt("64211234567"),
        // Beside a redacted address, a number in the JSON is judged as text too.
        note: `/pay/${TOKEN} {"n":64211234567}`,
      }),
    ).toMatchObject({ error: { name: "Bearer [REDACTED]" }, count: "[REDACTED]", note: "[REDACTED]" });
  });
});
