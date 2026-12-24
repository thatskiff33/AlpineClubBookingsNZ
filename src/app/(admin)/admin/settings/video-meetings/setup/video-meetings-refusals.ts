import { fullAdminWriteRefusalSentence } from "@/hooks/refused-write";
import { readApiErrorBody } from "@/lib/api-error-message";
import { MIROTALK_CREDENTIAL_LABELS, type MirotalkCredentialKey } from "@/lib/mirotalk-settings-shared";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * The sentences the video meetings setup screen shows when storing or clearing
 * one of the three host sign-in values is refused or its outcome is unknown
 * (#5347 step 13). Both writes are Full Admin only. Every sentence names the
 * value by its label and never by what was typed or stored: a value is never read
 * back, and none may reach a message.
 *
 * The credentials route writes the value and its audit row in one transaction and
 * answers a 500 with generic text, which can follow a write that committed, so a
 * server fault and a dropped connection both say the result could not be
 * confirmed. A repeat is safe, because every write carries the version it saw:
 * a second attempt is refused as out of date, never applied twice.
 */

export const VIDEO_MEETING_STORE_FAILED = "Could not store that value.";
export const VIDEO_MEETING_CLEAR_FAILED = "Could not clear that value.";

type Action = "store" | "clear";

const CHECK = "Reload the page: the badge beside the value shows whether it is stored, before you try again.";

function outcome(key: MirotalkCredentialKey, action: Action): string {
  const label = MIROTALK_CREDENTIAL_LABELS[key].toLowerCase();
  return action === "store" ? `the ${label} was stored` : `the ${label} was cleared`;
}

/** A dropped connection, where the browser's own words never show. */
export function videoMeetingUnconfirmed(key: MirotalkCredentialKey, action: Action): string {
  return unverifiedWriteMessage(outcome(key, action), CHECK);
}

/** A server fault, which may follow the commit. */
export function videoMeetingServerUnconfirmed(key: MirotalkCredentialKey, action: Action): string {
  return unconfirmedServerWriteMessage(outcome(key, action), CHECK);
}

/**
 * What a refused store or clear shows. A worded 403 ("Full admin access is
 * required.") keeps its sentence, a bare one says the write needs Full Admin
 * access, a 4xx shows the route's sentence (the out-of-date 409 among them), and
 * any server fault is unconfirmed.
 */
export function videoMeetingRefusalSentence(
  key: MirotalkCredentialKey,
  action: Action,
  status: number,
  body: unknown,
): string {
  const failed = action === "store" ? VIDEO_MEETING_STORE_FAILED : VIDEO_MEETING_CLEAR_FAILED;
  return fullAdminWriteRefusalSentence(
    status,
    body,
    status >= 500 ? videoMeetingServerUnconfirmed(key, action) : failed,
  );
}

/** What sending a credential write came to: the reply body, or the sentence to show. */
export type VideoMeetingReply = { ok: true; body: unknown } | { ok: false; message: string };

/**
 * Sends a store or a clear and words every way it can fail (#5347). The body of a
 * good reply is handed back unread, because the store's reply may carry a warning.
 */
export async function sendVideoMeetingWrite(
  key: MirotalkCredentialKey,
  action: Action,
  send: () => Promise<Response>,
): Promise<VideoMeetingReply> {
  let response: Response;
  try {
    response = await send();
  } catch {
    // The request may have reached the route before the connection dropped.
    return { ok: false, message: videoMeetingUnconfirmed(key, action) };
  }
  const body = await readApiErrorBody(response);
  return response.ok
    ? { ok: true, body }
    : { ok: false, message: videoMeetingRefusalSentence(key, action, response.status, body) };
}
