import { refusalMessageOr } from "@/lib/api-error-message";
import {
  loadRefusalFromResponse,
  saveErrorMessage,
  saveRefusalFromResponse,
} from "@/hooks/use-section-edit-state";

/**
 * How the issue reports page words a refused read or write (#5347): a worded
 * 403 keeps its own sentence, a bare 403 shows the shared reason on the update
 * and the page's own "cannot view" sentence on a read, never the raw word
 * "Forbidden", a 4xx shows the server's sentence, and a 5xx or an unreadable
 * reply shows the page's own message. Both reads and the update are support
 * routes.
 */
const LIST_LOAD_FALLBACK = "Failed to load issue reports.";
const REPORT_LOAD_FALLBACK = "Failed to load report";
const REPORT_UPDATE_FALLBACK = "Failed to update report";
const LIST_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view issue reports. Support view access is required. Refresh the page to see the latest permissions.";
const REPORT_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view this issue report. Support view access is required. Refresh the page to see the latest permissions.";

export const loadListRefusal = (response: Response) =>
  loadRefusalFromResponse(response, LIST_LOAD_FALLBACK, LIST_VIEW_FORBIDDEN_REASON);
export const listLoadMessage = (err: unknown) => refusalMessageOr(err, LIST_LOAD_FALLBACK);
export const loadReportRefusal = (response: Response) =>
  loadRefusalFromResponse(response, REPORT_LOAD_FALLBACK, REPORT_VIEW_FORBIDDEN_REASON);
export const reportLoadMessage = (err: unknown) => refusalMessageOr(err, REPORT_LOAD_FALLBACK);
export const updateReportRefusal = (response: Response) =>
  saveRefusalFromResponse(response, REPORT_UPDATE_FALLBACK);
export const reportUpdateMessage = (err: unknown) => saveErrorMessage(err, REPORT_UPDATE_FALLBACK);
