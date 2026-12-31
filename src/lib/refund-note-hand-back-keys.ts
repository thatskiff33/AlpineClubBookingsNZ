import { asRecord, readString } from "@/lib/xero-json";

/** The payload keys a refund note's create row names the hand-back it records under. */
export const NOTE_TASK_KEYS = ["handBackTaskId", "reviewTaskId", "paidAnotherWayTaskId"] as const;

/** The hand-back a create row's payload names, or null: the one reading of those keys (`INV-SSOT-001`). */
export function handBackNamedInPayload(requestPayload: unknown): string | null {
  const payload = asRecord(requestPayload);
  for (const key of NOTE_TASK_KEYS) {
    const taskId = readString(payload?.[key]);
    if (taskId) return taskId;
  }
  return null;
}
