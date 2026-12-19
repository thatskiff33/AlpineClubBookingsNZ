/**
 * The derived read-only credential (ALP-944). Two processes that never talk to
 * each other — the deploy's provisioning step and the running app — must work out
 * the same password, and neither may ever arrive at the application's own role.
 * The real-PostgreSQL proof that a login with it succeeds is in
 * `src/lib/__tests__/ai-diagnostics-select-only-role.realdb.test.ts`.
 */
import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  buildScramSha256Verifier,
  deriveDiagnosticsCredential,
  isScramSafePassword,
  resolveDiagnosticsDatabaseUrl,
} from "../derived-credential";
import { DIAGNOSTICS_TOOL_BOUNDS } from "../types";

const APP_URL = "postgresql://tac:app-password-not-a-secret@postgres:5432/tacbookings";
const ROLE = "ai_diagnostics_ro";

describe("deriveDiagnosticsCredential", () => {
  it("is the same answer every time, for the same application password and role", () => {
    const first = deriveDiagnosticsCredential(APP_URL, ROLE);
    const second = deriveDiagnosticsCredential(APP_URL, ROLE);
    expect(first).not.toBeNull();
    expect(second).toEqual(first);
    expect(first?.password).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores the application URL's query string, so the deploy and the app cannot disagree", () => {
    // Compose gives the app `?connection_limit=10&pool_timeout=10`; an operator's
    // own URL may carry anything. None of it is key material.
    const bare = deriveDiagnosticsCredential(APP_URL, ROLE);
    const decorated = deriveDiagnosticsCredential(
      `${APP_URL}?connection_limit=10&pool_timeout=10`,
      ROLE,
    );
    expect(decorated?.password).toBe(bare?.password);
  });

  it("changes when the application's password changes, and when the role does", () => {
    const base = deriveDiagnosticsCredential(APP_URL, ROLE);
    const rotated = deriveDiagnosticsCredential(
      APP_URL.replace("app-password-not-a-secret", "another-password"),
      ROLE,
    );
    const otherRole = deriveDiagnosticsCredential(APP_URL, "another_role");
    expect(rotated?.password).not.toBe(base?.password);
    expect(otherRole?.password).not.toBe(base?.password);
  });

  it("never carries the application's password or role into the result", () => {
    const derived = deriveDiagnosticsCredential(APP_URL, ROLE);
    expect(derived?.url).not.toContain("app-password-not-a-secret");
    expect(derived?.url).not.toContain("tac:");
    expect(derived?.password).not.toBe("app-password-not-a-secret");
  });

  it("names the same server and database, the given role, and this module's own pool bound", () => {
    const derived = deriveDiagnosticsCredential(
      `${APP_URL}?connection_limit=10&pool_timeout=10`,
      ROLE,
    );
    const url = new URL(derived?.url ?? "");
    expect(url.username).toBe(ROLE);
    expect(url.host).toBe("postgres:5432");
    expect(url.pathname).toBe("/tacbookings");
    expect([...url.searchParams.entries()]).toEqual([
      ["connection_limit", String(DIAGNOSTICS_TOOL_BOUNDS.maxPoolConnections)],
    ]);
  });

  it("reaches the server the way the application does: transport-security parameters carry across", () => {
    const derived = deriveDiagnosticsCredential(
      `${APP_URL}?sslmode=verify-full&sslrootcert=%2Fcerts%2Fca.pem&pool_timeout=10`,
      ROLE,
    );
    const url = new URL(derived?.url ?? "");
    expect(url.searchParams.get("sslmode")).toBe("verify-full");
    expect(url.searchParams.get("sslrootcert")).toBe("/certs/ca.pem");
    expect(url.searchParams.has("pool_timeout")).toBe(false);
  });

  it("decodes a percent-encoded application password before using it", () => {
    // Encoded at run time, so the tree holds no connection string with an
    // inline password for the secret scan to read.
    const applicationPassword = encodeURIComponent("p@ss/word");
    const encoded = deriveDiagnosticsCredential(
      `postgresql://tac:${applicationPassword}@postgres:5432/tacbookings`,
      ROLE,
    );
    expect(encoded).not.toBeNull();
    expect(encoded?.password).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["not a URL", "not-a-url"],
    ["not PostgreSQL", "mysql://tac:pw@postgres:3306/tacbookings"],
    ["without a password", "postgresql://tac@postgres:5432/tacbookings"],
    ["without a host", "postgresql:///tacbookings"],
    ["with a broken percent-escape in the password", "postgresql://tac:%E0%A4%A@postgres/tacbookings"],
    ["redirected by ?host=", `${APP_URL}?host=elsewhere`],
    ["redirected by ?port=", `${APP_URL}?port=6543`],
    ["redirected by ?user=", `${APP_URL}?user=postgres`],
    ["redirected by ?PASSWORD=", `${APP_URL}?PASSWORD=other`],
  ])("derives nothing from an application URL that is %s", (_label, url) => {
    expect(deriveDiagnosticsCredential(url, ROLE)).toBeNull();
  });

  it("derives nothing for an empty role name", () => {
    expect(deriveDiagnosticsCredential(APP_URL, "")).toBeNull();
  });
});

