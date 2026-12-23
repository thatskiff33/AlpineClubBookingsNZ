"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  Bug,
  CheckCircle2,
  ExternalLink,
  Eye,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DatasetResetButton } from "@/components/admin/dataset-reset-button";
import {
  IssueReportScreenshotBadge,
  IssueReportScreenshotPanel,
  type IssueReportScreenshotState,
} from "@/components/admin/issue-report-screenshot";
import {
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { useClubTime } from "@/components/club-time-provider";
import { parseInstant, type BoundClubTime } from "@/lib/club-time";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { notifyAdminQueueChanged } from "@/lib/admin-queue-events";
import { refusalMessageOr } from "@/lib/api-error-message";
import {
  loadRefusalFromResponse,
  saveErrorMessage,
  saveRefusalFromResponse,
} from "@/hooks/use-section-edit-state";

const LIST_LOAD_FALLBACK = "Failed to load issue reports.";
const REPORT_LOAD_FALLBACK = "Failed to load report";
const REPORT_UPDATE_FALLBACK = "Failed to update report";
// Shown for a bare 403 on a read, in place of the raw word "Forbidden" (#5347).
// Both routes read at support view.
const LIST_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view issue reports. Support view access is required. Refresh the page to see the latest permissions.";
const REPORT_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view this issue report. Support view access is required. Refresh the page to see the latest permissions.";

type IssueReportSummary = {
  id: string;
  pageUrl: string;
  pageTitle: string | null;
  description: string;
  // `disposition` is the server's own classification and the ONE thing the
  // badge and the panel switch on (`INV-PRIV-021`, #2703). `retained` and
  // `withheld` ride along for the controls that ask those questions directly -
  // the Delete button, and the expiry line - and are never re-combined here into
  // a state the server already named.
  screenshot: IssueReportScreenshotState & {
    capturedAt: string | null;
    expiresAt: string | null;
    deletedAt: string | null;
    retained: boolean;
    withheld: boolean;
  };
  browserInfo: {
    expiresAt: string | null;
    deletedAt: string | null;
    retained: boolean;
  };
  resolvedAt: string | null;
  resolutionNote: string | null;
  createdAt: string;
  member: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  };
};

type IssueReportDetail = IssueReportSummary & {
  screenshot: IssueReportSummary["screenshot"] & {
    dataUrl: string | null;
    deletedById: string | null;
    deleteReason: string | null;
  };
  browserInfo: IssueReportSummary["browserInfo"] & {
    value: string | null;
  };
};

