"use client";

import { useEffect, useState } from "react";
import { Loader2, Plus, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import {
  AdminForbiddenSaveNotice,
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action";
import { readApiObjectOrNull, refusalMessageOr } from "@/lib/api-error-message";
import {
  loadRefusalFromBody,
  saveErrorMessage,
  saveRefusalFromBody,
} from "@/hooks/use-section-edit-state";

const LOAD_FALLBACK = "Failed to load membership cancellation settings";
const SAVE_FALLBACK = "Failed to save membership cancellation settings";
/** A bare 403 on the settings read: it reads at Membership view. */
const VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view the membership cancellation settings. Membership view access is required. Refresh the page to see the latest permissions.";

interface XeroGroup {
  groupId: string;
  groupName: string;
}

interface MembershipCancellationSettings {
  warningText: string;
  rejoinProcessText: string;
  xeroArchiveContactsOnCancellation: boolean;
  xeroContactGroups: Array<{
    groupId: string;
    groupName: string | null;
  }>;
}

interface EditableMembershipCancellationSettings {
  warningText: string;
  rejoinProcessText: string;
  xeroArchiveContactsOnCancellation: boolean;
  xeroContactGroups: XeroGroup[];
}

function toEditableSettings(
  settings: MembershipCancellationSettings,
): EditableMembershipCancellationSettings {
  return {
    ...settings,
    xeroContactGroups: settings.xeroContactGroups.map((group) => ({
      groupId: group.groupId,
      groupName: group.groupName ?? "",
    })),
  };
}

export function MembershipCancellationSettingsPanel() {
  const [settings, setSettings] =
    useState<EditableMembershipCancellationSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // The sentence of a refused (403) save, kept as a standing notice (#1940, #5347).
  const [forbiddenSave, setForbiddenSave] = useState<string | null>(null);
  // Membership cancellation config lives under the membership area (its write
  // route enforces membership:edit), so gate the editor on that area (#1940).
  const canEdit = useAdminAreaEditAccess("membership");

  async function load() {
    setLoading(true);
    try {
      const response = await fetch("/api/admin/membership-cancellation-settings", {
        credentials: "same-origin",
      });
      // One read decides both: a refusal, or a 2xx that is not the promised
      // shape, shows the route's sentence or the fallback, never a parse error.
      const body = (await readApiObjectOrNull(response)) as {
        settings?: MembershipCancellationSettings;
      } | null;
      if (!response.ok || !body?.settings) {
        throw loadRefusalFromBody(response.status, body, LOAD_FALLBACK, VIEW_FORBIDDEN_REASON);
      }
      setSettings(toEditableSettings(body.settings));
    } catch (error) {
      toast.error(refusalMessageOr(error, LOAD_FALLBACK));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  function updateGroup(index: number, updates: Partial<XeroGroup>) {
    setSettings((current) =>
      current
        ? {
            ...current,
            xeroContactGroups: current.xeroContactGroups.map((group, groupIndex) =>
              groupIndex === index ? { ...group, ...updates } : group,
            ),
          }
        : current,
    );
  }

  function addGroup() {
    setSettings((current) =>
      current
        ? {
            ...current,
            xeroContactGroups: [
              ...current.xeroContactGroups,
              { groupId: "", groupName: "" },
            ],
          }
        : current,
    );
  }

  function removeGroup(index: number) {
    setSettings((current) =>
      current
        ? {
            ...current,
            xeroContactGroups: current.xeroContactGroups.filter(
              (_group, groupIndex) => groupIndex !== index,
            ),
          }
        : current,
    );
  }

  async function saveSettings() {
    if (!settings) return;

    setSaving(true);
    setForbiddenSave(null);
    try {
      const response = await fetch("/api/admin/membership-cancellation-settings", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...settings,
          xeroContactGroups: settings.xeroContactGroups
            .map((group) => ({
              groupId: group.groupId.trim(),
              groupName: group.groupName.trim() || null,
            }))
            .filter((group) => group.groupId),
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        // Stale-tab / narrowed-permission save surfaces a persistent inline
        // error, not only a transient toast (#1940). A worded 403
        // ("Two-factor verification required") keeps its own sentence there.
        if (response.status === 403) {
          const refusal = saveRefusalFromBody(response.status, body, SAVE_FALLBACK);
          setForbiddenSave(saveErrorMessage(refusal, SAVE_FALLBACK));
          throw refusal;
        }
        throw saveRefusalFromBody(response.status, body, SAVE_FALLBACK);
      }
      if (body?.settings) {
        setSettings(toEditableSettings(body.settings));
      }
      toast.success("Membership cancellation settings saved");
    } catch (error) {
      toast.error(saveErrorMessage(error, SAVE_FALLBACK));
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
      Your admin role can view membership cancellation settings but cannot
      change them. Membership edit access is required.
    </AdminViewOnlySectionBanner>
  );

  if (loading || !settings) {
    return (
      <div>
        {viewOnlyBanner}
        <p className="text-sm text-muted-foreground">Loading membership cancellation settings</p>
      </div>
    );
  }

  return (
    <div>
      {viewOnlyBanner}
      <div className="space-y-6">
      <div className="space-y-2">
        <Label htmlFor="membership-cancellation-warning">Cancellation warning</Label>
        <Textarea
          id="membership-cancellation-warning"
          className="min-h-28"
          disabled={!canEdit}
          value={settings.warningText}
          onChange={(event) =>
            setSettings((current) =>
              current
                ? { ...current, warningText: event.target.value }
                : current,
            )
          }
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="membership-cancellation-rejoin">Rejoin process</Label>
        <Textarea
          id="membership-cancellation-rejoin"
          className="min-h-28"
          disabled={!canEdit}
          value={settings.rejoinProcessText}
          onChange={(event) =>
            setSettings((current) =>
              current
                ? { ...current, rejoinProcessText: event.target.value }
                : current,
            )
          }
        />
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <Label className="text-base font-medium">Xero cancelled contact groups</Label>
          <ViewOnlyActionButton
            canEdit={canEdit}
            describeReason={false}
            type="button"
            variant="outline"
            size="sm"
            onClick={addGroup}
          >
            <Plus className="h-4 w-4" />
            Add Group
          </ViewOnlyActionButton>
        </div>

        <div className="space-y-3">
          {settings.xeroContactGroups.map((group, index) => (
            <div
              key={index}
              className="grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
            >
              <div>
                <Label htmlFor={`membership-cancellation-xero-group-id-${index}`}>
                  Group ID
                </Label>
                <Input
                  id={`membership-cancellation-xero-group-id-${index}`}
                  className="mt-1"
                  disabled={!canEdit}
                  value={group.groupId}
                  onChange={(event) =>
                    updateGroup(index, { groupId: event.target.value })
                  }
                />
              </div>
              <div>
                <Label htmlFor={`membership-cancellation-xero-group-name-${index}`}>
                  Group name
                </Label>
                <Input
                  id={`membership-cancellation-xero-group-name-${index}`}
                  className="mt-1"
                  disabled={!canEdit}
                  value={group.groupName}
                  onChange={(event) =>
                    updateGroup(index, { groupName: event.target.value })
                  }
                />
              </div>
              <ViewOnlyActionButton
                canEdit={canEdit}
                describeReason={false}
                type="button"
                variant="ghost"
                size="icon"
                className="mt-6"
                aria-label="Remove Xero contact group"
                onClick={() => removeGroup(index)}
              >
                <Trash2 className="h-4 w-4" />
              </ViewOnlyActionButton>
            </div>
          ))}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <Checkbox
          id="membership-cancellation-xero-archive"
          disabled={!canEdit}
          checked={settings.xeroArchiveContactsOnCancellation}
          onCheckedChange={(checked) =>
            setSettings((current) =>
              current
                ? {
                    ...current,
                    xeroArchiveContactsOnCancellation: checked === true,
                  }
                : current,
            )
          }
        />
        <Label htmlFor="membership-cancellation-xero-archive">
          Archive Xero contacts after cancellation approval
        </Label>
      </div>

      {forbiddenSave ? <AdminForbiddenSaveNotice>{forbiddenSave}</AdminForbiddenSaveNotice> : null}
      <ViewOnlyActionButton canEdit={canEdit} describeReason={false} onClick={saveSettings} disabled={saving}>
        {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        {saving ? "Saving" : "Save Cancellation Settings"}
      </ViewOnlyActionButton>
      </div>
    </div>
  );
}
