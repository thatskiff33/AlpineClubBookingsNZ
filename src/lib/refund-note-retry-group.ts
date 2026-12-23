/**
 * #4051 case 1 (`INV-SSOT`, `INV-INT-025`, `INV-PAY-110`): WHICH REFUND-NOTE
 * ROWS ARE ONE NOTE. An officer's retry of a FAILED refund-note create runs
 * the note again on a NEW row and leaves the original FAILED. Before #4424 an
 * officer could also mark that original resolved by hand naming no note, so a
 * reader counting rows counted the one note twice: once by the retry's credit
 * note, once as resolved by hand.
 *
 * A retry group is an original and its retries, linked two ways:
 * - the same correlation key: a run of the same note keys its Xero call the
 *   same way, which is how `findSupersedingRefundNoteRun` (#4424) knows a row
 *   was superseded;
 * - the retry's recorded original (`retryOfOperationId`), stamped by the
 *   officer's retry (`retryXeroSyncOperation`) where the keys can differ. It
 *   names the original directly (#4051 section 8, option A). The retry runs
 *   under a REQUEUE row whose key names the original
 *   (`parseXeroOperationRequeueOriginalId`), but it is handed that row's id
 *   (`requeueOperationId`) only as its in-flight claim, recorded nowhere on
 *   the note row; placing it from the REQUEUE row would need that id recorded
 *   and a read of the REQUEUE row's key.
 *
 * The coverage readers (`readLateCaptureCardNotesInXero`,
 * `readResolvedRefundCreditNoteCoverage`) count a group once: by its credit
 * note where a row of it holds one, else by one row resolved by hand.
 */
import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";
import { asRecord, readString } from "@/lib/xero-json";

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

type RetryGroupRow = { id: string; correlationKey: string | null; requestPayload: unknown };

/**
 * Each row's retry group, as the id of one row in it. A row named by no other
 * and naming none is its own group. Only the rows given are linked: a retry
 * whose original is not among them stands alone.
 */
export function refundNoteRetryGroups(rows: ReadonlyArray<RetryGroupRow>): Map<string, string> {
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
  const byKey = new Map<string, string>();
  for (const row of rows) {
    if (row.correlationKey) {
      const first = byKey.get(row.correlationKey);
      if (first === undefined) byKey.set(row.correlationKey, row.id);
      else join(first, row.id);
    }
    const original = readRetryOfOperationId(row.requestPayload);
    if (original !== null && parent.has(original)) join(original, row.id);
  }
  return new Map(rows.map((row) => [row.id, find(row.id)]));
}
