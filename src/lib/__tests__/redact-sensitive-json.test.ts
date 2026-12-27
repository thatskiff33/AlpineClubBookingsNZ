import { describe, expect, it } from "vitest";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import {
  formatRedactedJson,
  holdsRedactionMark,
  redactSensitiveJson,
  redactSensitiveQueryParams,
  redactSensitiveRecord,
  redactSensitiveText,
} from "@/lib/redact-sensitive-json";

describe("redact-sensitive-json", () => {
  it("redacts sensitive header and token fields in nested payloads", () => {
    expect(
      redactSensitiveJson({
        response: {
          headers: {
            authorization: "Bearer live-token",
            "set-cookie": "session=abc123",
          },
        },
        request: {
          accessToken: "access-token",
          refresh_token: "refresh-token",
          password: "hunter2",
        },
      })
    ).toEqual({
      response: {
        headers: {
          authorization: "[REDACTED]",
          "set-cookie": "[REDACTED]",
        },
      },
      request: {
        accessToken: "[REDACTED]",
        refresh_token: "[REDACTED]",
        password: "[REDACTED]",
      },
    });
  });

  it("redacts the AI app connection's internal sign-in header (ALP-653)", () => {
    expect(
      redactSensitiveJson({ headers: { "x-mcp-principal": "payload.signature", "X-Mcp-Principal": "p.s" } }),
    ).toEqual({ headers: { "x-mcp-principal": "[REDACTED]", "X-Mcp-Principal": "[REDACTED]" } });
  });

  it("redacts JSON-shaped error text that includes an authorization header", () => {
    expect(
      redactSensitiveText(
        '400: {"response":{"statusCode":400,"request":{"headers":{"authorization":"Bearer live-token"}}}}'
      )
    ).toBe(
      '400: {"response":{"statusCode":400,"request":{"headers":{"authorization":"[REDACTED]"}}}}'
    );
  });

  it("redacts stripe token fields in structured payloads", () => {
    expect(
      redactSensitiveJson({
        payment: {
          stripeToken: "st_123",
          stripe_token: "st_456",
        },
      })
    ).toEqual({
      payment: {
        stripeToken: "[REDACTED]",
        stripe_token: "[REDACTED]",
      },
    });
  });

  it("preserves identifiers that merely contain a run of digits", () => {
    // cuids embed digit runs; e.g. "cmqdxeu50002101n22w2ivcas" contains
    // "50002101". These must not be treated as phone numbers, because they are
    // load-bearing in persisted payloads (e.g. a requeue's originalOperationId).
    expect(
      redactSensitiveJson({
        originalOperationId: "cmqdxeu50002101n22w2ivcas",
        bookingId: "cmp20vk3t00q12345678npunsc",
      })
    ).toEqual({
      originalOperationId: "cmqdxeu50002101n22w2ivcas",
      bookingId: "cmp20vk3t00q12345678npunsc",
    });
    expect(redactSensitiveText("cmqdxeu50002101n22w2ivcas")).toBe(
      "cmqdxeu50002101n22w2ivcas"
    );
  });

  // #3535: a Xero id is a UUID, and one whose first or last segment is all
  // digits read as a "phone number" - a stored invoice id came back
  // "[REDACTED]". The two ids below are the delta review's probe shapes (first
  // segment all digits; last segment all digits), completed to full UUIDs.
  it("never redacts a UUID-shaped identifier for its digit segments", () => {
    const firstSegmentDigits = "12345678-ab12-4cde-8f01-23456789abcd";
    const lastSegmentDigits = "0a1b2c3d-4e5f-4a6b-8c7d-021234567890";
    expect(
      redactSensitiveRecord({
        invoiceId: firstSegmentDigits,
        allocations: [{ invoiceId: lastSegmentDigits }],
      })
    ).toEqual({
      invoiceId: firstSegmentDigits,
      allocations: [{ invoiceId: lastSegmentDigits }],
    });
    expect(redactSensitiveText(`invoice ${lastSegmentDigits}`)).toBe(
      `invoice ${lastSegmentDigits}`
    );
  });

  it("still redacts a genuine phone or card-like number, alone or beside a UUID", () => {
    // The same digits as the UUID's last segment, standing alone, are a number.
    expect(redactSensitiveJson({ note: "021234567890" })).toEqual({ note: "[REDACTED]" });
    expect(redactSensitiveJson({ card: "411111111111111" })).toEqual({ card: "[REDACTED]" });
    expect(
      redactSensitiveJson({
        note: "invoice 12345678-ab12-4cde-8f01-23456789abcd, call 0211234567",
      })
    ).toEqual({ note: "[REDACTED]" });
    // An email whose local part is a UUID is still an email.
    expect(
      redactSensitiveJson({ note: "12345678-ab12-4cde-8f01-23456789abcd@example.test" })
    ).toEqual({ note: "[REDACTED]" });
  });

  it("still redacts standalone phone-like numbers on generic fields", () => {
    expect(redactSensitiveJson({ note: "call 021234567 today" })).toEqual({
      note: "[REDACTED]",
    });
    expect(redactSensitiveJson({ ref: "+64211234567" })).toEqual({
      ref: "[REDACTED]",
    });
  });

  it("redacts email and phone fields in structured payloads", () => {
    expect(
      redactSensitiveJson({
        email: "a@b.com",
        phone: "+64211234567",
      })
    ).toEqual({
      email: "[REDACTED]",
      phone: "[REDACTED]",
    });
  });

  it("redacts email values on generic fields", () => {
    expect(
      redactSensitiveJson({
        to: "a@b.com",
      })
    ).toEqual({
      to: "[REDACTED]",
    });
  });

  it("redacts Stripe payment method fields in structured payloads", () => {
    expect(
      redactSensitiveJson({
        payment_method: "pm_1ABC",
      })
    ).toEqual({
      payment_method: "[REDACTED]",
    });
  });

  it("redacts stripe token fields in JSON-shaped text", () => {
    expect(
      redactSensitiveText(
        '500: {"payment":{"stripeToken":"st_123","stripe_token":"st_456"}}'
      )
    ).toBe(
      '500: {"payment":{"stripeToken":"[REDACTED]","stripe_token":"[REDACTED]"}}'
    );
  });

  it("redacts newly sensitive keys in JSON-shaped text", () => {
    expect(
      redactSensitiveText(
        '500: {"email":"a@b.com","phone":"+64211234567","payment_method":"pm_1ABC","chargeId":"ch_1ABC"}'
      )
    ).toBe(
      '500: {"email":"[REDACTED]","phone":"[REDACTED]","payment_method":"[REDACTED]","chargeId":"[REDACTED]"}'
    );
  });

  it("formats redacted JSON for display", () => {
    expect(
      formatRedactedJson({
        headers: {
          authorization: "Bearer live-token",
        },
      })
    ).toContain('"authorization": "[REDACTED]"');
  });

  it("redacts token-bearing URL path segments", () => {
    expect(
      redactSensitiveText(
        "GET /membership-cancellation/abcDEF123_token-with-mixed 200 OK"
      )
    ).toBe("GET /membership-cancellation/[REDACTED] 200 OK");

    expect(
      redactSensitiveText(
        "https://example.test/membership-cancellation/x9_y7-zZ on visit"
      )
    ).toBe("https://example.test/membership-cancellation/[REDACTED] on visit");

    // Subsequent path segments stay intact.
    expect(
      redactSensitiveText(
        "/membership-cancellation/aA1_-/extra/path?keep=true"
      )
    ).toBe("/membership-cancellation/[REDACTED]/extra/path?keep=true");

    expect(
      redactSensitiveText(
        "GET /chores/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
      )
    ).toBe("GET /chores/[REDACTED]");

    expect(
      redactSensitiveText(
        "GET /nominations/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
      )
    ).toBe("GET /nominations/[REDACTED]");

    expect(
      redactSensitiveText(
        "GET /pay/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
      )
    ).toBe("GET /pay/[REDACTED]");

    expect(
      redactSensitiveText(
        "POST /api/pay/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/payment-intent"
      )
    ).toBe("POST /api/pay/[REDACTED]/payment-intent");

    expect(
      redactSensitiveText(
        "GET /booking-requests/verify/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
      )
    ).toBe("GET /booking-requests/verify/[REDACTED]");

    expect(
      redactSensitiveText(
        "GET /api/group-bookings/join/verify/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef 200 OK"
      )
    ).toBe("GET /api/group-bookings/join/verify/[REDACTED] 200 OK");

    // Subsequent path segments stay intact for the group-join token path too.
    expect(
      redactSensitiveText("/group-bookings/join/verify/aA1_-/extra?keep=true")
    ).toBe("/group-bookings/join/verify/[REDACTED]/extra?keep=true");
  });

  it.each([
    "/family-invite/",
    "/school-bookings/confirm/",
    "/join/verify/",
  ])("redacts the token after %s, plain and URL-encoded once or twice", (prefix) => {
    const token = "a1".repeat(32);
    expect(
      redactSensitiveText(`GET https://example.test${prefix}${token}?x=1 200`)
    ).toBe(`GET https://example.test${prefix}[REDACTED]?x=1 200`);

    const encoded = encodeURIComponent(prefix);
    expect(
      redactSensitiveText(`GET /login?callbackUrl=${encoded}${token} 302`)
    ).toBe(`GET /login?callbackUrl=${encoded}[REDACTED] 302`);

    // An encoded address inside another one is encoded again.
    const twice = encodeURIComponent(encoded);
    expect(
      redactSensitiveText(
        `GET /login?callbackUrl=%2Fprofile%3FreturnTo%3D${twice}${token} 302`
      )
    ).toBe(
      `GET /login?callbackUrl=%2Fprofile%3FreturnTo%3D${twice}[REDACTED] 302`
    );

    // JSON after the address does not shield it.
    expect(redactSensitiveText(`GET ${prefix}${token} {"status":200}`)).toBe(
      `GET ${prefix}[REDACTED] {"status":200}`
    );

    // The page above it is not a token link.
    expect(redactSensitiveText(`GET ${prefix.slice(0, -1)} 200`)).toBe(
      `GET ${prefix.slice(0, -1)} 200`
    );
  });

  it("redacts token-bearing callback URLs after URL encoding", () => {
    expect(
      redactSensitiveText(
        "GET /login?callbackUrl=%2Fmembership-cancellation%2FabcDEF123_token 302"
      )
    ).toBe("GET /login?callbackUrl=%2Fmembership-cancellation%2F[REDACTED] 302");

    expect(
      redactSensitiveText(
        "GET /login?callbackUrl=%2Fnominations%2F0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef 302"
      )
    ).toBe("GET /login?callbackUrl=%2Fnominations%2F[REDACTED] 302");

    expect(
      redactSensitiveText(
        "GET /login?callbackUrl=%2Fpay%2F0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef 302"
      )
    ).toBe("GET /login?callbackUrl=%2Fpay%2F[REDACTED] 302");

    expect(
      redactSensitiveText(
        "GET /login?callbackUrl=%2Fbooking-requests%2Fverify%2F0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef 302"
      )
    ).toBe(
      "GET /login?callbackUrl=%2Fbooking-requests%2Fverify%2F[REDACTED] 302"
    );

    expect(
      redactSensitiveText(
        "GET /login?callbackUrl=%2Fgroup-bookings%2Fjoin%2Fverify%2F0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef 302"
      )
    ).toBe(
      "GET /login?callbackUrl=%2Fgroup-bookings%2Fjoin%2Fverify%2F[REDACTED] 302"
    );
  });

  it("redacts token query parameters and Stripe client secrets in plain text", () => {
    expect(
      redactSensitiveText(
        "GET /reset-password?token=live-reset-token&next=/profile"
      )
    ).toBe("GET /reset-password?token=[REDACTED]&next=/profile");

    expect(
      redactSensitiveText(
        "Stripe returned client_secret=pi_123_secret_liveSecret and whsec_liveWebhookSecret"
      )
    ).toBe(
      "Stripe returned client_secret=[REDACTED] and [REDACTED]"
    );
  });

  it("redacts OAuth callback code and state query parameters in plain text", () => {
    expect(
      redactSensitiveText(
        "GET /api/admin/xero/callback?code=live-code&state=csrf-state 302"
      )
    ).toBe(
      "GET /api/admin/xero/callback?code=[REDACTED]&state=[REDACTED] 302"
    );

    expect(
      redactSensitiveText(
        "https://example.org/api/finance/xero/callback?state=csrf&code=oauth-code"
      )
    ).toBe(
      "https://example.org/api/finance/xero/callback?state=[REDACTED]&code=[REDACTED]"
    );
  });

  it("leaves a state or a code in ordinary prose alone", () => {
    const text = "booking state=CONFIRMED failed with code: P2002";
    expect(redactSensitiveText(text)).toBe(text);
  });

  describe("text before JSON on the same line (ALP-1095)", () => {
    const TOKEN = "a1b2c3d4".repeat(4);
    // Built at run time so no secret-shaped literal sits in the file (.gitleaks.toml).
    const STRIPE_KEY = ["sk", "test", "notARealKey"].join("_");

    it.each([
      ["a bearer token", `Bearer ${TOKEN}`, "Bearer [REDACTED]"],
      ["a password", "login failed, password=not-a-real-one", "login failed, password=[REDACTED]"],
      ["a named token", `access_token: ${TOKEN}`, "access_token:[REDACTED]"],
      ["a Stripe secret", `key ${STRIPE_KEY}`, "key [REDACTED]"],
      ["a quoted sensitive field", '"passwordHash": "not-a-hash",', '"passwordHash":"[REDACTED]",'],
    ])("redacts %s as it does without the JSON", (_what, text, redacted) => {
      expect(redactSensitiveText(text)).toBe(redacted);
      expect(redactSensitiveText(`${text} {"status":400}`)).toBe(`${redacted} {"status":400}`);
      expect(redactSensitiveText(`${text} [1]`)).toBe(`${redacted} [1]`);
      expect(redactSensitiveJson({ err: new Error(`${text} {"status":400}`) })).toMatchObject({
        err: { message: `${redacted} {"status":400}` },
      });
      expect(redactSensitiveRecord({ note: `${text} {"status":400}` })).toEqual({
        note: `${redacted} {"status":400}`,
      });
    });

    // A stored Xero failure is read by an officer: the sentence says why it failed.
    it.each([
      ["an address", "jane@example.test"],
      ["an address inside other text", "<mailto:jane@example.test>,"],
      ["a URL-encoded address", "/members?q=jane%40example.test&page=2"],
      ["a phone number", "0211234567"],
      ["a phone number with a prefix", "021-12345678"],
      ["a phone number after an @", "@0211234567"],
    ])("hides the whole word holding %s and keeps the sentence", (_what, word) => {
      const stored = redactSensitiveText(`Contact ${word} was rejected {"status":400}`);
      expect(stored).toBe('Contact [REDACTED] was rejected {"status":400}');
      // The panels redact the stored message again to show it.
      expect(redactSensitiveText(stored)).toBe(stored);
      // Without the JSON, the whole text still goes.
      expect(redactSensitiveText(`Contact ${word} was rejected`)).toBe("[REDACTED]");
    });

    // The first pass leaves `[REDACTED]` in the sentence. Read as the start of
    // JSON, that bracket would send the whole line down the text rules, which
    // blank all of it for one long number and take seconds over long JSON.
    it("keeps the sentence and the JSON when a redacted line is redacted again", () => {
      const line =
        'Contact jane@example.test was rejected {"at":1782864000000,"Message":"Due date is required"}';
      const shown =
        'Contact [REDACTED] was rejected {"at":"[REDACTED]","Message":"Due date is required"}';
      expect(redactSensitiveText(redactSensitiveText(line))).toBe(shown);
      expect(redactSensitiveText(shown)).toBe(shown);

      const path = `Bearer ${TOKEN} failed {"path":"/node_modules/@scope/pkg","ids":[${"1000,".repeat(80)}1]}`;
      expect(redactSensitiveText(redactSensitiveText(path))).toBe(redactSensitiveText(path));
      expect(redactSensitiveText(path)).toContain("@scope/pkg");
    });

    // The text rules hid these before the line was read as text and JSON.
    it.each([
      ["a phone-like number", "/pay/[REDACTED] failed [1782864000000]", '/pay/[REDACTED] failed ["[REDACTED]"]'],
      ["a key holding an address", '/pay/[REDACTED] {"a":{"jane@example.test":1}}', '/pay/[REDACTED] {"a":{"[REDACTED]":1}}'],
      ["a secret in a key", `/pay/[REDACTED] {"Bearer ${TOKEN}":1}`, '/pay/[REDACTED] {"Bearer [REDACTED]":1}'],
      ["a number in JSON inside the JSON", '/pay/[REDACTED] {"m":"{\\"n\\":64211234567,\\"at\\":1}"}', '/pay/[REDACTED] {"m":"{\\"n\\":\\"[REDACTED]\\",\\"at\\":1}"}'],
      ["a secret in a key that names a credential", '/pay/[REDACTED] {"password 0211234567":"x"}', '/pay/[REDACTED] {"password [REDACTED]":"[REDACTED]"}'],
      ["the JSON a credential names", '/pay/[REDACTED] token=["x"]', '/pay/[REDACTED] token="[REDACTED]"'],
    ])("hides %s in a line that was redacted before", (_what, line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("keeps JSON a credential names in a line that was not redacted before", () => {
      const line = 'token: {"Message":"Due date is required"}';
      expect(redactSensitiveText(line)).toBe(line);
    });

    it("leaves the numbers outside such a line alone", () => {
      expect(redactSensitiveJson({ line: "[REDACTED] [1]", id: 64211234567 })).toEqual({
        line: "[REDACTED] [1]",
        id: 64211234567,
      });
    });

    it("redacts a line with long JSON again without stalling", () => {
      const json = JSON.stringify(Array(4000).fill({ id: 1, ok: true, c: "abc" }));
      const once = redactSensitiveText(`Bearer ${TOKEN} ${json}`);
      const started = process.hrtime.bigint();
      expect(redactSensitiveText(once)).toBe(once);
      expect(realElapsedMs(started)).toBeLessThan(2_000);
    });

    it("leaves ordinary words and ids before JSON alone", () => {
      const text =
        'Xero op cmqdxeu50002101n22w2ivcas for 12345678-ab12-4cde-8f01-23456789abcd at node_modules/@scope/pkg/index.js: {"status":400}';
      expect(redactSensitiveText(text)).toBe(text);
    });

    // A word too long to be an address is hidden for its at sign alone: nothing
    // asks what stands around the sign.
    it("hides a word too long to be an address unread when it holds an @", () => {
      const long = "x".repeat(400);
      expect(redactSensitiveText(`at ${long}@y {"a":1}`)).toBe('at [REDACTED] {"a":1}');
      expect(redactSensitiveText(`at ${long}%40y {"a":1}`)).toBe('at [REDACTED] {"a":1}');
      expect(redactSensitiveText(`at ${long} {"a":1}`)).toBe(`at ${long} {"a":1}`);
      expect(redactSensitiveText(`at ${long},0211234567 {"a":1}`)).toBe('at [REDACTED] {"a":1}');
    });
  });

  describe("JSON that is itself the value of a credential (ALP-1104)", () => {
    it.each([
      ['password={"v":"x"}', 'password="[REDACTED]"'],
      ['login failed, token=["x"]', 'login failed, token="[REDACTED]"'],
      ['API_KEY = ["x"]', 'API_KEY = "[REDACTED]"'],
      [`${"word ".repeat(99)}password=["x"]`, `${"word ".repeat(99)}password="[REDACTED]"`],
      ['/callback?code=["x"]', '/callback?code=[REDACTED]"[REDACTED]"'],
    ])("hides it after an equals sign the first time: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    // The JSON stops short of the line's end, or is not the first bracket on it.
    it.each([
      ['password={"v":"x","w":"hush"} was refused', "password=[REDACTED] was refused"],
      ['[xero] password={"v":"x","w":"hush"}', "[xero] password=[REDACTED]"],
      ['[xero] token = ["x", "hush"], then {"n":1}', '[xero] token=[REDACTED], then {"n":1}'],
      ['[xero] token=["}]", "hu\\"sh"]; done', "[xero] token=[REDACTED]; done"],
      ['[xero] token=["x"]hush; done', "[xero] token=[REDACTED]; done"],
      ['[xero] token=["x","hush"]password = hush', "[xero] token=[REDACTED] password=[REDACTED]"],
      ['cut password={"v":"x","w":{"a":"hu', "cut password=[REDACTED]"],
      ['cut password={"v":"x","w":"hu\n    at sync (sync.ts:1)', "cut password=[REDACTED]\n    at sync (sync.ts:1)"],
      ['password={\n  "v": "x",\n  "w": "hush"\n} was refused', "password=[REDACTED] was refused"],
      ['sent password="{\\"v\\":\\"x, hush\\"}" twice', "sent password=[REDACTED] twice"],
      ['password={"v":"x","w":"jane@example.test"} for Jane', "[REDACTED]"],
      ["[xero] idToken=[object Object] is wrong", "[xero] idToken=[REDACTED] is wrong"],
    ])("hides all of it in a line that is not JSON to its end: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
      expect(redactSensitiveText(redacted)).toBe(redacted);
    });

    // An ordinary failure ends in the same words, and the reply says what went wrong.
    it.each([
      'Unexpected token: {"Message":"Due date is required"}',
      'Invalid client_secret: {"Message":"Due date is required"}',
      '401 Bearer {"Message":"Due date is required"}',
      'Xero rejected the contact: "email": ["is not valid"]',
      'status=["PAID"] count={"n":1}',
      '[xero] status=["PAID", "DUE"] count={"n":1} was refused',
    ])("keeps a reply after words that only read like one: %s", (line) => {
      expect(redactSensitiveText(line)).toBe(line);
    });
  });

  describe("a Basic authorisation value (ALP-1104)", () => {
    // Built at run time so no secret-shaped literal sits in the file (.gitleaks.toml).
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    const VALUE = base64(["club-user", "not-a-real-one"].join(":"));

    it.each([
      ["the header", `Authorization: Basic ${VALUE}`, "Authorization: Basic [REDACTED]"],
      ["lower case", `authorization: basic ${VALUE}`, "authorization: basic [REDACTED]"],
      ["upper case", `AUTHORIZATION: BASIC ${VALUE}`, "AUTHORIZATION: BASIC [REDACTED]"],
      ["a quoted value", `Authorization: "Basic ${VALUE}"`, 'Authorization:"[REDACTED]"'],
      ["a value quoted by itself", `Authorization: Basic "${VALUE}"`, 'Authorization: Basic "[REDACTED]"'],
      ["a proxy's header", `Proxy-Authorization=Basic ${VALUE}`, "Proxy-Authorization=Basic [REDACTED]"],
      ["a single-quoted key", `{ 'Authorization': 'Basic ${VALUE}' }`, "{ 'Authorization': 'Basic [REDACTED]' }"],
      ["an escaped key", `sent \\"authorization\\":\\"Basic ${VALUE}\\"`, 'sent \\"authorization\\":\\"Basic [REDACTED]\\"'],
      ["the value without the header", `sent Basic ${VALUE}, got 401`, "sent Basic [REDACTED], got 401"],
      ["a value cut short", `sent Basic ${VALUE.slice(0, 21)}`, "sent Basic [REDACTED]"],
      ["a header whose value is not encoded", "Authorization: Basic membership", "Authorization: Basic [REDACTED]"],
      ["such a value under a quoted key", "{ 'authorization': [ 'Basic membership' ] }", "{ 'authorization': [ 'Basic [REDACTED]' ] }"],
      ["a credential's name and Basic", `token: Basic ${VALUE}`, "token:[REDACTED] [REDACTED]"],
      ["a credential's name and Bearer", `token: Bearer ${VALUE}`, "token:[REDACTED] [REDACTED]"],
      ["a credential's name and the word twice", `token: Bearer Bearer ${VALUE}`, "token:[REDACTED] Bearer [REDACTED]"],
      ["each of several", `Basic ${VALUE} Basic ${VALUE}`, "Basic [REDACTED] Basic [REDACTED]"],
    ])("hides %s", (_what, line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
      expect(redactSensitiveText(redacted)).toBe(redacted);
      expect(redactSensitiveText(`${line} {"status":401}`)).toBe(`${redacted} {"status":401}`);
    });

    // Base64 often ends in `=`, which is not the `=` between a name and its value.
    it.each(["pw", "pw2"])("keeps the reply after a value that ends in an equals sign: %s", (password) => {
      const padded = base64(["user", password].join(":"));
      expect(padded).toMatch(/=$/);
      for (const start of ["Authorization: Basic ", "sent Basic ", "sent Bearer ", "token="]) {
        const redacted = redactSensitiveText(`${start}${padded} {"Message":"Due date is required"}`);
        expect(redacted).not.toContain(padded);
        expect(redacted).toMatch(/ \{"Message":"Due date is required"\}$/);
      }
    });

    it("hides a value that a quote or bracket touches after a credential's name", () => {
      for (const scheme of ["Basic", "Bearer"]) {
        for (const line of [`"token: ${scheme} ${VALUE}"`, `(password: ${scheme} ${VALUE})`, `token: ${scheme} "${VALUE}"`]) {
          expect(redactSensitiveText(line)).not.toContain(VALUE);
        }
      }
    });

    it.each([
      "Unexpected token: bearer access_token = hush",
      "password: Basic token = hush",
      "password: Basic (token= hush",
      "token: Basic authorization:Bearer hush",
      "token: Bearer x-Bearer hush",
    ])("still hides a second credential after the word: %s", (line) => {
      expect(redactSensitiveText(line)).not.toContain("hush");
    });

    it("still judges the line by an address or a number given as the value", () => {
      expect(redactSensitiveText("Authorization: Basic jane@example.test:pw used by Jane")).toBe("[REDACTED]");
      expect(redactSensitiveText("login token: Bearer 6421123456 for Jane")).toBe("[REDACTED]");
    });

    it("hides the header as a JSON key", () => {
      expect(redactSensitiveText(`{"Authorization":"Basic ${VALUE}"}`)).toBe('{"Authorization":"[REDACTED]"}');
      expect(redactSensitiveText(`cut {"Authorization":"Basic ${VALUE}"`)).toBe('cut {"Authorization":"[REDACTED]"');
      expect(redactSensitiveJson({ name: "authorization", raw: ["authorization", `Basic ${VALUE}`] })).toEqual({
        name: "authorization",
        raw: ["authorization", "Basic [REDACTED]"],
      });
    });

    // `Oil`, `fjord` and `Azores` decode to text holding a colon.
    it.each([
      "Basic membership is due",
      "BASIC ACCESS",
      "Basic Oil heating, Basic fjord tour, basic Azores trip",
      "HTTP Basic access authentication failed",
      "Basic: see the basic/standard rates",
      "Basic 2026/27 membership, basic A4 form",
      "authorization failed for Basic membership",
      "The basic authorization: none",
    ])("leaves an ordinary phrase alone: %s", (line) => {
      expect(redactSensitiveText(line)).toBe(line);
    });

    it("reads a long value that holds an at sign, before JSON, without stalling", () => {
      const started = process.hrtime.bigint();
      for (const name of ["Authorization: Basic", "token: Bearer", 'password: Basic "']) {
        redactSensitiveText(`${name} ${"a".repeat(100_000)}@ {"a":1}`);
      }
      expect(realElapsedMs(started)).toBeLessThan(4_000);
    });

    it.each(["password=[\n", "password=[\\\n"])("reads many lines of %j without stalling", (line) => {
      const started = process.hrtime.bigint();
      redactSensitiveText(line.repeat(40_000));
      expect(realElapsedMs(started)).toBeLessThan(4_000);
    });

    it.each(["authorization ", "authorization: ", "Basic ", "Basic", " ", "a", "token: Bearer ", "token: Bearer x", "password=[", "password={} ", VALUE])(
      "reads a long line of %j without stalling",
      (part) => {
        const started = process.hrtime.bigint();
        redactSensitiveText(`${part.repeat(Math.ceil(40_000 / part.length))} {"a":1}`);
        expect(realElapsedMs(started)).toBeLessThan(4_000);
      },
    );
  });

  describe("more spellings of a credential in a sentence (ALP-1116)", () => {
    // Built at run time so no secret-shaped literal sits in the file (.gitleaks.toml).
    const VALUE = ["Hu9sh", "Zq1x", "notReal"].join("");
    const BASIC = Buffer.from(["club-user", "not-a-real-one"].join(":")).toString("base64");

    it.each([
      ["double quotes", `Authorization: Bearer "${VALUE}"`, 'Authorization: Bearer "[REDACTED]"'],
      ["single quotes", `Authorization: Bearer '${VALUE}'`, "Authorization: Bearer '[REDACTED]'"],
      ["escaped quotes", `sent \\"authorization\\": Bearer \\"${VALUE}\\"`, 'sent \\"authorization\\": Bearer \\"[REDACTED]\\"'],
      ["quotes and no header name", `sent Bearer "${VALUE}", got 401`, 'sent Bearer "[REDACTED]", got 401'],
      ["quotes after the header, though it is a word", 'Authorization: Bearer "membership"', 'Authorization: Bearer "[REDACTED]"'],
      ["quotes, holding a space", 'Authorization: Bearer "p@ hush", got 401', 'Authorization: Bearer "[REDACTED]", got 401'],
      ["quotes, holding a comma", "Authorization: Bearer 'p,hush' was sent", "Authorization: Bearer '[REDACTED]' was sent"],
      ["a character no token has", "Authorization: Bearer p@hush, got 401", "Authorization: Bearer [REDACTED], got 401"],
      ["a word with a quote in it", "Authorization: Bearer p'hush was sent", "Authorization: Bearer [REDACTED] was sent"],
      ["a word before a written line break", "Authorization: Bearer p@hush\\r\\nHost: api.xero.com", "Authorization: Bearer [REDACTED]\\r\\nHost: api.xero.com"],
      ["quotes, before a comma", `Bearer "${VALUE}, expired"`, 'Bearer "[REDACTED], expired"'],
      ["quotes, before other words", `Bearer "${VALUE} has expired"`, 'Bearer "[REDACTED] has expired"'],
    ])("hides a Bearer value in %s", (_what, line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
      expect(redactSensitiveText(redacted)).toBe(redacted);
    });

    it.each([
      'Bearer "reason" is missing',
      'Bearer "invalid_token"',
      'the "Bearer" scheme is required',
      "Bearer 'expired' was the answer",
      "401 Bearer (see RFC6750) and Bearer [1234] was refused",
    ])("keeps a word that a sentence quotes after Bearer: %s", (line) => {
      expect(redactSensitiveText(line)).toBe(line);
    });

    // The JSON key list hides each of these as a key.
    it.each([
      "secret", "clientSecret", "totp_secret", "newPassword", "passwordHash", "x-new-password", "reset_token",
      "resetToken", "verification-token", "nominationToken", "sessionToken", "authToken", "idToken", "refresh_token",
      "apiKey", "stripeToken", "x-mcp-principal",
    ])("hides what follows the name %s, as text and as JSON", (name) => {
      expect(redactSensitiveJson({ [name]: "hush" })).toEqual({ [name]: "[REDACTED]" });
      expect(redactSensitiveText(`${name}=hush was refused`)).toBe(`${name}=[REDACTED] was refused`);
      expect(redactSensitiveText(`${name}: hush`)).toBe(`${name}:[REDACTED]`);
      expect(redactSensitiveText(`${name}={"v":"hush"}`)).toBe(`${name}="[REDACTED]"`);
      expect(redactSensitiveText(`[xero] ${name}={"v":"x","w":"hush"} was refused`)).toBe(`[xero] ${name}=[REDACTED] was refused`);
      expect(redactSensitiveText(`${name}: Bearer ${VALUE}`)).toBe(`${name}:[REDACTED] [REDACTED]`);
    });

    it.each([
      "Club Secretary: approved",
      "the secretariat=open until noon",
      'secretary={"status":"away"}',
      "tokenCount=12, tokensUsed: 40",
      'email=["is not valid"]',
      '401 newPassword: {"message":"is too short"}',
      'Invalid secret: {"message":"has expired"}',
      "the new password was not saved",
    ])("keeps words that only look like a credential's name: %s", (line) => {
      expect(redactSensitiveText(line)).toBe(line);
    });

    it.each([
      ["password=abc[1234]", "password=[REDACTED]"],
      ["password: abc[1234]", "password:[REDACTED]"],
      ['login failed, secret=abc{"a":1}', "login failed, secret=[REDACTED]"],
      ["Authorization: Basic abc[1234]", "Authorization: Basic [REDACTED]"],
      ["password=abc[1, 2] was refused", "password=[REDACTED] was refused"],
      ['newPassword: abc["x", "hush"] was refused', "newPassword:[REDACTED] was refused"],
    ])("hides a bracket that is part of the value: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
      expect(redactSensitiveText(line, { blankTextBeforeJson: true })).toBe(redacted);
    });

    it.each([
      ["password=ab[c was refused because the account is locked", "password=[REDACTED] was refused because the account is locked"],
      ['password: ab{c was refused {"Message":"Due date is required"}', 'password:[REDACTED] was refused {"Message":"Due date is required"}'],
      ["password=ab[c failed\n    at login (src/a.ts:1)\n    at y] done", "password=[REDACTED] failed\n    at login (src/a.ts:1)\n    at y] done"],
    ])("ends a value at its word when a bracket in it does not close: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each([
      ["password=abc [1234]", "password=[REDACTED] [1234]"],
      ["password=abc,[1234]", "password=[REDACTED],[1234]"],
      ['password="abc" {"status":400}', 'password=[REDACTED] {"status":400}'],
      ["booking abc[1234]", "booking abc[1234]"],
      [`/pay/${VALUE}[1234]`, "/pay/[REDACTED][1234]"],
    ])("keeps JSON that stands apart from the value: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each([
      ["token: Bearer p@hush done", "token:[REDACTED] [REDACTED] done"],
      ["token: Bearer p$hush!9, then", "token:[REDACTED] [REDACTED], then"],
      ["password: Basic hush:hush", "password:[REDACTED] [REDACTED]"],
      ["token: Bearer (hush)", "token:[REDACTED] [REDACTED]"],
      ["token: Bearer [hush]", "token:[REDACTED] [REDACTED]"],
      ['token: Bearer "p@ hush" done', "token:[REDACTED] \"[REDACTED]\" done"],
      ["token: Bearer 'p@ hush' done", "token:[REDACTED] '[REDACTED]' done"],
      [`token: (Bearer ${VALUE})`, "token:[REDACTED]Bearer [REDACTED]"],
      [`token: x(Basic "${BASIC}")`, 'token:[REDACTED]Basic "[REDACTED]")'],
      ["token: Bearer p'hush was refused", "token:[REDACTED] [REDACTED] was refused"],
      ['token: Bearer p"hush was refused', "token:[REDACTED] [REDACTED] was refused"],
      ["token: Bearer p@hush\\nHost: api.xero.com", "token:[REDACTED] [REDACTED]\\nHost: api.xero.com"],
      ["token: Bearer p\\hush was refused", "token:[REDACTED] [REDACTED] was refused"],
    ])("hides a value holding what no real token has: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("keeps a reply after a credential's name and a scheme", () => {
      for (const name of ["token:[REDACTED]", "Authorization: Bearer"]) {
        const line = `${name.replace("[REDACTED]", " Bearer")} {"Message":"Due date is required"} was refused`;
        expect(redactSensitiveText(line)).toBe(`${name} {"Message":"Due date is required"} was refused`);
      }
      expect(redactSensitiveText('401 token: Bearer {"Message":"Due date is required"}')).toBe(
        '401 token:[REDACTED] {"Message":"Due date is required"}'
      );
      expect(redactSensitiveText('401 Bearer {"Message":"Due date"} was refused')).toBe('401 Bearer {"Message":"Due date"} was refused');
    });

    it.each([
      "secret: password: hush",
      "Authorization: Basic abc'Authorization: Basic hush:x",
      "Authorization: Basic abc'Proxy-Authorization: Basic hush:x",
      "Authorization: Basic abc'X_Authorization: Basic hush:x",
      'login\\npassword: abc\\n"Authorization": "Basic p@hush x',
      "newPassword=x]token: [hush",
      "secret: 'x]token: \"hush",
      "secret: x]token: \"y\"hush",
      "token: Bearer (x)newPassword=Basic 'hush'",
      "token: Bearer x.secret= hush",
      "secret: xtoken:Bearer hush",
      'secret=abc\\nnewPassword:"x"\\n\\"Proxy-Authorization\\":\\"Bearer hush\\"',
    ])("hides the second of two credentials that run together: %s", (line) => {
      expect(redactSensitiveText(line)).not.toContain("hush");
    });

    it.each(["'", '"', "\\"])("hides a second value whose scheme is joined on to the first by %s", (mark) => {
      for (const name of ["", "Authorization: ", "token: "]) {
        const line = `${name}Basic ${BASIC}${mark}Basic ${BASIC} was refused`;
        expect(redactSensitiveText(line)).not.toContain(BASIC);
        expect(redactSensitiveText(line)).toContain(" was refused");
      }
    });

    it.each([
      ["Unexpected token: 20261225 in reply from Xero", "Unexpected token:[REDACTED] in reply from Xero"],
      ["password=0211234567 was refused", "password=[REDACTED] was refused"],
      ["api_key: 1782864000000 has expired", "api_key:[REDACTED] has expired"],
      ['Invalid token: 20261225 {"status":400}', 'Invalid token:[REDACTED] {"status":400}'],
    ])("keeps the sentence round a number after a name that a reply uses as a word: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
      expect(redactSensitiveText(line, { blankTextBeforeJson: true })).toBe(redacted);
    });

    it("hides a second credential joined on to one that holds a number", () => {
      expect(redactSensitiveText(`newPassword=0211234567:Bearer ${VALUE} was refused {"status":400}`)).toBe(
        '[REDACTED] [REDACTED] was refused {"status":400}'
      );
    });

    it("still judges the line by an address or a number it hides", () => {
      for (const value of ["jane@example.test", "0211234567"]) {
        for (const name of ["newPassword=", "secret: ", "password: password: ", "x-mcp-principal=", "Authorization: Basic ", 'Authorization: Bearer "', "token: Bearer ("]) {
          expect(redactSensitiveText(`${name}${value} used by Jane`)).toBe("[REDACTED]");
          const beforeJson = redactSensitiveText(`${name}${value} was refused {"status":400}`);
          expect(beforeJson).toMatch(/\[REDACTED\]"? was refused \{"status":400\}$/);
          expect(beforeJson).not.toContain("hidden@");
          expect(redactSensitiveText(`${name}${value} was refused {"status":400}`, { blankTextBeforeJson: true })).toBe("[REDACTED]");
        }
      }
    });

    it.each([
      ["double quotes", `expected HTTP Basic "Authorization: Basic ${BASIC}" but got 401`, 'expected HTTP Basic "Authorization: Basic [REDACTED]" but got 401'],
      ["single quotes", `expected HTTP Basic 'Authorization: Basic ${BASIC}' but got 401`, "expected HTTP Basic 'Authorization: Basic [REDACTED]' but got 401"],
      ["a proxy's header", `expected HTTP Basic "Proxy-Authorization: Bearer ${VALUE}" but got 401`, 'expected HTTP Basic "Proxy-Authorization: Bearer [REDACTED]" but got 401'],
      ["a line of its own", `expected HTTP Basic\n"Authorization: Basic ${BASIC}" but got 401`, 'expected HTTP Basic\n"Authorization: Basic [REDACTED]" but got 401'],
      ["quotes in quotes", `sent Bearer "the header 'Authorization: Bearer ${VALUE}' is old"`, "sent Bearer \"the header 'Authorization: Bearer [REDACTED]' is old\""],
      ["a phrase that starts with a value", `Bearer "${VALUE}, then Authorization: Bearer ${VALUE}"`, 'Bearer "[REDACTED], then Authorization: Bearer [REDACTED]"'],
    ])("reads the phrase quoted after a scheme for another credential: %s", (_what, line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each([
      [`curl "Authorization: Basic ${["password", "V2"].join("-")}": 401`, 'curl "Authorization: Basic [REDACTED]": 401'],
      [`"token: Bearer ${["my", "secret", "V2"].join("-")}": 401`, '"token:[REDACTED] [REDACTED]": 401'],
      [`token: Bearer '${["Password123", "V2"].join("-")}': rejected`, "token:[REDACTED] '[REDACTED]': rejected"],
    ])("hides a value that holds a credential's word before a quote and a colon: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("judges the whole word of a value, not the part before its comma", () => {
      for (const start of ["newPassword=", "newPassword: Bearer ", "Authorization: Bearer ", "body\\nrefreshToken: ", "body\\rtoken: ", "body\\ttoken: Bearer "]) {
        expect(redactSensitiveText(`${start}P@ss,w0rd.9 was refused`)).toBe("[REDACTED]");
      }
    });

    it.each([
      ['login failed: password: "x"y', '" for lodge 4'],
      ["password='ab'c", "' was refused"],
      ['newPassword="a b"c', " was refused"],
      ['newPassword=\\"a b\\"c', '\\" was refused'],
      ['password="P@ss"', " was refused"],
      ['newPassword="a P@ss"w,', " was refused"],
      [`password="ab"${"q".repeat(330)}P@ss.nz,`, " was refused"],
    ])("judges the whole word that is joined on to a quoted value: %s", (start, end) => {
      expect(redactSensitiveText(`${start}${start.includes("@") ? "" : "@zz,"}w0rd.9${end}`)).toBe("[REDACTED]");
    });

    it.each([
      [`password: a\\ntoken: ${VALUE} x`, "password:[REDACTED] x"],
      [`x-mcp-principal: \\"a c\\"b\\napi_key: ${VALUE} x`, "x-mcp-principal:[REDACTED]api_key:[REDACTED] x"],
      [`x\\ttoken: ${VALUE} x`, "x\\ttoken:[REDACTED] x"],
      [`x\\ntoken: Bearer ab$${VALUE} x`, "x\\ntoken:[REDACTED] [REDACTED] x"],
      [`x\\ntoken={"v":"a","w":"${VALUE}"} more`, "x\\ntoken=[REDACTED] more"],
    ])("reads a name after a written line break wherever a name may end a value: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each([
      ["an object as Node prints it", `{ 'x-mcp-principal': '${VALUE}', status: 'open' }`, "{ 'x-mcp-principal':[REDACTED], status: 'open' }"],
      ["JSON inside a string", `body "{\\"newPassword\\":\\"${VALUE}\\",\\"status\\":\\"open\\"}"`, 'body "{\\"newPassword\\":[REDACTED],\\"status\\":\\"open\\"}"'],
      ["double quotes and an equals sign", `"newPassword" = "${VALUE}" was refused`, '"newPassword"=[REDACTED] was refused'],
      ["the second of two names", `secret: 'password': '${VALUE}' was refused`, "secret:[REDACTED] was refused"],
      ["a value with a space, in escaped quotes", `secret: 'password': \\"a ${VALUE}\\" was refused`, "secret:[REDACTED] was refused"],
    ])("hides the value after a name in quotes: %s", (_what, line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("reads all of a value in JSON that stands inside a string, whatever the value holds", () => {
      for (const mark of ['"', "\\", "'", "\n", '\\"', '"\\']) {
        const body = JSON.stringify(JSON.stringify({ newPassword: `ab${mark} ${VALUE}`, status: "open" }));
        expect(redactSensitiveText(`body ${body} was refused`)).toBe(
          'body "{\\"newPassword\\":[REDACTED],\\"status\\":\\"open\\"}" was refused'
        );
      }
    });

    it.each([
      "{ 'password': ['is too short'] }",
      "{ 'secret': { message: 'has expired' } }",
      'body "{\\"newPassword\\":[\\"is too short\\"]}" was refused',
      "the 'password' was not saved",
    ])("keeps what a reply says about a name in quotes: %s", (line) => {
      expect(redactSensitiveText(line)).toBe(line);
    });

    it("still judges the line by a number in what is printed data, not a sentence", () => {
      expect(redactSensitiveText("{ 'token': 20261225 } used by Jane")).toBe("[REDACTED]");
      expect(redactSensitiveText("Map(1) { 'token' => 20261225 } used by Jane")).toBe("[REDACTED]");
      expect(redactSensitiveText("token => 20261225 used by Jane")).toBe("[REDACTED]");
      expect(redactSensitiveText('token="ab\\"0211234567" used by Jane')).toBe("[REDACTED]");
    });

    it.each([
      [`newPassword="ab\\"${VALUE}" was refused`, "newPassword=[REDACTED] was refused"],
      [`newPassword='ab\\'${VALUE}' was refused`, "newPassword=[REDACTED] was refused"],
      [`newPassword="ab \\" ${VALUE}", status: "open"`, 'newPassword=[REDACTED], status: "open"'],
      [`newPassword="ab\\" ${VALUE}"|status=401`, "newPassword=[REDACTED]|status=401"],
      [`newPassword="ab\\" ${VALUE}"\\nHost: api.xero.com`, "newPassword=[REDACTED]\\nHost: api.xero.com"],
      [`{ password: \`a'b"c ${VALUE}\`, status: 'open' }`, "{ password:[REDACTED], status: 'open' }"],
      [`newPassword="ab\\" ${VALUE}"> was refused`, "newPassword=[REDACTED]> was refused"],
      [`newPassword="ab\\" ${VALUE}"<br>`, "newPassword=[REDACTED]<br>"],
      [`\`newPassword="ab\\" ${VALUE}"\` was refused`, "`newPassword=[REDACTED]` was refused"],
      [`password="ab"\\ntoken=${VALUE}\\nHost: api.xero.com`, "password=[REDACTED]\\ntoken=[REDACTED] api.xero.com"],
      // The backslash is the value's own last character.
      ['newPassword="ab\\" was refused by "Xero"', 'newPassword=[REDACTED] was refused by "Xero"'],
      [`newPassword="ab"${VALUE} was refused`, "newPassword=[REDACTED] was refused"],
    ])("reads a quoted value to its own end: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each([
      [`newPassword => ${VALUE} was refused`, "newPassword=>[REDACTED] was refused"],
      [`Map(1) { 'newPassword' => '${VALUE}' }`, "Map(1) { 'newPassword'=>[REDACTED] }"],
      [`newPassword => {"v":"x","w":"${VALUE}"} was refused`, "newPassword=>[REDACTED] was refused"],
      [`newPassword => {"v":"${VALUE}"}`, 'newPassword => "[REDACTED]"'],
      [`newPassword => {"v":"x ${VALUE}`, "newPassword=>[REDACTED]"],
      [`Authorization => Bearer ${VALUE} was refused`, "Authorization => Bearer [REDACTED] was refused"],
    ])("reads an arrow between a name and its value: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("reads a value that is a whole authorisation header", () => {
      expect(redactSensitiveText(`password: Authorization: Basic ${BASIC} was refused`)).toBe(
        "password: Authorization: Basic [REDACTED] was refused"
      );
      expect(redactSensitiveText("password: Authorization: Bearer 0211234567 used by Jane")).toBe("[REDACTED]");
    });

    it.each([
      [`secret="x y"newPassword: ${VALUE} was refused`, "secret=[REDACTED]newPassword:[REDACTED] was refused"],
      [`Basic "${BASIC}"then{Authorization=Bearer '${VALUE}'`, `Basic "[REDACTED]Authorization=Bearer '[REDACTED]'`],
      [`token: Bearer 'authorization': Basic '${VALUE}'`, "token:[REDACTED] 'authorization': Basic '[REDACTED]'"],
      [`Authorization: Bearer 'authorization': Basic '${VALUE}'`, "Authorization: Bearer 'authorization': Basic '[REDACTED]'"],
      [`token: Bearer 'proxy-authorization': Basic '${VALUE}'`, "token:[REDACTED] 'proxy-authorization': Basic '[REDACTED]'"],
      [`newPassword => {"v":"x Authorization: Bearer\n${VALUE}`, "newPassword=>[REDACTED] Authorization: Bearer [REDACTED]"],
    ])("keeps the name of a second credential that is joined on: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each([
      [`secret=Bearer \\nAuthorization: Basic p@${VALUE} x`, "secret=[REDACTED] \\nAuthorization: Basic [REDACTED] x"],
      [`\\"token\\": Bearer \\nnewPassword: ${VALUE} was refused`, '\\"token\\":[REDACTED] \\nnewPassword:[REDACTED] was refused'],
      [`token: Bearer \\r\\n'newPassword': '${VALUE}' was refused`, "token:[REDACTED] \\r\\n'newPassword':[REDACTED] was refused"],
      [`token: Bearer \nnewPassword: ${VALUE} was refused`, "token:[REDACTED] \nnewPassword:[REDACTED] was refused"],
      [`Authorization: Bearer Basic \\nAuthorization: Basic p@${VALUE} x`, "Authorization: Bearer Basic \\nAuthorization: Basic [REDACTED] x"],
      [`sent Basic \\nAuthorization: Basic p@${VALUE} x`, "sent Basic \\nAuthorization: Basic [REDACTED] x"],
    ])("reads the name on the line after a scheme with no value: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    // The quote before the scheme would be closed by the one that opens the next value.
    it.each([
      `newPassword="Bearer \nAuthorization="Basic p@${VALUE}" x`,
      `password => 'Basic\\n\\n\\'Authorization'='Basic p@${VALUE}' x`,
      `x-mcp-principal:'Bearer  \\r\\n\\authorization:'Basic p@${VALUE}' x`,
      `password: \\"bearer \nAuthorization: \\"Basic p@${VALUE}\\" x`,
      `passwordHash="Basic \ntoken = "ab ${VALUE}" x`,
      `secret: 'Basic \\napi_key: 'Bearer x,${VALUE}' x`,
    ])("reads the name on the line after a quoted scheme with no value: %s", (line) => {
      const redacted = redactSensitiveText(line);
      expect(redacted).not.toContain(VALUE);
      expect(redacted).toMatch(/ x$/);
    });

    it.each([
      [`password='secret=ab ${VALUE}'+x`, "password=[REDACTED]"],
      [`password="secret=ab ${VALUE}"+x was refused`, "password=[REDACTED] was refused"],
      [`password=\\"token: ab ${VALUE}\\"+x was refused`, "password=[REDACTED] was refused"],
      // The first name stands in other quotes than the value.
      [`password: '\\"password\\": ab ${VALUE} more' was refused`, "password:[REDACTED] was refused"],
      [`password="Authorization: Bearer x,${VALUE}"+x was refused`, "password=[REDACTED] was refused"],
      [`password='Authorization: Basic x ${VALUE}'+x was refused`, "password=[REDACTED] was refused"],
      // The second quote opens the inner value.
      [`"api_key"="{secret=x token: "ab ${VALUE}"" x`, '"api_key"=[REDACTED] token:[REDACTED]" x'],
      [`"api_key"='{secret=x token: 'ab ${VALUE}'' x`, "\"api_key\"=[REDACTED] token:[REDACTED]' x"],
    ])("hides a quoted value whole, though it holds a credential's name: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each(["(", '"', "'", '\\"', "x("])("hides the value after two schemes in a row behind %s", (open) => {
      for (const schemes of ["Bearer Basic", "Bearer Bearer Basic", "Basic Basic"]) {
        const redacted = redactSensitiveText(`token=${open}${schemes} ${BASIC} was refused`);
        expect(redacted).not.toContain(BASIC);
        expect(redacted).toMatch(/ was refused$/);
      }
      expect(redactSensitiveText(`token=${open}Bearer Bearer ${VALUE} was refused`)).toBe("token=[REDACTED]Bearer Bearer [REDACTED] was refused");
    });

    it("still judges the line by an address or a number after two schemes", () => {
      for (const value of ["0211234567", "jane@example.test"]) {
        expect(redactSensitiveText(`sent Bearer Bearer ${value} used by Jane`)).toBe("[REDACTED]");
      }
    });

    it.each([
      "a-", "a-a", "newPassword", "password-", "secretary-", "x-newPassword: ", "secret: ", "secret={", "password=a[", "password: password:,",
      'Bearer "a.', "token: Bearer p@ss", 'token: Bearer "', "token: Bearer (", "token=a.", "'authorization", "authorization'", '"', "'", "\\",
      'Basic "Basic \'a ', 'Basic "x Basic a:b ', "'password': ", '\\"password\\":\\"a b\\",', 'newPassword="a\\"', "newPassword => ", "newPassword=a,",
      "token: Bearer \\n", "token: Bearer \n'", "\\n", "password='secret=ab '", 'token="token="', "Bearer ", "Bearer Basic ", "token=(Bearer Bearer ",
      'token="Bearer ', "token='Basic \\n",
    ])("reads a long line of %j without stalling", (part) => {
      const started = process.hrtime.bigint();
      for (const start of ["", "token: Bearer ", 'Authorization: Bearer "', "newPassword="]) {
        redactSensitiveText(`${start}${part.repeat(Math.ceil(160_000 / part.length))} [1]`);
      }
      expect(realElapsedMs(started)).toBeLessThan(4_000);
    });
  });

  // ALP-1142: a quoted name before a colon, and text joined on to a quoted value.
  describe("quoted names and joined values", () => {
    // Built from parts, so that no secret scanner takes it for a real one.
    const VALUE = ["Hu9sh", "Zq1x", "notReal"].join("");

    it.each([
      [`"secret": ${VALUE} x`, '"secret":[REDACTED] x'],
      [`{"newPassword": '${VALUE}'} x`, '{"newPassword":[REDACTED]} x'],
      [`{"newPassword": 'ab ${VALUE}', "status": 401}`, '{"newPassword":[REDACTED], "status": 401}'],
      [`"api_key" : \`ab ${VALUE}\` x`, '"api_key" :[REDACTED] x'],
      [`{"newPassword": "ab ${VALUE}`, '{"newPassword":[REDACTED]'],
      [`"newPassword": "ab ${VALUE}\nHost: api.xero.com`, '"newPassword":[REDACTED]\nHost: api.xero.com'],
      [`"token": Bearer 'ab ${VALUE}' x`, '"token":[REDACTED] x'],
      [`"secret": \\"ab\\"|${VALUE} x`, '"secret":[REDACTED] x'],
      [`"secret": \`ab\`\\n${VALUE} x`, '"secret":[REDACTED] x'],
      // The whole of a quoted value goes, and what the provider said after it stays.
      [`401 "token": "ab ${VALUE}" code 400`, '401 "token":[REDACTED] code 400'],
      [`"secret":'ab '${VALUE} x`, '"secret":[REDACTED] x'],
      // A value that ends in a scheme goes on after it.
      [`"token":password=:Basic ${VALUE} x`, '"token":[REDACTED] x'],
      [`"token":password=:Bearer 'ab ${VALUE}' x`, '"token":[REDACTED] x'],
      [`"token": Bearer Basic ${VALUE} x`, '"token":[REDACTED] x'],
      // A value with no closing quote leaves the next name its opening quote, so that name is read too.
      [`{"message":"bad token=ab","token":"cd,"password":"${VALUE}"}`, '{"message":"bad token=[REDACTED],"token":[REDACTED]"password":[REDACTED]}'],
      [`"token":"ab, "secret" = "${VALUE}" x`, '"token":[REDACTED]"secret"=[REDACTED] x'],
    ])("hides the value after a name in double quotes and a colon: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    // Sentry redacts each event twice, and these names are only read the second time.
    it.each([
      [`{"token":"see token=ab","Authorization":"cd,"cookie":"${VALUE}"}`, '{"token":[REDACTED]"Authorization":"[REDACTED]""cookie":"[REDACTED]"}'],
      [`{"token":"bad token=ab","error":"cd,"Authorization":"${VALUE}"}`, '{"token":[REDACTED]"error":"cd,""Authorization":"[REDACTED]"}'],
      [`{"message":"bad token=ab","token":"cd,"authjs.session-token":"${VALUE}"}`, '{"message":"bad token=[REDACTED],"token":[REDACTED]"authjs.session-token":"[REDACTED]"}'],
    ])("hides, over two passes, the name after a value with no closing quote: %s", (line, redacted) => {
      expect(redactSensitiveText(redactSensitiveText(line))).toBe(redacted);
    });

    // The quote put back for the next pass must not change what the first one reads as quoted.
    it.each([
      [`password={"note":"ab,"secret":"cd"} ${VALUE}`, "password=[REDACTED]"],
      [`password={"note":"ab,"secret":Hu9}${VALUE}} x`, "password=[REDACTED]"],
      [`Key ${VALUE} {"message":"bad token:"Authorization":password: jane@example.test"} x`, "[REDACTED]"],
    ])("hides what follows a credential's JSON with a quote missing, over one pass and two: %s", (line, redacted) => {
      const once = redactSensitiveText(line);
      expect(once).toBe(redacted);
      expect(redactSensitiveText(once)).toBe(redacted);
    });

    it.each([
      [`token: Bearer 'password': '${VALUE}' x`, "token:[REDACTED] '[REDACTED]':[REDACTED] x"],
      [`token: Bearer "newPassword": 'ab ${VALUE}' x`, 'token:[REDACTED] "[REDACTED]":[REDACTED] x'],
      [`token: Bearer \\"password\\": \\"ab ${VALUE}\\" x`, 'token:[REDACTED] \\"[REDACTED]\\":[REDACTED] x'],
    ])("hides the quoted value after a name the scheme rules took for theirs: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("still judges the line by an address or a number after a name in quotes", () => {
      for (const value of ["0211234567", "jane@example.test"]) {
        expect(redactSensitiveText(`"secret": ${value} used by Jane`)).toBe("[REDACTED]");
        expect(redactSensitiveText(`{"token": '${value}'} used by Jane`)).toBe("[REDACTED]");
      }
      // An address may run on past the comma that ends the value.
      for (const start of ['"newPassword": ', 'token: Bearer "x"+']) {
        expect(redactSensitiveText(`${start}jane@mail,example.test used by Jane`)).toBe("[REDACTED]");
      }
    });

    it.each([
      '{"message": "bad", "secret": {"message": "has expired"}} x',
      'refused: "secret": ["is too short"] x',
      'the "password" was not saved: try again',
      '"secretary": Jane Smith',
      `Bearer "[REDACTED]": "401 Unauthorized" from Xero`,
      `Key '[REDACTED]': 'No such key' from Stripe`,
    ])("keeps what a reply says beside a name in double quotes: %s", (line) => {
      expect(redactSensitiveText(line)).toBe(line);
    });

    it.each([
      ['401 "token": Bearer {"Message":"bad"} x', '401 "token":[REDACTED] {"Message":"bad"} x'],
      ['401 "token":password=:Basic {"Message":"bad"} x', '401 "token":[REDACTED] {"Message":"bad"} x'],
      ['{\\"token\\":\\"ab\\"}|refused|400 x', '{\\"token\\":[REDACTED]}|refused|400 x'],
      ["<p>token: `ab`</p><p>Refused</p>", "<p>token:[REDACTED]</p><p>Refused</p>"],
    ])("keeps the reply after a value: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("does not take a token that ends in a credential's word for a name", () => {
      expect(redactSensitiveText('curl "Authorization: Basic password-V2": 401')).toBe(
        'curl "Authorization: Basic [REDACTED]": 401'
      );
      expect(redactSensitiveText(`"Authorization: Bearer ${VALUE}": "401 Unauthorized"`)).toBe(
        '"Authorization: Bearer [REDACTED]": "401 Unauthorized"'
      );
    });

    it.each([
      [`password=\\"ab\\"|${VALUE} x`, "password=[REDACTED] x"],
      [`password=\\'ab\\'|${VALUE} x`, "password=[REDACTED] x"],
      [`newPassword: \\"ab\\"\\n${VALUE} x`, "newPassword:[REDACTED] x"],
      [`secret=\\"ab\\"<${VALUE} x`, "secret=[REDACTED] x"],
      [`secret=\`ab\`|${VALUE} x`, "secret=[REDACTED] x"],
      // The next name still has a value of its own.
      [`password=\\"ab\\"\\ntoken=${VALUE} x`, "password=[REDACTED]\\ntoken=[REDACTED] x"],
      [`password=\\"ab\\"|"token": ${VALUE} x`, 'password=[REDACTED]"token":[REDACTED] x'],
      [`password=\\"ab\\"|'token': '${VALUE}' x`, "password=[REDACTED]'token':[REDACTED] x"],
      // The sign-in header's name keeps its opening quote too, or that would close the value around it.
      [
        `Authorization: Basic "ab c/token=\\"ab\\"|d"Authorization": Bearer 'ab ${VALUE}' x`,
        `Authorization: Basic "[REDACTED] c/token=[REDACTED]"Authorization": Bearer '[REDACTED]' x`,
      ],
      // A name after a written break is read by its own rule, not taken as joined text.
      [
        `Authorization: Basic "ab c/token=\`k\`\\npassword=z|"Authorization": Bearer 'ab ${VALUE}' x`,
        `Authorization: Basic "[REDACTED] c/token=[REDACTED]\\npassword=[REDACTED]Authorization": Bearer '[REDACTED]' x`,
      ],
      [
        `Authorization: Basic "ab c/token=\\"ab\\"\\nAuthorization\\": Basic \\"${VALUE}\\", x`,
        `Authorization: Basic "[REDACTED] c/token=[REDACTED]\\nAuthorization\\": Basic \\"[REDACTED]\\", x`,
      ],
      // So does a value that this one is inside of.
      [`Authorization=Bearer ' ${VALUE} secret=\`ab\`|cd' x`, "Authorization=Bearer '[REDACTED]' x"],
      [`Authorization: Bearer "ab ${VALUE} secret=\`ab\`|cd"} x`, 'Authorization: Bearer "[REDACTED]"} x'],
      [`Authorization: Bearer \\"ab ${VALUE} secret=\`ab\`|cd\\"} x`, 'Authorization: Bearer \\"[REDACTED]\\"} x'],
    ])("hides what is joined on to a value in escaped quotes: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it("still judges the line by an address joined on to a value and to the next name", () => {
      expect(redactSensitiveText('password=\\"ab\\"|jane@example.testnewPassword: x used by Jane')).toBe("[REDACTED]");
    });

    it("hides the value after a name that was taken for the end of the one before it", () => {
      expect(redactSensitiveText(`'api_key'="Basic\\r\\n\\"Authorization" = Basic ${VALUE}" x`)).toBe(
        "'api_key'=[REDACTED] =[REDACTED] x"
      );
      expect(redactSensitiveText("token=ab = refused")).toBe("token=[REDACTED] = refused");
    });

    it.each([
      [`password="ab ${VALUE} password": 401`, "password=[REDACTED]: 401"],
      [`{ password: 'ab ${VALUE} token': 401 }`, "{ password:[REDACTED]: 401 }"],
      [`password="ab ${VALUE} Authorization": Basic x`, "password=[REDACTED]: Basic x"],
    ])("closes a value that ends in a credential's word: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each([
      [`token: Bearer "secret=ab"+${VALUE} x`, 'token:[REDACTED] "[REDACTED] x'],
      [`token=Basic 'x password: ab cd'+${VALUE} x`, "token=[REDACTED] '[REDACTED] x"],
      [`token: Bearer "secret=ab"+${VALUE}== x`, 'token:[REDACTED] "[REDACTED] x'],
      // What is added leaves the quote of the value around it, which would not close without it.
      [`password=\`ab ${VALUE} token: Bearer "ab"+\`cd x`, "password=[REDACTED] x"],
      // What is added is the next name, whose own value stays hidden, with or without a space.
      [`token: Bearer "secret=ab"+newPassword=${VALUE} x`, 'token:[REDACTED] "[REDACTED]"+newPassword=[REDACTED] x'],
      [`token: Bearer "secret=ab"+newPassword= ${VALUE} x`, 'token:[REDACTED] "[REDACTED]newPassword=[REDACTED] x'],
      [`token: Bearer "secret=ab"+newPassword : ${VALUE} x`, 'token:[REDACTED] "[REDACTED]newPassword:[REDACTED] x'],
    ])("hides what is added to a phrase after a scheme: %s", (line, redacted) => {
      expect(redactSensitiveText(line)).toBe(redacted);
    });

    it.each(["Basic", "Bearer"])("still judges the line by an address added to a phrase after %s", (scheme) => {
      // Only blanking the line hides the first value and the end of the address.
      for (const phrase of ['"a b"', "'a b'", '"secret=ab"']) {
        for (const start of ["Authorization: ", "token: "]) {
          expect(
            redactSensitiveText(`Key ${VALUE}, ${start}${scheme} ${phrase}+jane@mail,example.test used by Jane`)
          ).toBe("[REDACTED]");
        }
      }
    });

    it.each([
      '"token":Basic ', '"token":a=:Basic ', "Authorization: Basic 'a b'+c,", '"secret":', "\"secret\": '", '"secret": "', '"secret": "\\', "'[REDACTED]': '", "[REDACTED] = Basic ", '"password": Basic ', '"secret-', 'token: Bearer "a"+', '"a"+b',
      'password=\\"a\\"|', "password=`a`|", 'password=\\"a\\"\\n', '"secret=" = ', "a", "secret", "\\",
    ])("reads a long line of %j without stalling", (part) => {
      for (const start of ["", 'token: Bearer "a"+', 'newPassword="', '"secret": ', 'password=\\"ab\\"|']) {
        const started = process.hrtime.bigint();
        // The closing quote matters: a rule may look back from it.
        redactSensitiveText(`${start}${part.repeat(Math.ceil(160_000 / part.length))}" [1]`);
        expect(realElapsedMs(started)).toBeLessThan(4_000);
      }
    });
  });

  // #2683 problem 1: the walk had no depth limit and no circular guard, so a
  // Prisma result with a self-referencing relation overflowed the stack from
  // inside a logging call. Both tests below throw
  // "Maximum call stack size exceeded" against the pre-fix redactor.
  describe("recursion guards", () => {
    function selfReferencingPrismaResult() {
      const member: Record<string, unknown> = {
        id: "cmqdxeu50002101n22w2ivcas",
        firstName: "Jane",
      };
      const familyGroup: Record<string, unknown> = {
        id: "cmp20vk3t00q12345678npunsc",
        memberships: [member],
      };
      member.familyGroup = familyGroup;
      return member;
    }

    it("completes on a circular object and marks the back-reference", () => {
      expect(redactSensitiveJson(selfReferencingPrismaResult())).toEqual({
        id: "cmqdxeu50002101n22w2ivcas",
        firstName: "[REDACTED]",
        familyGroup: {
          id: "cmp20vk3t00q12345678npunsc",
          // Visible, not dropped: the reader is told the branch looped back.
          memberships: ["[Circular]"],
        },
      });
    });

    it("formats a circular object without throwing", () => {
      expect(
        formatRedactedJson(selfReferencingPrismaResult())
      ).toContain('"memberships": [');
      expect(formatRedactedJson(selfReferencingPrismaResult())).toContain(
        "[Circular]"
      );
    });

    it("truncates below the depth cap and says so in the output", () => {
      expect(
        redactSensitiveJson({
          l0: { l1: { l2: { l3: { l4: { l5: { l6: "too deep" } } } } } },
        })
      ).toEqual({
        l0: { l1: { l2: { l3: { l4: { l5: "[TRUNCATED]" } } } } },
      });
    });

    it("keeps a scalar sitting at the cap, truncating only structure", () => {
      // The value is at the same depth as the truncated object above, but a
      // leaf carries the error context a log exists to capture, so only the
      // structure wrapped around one is cut.
      expect(
        redactSensitiveJson({
          l0: { l1: { l2: { l3: { l4: { l5: "still here" } } } } },
        })
      ).toEqual({
        l0: { l1: { l2: { l3: { l4: { l5: "still here" } } } } },
      });
    });

    it("renders a shared object twice rather than calling it circular", () => {
      // Two siblings pointing at one lodge is not a cycle. The guard tracks the
      // ancestor path, so neither copy is blanked — a repeat-visit guard would
      // have replaced the second with "[Circular]" and hidden real context.
      const lodge = { id: "cmp20vk3t00q12345678npunsc", beds: 12 };

      expect(
        redactSensitiveJson({ arrival: { lodge }, departure: { lodge } })
      ).toEqual({
        arrival: { lodge: { id: "cmp20vk3t00q12345678npunsc", beds: 12 } },
        departure: { lodge: { id: "cmp20vk3t00q12345678npunsc", beds: 12 } },
      });
    });

    it("bounds a circular object nested inside a JSON-shaped string", () => {
      // redactSensitiveText and redactSensitiveJson call each other, so the
      // depth has to survive the hop through JSON.parse.
      const payload: Record<string, unknown> = { depth: 1 };
      payload.self = payload;

      expect(() =>
        redactSensitiveJson({ note: '500: {"a":{"b":{"c":1}}}', payload })
      ).not.toThrow();
    });
  });

  // #2683 problem 2 (INV-PRIV-011).
  describe("person fields", () => {
    it("redacts name, address, date of birth, gender and occupation", () => {
      expect(
        redactSensitiveJson({
          memberId: "cmqdxeu50002101n22w2ivcas",
          firstName: "Jane",
          lastName: "Doe",
          streetAddressLine1: "12 Example Street",
          streetCity: "Tokoroa",
          streetPostalCode: "3420",
          postalAddressLine1: "PO Box 5",
          dateOfBirth: "1990-04-01",
          dob: "1990-04-01",
          gender: "FEMALE",
          occupation: "Alpine guide",
        })
      ).toEqual({
        memberId: "cmqdxeu50002101n22w2ivcas",
        firstName: "[REDACTED]",
        lastName: "[REDACTED]",
        streetAddressLine1: "[REDACTED]",
        streetCity: "[REDACTED]",
        streetPostalCode: "[REDACTED]",
        postalAddressLine1: "[REDACTED]",
        dateOfBirth: "[REDACTED]",
        dob: "[REDACTED]",
        gender: "[REDACTED]",
        occupation: "[REDACTED]",
      });
    });

    // #2859 (INV-PRIV-011). Xero's `CompanyNumber` is the NZBN field, and this
    // club uses it to carry a member's date of birth. Before #2859 the app only
    // READ it, so it never reached a stored payload; the outbound contact
    // writers now SEND it, which would otherwise have written a date of birth
    // into `XeroSyncOperation.requestPayload` and left it there for good. No
    // fragment reaches this spelling and `dd/mm/yyyy` has no value-shaped net,
    // so the key is the only line of defence.
    it("redacts the Xero company number, which carries a date of birth", () => {
      expect(
        redactSensitiveRecord({
          contacts: [
            {
              contactID: "contact_1",
              companyNumber: "15/06/1985",
            },
          ],
        })
      ).toEqual({
        contacts: [
          {
            contactID: "contact_1",
            companyNumber: "[REDACTED]",
          },
        ],
      });
      // Xero's own casing folds to the same key.
      expect(redactSensitiveJson({ CompanyNumber: "15/06/1985" })).toEqual({
        CompanyNumber: "[REDACTED]",
      });
    });

    it("catches person fields under a prefix and in Xero's own casing", () => {
      expect(
        redactSensitiveJson({
          memberFirstName: "Jane",
          actor_last_name: "Doe",
          Contact: {
            FirstName: "Jane",
            LastName: "Doe",
            Addresses: [
              { AddressType: "STREET", AddressLine1: "12 Example Street" },
            ],
          },
        })
      ).toEqual({
        memberFirstName: "[REDACTED]",
        actor_last_name: "[REDACTED]",
        Contact: {
          FirstName: "[REDACTED]",
          LastName: "[REDACTED]",
          Addresses: [
            { AddressType: "STREET", AddressLine1: "[REDACTED]" },
          ],
        },
      });
    });

    it("redacts person fields in JSON-shaped text that does not parse", () => {
      expect(
        redactSensitiveText(
          'failed on {"firstName":"Jane","lastName":"Doe","streetAddressLine1":"12 Example Street","dateOfBirth":"1990-04-01"'
        )
      ).toBe(
        'failed on {"firstName":"[REDACTED]","lastName":"[REDACTED]","streetAddressLine1":"[REDACTED]","dateOfBirth":"[REDACTED]"'
      );
    });

    it("leaves `name` alone — it is lodges, rooms and templates, not people", () => {
      // Deliberate, and load-bearing: xero-operation-summaries.ts reads group
      // names straight out of an already-redacted payload. Person names are
      // caught by the firstName/lastName fragments instead, and a call site
      // that wants to record a person logs the id. See INV-PRIV-011.
      expect(
        redactSensitiveJson({
          lodge: { id: "cmp20vk3t00q12345678npunsc", name: "Alpine Lodge" },
          room: { name: "Bunk Room" },
          defaultGroup: { name: "Members - Adult" },
        })
      ).toEqual({
        lodge: { id: "cmp20vk3t00q12345678npunsc", name: "Alpine Lodge" },
        room: { name: "Bunk Room" },
        defaultGroup: { name: "Members - Adult" },
      });
    });

    it("does not let the new person keys mangle identifiers", () => {
      // The 8+ digit carve-out and the cuid-safety rule still hold with the
      // person keys added; a key that merely CONTAINS an id stays intact.
      expect(
        redactSensitiveJson({
          originalOperationId: "cmqdxeu50002101n22w2ivcas",
          firstNameSourceId: "cmp20vk3t00q12345678npunsc",
        })
      ).toEqual({
        originalOperationId: "cmqdxeu50002101n22w2ivcas",
        // The key contains "firstname", so it is redacted by the denylist —
        // the point of this assertion is that the OTHER id is untouched.
        firstNameSourceId: "[REDACTED]",
      });
    });
  });

  it("redacts OAuth callback code and state in structured query params", () => {
    expect(
      redactSensitiveQueryParams({
        code: "oauth-code",
        state: "csrf-state",
        next: "/admin/xero",
      })
    ).toEqual({
      code: "[REDACTED]",
      state: "[REDACTED]",
      next: "/admin/xero",
    });
  });

  // #2683 review finding 1. redactSensitiveQueryParams checked ONLY the
  // OAuth/token key set, so a query parameter skipped the person and credential
  // denylist entirely. It is reachable: the admin audit-log page puts
  // memberName and memberEmail into the address bar and router.replace()s it,
  // and all three Sentry surfaces push query_string through this function and
  // the URL through redactSensitiveText.
  describe("query parameters obey the key denylist too", () => {
    it("redacts person keys in a structured query object", () => {
      expect(
        redactSensitiveQueryParams({
          memberName: "Jane Doe",
          firstName: "Jane",
          memberEmail: "jane@example.test",
          memberId: "cmqdxeu50002101n22w2ivcas",
        })
      ).toEqual({
        memberName: "[REDACTED]",
        firstName: "[REDACTED]",
        memberEmail: "[REDACTED]",
        memberId: "cmqdxeu50002101n22w2ivcas",
      });
    });

    it("redacts a display preview's grant, however its name is cased", () => {
      expect(
        redactSensitiveQueryParams({ previewGrant: "grant", previewgrant: "grant", previewDate: "2026-07-01" })
      ).toEqual({ previewGrant: "[REDACTED]", previewgrant: "[REDACTED]", previewDate: "2026-07-01" });
    });

    it("keeps the OAuth-only keys, which the JSON denylist does not carry", () => {
      // `code` and `state` are meaningless as JSON keys — an error code and a
      // booking state — so they belong only to the query context. The fix is a
      // UNION, and this fails if someone "simplifies" it to the JSON list.
      expect(
        redactSensitiveQueryParams({ code: "oauth-code", state: "csrf" })
      ).toEqual({ code: "[REDACTED]", state: "[REDACTED]" });
      expect(redactSensitiveJson({ code: "P2002", state: "CONFIRMED" })).toEqual(
        { code: "P2002", state: "CONFIRMED" }
      );
    });

    it("redacts person keys in a raw query string", () => {
      expect(
        redactSensitiveQueryParams(
          "memberId=cmqdxeu50002101n22w2ivcas&memberName=Jane+Doe&page=2"
        )
      ).toBe(
        "memberId=cmqdxeu50002101n22w2ivcas&memberName=[REDACTED]&page=2"
      );
    });

    it("redacts person keys in a full URL, including the percent-encoded email", () => {
      // URLSearchParams encodes @ as %40, which the bare email pattern cannot
      // see — so before this the audit-log URL reached Sentry byte-identical.
      expect(
        redactSensitiveText(
          "https://club.test/admin/audit-log?memberName=Jane+Doe&memberEmail=jane%40example.test&page=2"
        )
      ).toBe(
        "https://club.test/admin/audit-log?memberName=[REDACTED]&memberEmail=[REDACTED]&page=2"
      );
    });

    it("still catches a percent-encoded address under a key it does not know", () => {
      expect(redactSensitiveText("?q=jane%40example.test")).toBe("[REDACTED]");
    });
  });

  // #2683 review finding 5. SENSITIVE_JSON_KEYS held the EXACT key "password",
  // which never matched passwordHash, and nothing matched totpSecret — so the
  // list guarding logs and Sentry was strictly weaker than audit.ts's, the
  // opposite of what a reader would assume.
  describe("credentials", () => {
    it("redacts hashed and second-factor credentials, not just bare spellings", () => {
      expect(
        redactSensitiveJson({
          password: "hunter2",
          passwordHash: "$2b$10$abcdefghijklmnopqrstuv",
          newPasswordConfirmation: "hunter2",
          totpSecret: "JBSWY3DPEHPK3PXP",
          resetToken: "reset-abc",
          verificationToken: "verify-abc",
          nominationToken: "nominate-abc",
          sessionToken: "session-abc",
          authToken: "auth-abc",
          webhookSecret: "whsec-abc",
        })
      ).toEqual({
        password: "[REDACTED]",
        passwordHash: "[REDACTED]",
        newPasswordConfirmation: "[REDACTED]",
        totpSecret: "[REDACTED]",
        resetToken: "[REDACTED]",
        verificationToken: "[REDACTED]",
        nominationToken: "[REDACTED]",
        sessionToken: "[REDACTED]",
        authToken: "[REDACTED]",
        webhookSecret: "[REDACTED]",
      });
    });

    it("leaves token COUNTS alone — they are metrics, not credentials", () => {
      // Why "token" is not itself a fragment.
      expect(
        redactSensitiveJson({ tokenCount: 1200, tokensUsed: 34 })
      ).toEqual({ tokenCount: 1200, tokensUsed: 34 });
    });

    // #2940. The credential routes post `{ key, value, version }`, so a signing
    // key's plaintext arrives under the key `value` — which neither list here
    // reached, because the fragments match key NAMES. Sentry captures a request
    // body as `event.request.data` whenever an exception escapes before the
    // route's own try/catch, and both MiroTalk gates (the permission read and
    // the audited refusal's database write) sit outside one.
    describe("the name/value pair", () => {
      const SIGNING_KEY = "mirotalk-signing-key-plaintext-value";

      it("redacts a credential body's value, whatever its key says", () => {
        expect(
          redactSensitiveJson({
            key: "jwt_key",
            value: SIGNING_KEY,
            version: "v-17",
          })
        ).toEqual({
          // The key survives: an operator still sees WHICH secret was being
          // written, which is the whole diagnostic worth having here.
          key: "jwt_key",
          value: "[REDACTED]",
          version: "v-17",
        });
      });

      it("redacts it inside a body Sentry captured as a JSON string", () => {
        // `event.request.data` arrives as text on some transports; the string
        // path parses it and runs the same object walk.
        const redacted = redactSensitiveJson(
          JSON.stringify({ key: "meeting_password", value: SIGNING_KEY })
        );
        expect(String(redacted)).not.toContain(SIGNING_KEY);
        expect(String(redacted)).toContain("[REDACTED]");
      });

      it("redacts it on an error that carried the body it choked on", () => {
        const error = Object.assign(new Error("write failed"), {
          key: "jwt_key",
          value: SIGNING_KEY,
        });
        expect(JSON.stringify(redactSensitiveJson(error))).not.toContain(
          SIGNING_KEY
        );
      });

      it("leaves a value that is NOT half of a key/value pair alone", () => {
        // The reason this is a pair rule rather than a `value` denylist entry:
        // `{ label, value }` is how this codebase builds money lines, booking
        // history rows and option lists, and blanking every one of them in
        // every log line costs more diagnosis than it buys.
        expect(
          redactSensitiveJson({
            rows: [
              { label: "Total", value: "$120.00" },
              { label: "Nights", value: "12 Jan 2026 - 14 Jan 2026" },
            ],
            value: "a standalone field keeps its meaning",
          })
        ).toEqual({
          rows: [
            { label: "Total", value: "$120.00" },
            { label: "Nights", value: "12 Jan 2026 - 14 Jan 2026" },
          ],
          value: "a standalone field keeps its meaning",
        });
      });

      it("catches the pair however either half is spelled", () => {
        // Both halves are tested in the same normalised form every other key
        // is, so a route that posts `Key`/`Value` is not a way around it.
        expect(redactSensitiveJson({ Key: "jwt_key", Value: SIGNING_KEY })).toEqual(
          { Key: "jwt_key", Value: "[REDACTED]" }
        );
      });

      it("does not read `apiKey` as the pair's name half", () => {
        // `apiKey` normalises to "apikey", not "key" — it is its own denylist
        // entry, and it must not drag an unrelated sibling `value` down with it.
        expect(
          redactSensitiveJson({ apiKey: "sk-abc", value: "us-east-1" })
        ).toEqual({ apiKey: "[REDACTED]", value: "us-east-1" });
      });
    });
  });

  it("redacts a request body carrying an imported member's password hash", () => {
    // api/admin/members/import puts row.passwordHash in a request body, which
    // Sentry captures wholesale as event.request.data.
    expect(
      redactSensitiveJson({
        rows: [
          {
            email: "jane@example.test",
            passwordHash: "$2b$10$abcdefghijklmnopqrstuv",
            firstName: "Jane",
          },
        ],
      })
    ).toEqual({
      rows: [
        {
          email: "[REDACTED]",
          passwordHash: "[REDACTED]",
          firstName: "[REDACTED]",
        },
      ],
    });
  });

  // #2683 review finding 6. These were DOCUMENTED as a known gap. A gap in a
  // redactor is work, not a note (AGENTS.md "Residual risks are resolved in the PR"). `memberName` in particular is
  // first-party — composed in at least six server routes — and had been filed
  // as "Xero's own"; `City` is a CSV export header.
  describe("composed person names and bare address keys", () => {
    it("redacts every composed name spelling a route invents", () => {
      expect(
        redactSensitiveJson({
          memberName: "Jane Doe",
          guestName: "John Smith",
          contactName: "Jane Doe",
          fullName: "Jane Doe",
          childName: "Sam Doe",
          surname: "Doe",
          givenName: "Jane",
          familyName: "Doe",
          middleName: "Ann",
          bookingId: "cmp20vk3t00q12345678npunsc",
        })
      ).toEqual({
        memberName: "[REDACTED]",
        guestName: "[REDACTED]",
        contactName: "[REDACTED]",
        fullName: "[REDACTED]",
        // Not on the list by that spelling, but it ends in "name" only by
        // coincidence — it is caught because the route that logged it was
        // fixed at source. Recorded here so the asymmetry is deliberate.
        childName: "Sam Doe",
        surname: "[REDACTED]",
        givenName: "[REDACTED]",
        familyName: "[REDACTED]",
        middleName: "[REDACTED]",
        bookingId: "cmp20vk3t00q12345678npunsc",
      });
    });

    it("redacts Xero's own bare address keys", () => {
      expect(
        redactSensitiveJson({
          Contact: {
            Addresses: [
              {
                AddressType: "STREET",
                AddressLine1: "12 Example Street",
                City: "Tokoroa",
                Region: "Waikato",
                PostalCode: "3420",
                Country: "NEW ZEALAND",
              },
            ],
          },
        })
      ).toEqual({
        Contact: {
          Addresses: [
            {
              AddressType: "STREET",
              AddressLine1: "[REDACTED]",
              City: "[REDACTED]",
              Region: "[REDACTED]",
              PostalCode: "[REDACTED]",
              Country: "[REDACTED]",
            },
          ],
        },
      });
    });
  });

  // #2683 review finding 9.
  describe("errors keep what makes them diagnosable", () => {
    it("keeps a Prisma error's code and meta", () => {
      const prismaError = Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
        meta: { target: ["email"] },
      });

      expect(redactSensitiveJson(prismaError)).toEqual(
        expect.objectContaining({
          name: "Error",
          message: "Unique constraint failed",
          code: "P2002",
          meta: { target: ["email"] },
        })
      );
    });

    it("keeps the cause chain", () => {
      const error = new Error("could not sync contact", {
        cause: new Error("Xero returned 400"),
      });

      expect(redactSensitiveJson(error)).toEqual(
        expect.objectContaining({
          message: "could not sync contact",
          cause: expect.objectContaining({ message: "Xero returned 400" }),
        })
      );
    });

    it("keeps an AggregateError's members", () => {
      const error = new AggregateError(
        [new Error("first failed"), new Error("second failed")],
        "all attempts failed"
      );

      expect(redactSensitiveJson(error)).toEqual(
        expect.objectContaining({
          message: "all attempts failed",
          errors: [
            expect.objectContaining({ message: "first failed" }),
            expect.objectContaining({ message: "second failed" }),
          ],
        })
      );
    });

    it("keeps the message of an error sitting AT the depth cap", () => {
      // The error branch used to sit after the depth check, so an error deep in
      // a payload rendered as "[TRUNCATED]" — message and all. An error message
      // is the one thing a log must not lose to a structural cap.
      const redacted = redactSensitiveJson({
        l0: { l1: { l2: { l3: { l4: { l5: new Error("the actual reason") } } } } },
      }) as Record<string, Record<string, Record<string, Record<string, Record<string, Record<string, { message: string }>>>>>>;

      expect(redacted.l0.l1.l2.l3.l4.l5.message).toBe("the actual reason");
    });

    it("redacts a sensitive property attached to an error", () => {
      const error = Object.assign(new Error("auth failed"), {
        accessToken: "live-token",
        firstName: "Jane",
      });

      expect(redactSensitiveJson(error)).toEqual(
        expect.objectContaining({
          accessToken: "[REDACTED]",
          firstName: "[REDACTED]",
        })
      );
    });

    it("keeps a stack trace that names a scoped package", () => {
      // The email pattern used to match "…/node_modules/@sentry/nextjs/…" —
      // a local part before the @ and a dotted domain after it — so EVERY
      // server stack trace was replaced wholesale with "[REDACTED]".
      const error = new Error("boom");
      error.stack =
        "Error: boom\n    at f (/app/node_modules/@sentry/nextjs/dist/index.js:12:5)";

      expect(redactSensitiveJson(error)).toEqual(
        expect.objectContaining({ stack: error.stack })
      );
    });

    it("still redacts a real address inside a stack or message", () => {
      expect(redactSensitiveText("failed for jane@example.test at line 4")).toBe(
        "[REDACTED]"
      );
    });
  });

  // #2683 review finding 7.
  describe("JSON embedded in a string gets its own depth budget", () => {
    it("keeps the reason a Xero write was refused", () => {
      // On the live path (xero-operation-outbox) a Xero 400 carries a
      // validation document inside the message. Charging it against the OUTER
      // depth rendered "ValidationErrors":["[TRUNCATED]"] — deleting the
      // sentence saying why Xero refused the invoice, from the record kept to
      // explain the failure.
      const redacted = redactSensitiveJson({
        attempt: {
          outcome: {
            error: {
              message:
                '400: {"Elements":[{"ValidationErrors":[{"Message":"Invoice not of valid status for modification"}]}]}',
            },
          },
        },
      }) as { attempt: { outcome: { error: { message: string } } } };

      expect(redacted.attempt.outcome.error.message).toContain(
        "Invoice not of valid status for modification"
      );
      expect(redacted.attempt.outcome.error.message).not.toContain(
        "[TRUNCATED]"
      );
    });

    it("still redacts secrets inside that nested document", () => {
      const redacted = redactSensitiveJson({
        a: { b: { c: { d: { message: '400: {"firstName":"Jane"}' } } } },
      }) as { a: { b: { c: { d: { message: string } } } } };

      expect(redacted.a.b.c.d.message).toBe('400: {"firstName":"[REDACTED]"}');
    });

    it("terminates on a deeply nested string-in-JSON chain", () => {
      // Continuing the chain needs a JSON string at every level, whose quotes
      // the level above must escape, so the escaping at least doubles per level
      // and the maximum string length caps the chain at about 26. The shared
      // output budget bounds the total work across the hops.
      let nested = '{"firstName":"Jane"}';
      for (let level = 0; level < 8; level += 1) {
        nested = JSON.stringify({ inner: nested });
      }

      const redacted = redactSensitiveJson({ nested }) as { nested: string };
      expect(redacted.nested).not.toContain("Jane");
    });

    it("bounds a circular object nested beside a JSON-shaped string", () => {
      const payload: Record<string, unknown> = { depth: 1 };
      payload.self = payload;

      expect(
        redactSensitiveJson({ note: '500: {"a":{"b":{"c":1}}}', payload })
      ).toEqual({
        note: '500: {"a":{"b":{"c":1}}}',
        payload: { depth: 1, self: "[Circular]" },
      });
    });
  });

  // #2683 review finding 8.
  describe("stored records are not held to the log depth cap", () => {
    it("keeps an invoice's line-item tracking, which the log cap cut", () => {
      const invoice = {
        invoices: [
          {
            invoiceID: "inv-1",
            lineItems: [
              {
                description: "Bunk night",
                tracking: [{ name: "Lodge", option: "Alpine" }],
              },
            ],
          },
        ],
      };

      expect(redactSensitiveRecord(invoice)).toEqual(invoice);
      // The log path still bounds it — the two limits are deliberately different.
      expect(JSON.stringify(redactSensitiveJson(invoice))).toContain(
        "[TRUNCATED]"
      );
    });

    it("still guards a cycle, which the stored path never did before", () => {
      const member: Record<string, unknown> = { id: "m1" };
      const group: Record<string, unknown> = { id: "g1", memberships: [member] };
      member.familyGroup = group;

      expect(() => redactSensitiveRecord(member)).not.toThrow();
      expect(JSON.stringify(redactSensitiveRecord(member))).toContain(
        "[Circular]"
      );
    });

    it("applies the same redaction rules as the log path", () => {
      expect(
        redactSensitiveRecord({ firstName: "Jane", passwordHash: "x" })
      ).toEqual({ firstName: "[REDACTED]", passwordHash: "[REDACTED]" });
    });

    it("is what the admin display formatter uses", () => {
      expect(
        formatRedactedJson({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } })
      ).toContain('"g": 1');
    });
  });

  // #2683 review finding 10. The ancestor-path guard re-renders a shared
  // subtree once per path that reaches it, so a DAG cost EXPONENTIAL output:
  // seven distinct objects measured 5.2 MB at a fan-out of 8 and 19.7 MB at 10,
  // inside pino's formatter and three Sentry beforeSends.
  describe("a shared subtree does not blow the walk or the output up", () => {
    function diamond(fanout: number) {
      let node: Record<string, unknown> = { leaf: "x".repeat(50) };
      for (let level = 0; level < 6; level += 1) {
        const next: Record<string, unknown> = {};
        for (let key = 0; key < fanout; key += 1) next[`k${key}`] = node;
        node = next;
      }
      return node;
    }

    it("renders each distinct node once, however many paths reach it", () => {
      // The memo half of the fix, measured on the walk rather than on the
      // bytes: seven objects in, seven objects out.
      const rendered = redactSensitiveJson(diamond(8));
      const distinct = new Set<unknown>();
      const stack: unknown[] = [rendered];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== "object") continue;
        if (distinct.has(current)) continue;
        distinct.add(current);
        for (const child of Object.values(current)) stack.push(child);
      }

      expect(distinct.size).toBeLessThanOrEqual(8);
    });

    it("bounds the SERIALISED size, which memoisation alone does not", () => {
      // The memo saves the walk but not the bytes: JSON has no syntax for a
      // reference, so JSON.stringify expands every shared subtree again. This
      // was still 5.2 MB with memoisation in place and audit.ts's 75-key cap
      // would not have touched it either — a fan-out of 8 never reaches 75.
      // The node budget is what actually bounds it.
      const rendered = JSON.stringify(redactSensitiveJson(diamond(8)));

      expect(rendered.length).toBeLessThan(300_000);
      expect(rendered).toContain("[TRUNCATED]");
    });

    it("leaves an ordinary payload untouched by the budget", () => {
      const booking = {
        id: "cmp20vk3t00q12345678npunsc",
        guests: Array.from({ length: 40 }, (_, index) => ({
          index,
          ageTier: "ADULT",
        })),
      };

      expect(JSON.stringify(redactSensitiveJson(booking))).not.toContain(
        "[TRUNCATED]"
      );
    });

    it("still renders a shared object twice rather than calling it circular", () => {
      // Memoisation must not become a visited-set: two siblings pointing at one
      // lodge is not a cycle, and both copies must show their content.
      const lodge = { id: "cmp20vk3t00q12345678npunsc", beds: 12 };

      expect(
        redactSensitiveJson({ arrival: { lodge }, departure: { lodge } })
      ).toEqual({
        arrival: { lodge: { id: "cmp20vk3t00q12345678npunsc", beds: 12 } },
        departure: { lodge: { id: "cmp20vk3t00q12345678npunsc", beds: 12 } },
      });
    });

    it("never memoises a subtree whose rendering depended on the path", () => {
      // `shared` is reached at the SAME depth down two paths with different
      // ancestors. Under `fromP` the walk is already inside `p`, so `shared.p`
      // is a genuine back-reference; under `fromShared` it is not, and `p` must
      // render in full. Reusing the first rendering would report a cycle where
      // there is none — which is exactly the failure the ancestor-path guard
      // was chosen over a visited-set to avoid.
      const p: Record<string, unknown> = { tag: "p" };
      const q = { tag: "q" };
      const shared = { p, q };
      p.shared = shared;

      expect(
        redactSensitiveJson({ fromP: p, fromShared: { shared } })
      ).toEqual({
        fromP: {
          tag: "p",
          shared: { p: "[Circular]", q: { tag: "q" } },
        },
        fromShared: {
          shared: {
            p: { tag: "p", shared: "[Circular]" },
            q: { tag: "q" },
          },
        },
      });
    });
  });

  // #2683 review finding 11. Pino calls formatters.log with no try/catch, so
  // anything thrown here is an unhandled crash raised from inside a logging
  // call — the exact failure this change exists to prevent.
  describe("the redactor never throws out of a log formatter", () => {
    it("survives an invalid Date", () => {
      expect(redactSensitiveJson({ when: new Date("nope") })).toEqual({
        when: "Invalid Date",
      });
    });

    it("survives a throwing getter and keeps its siblings", () => {
      const payload = {
        id: "cmp20vk3t00q12345678npunsc",
        get boom() {
          throw new Error("getter exploded");
        },
      };

      expect(redactSensitiveJson(payload)).toEqual({
        id: "cmp20vk3t00q12345678npunsc",
        boom: "[UNREADABLE]",
      });
    });

    it("survives a Proxy whose ownKeys trap throws", () => {
      const proxy = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("proxy exploded");
          },
        }
      );

      expect(redactSensitiveJson({ proxy })).toEqual({
        proxy: "[UNREADABLE]",
      });
    });

    it("marks a Map and a Set instead of rendering an empty object", () => {
      expect(
        redactSensitiveJson({
          m: new Map<string, unknown>([
            ["lodgeId", "cmp20vk3t00q12345678npunsc"],
            ["password", "hunter2"],
          ]),
          s: new Set(["a", "b"]),
        })
      ).toEqual({
        m: {
          _type: "Map",
          size: 2,
          entries: [
            ["lodgeId", "cmp20vk3t00q12345678npunsc"],
            ["password", "[REDACTED]"],
          ],
        },
        s: { _type: "Set", size: 2, values: ["a", "b"] },
      });
    });

    it("returns a marker rather than throwing if the walk fails outright", () => {
      const hostile = new Proxy(
        { a: 1 },
        {
          get() {
            throw new Error("get exploded");
          },
          ownKeys() {
            return ["a"];
          },
          getOwnPropertyDescriptor() {
            return { configurable: true, enumerable: true, value: 1 };
          },
        }
      );

      expect(() => redactSensitiveJson(hostile)).not.toThrow();
      expect(() => redactSensitiveText("plain text")).not.toThrow();
      expect(() => formatRedactedJson(hostile)).not.toThrow();
      expect(() => redactSensitiveQueryParams(hostile)).not.toThrow();
    });
  });

  it("catches a key on the denylist in JSON-shaped text that does not parse", () => {
    // The text path used to carry its own hand-written list of key names, and
    // it had drifted from the object path's — it knew nothing about
    // passwordHash, memberName or the AI-assistant keys. There is one list now.
    expect(
      redactSensitiveText(
        'failed on {"memberName":"Jane Doe","passwordHash":"$2b$10$x","question":"where is the key"'
      )
    ).toBe(
      'failed on {"memberName":"[REDACTED]","passwordHash":"[REDACTED]","question":"[REDACTED]"'
    );
  });

  it("MUTATION: finds what storing a value hid from it, at any depth, and nothing in one that kept all of it (ALP-1179)", () => {
    const line = { lineAmount: 90, description: "Extra night [2 guests]" };
    expect(holdsRedactionMark(redactSensitiveJson([{ lineItems: [line], contact: { contactID: "c1" }, date: "2026-07-01" }]))).toBe(false);
    for (const hidden of [
      { password: "hunter2" },
      { lineItems: [{ ...line, description: "Bearer " + "abc123def456ghi789" }] },
      { reference: `see https://example.org/reset?token=${"abc123def456"}` },
      Array.from({ length: 101 }).reduce<object>((inner) => ({ inner }), {}),
      Object.assign(line, { self: line }),
    ]) {
      const stored = redactSensitiveJson([hidden]);
      expect(stored).not.toEqual([hidden]);
      expect(holdsRedactionMark(stored)).toBe(true);
    }
    for (const mark of ["Booking for <hidden@address.invalid>", "[UNREADABLE]", "[REDACTION_FAILED]"]) expect(holdsRedactionMark([{ reference: mark }])).toBe(true);
    expect(holdsRedactionMark(null)).toBe(false);
  });
});
