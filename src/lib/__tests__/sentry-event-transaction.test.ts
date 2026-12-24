import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadBrowserSentryInit, SENTRY_INIT_FILES } from "@/lib/__tests__/helpers/sentry-init-files";

const { init } = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({
  init,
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

// Sentry names an error event `METHOD <raw path>` unless the request is also
// traced, so a press that failed would send the token it did not spend.
it.each(SENTRY_INIT_FILES)("%s keeps an emailed link's token out of an error event (INV-AUTH-017)", async (file) => {
  vi.stubEnv("SENTRY_DSN", "https://public@example.ingest.sentry.io/1");
  init.mockClear();
  if (file === "src/instrumentation-client.ts") await loadBrowserSentryInit();
  else await import(path.join(ROOT, file));

  const { beforeSend } = init.mock.calls[0]![0];
  const sent = beforeSend({ transaction: `POST ${ADDRESS}`, extra: { path: ADDRESS } });
  expect(sent.transaction).toBe("POST /api/booking-requests/verify/[REDACTED]");
  expect(JSON.stringify(sent)).not.toContain(TOKEN);
  expect(beforeSend({ transaction: "GET /bookings/[id]" }).transaction).toBe("GET /bookings/[id]");
});
