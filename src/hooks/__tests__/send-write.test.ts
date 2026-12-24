import { describe, expect, it } from "vitest";
import { sendWrite, writeOutcomeSentence, type WriteWording } from "@/hooks/refused-write";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";
import { TRANSACTION_CONTENDED_CODE, TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * #5347 step 13: the one wrapper that sends a write and words every way it can
 * fail. The screens' own tests pin their sentences; this pins the rule.
 *
 * MUTATION PROOF. Rethrow in the wrapper's `catch` and the dropped connection
 * case fails; answer `{ ok: true, body: {} }` for a 2xx that is not a JSON object
 * and the unreadable cases fail; drop the `fullAdmin` branch of
 * `writeOutcomeSentence` and the Full Admin cases fail.
 */

const WRITE: WriteWording = { failed: "Could not save the note.", outcome: "the note was saved", check: "Reload the page." };
const UNREAD = unverifiedWriteMessage(WRITE.outcome, WRITE.check);
const SERVER_FAULT = unconfirmedServerWriteMessage(WRITE.outcome, WRITE.check);

const json = (status: number, body: unknown) => Response.json(body, { status });
const page = (status: number) => new Response("<html>Sign in</html>", { status, headers: { "Content-Type": "text/html" } });
const send = (response: Response, write = WRITE) => sendWrite(async () => response, write);

describe("sendWrite", () => {
  it("hands back a success reply's JSON object", async () => {
    expect(await send(json(200, { ok: true, version: 2 }))).toEqual({ ok: true, body: { ok: true, version: 2 } });
    expect(await send(json(201, {}))).toEqual({ ok: true, body: {} });
  });

  it("says no answer is unconfirmed, never the browser's words", async () => {
    const reply = await sendWrite(async () => { throw new TypeError("Failed to fetch"); }, WRITE);
    expect(reply).toEqual({ ok: false, message: UNREAD, forbidden: false, status: null, body: null });
  });

  it.each([
    ["a sign-in page", () => page(200)],
    ["an empty body", () => new Response(null, { status: 204 })],
    ["JSON that is not an object", () => json(200, [])],
  ])("says a 2xx holding %s is unconfirmed, never saved", async (_name, answer) => {
    expect(await send(answer())).toEqual({ ok: false, message: UNREAD, forbidden: false, status: null, body: null });
  });

  it("words a refused reply, with its status and body", async () => {
    const body = { error: "A name is required.", code: "NAME" };
    expect(await send(json(400, body))).toEqual({ ok: false, message: "A name is required.", forbidden: false, status: 400, body });
    expect(await send(json(400, {}))).toMatchObject({ message: WRITE.failed });
    expect(await send(json(403, { error: "Forbidden" }))).toMatchObject({ message: ADMIN_FORBIDDEN_SAVE_REASON, forbidden: true, status: 403 });
  });

  it("says a server fault is unconfirmed, and keeps the busy 503 only where the route sends it", async () => {
    const busy = { error: TRANSACTION_CONTENDED_MESSAGE, code: TRANSACTION_CONTENDED_CODE };
    expect(await send(json(500, { error: "Could not save." }))).toMatchObject({ message: SERVER_FAULT, status: 500 });
    expect(await send(page(502))).toMatchObject({ message: SERVER_FAULT, status: 502 });
    expect(await send(json(503, busy))).toMatchObject({ message: SERVER_FAULT });
    expect(await send(json(503, busy), { ...WRITE, contended: true })).toMatchObject({ message: TRANSACTION_CONTENDED_MESSAGE });
  });
});

describe("a write only a Full Admin may make", () => {
  const write = { failed: "failed", unconfirmed: "unconfirmed", fullAdmin: true };

  it("says so for a bare 403, and keeps a worded one", () => {
    expect(writeOutcomeSentence(403, { error: "Forbidden" }, write)).toBe(ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE);
    expect(writeOutcomeSentence(403, null, write)).toBe(ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE);
    expect(writeOutcomeSentence(403, { error: "Confirm it's you before continuing." }, write)).toBe("Confirm it's you before continuing.");
  });

  it("follows the shared rule for every other status", () => {
    expect(writeOutcomeSentence(409, { error: "Out of date." }, write)).toBe("Out of date.");
    expect(writeOutcomeSentence(400, {}, write)).toBe("failed");
    expect(writeOutcomeSentence(500, { error: "Raw." }, write)).toBe("unconfirmed");
    const busy = { error: TRANSACTION_CONTENDED_MESSAGE };
    expect(writeOutcomeSentence(503, busy, write)).toBe("unconfirmed");
    expect(writeOutcomeSentence(503, busy, { ...write, contended: true })).toBe(TRANSACTION_CONTENDED_MESSAGE);
    expect(writeOutcomeSentence(502, { error: "Nothing was sent." }, { ...write, worded: [502] })).toBe("Nothing was sent.");
  });
});