describe("resolveDiagnosticsDatabaseUrl", () => {
  it("uses the derived string when none is written, and says so", () => {
    const resolved = resolveDiagnosticsDatabaseUrl({
      explicitUrl: undefined,
      appDatabaseUrl: APP_URL,
    });
    expect(resolved).toEqual({
      ok: true,
      source: "derived",
      url: deriveDiagnosticsCredential(APP_URL, ROLE)?.url,
      roleName: ROLE,
    });
  });

  it("lets a written string win, and says so", () => {
    const written = "postgresql://club_diag_ro:written-password@postgres:5432/tacbookings";
    expect(
      resolveDiagnosticsDatabaseUrl({ explicitUrl: written, appDatabaseUrl: APP_URL }),
    ).toEqual({ ok: true, source: "explicit", url: written, roleName: "club_diag_ro" });
  });

  it("reports a written string's problem as the written string's, never falling through to the derived one", () => {
    // A wrong value an operator wrote must be visible as wrong. Quietly deriving
    // instead would set up and use a role they did not ask for.
    expect(
      resolveDiagnosticsDatabaseUrl({ explicitUrl: "not-a-url", appDatabaseUrl: APP_URL }),
    ).toEqual({ ok: false, source: "explicit", problem: "malformed_url" });
    expect(
      resolveDiagnosticsDatabaseUrl({ explicitUrl: APP_URL, appDatabaseUrl: APP_URL }),
    ).toEqual({ ok: false, source: "explicit", problem: "reuses_application_role" });
  });

  it("refuses the derived string too if the application itself runs as the default role name", () => {
    // Every check runs on a derived string as on a written one. A deployment whose
    // application role is literally `ai_diagnostics_ro` gets no diagnostics role.
    expect(
      resolveDiagnosticsDatabaseUrl({
        explicitUrl: undefined,
        appDatabaseUrl: "postgresql://AI_Diagnostics_RO:pw@postgres:5432/tacbookings",
      }),
    ).toEqual({ ok: false, source: "derived", problem: "reuses_application_role" });
  });

  it("is not_set when nothing is written and nothing can be derived", () => {
    expect(
      resolveDiagnosticsDatabaseUrl({ explicitUrl: undefined, appDatabaseUrl: undefined }),
    ).toEqual({ ok: false, source: "derived", problem: "not_set" });
    expect(
      resolveDiagnosticsDatabaseUrl({
        explicitUrl: "",
        appDatabaseUrl: "postgresql://tac@postgres:5432/tacbookings",
      }),
    ).toEqual({ ok: false, source: "derived", problem: "not_set" });
  });

  it("reports a broken percent-escape in the role as malformed rather than throwing", () => {
    expect(
      resolveDiagnosticsDatabaseUrl({
        explicitUrl: "postgresql://%E0%A4%A:pw@postgres:5432/tacbookings",
        appDatabaseUrl: APP_URL,
      }),
    ).toEqual({ ok: false, source: "explicit", problem: "malformed_url" });
  });
});

describe("buildScramSha256Verifier", () => {
  it("produces the stored form PostgreSQL recognises, and never the password", () => {
    const verifier = buildScramSha256Verifier("a-password-not-a-secret");
    expect(verifier).toMatch(
      /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/,
    );
    expect(verifier).not.toContain("a-password-not-a-secret");
  });

  it("agrees with the RFC 7677 worked example", () => {
    // RFC 7677 §3: user `user`, password `pencil`, this salt, 4096 iterations. The
    // RFC publishes the server's signature over the exchange, which is
    // HMAC(ServerKey, AuthMessage) — so a ServerKey that reproduces it is the
    // RFC's own, computed by an independent route.
    const salt = Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64");
    const verifier = buildScramSha256Verifier("pencil", salt);
    const [, serverKey] = verifier.split("$")[2].split(":");
    const authMessage =
      "n=user,r=rOprNGfwEbeRWgbNEkqO," +
      "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096," +
      "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
    const signature = createHmac("sha256", Buffer.from(serverKey, "base64"))
      .update(authMessage)
      .digest("base64");
    expect(signature).toBe("6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=");
    expect(verifier.startsWith("SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$")).toBe(true);
  });

  it("uses a fresh salt each time, as the server's own would be", () => {
    expect(buildScramSha256Verifier("a-password-not-a-secret")).not.toBe(
      buildScramSha256Verifier("a-password-not-a-secret"),
    );
  });

  it.each(["pässword", "tab\there", "", "line\nbreak"])(
    "refuses %j rather than guess how the server would normalise it",
    (password) => {
      expect(isScramSafePassword(password)).toBe(false);
      expect(() => buildScramSha256Verifier(password)).toThrow(/printable ASCII/);
    },
  );

  it("accepts every derived password", () => {
    const derived = deriveDiagnosticsCredential(APP_URL, ROLE);
    expect(isScramSafePassword(derived?.password ?? "")).toBe(true);
  });
});
