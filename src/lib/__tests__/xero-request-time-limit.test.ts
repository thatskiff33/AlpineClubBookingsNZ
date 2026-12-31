// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import { XeroClient } from "xero-node";

import { createLeftNothingInXero, markXeroErrorAfterUnansweredTry, responseProvesXeroRefusedCreate, xeroConnectionNeverOpened, xeroWriteWentUnanswered } from "@/lib/xero-json";
import { resetXeroRateLimitStateForTests, withXeroRetry } from "@/lib/xero-api-client";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { installXeroRequestTimeLimit, withXeroRequestTimeLimit, XeroRequestTimedOutError, XERO_REQUEST_TIME_LIMIT_MS } from "@/lib/xero-request-time-limit";
import { namedXeroErrorCode } from "@/lib/xero-sync-error-text";
import { XERO_CREATE_TIME_LIMIT_MS, XERO_KEY_REPLAY_MINUTES } from "@/lib/xero-supplementary-invoice-attempts";

/**
 * ALP-1154: the REAL xero-node client against a server on this machine, never
 * Xero. What is proved is the wire: the server sees its socket closed.
 */
describe("withXeroRequestTimeLimit, on the wire (ALP-1154)", () => {
  const LIMIT_MS = 300;
  let server: http.Server;
  let answer: (request: http.IncomingMessage, response: http.ServerResponse) => void;
  let heard: string[] = [];
  let closed: Promise<void>;

  async function client(): Promise<XeroClient> {
    heard = [];
    server = http.createServer((request, response) => {
      heard.push(String(request.headers["idempotency-key"]));
      closed = new Promise((resolve) => { request.socket.once("close", () => resolve()); });
      request.resume();
      answer(request, response);
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const xero = new XeroClient({ clientId: "a", clientSecret: "b", redirectUris: ["http://localhost"], scopes: [] });
    xero.accountingApi.basePath = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    installXeroRequestTimeLimit(xero.accountingApi);
    return xero;
  }
  const create = (xero: XeroClient, key: string) => xero.accountingApi.createInvoices("tenant", { invoices: [] }, undefined, undefined, key);
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  });

  it.each([
    ["never answers", () => undefined],
    ["starts an answer and never ends it", (_request: http.IncomingMessage, response: http.ServerResponse) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"Invoices":');
    }],
  ])("MUTATION: a server that %s sees the request ended at the limit, and the caller reads a send without an answer", async (_which, behaviour) => {
    answer = behaviour;
    const xero = await client();
    const failed = await withXeroRequestTimeLimit(LIMIT_MS, () => create(xero, "one")).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toContain("timed out");
    expect(responseProvesXeroRefusedCreate(failed)).toBe(false);
    await closed; // The server's own side: the socket is gone, not merely unwatched.
    expect(heard).toEqual(["one"]);
  });

  it("MUTATION: a request made outside a limit, on the same client at the same time, is not touched", async () => {
    answer = (request, response) => {
      if (request.headers["idempotency-key"] === "limited") return;
      setTimeout(() => { response.writeHead(200, { "content-type": "application/json" }); response.end('{"Invoices":[]}'); }, LIMIT_MS * 2);
    };
    const xero = await client();
    const [limited, free] = await Promise.allSettled([withXeroRequestTimeLimit(LIMIT_MS, () => create(xero, "limited")), create(xero, "free")]);
    expect([limited.status, free.status]).toEqual(["rejected", "fulfilled"]);
  });

  it("MUTATION: an answer Xero gave in time is thrown as it came, status and all", async () => {
    answer = (_request, response) => { response.writeHead(400, { "content-type": "application/json" }); response.end('{"Message":"no"}'); };
    const xero = await client();
    const refused = await withXeroRequestTimeLimit(LIMIT_MS, () => create(xero, "one")).catch((error: unknown) => error);
    expect(responseProvesXeroRefusedCreate(refused)).toBe(true);
  });

  it("MUTATION: a connection the address refused reads as nothing sent, as thrown and as stored; one cut once the request had gone does not (item 9)", async () => {
    answer = (request) => { request.socket.destroy(); };
    const xero = await client();
    const cut = await create(xero, "cut").catch((error: unknown) => error);
    expect(heard).toEqual(["cut"]);
    expect(createLeftNothingInXero(cut)).toBe(false);

    // Nothing listens on the port now, so the connection is refused before a byte of the request leaves.
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
    const refused = await create(xero, "refused").catch((error: unknown) => error);
    expect(heard).toEqual(["cut"]);
    expect(xeroConnectionNeverOpened(refused)).toBe(true);
    expect(responseProvesXeroRefusedCreate(refused)).toBe(false);
    // As the outbox stores it: the text itself, or wrapped in an Error whose message is that text.
    const { sanitizeForJson } = await import("@/lib/xero-sync");
    expect(xeroConnectionNeverOpened(sanitizeForJson(refused))).toBe(true);
    expect(xeroConnectionNeverOpened(sanitizeForJson(new Error(String(refused))))).toBe(true);
    // Inside a limit it is still the address's refusal, never a time-out.
    const limited = await withXeroRequestTimeLimit(LIMIT_MS, () => create(xero, "refused")).catch((error: unknown) => error);
    expect(xeroConnectionNeverOpened(limited)).toBe(true);
  });

  it.each([
    ["the address refused the connection", "connect ECONNREFUSED 127.0.0.1:443", true],
    ["the name could not be looked up", "getaddrinfo ENOTFOUND api.xero.com", true],
    ["the name lookup failed for now", "getaddrinfo EAI_AGAIN api.xero.com", true],
    ["the connection was reset", "read ECONNRESET", false],
    ["the connection closed with no answer", "socket hang up", false],
    ["the connection timed out as it opened", "connect ETIMEDOUT 203.0.113.1:443", true],
    ["an open connection timed out", "read ETIMEDOUT", false],
    ["several addresses each refused it", "", false],
  ])("MUTATION: with no status, only a connection that never opened shows nothing was sent: %s (item 9)", (_which, body, nothingSent) => {
    const thrown = JSON.stringify({ response: { statusCode: 0, body }, body });
    expect(xeroConnectionNeverOpened(thrown)).toBe(nothingSent);
    expect(xeroConnectionNeverOpened({ response: { statusCode: 503, body } })).toBe(false);
    expect(xeroConnectionNeverOpened(markXeroErrorAfterUnansweredTry({ response: { statusCode: 0, body } }))).toBe(false);
  });

  describe("every accounting call, through its wrapper (ALP-1198)", () => {
    const realSetTimeout = globalThis.setTimeout;
    /** The wrapper's own limit, shortened for the test; any other timer is left alone. */
    const shortenTheLimit = () =>
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
        realSetTimeout(run, ms === XERO_REQUEST_TIME_LIMIT_MS ? LIMIT_MS : ms)) as typeof setTimeout);
    afterEach(() => { vi.restoreAllMocks(); });

    it.each([
      ["read", (xero: XeroClient) => xero.accountingApi.getInvoices("tenant"), undefined],
      ["write", (xero: XeroClient) => create(xero, "one"), XERO_WRITE_UNANSWERED_ERROR_CODE],
    ])("MUTATION: a %s Xero never answers is ended on the wire, is not sent again, and only a write may have reached Xero", async (_which, send, code) => {
      answer = () => undefined;
      const xero = await client();
      shortenTheLimit();
      const failed = await withXeroRetry(() => send(xero)).catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(XeroRequestTimedOutError);
      expect((failed as XeroRequestTimedOutError).code).toBe(code);
      expect((failed as Error).message.includes("Xero may have received it")).toBe(code !== undefined);
      expect(responseProvesXeroRefusedCreate(failed)).toBe(false);
      await closed;
      expect(heard).toHaveLength(1);
    });

    it("MUTATION: a write still counts as unanswered when a read came after it under the same limit", async () => {
      answer = (request, response) => {
        if (request.method === "GET") return;
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"Invoices":[]}');
      };
      const xero = await client();
      const failed = await withXeroRequestTimeLimit(LIMIT_MS, async () => { await create(xero, "one"); await xero.accountingApi.getInvoices("tenant"); }).catch((error: unknown) => error);
      expect((failed as XeroRequestTimedOutError).code).toBe(XERO_WRITE_UNANSWERED_ERROR_CODE);
    });

    // The other limit is far past this test's own time, so only the first to pass can end it.
    it.each([["the caller's shorter limit", 60_000, LIMIT_MS], ["the one around it", LIMIT_MS, 60_000]])("MUTATION: with one limit inside another the first to pass ends the request, and names itself: %s", async (_which, outerMs, innerMs) => {
      answer = () => undefined;
      const xero = await client();
      const failed = await withXeroRequestTimeLimit(outerMs, () => withXeroRequestTimeLimit(innerMs, () => create(xero, "one"))).catch((error: unknown) => error);
      expect((failed as Error).message).toContain(`within ${LIMIT_MS / 1000} seconds`);
      expect((failed as XeroRequestTimedOutError).code).toBe(XERO_WRITE_UNANSWERED_ERROR_CODE);
      await closed;
    });

    it("MUTATION: a request never sent, its limit already passed, is not one Xero may have", async () => {
      answer = () => undefined;
      const xero = await client();
      const failed = await withXeroRequestTimeLimit(LIMIT_MS, async () => { await new Promise((resolve) => { realSetTimeout(resolve, LIMIT_MS * 2); }); await create(xero, "late"); }).catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(XeroRequestTimedOutError);
      expect((failed as XeroRequestTimedOutError).code).toBeUndefined();
      expect(heard).toEqual([]);
    });

    describe("an answer that leaves a write in doubt (ALP-1270)", () => {
      const status = (code: number) => (_request: http.IncomingMessage, response: http.ServerResponse) => {
        response.writeHead(code, { "content-type": "application/json", "retry-after": "0" });
        response.end(JSON.stringify({ Title: `answer ${code}` }));
      };
      const cut = (request: http.IncomingMessage) => { request.socket.destroy(); };
      const read = (xero: XeroClient) => xero.accountingApi.getInvoices("tenant");
      const write = (xero: XeroClient) => create(xero, "one");
      const failure = async (send: (xero: XeroClient) => Promise<unknown>, behaviour: typeof answer) => {
        answer = behaviour;
        const xero = await client();
        resetXeroRateLimitStateForTests();
        return withXeroRetry(() => send(xero), { maxWaitSec: 0 }).catch((error: unknown) => error);
      };
      afterEach(() => { resetXeroRateLimitStateForTests(); });

      it.each([
        ["a write whose connection dropped", write, cut, 1, true],
        ["a write Xero answered 503, both times", write, status(503), 2, true],
        ["a write Xero refused with a 400", write, status(400), 1, false],
        ["a read whose connection dropped", read, cut, 1, false],
        ["a read Xero answered 503, both times", read, status(503), 2, false],
      ])("MUTATION: %s", async (_which, send, behaviour, tries, inDoubt) => {
        const failed = await failure(send, behaviour);
        expect(heard).toHaveLength(tries);
        expect(namedXeroErrorCode(failed) === XERO_WRITE_UNANSWERED_ERROR_CODE).toBe(inDoubt);
        // As the outbox fails the row again: the text wrapped in an Error; and as stored.
        const { sanitizeForJson } = await import("@/lib/xero-sync");
        const wrapped = new Error(String(failed));
        expect(namedXeroErrorCode(wrapped) === XERO_WRITE_UNANSWERED_ERROR_CODE).toBe(inDoubt);
        expect(xeroWriteWentUnanswered(sanitizeForJson(wrapped))).toBe(inDoubt);
      });

      it.each([["a write whose connection dropped", write, cut, true], ["a read whose connection dropped", read, cut, false], ["a write Xero refused", write, status(400), false]])("MUTATION: %s: starts the pause a 5xx starts: %s", async (_which, send, behaviour, pauses) => {
        await failure(send, behaviour);
        const next = await withXeroRetry(async () => "sent").catch((error: Error) => error.name);
        expect(next).toBe(pauses ? "XeroTransientOutageError" : "sent");
      });

      it("a caller that asked for no pause starts none", async () => {
        answer = cut;
        const xero = await client();
        await withXeroRetry(() => write(xero), { armTransientBreaker: false }).catch(() => undefined);
        await expect(withXeroRetry(async () => "sent")).resolves.toBe("sent");
      });

      it("MUTATION: a refusal that names the invoice it was for is still a refusal", async () => {
        const failed = await failure(write, (_request, response) => {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ Elements: [{ Invoice: { InvoiceID: "5b1c1f6e-0000-4000-8000-000000000001" }, ValidationErrors: [{ Message: "Payment amount exceeds the amount outstanding" }] }] }));
        });
        expect(namedXeroErrorCode(failed)).toBeNull();
        expect(responseProvesXeroRefusedCreate(failed), "a create's own proof still asks for an answer that names none").toBe(false);
      });

      it("MUTATION: a write whose connection never opened is not in doubt", async () => {
        answer = () => undefined;
        const xero = await client();
        server.closeAllConnections();
        await new Promise((resolve) => { server.close(resolve); });
        const failed = await withXeroRetry(() => write(xero)).catch((error: unknown) => error);
        expect(xeroConnectionNeverOpened(failed)).toBe(true);
        expect(namedXeroErrorCode(failed)).toBeNull();
      });

      it.each([["refused with a 400", 400], ["told to slow down", 429]])("MUTATION: a 503 and then a repeat %s: the first try may still have been made", async (_which, second) => {
        const failed = await failure(write, (request, response) => status(heard.length === 1 ? 503 : second)(request, response));
        expect(heard.length).toBeGreaterThan(1);
        expect(namedXeroErrorCode(failed)).toBe(XERO_WRITE_UNANSWERED_ERROR_CODE);
        expect(createLeftNothingInXero(failed)).toBe(false);
      });
    });

    it("MUTATION: the failed operation keeps the write's code, and a read's has none", () => {
      expect(namedXeroErrorCode(new XeroRequestTimedOutError(LIMIT_MS, true))).toBe(XERO_WRITE_UNANSWERED_ERROR_CODE);
      expect(namedXeroErrorCode(new XeroRequestTimedOutError(LIMIT_MS, false))).toBeNull();
    });
  });

  it("MUTATION: a create that starts at the last moment it may ends before Xero forgets its key, with a clock allowance", () => {
    const XERO_KEEPS_A_KEY_MS = 6 * 60_000;
    const CLOCK_ALLOWANCE_MS = 15_000;
    expect(XERO_KEY_REPLAY_MINUTES * 60_000 + XERO_CREATE_TIME_LIMIT_MS + CLOCK_ALLOWANCE_MS).toBeLessThan(XERO_KEEPS_A_KEY_MS);
  });
});
