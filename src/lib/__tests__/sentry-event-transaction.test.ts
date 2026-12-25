import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBrowserSentryInit, SENTRY_INIT_FILES } from "@/lib/__tests__/helpers/sentry-init-files";

const { init, on } = vi.hoisted(() => ({ init: vi.fn(), on: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({
  init,
  getClient: () => ({ on }),
  breadcrumbsIntegration: vi.fn(),
  captureRouterTransitionStart: vi.fn(),
}));
vi.mock("@/lib/sentry-server-integrations", () => ({ buildServerSentryIntegrations: vi.fn() }));

const ROOT = path.resolve(__dirname, "../../..");
const TOKEN = "a1b2c3d4".repeat(8);
const ADDRESS = `/api/booking-requests/verify/${TOKEN}`;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// The log redactor reads the date in this as a phone number.
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0";

async function runInit(file: (typeof SENTRY_INIT_FILES)[number]) {
  vi.resetModules();
  vi.stubEnv("SENTRY_DSN", "https://public@example.ingest.sentry.io/1");
  init.mockClear();
  on.mockClear();
  if (file === "src/instrumentation-client.ts") await loadBrowserSentryInit();
  else await import(path.join(ROOT, file));
  return init.mock.calls[0]![0];
}

describe.each(SENTRY_INIT_FILES)("%s (INV-AUTH-017)", (file) => {
  // Sentry names an error event `METHOD <raw path>` unless the request is also
  // traced, so a press that failed would send the token it did not spend.
  it("keeps an emailed link's token out of an error event", async () => {
    const { beforeSend } = await runInit(file);
    const sent = beforeSend({ transaction: `POST ${ADDRESS}`, extra: { path: ADDRESS } });
    expect(sent.transaction).toBe("POST /api/booking-requests/verify/[REDACTED]");
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
    expect(beforeSend({ transaction: "GET /bookings/[id]" }).transaction).toBe("GET /bookings/[id]");
  });

  // Brackets can read as JSON, which the redactor takes apart from the text before it.
  it("does so wherever the event holds an address that ends in brackets", async () => {
    const { beforeSend, beforeBreadcrumb } = await runInit(file);
    const url = `https://club.test/verify-email?token=${TOKEN}&x=[1]`;
    const redacted = "https://club.test/verify-email?token=[REDACTED]&x=[1]";
    const sent = beforeSend({
      message: url,
      transaction: url,
      request: { url, query_string: `token=${TOKEN}&x=[1]`, headers: { Referer: url, "User-Agent": FIREFOX }, data: { note: url } },
      extra: { path: url, list: [url, 1, null] },
      breadcrumbs: [{ category: "navigation", data: { from: url, to: "/login" } }],
      exception: { values: [{ type: "Error", value: url, stacktrace: { frames: [{ filename: url, lineno: 7 }] } }] },
    });
    expect(sent).toEqual({
      message: redacted,
      transaction: redacted,
      request: { url: redacted, query_string: "token=[REDACTED]&x=[1]", headers: { Referer: redacted, "User-Agent": FIREFOX }, data: { note: redacted } },
      extra: { path: redacted, list: [redacted, 1, null] },
      breadcrumbs: [{ category: "navigation", data: { from: redacted, to: "/login" } }],
      exception: {
        values: [{ type: "Error", value: redacted, stacktrace: { frames: [{ filename: redacted, lineno: 7 }] } }],
      },
    });
    expect(beforeBreadcrumb({ category: "navigation", data: { from: url } }).data.from).toBe(redacted);
  });

  // Sentry records both without the `?`, where `code` is an ordinary word.
  it.each(["code", "state"])("keeps an OAuth %s that opens a query out of an event and a breadcrumb", async (key) => {
    const { beforeSend, beforeBreadcrumb } = await runInit(file);
    const query = `${key}=${TOKEN}&page=2`;
    const redacted = `${key}=[REDACTED]&page=2`;
    const prose = `${key}=CONFIRMED`;
    const sent = beforeSend({ message: prose, request: { query_string: query } });
    expect(sent).toEqual({ message: prose, request: { query_string: redacted } });
    expect(beforeBreadcrumb({ category: "fetch", data: { "url.query": query } }).data["url.query"]).toBe(redacted);
  });

  // `sentry-sent-segment-name.test.ts` shows why, with the real SDK on the server.
  it("redacts the root span's name in what the SDK sends", async () => {
    await runInit(file);
    const [, onEnvelope] = on.mock.calls.find(([hook]) => hook === "beforeEnvelope")!;
    const segment = (value: string) => ({ attributes: { "sentry.segment.name": { value, type: "string" } } });
    const envelope = [
      { trace: { transaction: `GET ${ADDRESS}`, trace_id: "t" } },
      [
        [{ type: "span" }, { items: [segment(`GET ${ADDRESS}`), segment("GET /bookings/[id]"), {}] }],
        [{ type: "event" }, { message: "kept" }],
      ],
    ];
    onEnvelope(envelope);
    expect(envelope).toEqual([
      { trace: { transaction: "GET /api/booking-requests/verify/[REDACTED]", trace_id: "t" } },
      [
        [
          { type: "span" },
          { items: [segment("GET /api/booking-requests/verify/[REDACTED]"), segment("GET /bookings/[id]"), {}] },
        ],
        [{ type: "event" }, { message: "kept" }],
      ],
    ]);
    expect(() => onEnvelope([{}, []])).not.toThrow();
  });
});
