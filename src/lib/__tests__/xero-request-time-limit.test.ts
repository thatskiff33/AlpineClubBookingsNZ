// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import { XeroClient } from "xero-node";

import { responseProvesXeroRefusedCreate } from "@/lib/xero-json";
import { installXeroRequestTimeLimit, withXeroRequestTimeLimit } from "@/lib/xero-request-time-limit";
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
    installXeroRequestTimeLimit(xero);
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

  it("MUTATION: a create that starts at the last moment it may ends before Xero forgets its key, with a clock allowance", () => {
    const XERO_KEEPS_A_KEY_MS = 6 * 60_000;
    const CLOCK_ALLOWANCE_MS = 15_000;
    expect(XERO_KEY_REPLAY_MINUTES * 60_000 + XERO_CREATE_TIME_LIMIT_MS + CLOCK_ALLOWANCE_MS).toBeLessThan(XERO_KEEPS_A_KEY_MS);
  });
});
