"use client";

import { useCallback, useEffect, useId, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import {
  ADMIN_VIEW_ONLY_ACTION_REASON,
  useAdminAreaEditAccess,
} from "@/hooks/use-admin-area-edit-access";
import { useClubFormat } from "@/components/club-format-provider";
import { MoneyInput } from "@/components/ui/money-input";
import { amountFieldLabel, invalidAmountMessage } from "@/lib/amount-field-copy";
import { parseDecimalDollarsToCents } from "@/lib/money-input";
import { readApiErrorBody } from "@/lib/api-error-message";
import { loadRefusalFromBody, saveRefusalSentence } from "@/hooks/use-section-edit-state";
import { formatCents } from "@/lib/utils";
import { centsToDollars } from "@/app/(admin)/admin/system/ai-assistant/budget";
import { adminHref } from "@/lib/admin-hubs";
import { adminPageLabelById } from "@/lib/admin-menu-path";

/**
 * THE MONTHLY DIAGNOSTICS BUDGET, shown and edited (AID-7, #2378, owner decision 3).
 *
 * "Show the Diagnostics budget on the Diagnostics page and allow editing only while
 * the `aiDiagnostics` module is enabled, using the existing authorised configuration-
 * write semantics. Module off shows the state and a route/link to the Modules page
 * rather than an active budget editor."
 *
 * THE SERVER OWNS THE NUMBER, and this component never caches a second copy of it
 * (#2378: "do not duplicate the budget source of truth in UI-local state/config").
 * The only local state is the text in the input while somebody is typing; the saved
 * value is whatever the last server response said, and a save replaces it with the
 * server's own echo rather than with what was typed.
 *
 * EVERY NON-EDITABLE STATE IS AN HONEST REFUSAL, and none of them is silence. #2378
 * requires that the UI "represent permission denial honestly rather than hiding
 * tools as if the evidence did not exist". The states are the `BudgetState` union
 * below — a hand-written count here drifted inside its own PR ("three", with four
 * shipped; contract review, 13 Aug 2026), so the union is the census and this list
 * just says what each refusal tells the operator:
 *
 *   - module off  -> the budget cannot be read or changed; link to the Modules page.
 *     (`/api/admin/ai-diagnostics/settings` is hard-gated on the flag and 404s.)
 *   - module flag UNREADABLE (`null`, #2803) -> could not be established; explicitly
 *     not the same as off, and explicitly do not go switch the module on.
 *   - no `support:view`  -> say the budget is not shown and who can see it, rather
 *     than render an empty card that reads as "there is no budget".
 *   - `support:view` but not `support:edit` -> the figure, read-only, with the
 *     standard view-only reason.
 *   - read failed -> the budget could not be read; NEVER a zero, because zero is a
 *     real setting that hard-offs every paid call.
 *
 * THE CLIENT-SIDE EDIT CHECK IS A COURTESY, NOT THE GATE. `useAdminAreaEditAccess`
 * decides whether the control is enabled so a view-only admin is not invited to type
 * into a box that will reject them; the PUT is still gated on `support:edit` server-
 * side, and a 403 is surfaced here rather than swallowed.
 */

type BudgetState =
  | { kind: "loading" }
  | { kind: "module_off" }
  | { kind: "module_unknown" }
  | { kind: "not_permitted"; message: string }
  | { kind: "unavailable"; message: string }
  | {
      kind: "loaded";
      monthlyBudgetCents: number;
      maxMonthlyBudgetCents: number;
      settledCents: number;
      activeReservedCents: number;
      requestCount: number;
    };

/**
 * Dollars typed by a human to integer cents, or null when it is not an amount.
 *
 * A leading "$" is tolerated because people paste one; everything after that is
 * the canonical exact parser's job (#2685), which is also what refuses "12.005"
 * outright rather than quietly deciding which cent the person meant.
 *
 * THE PARSE IS DELIBERATELY UNCHANGED BY #5748, which changed wording only:
 * one leading literal "$" is stripped for EVERY club, whatever its currency,
 * because what is parsed must not change. The label and the refusal name the
 * club's currency; this line does not.
 */
function normalizeBudgetDraft(value: string): string {
  return value.trim().replace(/^\$/, "");
}

const BUDGET_UNAVAILABLE = "The budget could not be read just now.";
const BUDGET_SAVE_FALLBACK = "That could not be saved. Try again shortly.";
// Shown for a bare 403 or a 401 on the read, in place of the raw word (#5347).
// The route reads at support view.
const BUDGET_VIEW_FORBIDDEN_REASON =
  "The monthly budget is not shown to your admin role. Someone with support access can see and change it.";

function dollarsToCents(value: string): number | null {
  return parseDecimalDollarsToCents(normalizeBudgetDraft(value));
}

export function DiagnosticsBudgetCard({
  moduleEnabled,
}: {
  /**
   * TRI-STATE (#2803): `true` on, `false` off, `null` when the club's module
   * settings could not be READ. `null` renders as "unknown", never as "off" — the
   * readiness contract is explicit that "the two send an operator to different
   * places", and telling someone to go and switch on a module that is already on
   * is the exact bug #2803 was filed for.
   */
  moduleEnabled: boolean | null;
}) {
  /*
    The club's RECORDED currency, not the build's (#3564; INV-CONFIG-006).
    This label was the transitional constant from `@/config/operational`,
    which is `NEXT_PUBLIC_CURRENCY` inlined at BUILD time and therefore
    `undefined` in the published image, so a club charging in anything but
    New Zealand dollars was shown NZD here whatever it had configured.
  */
  const format = useClubFormat();
  const { currencyCode } = format;
  const [state, setState] = useState<BudgetState>({ kind: "loading" });
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const router = useRouter();
  const canEdit = useAdminAreaEditAccess("support");
  const inputId = useId();
  const hintId = useId();

  const load = useCallback(async () => {
    if (moduleEnabled === null) {
      setState({ kind: "module_unknown" });
      return;
    }
    if (!moduleEnabled) {
      setState({ kind: "module_off" });
      return;
    }
    try {
      const response = await fetch("/api/admin/ai-diagnostics/settings");
      if (response.status === 404) {
        // The route is hard-gated on the module flag, so a 404 here means the flag
        // moved since the page rendered — not a missing endpoint.
        setState({ kind: "module_off" });
        return;
      }
      if (response.status === 401) {
        setState({ kind: "not_permitted", message: BUDGET_VIEW_FORBIDDEN_REASON });
        return;
      }
      if (response.status === 403) {
        const refusal = loadRefusalFromBody(
          response.status,
          await readApiErrorBody(response),
          BUDGET_UNAVAILABLE,
          BUDGET_VIEW_FORBIDDEN_REASON,
        );
        setState({ kind: "not_permitted", message: refusal.message });
        return;
      }
      if (!response.ok) {
        const refusal = loadRefusalFromBody(
          response.status,
          await readApiErrorBody(response),
          BUDGET_UNAVAILABLE,
          BUDGET_VIEW_FORBIDDEN_REASON,
        );
        setState({ kind: "unavailable", message: refusal.message });
        return;
      }
      const data = (await response.json()) as {
        monthlyBudgetCents: number;
        maxMonthlyBudgetCents: number;
        usage: {
          month: {
            settledCents: number;
            activeReservedCents: number;
            requestCount: number;
          };
        };
      };
      setState({
        kind: "loaded",
        monthlyBudgetCents: data.monthlyBudgetCents,
        maxMonthlyBudgetCents: data.maxMonthlyBudgetCents,
        settledCents: data.usage.month.settledCents,
        activeReservedCents: data.usage.month.activeReservedCents,
        requestCount: data.usage.month.requestCount,
      });
      setDraft(centsToDollars(data.monthlyBudgetCents));
    } catch {
      setState({
        kind: "unavailable",
        message: BUDGET_UNAVAILABLE,
      });
    }
  }, [moduleEnabled]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state.kind === "loading") {
    return (
      <p className="text-sm text-muted-foreground" data-testid="budget-loading">
        Reading the budget…
      </p>
    );
  }

  if (state.kind === "module_off") {
    return (
      <div className="text-sm" data-testid="budget-module-off">
        <p className="text-muted-foreground">
          The budget cannot be read or changed while AI Diagnostics is switched
          off.
        </p>
        <p className="mt-2">
          <Link className="underline" href={adminHref("modules")}>
            Open {adminPageLabelById("modules")}
          </Link>
        </p>
      </div>
    );
  }

  if (state.kind === "module_unknown") {
    return (
      <p
        className="text-sm text-muted-foreground"
        data-testid="budget-module-unknown"
      >
        Whether AI Diagnostics is switched on could not be established, so the
        budget is not shown. This is not the same as the module being off — see the
        readiness section above, and do not switch the module on to fix it.
      </p>
    );
  }

  if (state.kind === "not_permitted") {
    return (
      <p className="text-sm text-muted-foreground" data-testid="budget-denied">
        {state.message}
      </p>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <p className="text-sm text-muted-foreground" data-testid="budget-unavailable">
        {state.message} <span>Try again shortly.</span>
      </p>
    );
  }

  const handleSave = async () => {
    const cents = dollarsToCents(draft);
    if (cents === null) {
      // Names what is actually refused. A leading "$" is stripped before the
      // parser sees it, so it is not listed; a thousands separator and a leading
      // zero are refused and were previously unexplained (#2685 review).
      setSaveError(
        invalidAmountMessage(format, { refuses: "no thousands separator or leading zero" }),
      );
      return;
    }
    if (cents > state.maxMonthlyBudgetCents) {
      setSaveError(
        `The most that can be set is ${formatCents(state.maxMonthlyBudgetCents, format)}.`,
      );
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const response = await fetch("/api/admin/ai-diagnostics/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ monthlyBudgetCents: cents }),
      });
      if (response.status === 401) {
        setSaveError(ADMIN_VIEW_ONLY_ACTION_REASON);
        return;
      }
      if (!response.ok) {
        setSaveError(
          saveRefusalSentence(response.status, await readApiErrorBody(response), BUDGET_SAVE_FALLBACK),
        );
        return;
      }
      // Re-read rather than trust what was typed: the server is the source of
      // truth, and a re-read also refreshes the month's spend beside it.
      await load();
      setSavedAt(Date.now());
      // The page's Status block (its "budget not set" item and the verdict) is
      // server-rendered and read the OLD budget: without this it kept saying "Not
      // ready yet — set the budget" beside a budget that was just saved (ALP-947).
      router.refresh();
    } catch {
      setSaveError(BUDGET_SAVE_FALLBACK);
    } finally {
      setSaving(false);
    }
  };

  const dirty = dollarsToCents(draft) !== state.monthlyBudgetCents;

  return (
    <div className="text-sm" data-testid="budget-card">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Spent this month</dt>
        <dd className="tabular-nums">
          {formatCents(state.settledCents, format)} of{" "}
          {formatCents(state.monthlyBudgetCents, format)}
        </dd>
        <dt className="text-muted-foreground">Questions asked</dt>
        <dd className="tabular-nums">{state.requestCount}</dd>
        {state.activeReservedCents > 0 ? (
          <>
            <dt className="text-muted-foreground">Held for questions in flight</dt>
            <dd className="tabular-nums">
              {formatCents(state.activeReservedCents, format)}
            </dd>
          </>
        ) : null}
      </dl>

      <div className="mt-4 flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={inputId} className="font-medium">
            {amountFieldLabel("Monthly budget", format)}
          </label>
          <MoneyInput
            id={inputId}
            value={draft}
            normalizeDraft={normalizeBudgetDraft}
            aria-describedby={hintId}
            onValueChange={setDraft}
            readOnly={!canEdit}
            data-testid="budget-input"
            className="w-32 rounded-md border border-border bg-background px-3 py-1.5 tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </div>
        <button
          type="button"
          onClick={handleSave}
          disabled={!canEdit || saving || !dirty}
          data-testid="budget-save"
          className="rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>

      <p id={hintId} className="mt-2 text-xs text-muted-foreground">
        In {currencyCode}, up to {formatCents(state.maxMonthlyBudgetCents, format)}.
        Zero switches off every paid Diagnostics question without touching the
        module.
      </p>

      {/* Gated on `=== false`, never on `!canEdit`, so it does not flash while the
          client session is still resolving (see `useAdminAreaEditAccess`). */}
      {canEdit === false ? (
        <p className="mt-2 text-xs text-muted-foreground" data-testid="budget-view-only">
          {ADMIN_VIEW_ONLY_ACTION_REASON}
        </p>
      ) : null}

      <div role="status" aria-live="polite">
        {saveError ? (
          <p className="mt-2 text-xs text-danger" data-testid="budget-error">
            {saveError}
          </p>
        ) : savedAt ? (
          <p className="mt-2 text-xs text-success" data-testid="budget-saved">
            Saved.
          </p>
        ) : null}
      </div>
    </div>
  );
}
