"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { FocusedActionError } from "@/components/focused-action-error";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/ui/money-input";
import { Spinner } from "@/components/ui/spinner";
import { AdminViewOnlyNotice } from "@/components/admin/view-only-action";
import { AnthropicApiKeyCard } from "@/components/admin/anthropic-api-key-card";
import { AiSpendCurrencyCard } from "@/components/admin/ai-spend-currency-card";
import { useClubFormat } from "@/components/club-format-provider";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { useActionFailure } from "@/hooks/use-action-failure";
import { amountFieldLabel } from "@/lib/amount-field-copy";
import { useClubTime } from "@/components/club-time-provider";
import { requireInstant } from "@/lib/club-time";
import type { AnthropicKeyState } from "@/lib/anthropic-key-slots";
import { formatCents } from "@/lib/utils";
import { AI_ASSISTANT_MAX_MONTHLY_BUDGET_CENTS } from "@/config/ai-spend";
import { centsToDollars, parseDollarsToCents } from "./budget";
import {
  loadRefusalFromResponse,
  saveErrorMessage,
  saveRefusalFromResponse,
} from "@/hooks/use-section-edit-state";

const USAGE_URL = "/api/admin/ai-assistant/usage";
const SETTINGS_URL = "/api/admin/ai-assistant/settings";
const CAP_LOAD_FALLBACK = "Could not load the spend cap.";
const CAP_SAVE_FALLBACK = "Could not save the spend cap.";
const USAGE_LOAD_FALLBACK = "Could not load AI usage.";
// Shown for a bare 403 on a read, in place of the raw word "Forbidden" (#5347).
// Both routes read at support view.
const CAP_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view the spend cap. Support view access is required. Refresh the page to see the latest permissions.";
const USAGE_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view AI usage. Support view access is required. Refresh the page to see the latest permissions.";

type BudgetStatus = "healthy" | "warning" | "critical" | "exhausted";

interface UsageSummary {
  budget: { limitCents: number; warningThresholds: number[] };
  month: {
    month: string;
    requestCount: number;
    failedCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheWriteTokens: number;
    cacheReadTokens: number;
    costCents: number;
    usagePercent: number;
    budgetStatus: BudgetStatus;
  };
  recentFailures: Array<{
    id: string;
    surface: string;
    pathname: string;
    model: string;
    errorCode: string | null;
    statusCode: number | null;
    errorMessage: string | null;
    createdAt: string;
  }>;
  bySurface: Array<{
    surface: string;
    count: number;
    successCount: number;
    failureCount: number;
  }>;
}

const STATUS_TONES: Record<BudgetStatus, string> = {
  healthy: "bg-success-muted text-success",
  warning: "bg-warning-muted text-warning",
  // Critical is already in the red zone — use the solid danger fill so it reads
  // as danger, while staying distinct from exhausted's muted danger pill.
  critical: "bg-danger text-danger-foreground",
  exhausted: "bg-danger-muted text-danger",
};

const STATUS_FILL: Record<BudgetStatus, string> = {
  healthy: "bg-success",
  warning: "bg-warning",
  critical: "bg-danger",
  exhausted: "bg-danger",
};

