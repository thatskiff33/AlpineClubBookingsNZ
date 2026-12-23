import { saveErrorMessage, saveRefusalFromBody } from "@/hooks/use-section-edit-state";

type DeleteAssignmentResult = { ok: true } | { ok: false; message: string };

/**
 * `DELETE /api/admin/hut-leaders/[id]`, read into one result the screen shows.
 *
 * Every refusal is said out loud (#2698 review A-2): the delete gained a 409
 * (the row moved lodges while the key was being taken), and the server's own
 * sentence is preferred; `fallback` covers a body that is missing or
 * unparseable, and a request that never gets an answer (#5991), where Reload
 * shows whether the row is still there.
 */
export async function deleteHutLeaderAssignment(
  id: string,
  fallback: string,
): Promise<DeleteAssignmentResult> {
  let res: Response;
  try {
    res = await fetch(`/api/admin/hut-leaders/${id}`, { method: "DELETE" });
  } catch {
    return { ok: false, message: fallback };
  }
  if (res.ok) return { ok: true };
  const data = await res.json().catch(() => null);
  return { ok: false, message: saveErrorMessage(saveRefusalFromBody(res.status, data, fallback), fallback) };
}
