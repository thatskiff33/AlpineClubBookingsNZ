"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state";
import {
  AdminForbiddenSaveNotice,
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action";

interface Settings {
  gateEnabled: boolean;
  minimumMembershipMonths: number;
  minimumNights: number;
  requiredSignOffs: number;
  gateEffectiveFrom: string | null;
}

export function InductionSettingsPanel() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  // The sentence of a refused (403) save, kept as a standing notice (#1940, #5347).
  const [forbiddenSave, setForbiddenSave] = useState<string | null>(null);
  // Nomination settings live under the membership area (the write route enforces
  // membership:edit), so gate the editor on the same area (#1940).
  const canEdit = useAdminAreaEditAccess("membership");

  useEffect(() => {
    fetch("/api/admin/membership-nomination-settings", {
      credentials: "same-origin",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (body?.settings) setSettings(body.settings as Settings);
      })
      .catch(() => toast.error("Failed to load settings"));
  }, []);

  function update(patch: Partial<Settings>) {
    setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
  }

  async function save() {
    if (!settings) return;
    setSaving(true);
    setForbiddenSave(null);
    try {
      const res = await fetch("/api/admin/membership-nomination-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          gateEnabled: settings.gateEnabled,
          minimumMembershipMonths: settings.minimumMembershipMonths,
          minimumNights: settings.minimumNights,
          requiredSignOffs: settings.requiredSignOffs,
          gateEffectiveFrom: settings.gateEffectiveFrom
            ? new Date(`${settings.gateEffectiveFrom}T00:00:00Z`).toISOString()
            : null,
        }),
      });
      if (!res.ok) {
        // A stale tab whose permissions were narrowed after load surfaces a
        // persistent inline error rather than only a transient toast (#1940).
        if (res.status === 403) {
          const refusal = await saveRefusalFromResponse(res, "Failed to save settings");
          const message = saveErrorMessage(refusal, "Failed to save settings");
          setForbiddenSave(message);
          toast.error(message);
          return;
        }
        toast.error(saveErrorMessage(await saveRefusalFromResponse(res, "Failed to save settings"), "Failed to save settings"));
        return;
      }
      const body = await res.json().catch(() => ({}));
      setSettings(body.settings as Settings);
      toast.success("Settings saved");
    } catch {
      toast.error("Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  if (!settings) {
    return <p className="text-sm text-muted-foreground">Loading settings…</p>;
  }

  const effectiveFromDate = settings.gateEffectiveFrom
    ? settings.gateEffectiveFrom.slice(0, 10)
    : "";

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before
    its content appears; a region injected already-populated is silently dropped
    by some screen-reader/browser pairings. It sits OUTSIDE the `space-y-5`
    stack so the empty wrapper an edit-capable admin gets costs no layout.
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-4">
      Your admin role can view the nomination gate settings but cannot
      change them. Membership edit access is required.
    </AdminViewOnlySectionBanner>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Nomination eligibility gate</CardTitle>
        <CardDescription>
          Control when a member is allowed to nominate new members.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {viewOnlyBanner}
        <div className="space-y-5">
        <label className="flex items-start gap-3">
          <Checkbox
            className="mt-0.5"
            checked={settings.gateEnabled}
            disabled={!canEdit}
            onCheckedChange={(checked) =>
              update({ gateEnabled: checked === true })
            }
          />
          <span className="text-sm">
            <span className="font-medium">Enforce the nomination gate</span>
            <span className="block text-muted-foreground">
              When enabled, a member can only nominate once their induction is
              signed off and they meet the tenure and nights requirements below.
            </span>
          </span>
        </label>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="months">Minimum membership (months)</Label>
            <Input
              id="months"
              type="number"
              min={0}
              disabled={!canEdit}
              value={settings.minimumMembershipMonths}
              onChange={(e) =>
                update({ minimumMembershipMonths: Number(e.target.value) })
              }
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="nights">Minimum nights stayed</Label>
            <Input
              id="nights"
              type="number"
              min={0}
              disabled={!canEdit}
              value={settings.minimumNights}
              onChange={(e) => update({ minimumNights: Number(e.target.value) })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="signoffs">Sign-offs required</Label>
            <Input
              id="signoffs"
              type="number"
              min={1}
              disabled={!canEdit}
              value={settings.requiredSignOffs}
              onChange={(e) =>
                update({ requiredSignOffs: Number(e.target.value) })
              }
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="effective-from">Grandfather cutoff date</Label>
          <Input
            id="effective-from"
            type="date"
            disabled={!canEdit}
            value={effectiveFromDate}
            onChange={(e) =>
              update({ gateEffectiveFrom: e.target.value || null })
            }
          />
          <p className="text-xs text-muted-foreground">
            Members who joined before this date are exempt from the gate
            (grandfathered). Leave blank for no cutoff. Defaults to the date you
            first enable the gate.
          </p>
        </div>

        {forbiddenSave ? <AdminForbiddenSaveNotice>{forbiddenSave}</AdminForbiddenSaveNotice> : null}
        <ViewOnlyActionButton canEdit={canEdit} describeReason={false} onClick={save} disabled={saving}>
          {saving ? "Saving…" : "Save settings"}
        </ViewOnlyActionButton>
        </div>
      </CardContent>
    </Card>
  );
}
