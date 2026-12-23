import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { TRANSACTION_CONTENDED_CODE, TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";

/** Every refused reply a refund screen can get, and the sentence it must show (#5347 step 11c). */
const WORDED_403 = "Finance edit access is needed to settle a refund.";
const SERVER_4XX = "That refund changed since you opened it.";
const SERVER_5XX = "PrismaClientKnownRequestError: connection pool timeout";

function reply(status: number, body: unknown) {
  return typeof body === "string"
    ? new Response(body, { status, headers: { "Content-Type": "text/html" } })
    : Response.json(body, { status });
}

type RefusalCase = [name: string, answer: () => Response, expected: string];

export function refusalCases(fallback: string): RefusalCase[] {
  return [
    ["a worded 403 keeps its own sentence", () => reply(403, { error: WORDED_403 }), WORDED_403],
    ["a bare 403 shows the shared reason, not 'Forbidden'", () => reply(403, { error: "Forbidden" }), ADMIN_FORBIDDEN_SAVE_REASON],
    ["a 403 page that is not JSON shows the shared reason", () => reply(403, "<html>Forbidden</html>"), ADMIN_FORBIDDEN_SAVE_REASON],
    ["a 4xx shows the route's sentence", () => reply(400, { error: SERVER_4XX }), SERVER_4XX],
    ["a 5xx shows the screen's own message, not the server's text", () => reply(500, { error: SERVER_5XX }), fallback],
    ["an unreadable 502 shows the screen's own message", () => reply(502, "<html>Bad gateway</html>"), fallback],
  ];
}

/** {@link refusalCases} for a route that answers a contended transaction with its worded 503. */
export function contendedRefusalCases(fallback: string): RefusalCase[] {
  return [
    ...refusalCases(fallback),
    [
      "a busy 503 keeps the route's 'nothing was saved, try again'",
      () => reply(503, { error: TRANSACTION_CONTENDED_MESSAGE, code: TRANSACTION_CONTENDED_CODE }),
      TRANSACTION_CONTENDED_MESSAGE,
    ],
    ["an unreadable 503 shows the screen's own message", () => reply(503, "<html>Service unavailable</html>"), fallback],
  ];
}

/**
 * {@link refusalCases} for a load: a bare or unreadable 403 shows the screen's
 * own view-forbidden sentence, not the save reason (#5347 step 11d).
 */
export function loadRefusalCases(fallback: string, viewForbidden: string): RefusalCase[] {
  return refusalCases(fallback).map(([name, answer, expected]): RefusalCase =>
    expected === ADMIN_FORBIDDEN_SAVE_REASON
      ? [name.replace("the shared reason", "the screen's view-forbidden sentence"), answer, viewForbidden]
      : [name, answer, expected],
  );
}