export function AiAssistantClient({
  initialKeyState,
  keySetAt,
}: {
  initialKeyState: AnthropicKeyState;
  keySetAt: string | null;
}) {
  return (
    <div className="space-y-6">
      <AnthropicApiKeyCard slot="assistant" initialState={initialKeyState} keySetAt={keySetAt} />
      <BudgetCard />
      <SpendCurrencyCard />
      <UsageCard />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Monthly spend cap (support/edit)
// ---------------------------------------------------------------------------

function BudgetCard() {
  const canEdit = useAdminAreaEditAccess("support");
  /*
    The club's RECORDED currency, not the build's (#3564; INV-CONFIG-006). This
    was `APP_CURRENCY`, which is `NEXT_PUBLIC_CURRENCY` inlined at BUILD time
    and therefore `undefined` in the published image, so a club charging in
    anything but New Zealand dollars was told its spend cap was in NZD.
  */
  const format = useClubFormat();
  const { currencyCode } = format;

  const [dollars, setDollars] = useState("");
  const [savedCents, setSavedCents] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // The spend-cap load stays passive; a refused save is an action failure,
  // focused and re-announced on repeat (#4975).
  const [loadError, setLoadError] = useState("");
  const saveFailure = useActionFailure();
  const { fail: failSave, clear: clearSaveFailure } = saveFailure;
  const [success, setSuccess] = useState("");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(SETTINGS_URL, { cache: "no-store" });
        if (!res.ok) {
          if (!cancelled) {
            setLoadError(
              (await loadRefusalFromResponse(res, CAP_LOAD_FALLBACK, CAP_VIEW_FORBIDDEN_REASON)).message,
            );
          }
          return;
        }
        const data = (await res.json()) as { monthlyBudgetCents: number };
        if (!cancelled) {
          setSavedCents(data.monthlyBudgetCents);
          setDollars(centsToDollars(data.monthlyBudgetCents));
        }
      } catch {
        if (!cancelled) setLoadError(CAP_LOAD_FALLBACK);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const onSave = useCallback(async () => {
    clearSaveFailure();
    setSuccess("");
    const parsed = parseDollarsToCents(dollars, format);
    if (!parsed.ok) {
      failSave(parsed.error);
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(SETTINGS_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ monthlyBudgetCents: parsed.cents }),
      });
      if (!res.ok) {
        failSave(saveErrorMessage(await saveRefusalFromResponse(res, CAP_SAVE_FALLBACK), CAP_SAVE_FALLBACK));
        return;
      }
      const data = (await res.json()) as { monthlyBudgetCents: number };
      setSavedCents(data.monthlyBudgetCents);
      setDollars(centsToDollars(data.monthlyBudgetCents));
      // The save landed, so a failed earlier read of the cap is moot.
      setLoadError("");
      setSuccess("Monthly spend cap saved.");
    } catch {
      failSave(CAP_SAVE_FALLBACK);
    } finally {
      setSaving(false);
    }
  }, [clearSaveFailure, dollars, failSave, format]);

  const editingDisabled = !canEdit || saving || loading;

  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Monthly spend cap</CardTitle>
        <CardDescription>
          A hard limit on paid AI spend per calendar month, in {currencyCode}.
          Once reached, the assistant stops answering until the next month;
          curated page help keeps working. Set it to {formatCents(0, format)} to switch
          paid answers off entirely.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <AdminViewOnlyNotice canEdit={canEdit}>
          Your admin role can view the spend cap but cannot change it. Support
          edit access is required.
        </AdminViewOnlyNotice>

        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="h-4 w-4" /> Loading spend cap…
          </div>
        ) : (
          <>
            <div className="grid gap-2 sm:max-w-xs">
              <Label htmlFor="ai-budget">{amountFieldLabel("Monthly cap", format)}</Label>
              <div className="flex items-center gap-2">
                <MoneyInput
                  id="ai-budget"
                  value={dollars}
                  disabled={editingDisabled}
                  onValueChange={setDollars}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Maximum {formatCents(AI_ASSISTANT_MAX_MONTHLY_BUDGET_CENTS, format)}. Also set a spend limit
                in the Anthropic console as the hard backstop.
              </p>
            </div>

            {savedCents === 0 ? (
              <p className="text-xs text-warning">
                The cap is {formatCents(0, format)} — paid AI answers are currently
                switched off.
              </p>
            ) : null}

            {loadError ? (
              <p role="alert" className="text-sm text-danger">
                {loadError}
              </p>
            ) : null}
            <FocusedActionError
              id="ai-budget-save-error"
              error={saveFailure.error}
              attentionKey={saveFailure.attentionKey}
            />
            {success ? (
              <p role="status" className="text-sm text-success">
                {success}
              </p>
            ) : null}

            <Button onClick={onSave} disabled={editingDisabled}>
              {saving ? "Saving…" : "Save spend cap"}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Currency for AI spend (#3354) — one setting shared with AI Diagnostics
// ---------------------------------------------------------------------------

function SpendCurrencyCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Currency for AI spend</CardTitle>
        <CardDescription>
          How New Zealand dollar AI prices are converted into the club&apos;s
          currency before they count against the cap. Shared with AI
          Diagnostics.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <AiSpendCurrencyCard />
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Usage panel
// ---------------------------------------------------------------------------

function UsageCard() {
  const format = useClubFormat();
  // Each failure's `createdAt` is a real INSTANT (CT-4, #2870).
  const clubTime = useClubTime();
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const fetchUsage = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(USAGE_URL, { cache: "no-store" });
      if (!res.ok) {
        setError(
          (await loadRefusalFromResponse(res, USAGE_LOAD_FALLBACK, USAGE_VIEW_FORBIDDEN_REASON)).message,
        );
        return;
      }
      setUsage((await res.json()) as UsageSummary);
    } catch {
      setError(USAGE_LOAD_FALLBACK);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchUsage();
  }, [fetchUsage]);

  const month = usage?.month;
  const percent = month ? Math.round(month.usagePercent * 100) : 0;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle headingLevel={2}>Usage this month</CardTitle>
            <CardDescription>
              Spend against the cap, token totals, and recent failures. Question
              text is never stored.
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void fetchUsage()}
            disabled={loading}
          >
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}

        {loading && !usage ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="h-4 w-4" /> Loading usage…
          </div>
        ) : usage && month ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4">
              <UsageStat
                label="Spent this month"
                value={formatCents(month.costCents, format)}
                detail={`of ${formatCents(usage.budget.limitCents, format)} cap`}
              />
              <UsageStat
                label="Requests"
                value={String(month.requestCount)}
                detail={`Failed: ${month.failedCount}`}
              />
              <UsageStat
                label="Tokens in / out"
                value={`${month.inputTokens} / ${month.outputTokens}`}
                detail={`Cache: ${month.cacheWriteTokens}w / ${month.cacheReadTokens}r`}
              />
              <div className="rounded-md border p-3">
                <p className="text-xs uppercase tracking-wide text-muted-foreground">
                  Status
                </p>
                <div className="mt-1">
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${STATUS_TONES[month.budgetStatus]}`}
                  >
                    {month.budgetStatus}
                  </span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {month.month}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-sm">
                <span>Budget used</span>
                <span>{percent}%</span>
              </div>
              <div className="h-3 overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full ${STATUS_FILL[month.budgetStatus]}`}
                  style={{ width: `${Math.min(percent, 100)}%` }}
                />
              </div>
            </div>

            <div className="rounded-md border p-3">
              <p className="mb-2 text-sm font-medium">By surface</p>
              {usage.bySurface.length > 0 ? (
                <div className="space-y-2 text-sm">
                  {usage.bySurface.map((bucket) => (
                    <div
                      key={bucket.surface}
                      className="flex items-center justify-between gap-3"
                    >
                      <span className="capitalize">{bucket.surface}</span>
                      <span className="text-muted-foreground">
                        {bucket.count} ({bucket.failureCount} failed)
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No AI questions recorded yet this month.
                </p>
              )}
            </div>

            <div className="rounded-md border p-3">
              <p className="mb-2 text-sm font-medium">Recent failures</p>
              {usage.recentFailures.length > 0 ? (
                <div className="space-y-3">
                  {usage.recentFailures.map((failure) => (
                    <div
                      key={failure.id}
                      className="rounded-md bg-muted p-3 text-sm"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <span className="font-medium capitalize">
                          {failure.surface}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {clubTime.instantDateTime(requireInstant(failure.createdAt))}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {failure.pathname}
                        {failure.errorCode ? ` — ${failure.errorCode}` : ""}
                        {failure.statusCode ? ` (HTTP ${failure.statusCode})` : ""}
                      </p>
                      {failure.errorMessage ? (
                        <p className="mt-2 text-xs text-danger">
                          {failure.errorMessage}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No failed AI calls recorded yet this month.
                </p>
              )}
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            No AI usage data recorded yet.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function UsageStat({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="rounded-md border p-3">
      <p className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
      <p className="text-xs text-muted-foreground">{detail}</p>
    </div>
  );
}
