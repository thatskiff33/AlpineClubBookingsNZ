import {
  ApiRefusalError,
  apiErrorMessageFromBody,
  isModuleGatedNotFound,
  jsonObjectOrNull,
  readApiErrorBody,
} from "@/lib/api-error-message";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import {
  fullAdminSaveRefusalSentence,
  loadRefusalFromBody,
  saveErrorMessage,
  saveRefusalFromBody,
  saveRefusalSentence,
} from "@/hooks/use-section-edit-state";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";

/**
 * A refused write made outside `useSectionEditState`: the sentence to show,
 * worded by {@link saveRefusalSentence} (#5347), and whether the reply was a
 * 403, which the screen may also show as its persistent forbidden notice.
 */
export type RefusedWrite = { message: string; forbidden: boolean };

/** How a refused write's status and body become the error it is worded from. */
export type WriteRefusalReader = (status: number, body: unknown, fallback: string) => Error;

/**
 * {@link refusedWrite} for a body the caller has already parsed. A screen whose
 * route words more than `error` on a 400 passes its own `reader`, which must
 * still answer a 403 and a 5xx as {@link saveRefusalFromBody} does.
 */
export function refusedWriteFromBody(
  status: number,
  body: unknown,
  fallback: string,
  reader: WriteRefusalReader = saveRefusalFromBody,
): RefusedWrite {
  const message = saveErrorMessage(reader(status, body, fallback), fallback);
  if (status === 403) return { message, forbidden: true };
  return { message, forbidden: false };
}

/**
 * The route's own sentence when the reply has `keepWordedStatus`, else `null`
 * (#5347). Only for a route that words that 5xx for the officer, such as the
 * Alpine sync routes' 502 ("Could not reach the Alpine Central Server.") or
 * the config import's 503 (its pre-apply backup failed); every other 5xx shows
 * the screen's own message.
 */
export function keptWordedSentence(
  status: number,
  body: unknown,
  fallback: string,
  keepWordedStatus?: number,
): string | null {
  return keepWordedStatus !== undefined && status === keepWordedStatus
    ? apiErrorMessageFromBody(body, fallback)
    : null;
}

/** The status `transactionContendedResponse` answers with (`INV-LOCK-006`). */
const CONTENDED_STATUS = 503;

/**
 * The sentence for a refused write whose route answers a contended transaction
 * with `transactionContendedResponse`: its 503 says nothing was saved and to
 * try again, which the screen's own message does not, so it is kept
 * ({@link keptWordedSentence}). Every other status follows
 * {@link saveRefusalSentence} (#5347).
 */
export function contendedWriteRefusalSentence(status: number, body: unknown, fallback: string): string {
  return (
    keptWordedSentence(status, body, fallback, CONTENDED_STATUS) ??
    saveRefusalSentence(status, body, fallback)
  );
}

/** {@link contendedWriteRefusalSentence} as the error a write throws, for a reply not yet read. */
export async function contendedWriteRefusal(response: Response, fallback: string): Promise<ApiRefusalError> {
  return new ApiRefusalError(
    contendedWriteRefusalSentence(response.status, await readApiErrorBody(response), fallback),
  );
}

/**
 * How a refused write is worded (#5347). A 4xx is the route's sentence, or
 * `failed` where it sent none (a bare 403 is the shared save reason); a server
 * fault is `unconfirmed`, because a route's last catch can follow a commit and a
 * proxy's page says nothing about the write. Two exceptions keep the route's own
 * words, each pinned per writer: the statuses a route documents as worded
 * (`worded`, such as "nothing was sent"), and the busy 503 of a route that
 * answers contention with `transactionContendedResponse` (`contended`).
 */
export interface WriteOutcome {
  /** A 4xx with no sentence of its own. */
  failed: string;
  /** Any other server fault: the write may have gone through. */
  unconfirmed: string;
  /** Statuses whose route words them for the officer, kept as sent. */
  worded?: readonly number[];
  /** The route answers a busy transaction with its worded 503. */
  contended?: boolean;
  /** Only a Full Admin may make this write, so a bare 403 says that ({@link fullAdminWriteRefusalSentence}). */
  fullAdmin?: boolean;
  /**
   * A bare 403's sentence, where the shared admin reason is wrong for whoever
   * reads it ({@link writeForAudience}). A worded 403 keeps its own.
   */
  bareForbidden?: string;
  /**
   * The route sits behind a club module, so a signed-out caller gets a bare 404
   * ({@link isModuleGatedNotFound}). It shows `failed`, never "Not found".
   */
  moduleGated?: boolean;
}

export function writeOutcomeSentence(status: number, body: unknown, write: WriteOutcome): string {
  if (status === 403 && write.bareForbidden !== undefined) {
    return loadRefusalFromBody(status, body, write.failed, write.bareForbidden).message;
  }
  if (write.moduleGated && isModuleGatedNotFound(status, body)) return write.failed;
  const fallback = status >= 500 ? write.unconfirmed : write.failed;
  for (const worded of write.worded ?? []) {
    const kept = keptWordedSentence(status, body, fallback, worded);
    if (kept !== null) return kept;
  }
  if (write.fullAdmin) {
    return fullAdminWriteRefusalSentence(status, body, fallback, write.contended ? CONTENDED_STATUS : undefined);
  }
  return write.contended
    ? contendedWriteRefusalSentence(status, body, fallback)
    : saveRefusalSentence(status, body, fallback);
}

