import { ApiRefusalError } from "@/lib/api-error-message";
import { saveErrorMessage, saveRefusalFromBody } from "@/hooks/use-section-edit-state";

export const REQUEST_FAILED = "Request failed";

/** A refused write, worded as every admin screen words one (#5347); `reason` is the dry-run freshness code a rejection carries. */
export class ApiError extends ApiRefusalError {
  status: number;
  reason?: string;
  constructor(message: string, status: number, reason?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.reason = reason;
  }
}

export async function api(body: unknown) {
  const res = await fetch("/api/admin/xero/member-grouping", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(saveErrorMessage(saveRefusalFromBody(res.status, json, REQUEST_FAILED), REQUEST_FAILED), res.status, json.reason);
  }
  return json;
}
