"use client";

import { useEffect, useState } from "react";
import { Save } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { refusalError, refusedWrite } from "@/hooks/refused-write";
import { loadRefusalFromResponse } from "@/hooks/use-section-edit-state";
import { refusalMessageOr } from "@/lib/api-error-message";
import {
  AdminForbiddenSaveNotice,
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action";

interface InternetBankingSettings {
  holdBedSlots: boolean;
  holdDays: number;
  minimumDaysBeforeCheckIn: number;
}

interface ModuleState {
  xeroIntegrationEnabled: boolean;
  internetBankingPaymentsEnabled: boolean;
  ready: boolean;
}

const LOAD_FALLBACK = "Failed to load Internet Banking settings";
const SAVE_FALLBACK = "Failed to save Internet Banking settings";
// The settings route needs the Finance area at view level to read.
// A dropped connection leaves the outcome unknown, so it never claims failure.
const SAVE_UNCONFIRMED = "Could not confirm the save. Reload the page to check the Internet Banking settings.";
const VIEW_FORBIDDEN =
  "Your admin role cannot view Internet Banking settings. Finance view access is required. Refresh the page to see the latest permissions.";

export function InternetBankingSettingsPanel() {
  const [settings, setSettings] = useState<InternetBankingSettings | null>(null);
  const [moduleState, setModuleState] = useState<ModuleState | null>(null);
  const [holdPolicySummary, setHoldPolicySummary] = useState("");
  const [xeroBehaviour, setXeroBehaviour] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [forbiddenSave, setForbiddenSave] = useState(false);
  // Internet Banking settings gate on the finance area (its write route enforces
  // finance:edit); a finance:view admin sees it read-only (#1940).
  const canEdit = useAdminAreaEditAccess("finance");

  async function load() {
    setLoading(true);
    try {
      const response = await fetch("/api/admin/internet-banking-settings", {
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw await loadRefusalFromResponse(response, LOAD_FALLBACK, VIEW_FORBIDDEN);
      }
      const responseBody = await response.json().catch(() => null);
      setSettings(responseBody.settings);
      setModuleState(responseBody.moduleState);
      setHoldPolicySummary(responseBody.holdPolicySummary ?? "");
      setXeroBehaviour(responseBody.xeroBehaviour ?? "");
    } catch (error) {
      toast.error(refusalMessageOr(error, LOAD_FALLBACK));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  function update(patch: Partial<InternetBankingSettings>) {
    setSettings((current) => (current ? { ...current, ...patch } : current));
  }

  async function save() {
    if (!settings) return;
    setSaving(true);
    setForbiddenSave(false);
    try {
      const response = await fetch("/api/admin/internet-banking-settings", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
      });
      if (!response.ok) {
        throw refusalError(await refusedWrite(response, SAVE_FALLBACK), () => setForbiddenSave(true));
      }
      const responseBody = await response.json().catch(() => null);
      if (responseBody?.settings) {
        setSettings(responseBody.settings);
        setHoldPolicySummary(responseBody.holdPolicySummary ?? "");
      } else {
        // The save went through but its reply cannot be read: show what the
        // server now holds rather than claim a failure.
        await load();
      }
      toast.success("Internet Banking settings saved");
    } catch (error) {
      toast.error(refusalMessageOr(error, SAVE_UNCONFIRMED));
    } finally {
      setSaving(false);
    }
  }

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before its
    content appears; a region injected already-populated is silently dropped by
    some screen-reader/browser pairings — which is why it is rendered in the
    loading branch too. It sits OUTSIDE the `space-y-*` stack so the empty
    wrapper an edit-capable admin gets costs no layout.
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-6">
      Your admin role can view Internet Banking settings but cannot change
      them. Finance edit access is required.
    </AdminViewOnlySectionBanner>
  );

  if (loading || !settings || !moduleState) {
    return (
      <div>
        {viewOnlyBanner}
        <p className="text-sm text-muted-foreground">Loading Internet Banking settings</p>
      </div>
    );
  }

  return (
    <div>
      {viewOnlyBanner}
      <div className="space-y-6">
      {forbiddenSave ? <AdminForbiddenSaveNotice /> : null}
      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Badge variant={moduleState.ready ? "default" : "secondary"}>
            {moduleState.ready ? "Module Ready" : "Module Not Ready"}
          </Badge>
          <Badge variant={moduleState.xeroIntegrationEnabled ? "outline" : "secondary"}>
            Xero {moduleState.xeroIntegrationEnabled ? "on" : "off"}
          </Badge>
          <Badge variant={moduleState.internetBankingPaymentsEnabled ? "outline" : "secondary"}>
            Internet Banking {moduleState.internetBankingPaymentsEnabled ? "on" : "off"}
          </Badge>
        </div>
        <p className="text-sm text-muted-foreground">{xeroBehaviour}</p>
        <p className="text-sm text-muted-foreground">{holdPolicySummary}</p>
      </div>

      <label className="flex items-start gap-3">
        <Checkbox
          className="mt-0.5"
          checked={settings.holdBedSlots}
          disabled={!canEdit}
          onCheckedChange={(checked) => update({ holdBedSlots: checked === true })}
        />
        <span className="text-sm">
          <span className="font-medium text-foreground">
            Hold beds while Internet Banking payment is pending
          </span>
          <span className="block text-muted-foreground">
            When on, bookings are confirmed immediately and released if Xero has
            not reconciled payment before the hold expires.
          </span>
        </span>
      </label>

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="ib-hold-days">Hold duration</Label>
          <Input
            id="ib-hold-days"
            className="mt-1"
            type="number"
            min={1}
            max={30}
            disabled={!canEdit}
            value={settings.holdDays}
            onChange={(event) =>
              update({ holdDays: Number.parseInt(event.target.value || "0", 10) })
            }
          />
        </div>
        <div>
          <Label htmlFor="ib-minimum-days">Minimum lead time before check-in</Label>
          <Input
            id="ib-minimum-days"
            className="mt-1"
            type="number"
            min={0}
            max={365}
            disabled={!canEdit}
            value={settings.minimumDaysBeforeCheckIn}
            onChange={(event) =>
              update({
                minimumDaysBeforeCheckIn: Number.parseInt(event.target.value || "0", 10),
              })
            }
          />
        </div>
      </div>

      <ViewOnlyActionButton canEdit={canEdit} describeReason={false} onClick={save} disabled={saving}>
        <Save className="h-4 w-4" />
        {saving ? "Saving" : "Save Settings"}
      </ViewOnlyActionButton>
      </div>
    </div>
  );
}