/**
 * The sentence for a refused write only a Full Admin may make (#5347): a worded
 * 403 keeps its own sentence, a bare 403 says the write needs Full Admin
 * access, a `keepWordedStatus` reply keeps the route's sentence
 * ({@link keptWordedSentence}), and any other status follows
 * {@link refusedWriteFromBody}.
 */
export function fullAdminWriteRefusalSentence(
  status: number,
  body: unknown,
  fallback: string,
  keepWordedStatus?: number,
): string {
  return (
    keptWordedSentence(status, body, fallback, keepWordedStatus) ??
    fullAdminSaveRefusalSentence(status, body, fallback) ??
    ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE
  );
}

/**
 * One write in a screen's own words, for {@link sendWrite}. The unconfirmed
 * sentences are built from `outcome` and `check`, so a screen never writes them.
 */
export interface WriteWording extends Omit<WriteOutcome, "unconfirmed"> {
  /** What may have happened, read as "whether {outcome}": "the note was saved". */
  outcome: string;
  /** Full sentences telling the officer how to find out before trying again. */
  check: string;
}

/**
 * Who reads a control that members and officers both use (#5347). A member holds
 * no admin role, so a component serving both takes this as a required prop and
 * a member is never told what their admin role can do.
 */
export type RefusalAudience = "admin" | "member";

/**
 * One write worded for whoever is reading. A member's bare 403 shows
 * `memberForbidden` (`src/lib/member-refusal-copy.ts`); an officer keeps the
 * shared admin reason, or the Full Admin one where `write` asks for it.
 */
export function writeForAudience(
  audience: RefusalAudience,
  write: WriteWording,
  memberForbidden: string,
): WriteWording {
  return audience === "member" ? { ...write, bareForbidden: memberForbidden } : write;
}

/**
 * What a write came to. `body` is the success reply's JSON object. A refusal
 * carries the sentence to show and the reply it came from; `status` is `null`
 * when there was no answer, or a success reply that could not be read.
 */
export type WriteReply =
  | { ok: true; body: Record<string, unknown> }
  | (RefusedWrite & { ok: false; status: number | null; body: unknown });

/**
 * Sends a write and words every way it can fail (#5347). A refused reply is
 * worded by {@link writeOutcomeSentence}. No answer, or a 2xx that is not a JSON
 * object, is unconfirmed, never "saved" and never "failed": the request may have
 * reached the route before the connection dropped, and a redirect to a sign-in
 * page also answers 200 with HTML (`src/lib/unverified-write-copy.ts`). The
 * caller leaves what the officer typed on screen. Only for a route that answers a
 * success with a JSON object.
 */
export async function sendWrite(send: () => Promise<Response>, write: WriteWording): Promise<WriteReply> {
  const unread: WriteReply = {
    ok: false,
    message: unverifiedWriteMessage(write.outcome, write.check),
    forbidden: false,
    status: null,
    body: null,
  };
  let response: Response;
  try {
    response = await send();
  } catch {
    return unread;
  }
  const { status } = response;
  const body = await readApiErrorBody(response);
  if (response.ok) {
    const saved = jsonObjectOrNull(body);
    return saved === null ? unread : { ok: true, body: saved };
  }
  const unconfirmed = unconfirmedServerWriteMessage(write.outcome, write.check);
  const message = writeOutcomeSentence(status, body, { ...write, unconfirmed });
  return { ok: false, message, forbidden: status === 403, status, body };
}

/** {@link fullAdminWriteRefusalSentence} as the error a write throws. */
export function fullAdminWriteRefusalFromBody(
  status: number,
  body: unknown,
  fallback: string,
  keepWordedStatus?: number,
): ApiRefusalError {
  return new ApiRefusalError(fullAdminWriteRefusalSentence(status, body, fallback, keepWordedStatus));
}

/** {@link fullAdminWriteRefusalFromBody} for a reply not yet read. */
export async function fullAdminWriteRefusal(
  response: Response,
  fallback: string,
  keepWordedStatus?: number,
): Promise<ApiRefusalError> {
  return fullAdminWriteRefusalFromBody(
    response.status,
    await readApiErrorBody(response),
    fallback,
    keepWordedStatus,
  );
}

/** Reads a refused write's reply once, as the shared readers do (ALP-749). */
export async function refusedWrite(response: Response, fallback: string): Promise<RefusedWrite> {
  return refusedWriteFromBody(response.status, await readApiErrorBody(response), fallback);
}

/**
 * A refused write as the error a screen throws into its own catch, which shows
 * `refusalMessageOr(error, fallback)`. A 403 first hands its sentence to
 * `onForbidden`, the screen's standing forbidden notice.
 */
export function refusalError(
  refused: RefusedWrite,
  onForbidden: (message: string) => void,
): ApiRefusalError {
  if (refused.forbidden) onForbidden(refused.message);
  return new ApiRefusalError(refused.message);
}
