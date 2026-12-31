/**
 * #4051 case 1 (`INV-SSOT`, `INV-INT-025`, `INV-PAY-110`): WHICH REFUND-NOTE
 * ROWS ARE ONE NOTE. An officer's retry of a FAILED refund-note create runs
 * the note again on a NEW row and leaves the original FAILED. Before #4424 an
 * officer could also mark that original resolved by hand naming no note, so a
 * reader counting rows counted the one note twice: once by the retry's credit
 * note, once as resolved by hand.
 *
 * A retry group is an original and its retries, linked two ways:
 * - the same correlation key, between rows that name no original among those
 *   read: a run of the same note keys its Xero call the same way, which is how
 *   `findSupersedingRefundNoteRun` (#4424) knows a row was superseded. Never where
 *   the two name different hand-backs or refunds. A change's account-credit note
 *   is queued under one name and retried under another, and both are its key
 *   (`documentKey`): the version before ALP-1270 stamped no original on that Retry;
 * - the retry's recorded original (`retryOfOperationId`), stamped by the
 *   officer's retry (`retryXeroSyncOperation`) where the keys can differ. It
 *   names the original directly (#4051 section 8, option A). The retry runs
 *   under a REQUEUE row whose key names the original
 *   (`parseXeroOperationRequeueOriginalId`), but it is handed that row's id
 *   (`requeueOperationId`) only as its in-flight claim, recorded nowhere on
 *   the note row; placing it from the REQUEUE row would need that id recorded
 *   and a read of the REQUEUE row's key.
 *
 * ALP-1270: a retry belongs to the original it names and to nothing else. Its
 * own key is the payment's running total as it ran, so two refunds of one
 * payment can retry under one key, and either retry can take the key another
 * refund was queued under. Joined by it, one refund's settled retry spoke for
 * the other, whose note was then never raised.
 *
 * The coverage readers (`readLateCaptureCardNotesInXero`,
 * `readResolvedRefundCreditNoteCoverage`) count a group once: by its credit
 * note where a row of it holds one, else by one row resolved by hand.
 */
import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";
import { NOTE_TASK_KEYS } from "@/lib/refund-note-hand-back-keys";
import { oldestFirst } from "@/lib/row-order";
import { asRecord, readString } from "@/lib/xero-json";
import { documentKey } from "@/lib/xero-operation-queue-type-hint";

/** The payload key a retry's row records its original under. */
const RETRY_OF_OPERATION_ID_KEY = "retryOfOperationId" as const;

/** The key and value to spread into a retry's recorded payload. */
export function retryOfOperationStamp(retryOfOperationId: string | undefined): { [RETRY_OF_OPERATION_ID_KEY]?: string } {
  return retryOfOperationId ? { [RETRY_OF_OPERATION_ID_KEY]: retryOfOperationId } : {};
}

/** The original a retry's row records, or null (none, or a value the payload redactor replaced). */
export function readRetryOfOperationId(requestPayload: unknown): string | null {
  const value = readString(asRecord(requestPayload)?.[RETRY_OF_OPERATION_ID_KEY]);
  return value && value !== REDACTED_SECRET ? value : null;
}

/** What a note's row can name it was raised for. */
const RAISED_FOR_KEYS = [...NOTE_TASK_KEYS, "cardRefundId", "refundRequestId"] as const;

/** What this row names it was raised for, by key: nothing for a card refund queued with no refund of its own. */
const readRaisedFor = (requestPayload: unknown): Map<string, string> => {
  const payload = asRecord(requestPayload);
  return new Map(RAISED_FOR_KEYS.flatMap((key) => {
    const id = readString(payload?.[key]);
    return id ? [[key, id] as const] : [];
  }));
};

/** Whether the row says which refund or hand-back its note is for. */
export const namesWhatItWasRaisedFor = (requestPayload: unknown): boolean => readRaisedFor(requestPayload).size > 0;

type RetryGroupRow = { id: string; createdAt: Date; correlationKey: string | null; requestPayload: unknown };

/**
 * Each row's retry group, as the id of one row in it. A row named by no other
 * and naming none is its own group. Only the rows given are linked: a retry
 * whose original is not among them stands alone. A row that names nothing joins
 * the oldest note under its key, so they are taken oldest first here, whatever
 * order the caller read them in.
 */
export function refundNoteRetryGroups(given: ReadonlyArray<RetryGroupRow>): Map<string, string> {
  const rows = [...given].sort(oldestFirst);
  const parent = new Map(rows.map((row) => [row.id, row.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const join = (a: string, b: string) => {
    const [rootA, rootB] = [find(a), find(b)];
    if (rootA !== rootB) parent.set(rootB < rootA ? rootA : rootB, rootB < rootA ? rootB : rootA);
  };
  /** By key, the notes sent under it: one row of each, and what its rows name. */
  const byKey = new Map<string, Array<{ id: string; raisedFor: Map<string, string> }>>();
  for (const row of rows) {
    const original = readRetryOfOperationId(row.requestPayload);
    if (original !== null && parent.has(original)) {
      join(original, row.id);
      continue;
    }
    if (!row.correlationKey) continue;
    const raisedFor = readRaisedFor(row.requestPayload);
    const key = documentKey(row.correlationKey);
    const notes = byKey.get(key) ?? [];
    byKey.set(key, notes);
    const same = notes.find((note) => [...raisedFor].every(([key, id]) => (note.raisedFor.get(key) ?? id) === id));
    if (!same) notes.push({ id: row.id, raisedFor });
    else {
      join(same.id, row.id);
      for (const [key, id] of raisedFor) same.raisedFor.set(key, id);
    }
  }
  return new Map(rows.map((row) => [row.id, find(row.id)]));
}