type ListResponse = {
  reports: IssueReportSummary[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

// Real INSTANTS, shown in the club's persisted zone rather than the viewer's
// or the build's (CT-4, #2870; INV-CONFIG-002). `parseInstant` is stricter
// than the `new Date()` it replaces: an offset-less ISO string names a
// wall-clock reading in whichever zone happens to be reading it, so it now
// falls to the placeholder instead of being read in the host's zone.
function formatDateTime(clubTime: BoundClubTime, value: string | null) {
  const instant = value === null ? null : parseInstant(value);
  if (instant === null) return "Not set";
  return clubTime.instantDateTime(instant);
}

function statusBadge(report: IssueReportSummary) {
  if (report.resolvedAt) {
    return <Badge className="border-success-6 bg-success-3 text-success-11">Resolved</Badge>;
  }
  return <Badge className="border-warning-6 bg-warning-3 text-warning-11">Open</Badge>;
}

export default function AdminIssueReportsPage() {
  const clubTime = useClubTime();
  // resolve/reopen/delete-screenshot write the support-area issue-reports route;
  // a view-only support admin browses but cannot act (#1997).
  const canEdit = useAdminAreaEditAccess("support");
  const searchParams = useSearchParams();
  const highlightedReportId = searchParams.get("report");
  const [statusFilter, setStatusFilter] = useState("OPEN");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ListResponse | null>(null);
  const [selectedReport, setSelectedReport] = useState<IssueReportDetail | null>(null);
  const [resolutionNote, setResolutionNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchReports = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        status: statusFilter,
        page: String(page),
      });
      const response = await fetch(`/api/admin/issue-reports?${params}`);
      if (!response.ok) {
        throw await loadRefusalFromResponse(response, LIST_LOAD_FALLBACK, LIST_VIEW_FORBIDDEN_REASON);
      }
      setData(await response.json());
    } catch (err) {
      setError(refusalMessageOr(err, LIST_LOAD_FALLBACK));
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter]);

  const fetchReportDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const response = await fetch(`/api/admin/issue-reports/${id}`);
      if (!response.ok) {
        throw await loadRefusalFromResponse(response, REPORT_LOAD_FALLBACK, REPORT_VIEW_FORBIDDEN_REASON);
      }
      const body = await response.json();
      setSelectedReport(body.report);
      setResolutionNote(body.report?.resolutionNote ?? "");
    } catch (err) {
      alert(refusalMessageOr(err, REPORT_LOAD_FALLBACK));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchReports();
  }, [fetchReports]);

  useEffect(() => {
    if (highlightedReportId) {
      fetchReportDetail(highlightedReportId);
    }
  }, [fetchReportDetail, highlightedReportId]);

  async function updateReport(action: "resolve" | "reopen" | "deleteScreenshot") {
    if (!selectedReport || !canEdit) return;
    setSubmitting(true);
    try {
      const response = await fetch(`/api/admin/issue-reports/${selectedReport.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          note: action === "resolve" ? resolutionNote || undefined : undefined,
          reason: action === "deleteScreenshot" ? "Deleted during admin triage" : undefined,
        }),
      });
      if (!response.ok) throw await saveRefusalFromResponse(response, REPORT_UPDATE_FALLBACK);
      const body = await response.json();
      setSelectedReport(body.report);
      setResolutionNote(body.report?.resolutionNote ?? "");
      notifyAdminQueueChanged();
      fetchReports();
    } catch (err) {
      alert(saveErrorMessage(err, REPORT_UPDATE_FALLBACK));
    } finally {
      setSubmitting(false);
    }
  }

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before its
    content appears; a region injected already-populated is silently dropped by
    some screen-reader/browser pairings. It sits OUTSIDE the `space-y-*` stack so
    the empty wrapper an edit-capable admin gets costs no layout.

    The three gated controls on this page all live inside the report Dialog — a
    separate accessibility container this page-level banner does not cover — so
    they keep their own per-button reason (`describeReason` left at its default).
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-6">
      Your admin role can view issue reports but cannot resolve, reopen, or
      delete their screenshots.
    </AdminViewOnlySectionBanner>
  );

  return (
    <div>
      {viewOnlyBanner}
      <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Issue Reports</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Review member issue reports and manage retained screenshots.
        </p>
      </div>

      <Card>
        <CardHeader>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle headingLevel={2}>Reports</CardTitle>
              <CardDescription>{data ? `${data.total} total` : "Loading..."}</CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Select
                value={statusFilter}
                onValueChange={(value) => {
                  setStatusFilter(value);
                  setPage(1);
                }}
              >
                <SelectTrigger className="w-40" aria-label="Filter by status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="OPEN">Open</SelectItem>
                  <SelectItem value="RESOLVED">Resolved</SelectItem>
                  <SelectItem value="ALL">All</SelectItem>
                </SelectContent>
              </Select>
              <DatasetResetButton
                disabled={statusFilter === "OPEN" && page === 1}
                onReset={() => {
                  setStatusFilter("OPEN");
                  setPage(1);
                }}
              />
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex justify-center py-4">
              <Spinner size="sm" label="Loading reports…" />
            </div>
          ) : null}
          {error ? <p className="py-4 text-sm text-danger-11">{error}</p> : null}
          {!loading && data?.reports.length === 0 ? (
            <EmptyState
              icon={Bug}
              title="No issue reports found"
              description="Reports submitted from the site will appear here. Adjust the status filter to widen the view."
            />
          ) : null}
          {!loading && data && data.reports.length > 0 ? (
            <div className="divide-y">
              {data.reports.map((report) => (
                <div key={report.id} className="py-4">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    <div className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Bug className="h-4 w-4 text-muted-foreground" />
                        <span className="font-medium text-foreground">
                          {report.pageTitle || "Untitled page"}
                        </span>
                        {statusBadge(report)}
                        <IssueReportScreenshotBadge screenshot={report.screenshot} />
                      </div>
                      <p className="break-all text-xs text-muted-foreground">{report.pageUrl}</p>
                      <p className="line-clamp-2 text-sm text-muted-foreground">{report.description}</p>
                      <p className="text-xs text-muted-foreground">
                        {report.member.firstName} {report.member.lastName} - {report.member.email} - {formatDateTime(clubTime, report.createdAt)}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="shrink-0 gap-2"
                      disabled={detailLoading}
                      onClick={() => fetchReportDetail(report.id)}
                    >
                      <Eye className="h-4 w-4" />
                      View
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {data && data.totalPages > 1 ? (
            <div className="mt-4 flex items-center justify-between">
              <Button
                type="button"
                variant="outline"
                disabled={page <= 1}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
              >
                Previous
              </Button>
              <span className="text-sm text-muted-foreground">
                Page {data.page} of {data.totalPages}
              </span>
              <Button
                type="button"
                variant="outline"
                disabled={page >= data.totalPages}
                onClick={() => setPage((current) => current + 1)}
              >
                Next
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Dialog
        open={Boolean(selectedReport)}
        onOpenChange={(open) => {
          if (!open) setSelectedReport(null);
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-4xl">
          {selectedReport ? (
            <>
              <DialogHeader>
                <DialogTitle>{selectedReport.pageTitle || "Issue report"}</DialogTitle>
              </DialogHeader>
              <div className="space-y-5">
                <div className="grid gap-3 rounded-md border border-border bg-muted p-3 text-sm sm:grid-cols-2">
                  <div>
                    <p className="text-xs font-medium uppercase text-muted-foreground">Member</p>
                    <p className="mt-1 text-foreground">
                      {selectedReport.member.firstName} {selectedReport.member.lastName}
                    </p>
                    <p className="text-muted-foreground">{selectedReport.member.email}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase text-muted-foreground">Submitted</p>
                    <p className="mt-1 text-foreground">{formatDateTime(clubTime, selectedReport.createdAt)}</p>
                    <p className="text-muted-foreground">
                      Screenshot expires {formatDateTime(clubTime, selectedReport.screenshot.expiresAt)}
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {statusBadge(selectedReport)}
                    <IssueReportScreenshotBadge screenshot={selectedReport.screenshot} />
                  </div>
                  <a
                    href={selectedReport.pageUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 break-all text-sm font-medium text-brand-forest hover:underline"
                  >
                    {selectedReport.pageUrl}
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>

                <div>
                  <p className="mb-2 text-sm font-medium text-foreground">Description</p>
                  <div className="whitespace-pre-wrap rounded-md border border-border bg-card p-3 text-sm text-muted-foreground">
                    {selectedReport.description}
                  </div>
                </div>

                <div>
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <p className="text-sm font-medium text-foreground">Screenshot</p>
                    {selectedReport.screenshot.retained ? (
                      <ViewOnlyActionButton
                        canEdit={canEdit}
                        type="button"
                        size="sm"
                        variant="outline"
                        className="gap-2 text-danger-11"
                        disabled={submitting}
                        onClick={() => updateReport("deleteScreenshot")}
                      >
                        <Trash2 className="h-4 w-4" />
                        Delete
                      </ViewOnlyActionButton>
                    ) : null}
                  </div>
                  <IssueReportScreenshotPanel
                    screenshot={selectedReport.screenshot}
                  />
                  {selectedReport.screenshot.disposition === "deleted" &&
                  selectedReport.screenshot.deleteReason ? (
                    // Only for an administrator's deletion. An expiry stores the
                    // internal `retention_expired` marker in the same column,
                    // and printing that as a "reason" told an officer nothing
                    // the panel above does not now say in English.
                    <p className="mt-2 text-xs text-muted-foreground">
                      Deletion reason: {selectedReport.screenshot.deleteReason}
                    </p>
                  ) : null}
                </div>

                <div>
                  <p className="mb-2 text-sm font-medium text-foreground">Browser info</p>
                  <div className="break-all rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">
                    {selectedReport.browserInfo.value || "Browser info is not retained for this report."}
                  </div>
                </div>

                <div className="space-y-2">
                  <label htmlFor="resolution-note" className="text-sm font-medium text-foreground">
                    Resolution note
                  </label>
                  <Textarea
                    id="resolution-note"
                    value={resolutionNote}
                    maxLength={1000}
                    onChange={(event) => setResolutionNote(event.target.value)}
                    disabled={submitting}
                    className="min-h-24"
                  />
                </div>
              </div>
              <DialogFooter className="gap-2 sm:gap-0">
                {selectedReport.resolvedAt ? (
                  <ViewOnlyActionButton
                    canEdit={canEdit}
                    type="button"
                    variant="outline"
                    className="gap-2"
                    disabled={submitting}
                    onClick={() => updateReport("reopen")}
                  >
                    <RotateCcw className="h-4 w-4" />
                    Reopen
                  </ViewOnlyActionButton>
                ) : (
                  <ViewOnlyActionButton
                    canEdit={canEdit}
                    type="button"
                    className="gap-2"
                    disabled={submitting}
                    onClick={() => updateReport("resolve")}
                  >
                    <CheckCircle2 className="h-4 w-4" />
                    Resolve
                  </ViewOnlyActionButton>
                )}
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
      </div>
    </div>
  );
}
