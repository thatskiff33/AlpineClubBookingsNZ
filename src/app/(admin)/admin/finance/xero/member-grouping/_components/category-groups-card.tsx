"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { saveRefusalFromResponse, useSectionEditState } from "@/hooks/use-section-edit-state";

/** The "no group" choice: clearing a category's mapping. */
const NO_GROUP = "__no_group__";
const ENDPOINT = "/api/admin/xero/member-grouping";
const SAVE_FALLBACK = "Failed to save the subscription category groups";

export type SubscriptionCategoryOption = {
  id: string;
  name: string;
  isActive: boolean;
  isBuiltIn: boolean;
};

export type CategoryGroupMapping = {
  subscriptionCategoryId: string;
  groupId: string;
  groupName: string | null;
};

/** The slice of the member-grouping config this card reads. */
type CategoryGroupsConfig = {
  subscriptionCategories?: SubscriptionCategoryOption[];
  categoryGroups?: CategoryGroupMapping[];
  groups: Array<{ id: string; name: string }>;
  /** Type and age rules: their groups are never offered here. */
  rules: Array<{ groupId: string }>;
};

/** The staged draft: each category's chosen group id, or NO_GROUP. */
type Draft = { groupByCategory: Record<string, string> };

function toDraft(config: CategoryGroupsConfig): Draft {
  const groupByCategory: Record<string, string> = {};
  for (const category of config.subscriptionCategories ?? []) groupByCategory[category.id] = NO_GROUP;
  for (const mapping of config.categoryGroups ?? []) groupByCategory[mapping.subscriptionCategoryId] = mapping.groupId;
  return { groupByCategory };
}

function sameDraft(a: Draft, b: Draft): boolean {
  const keys = new Set([...Object.keys(a.groupByCategory), ...Object.keys(b.groupByCategory)]);
  for (const key of keys) {
    if ((a.groupByCategory[key] ?? NO_GROUP) !== (b.groupByCategory[key] ?? NO_GROUP)) return false;
  }
  return true;
}

/**
 * Subscription-category grouping (#5476): one row per category, Individual
 * included, each with a picker over the club's existing Xero groups. A group a
 * type or age rule uses is not offered, because one Xero group serves one
 * axis. The app never creates a Xero group; "Refresh from Xero" above re-reads
 * the club's list.
 *
 * The canonical settings pattern (`docs/ARCHITECTURE.md` → "Admin/member
 * layer"): read-only until Edit, Save gated on a change, Cancel restores the
 * stored mappings. Save sends one set or clear per changed category, each
 * compared with the server's latest answer, so a retry after a partial failure
 * re-sends only what is still different. The member-grouping page heads itself
 * with the view-only banner and vouches for this card (#2168).
 */
export function CategoryGroupsCard({
  config,
  canEdit,
  busy,
  onConfig,
  ancestorRendersViewOnlyBanner = false,
}: {
  config: CategoryGroupsConfig;
  canEdit: boolean | undefined;
  busy: boolean;
  /** Takes the full config each save answers with, so the page stays current. */
  onConfig: (config: unknown) => void;
  ancestorRendersViewOnlyBanner?: boolean;
}) {
  // The server's latest mappings, read when Save runs: what a request changes
  // is measured against this, never against a snapshot a partial save outdated.
  const latest = useRef(config);
  useLayoutEffect(() => {
    latest.current = config;
  }, [config]);

  const section = useSectionEditState<Draft>({
    initial: toDraft(config),
    isDirty: (draft, saved) => !sameDraft(draft, saved),
    save: async (draft) => {
      let current = latest.current;
      const stored = toDraft(current).groupByCategory;
      for (const category of current.subscriptionCategories ?? []) {
        const want = draft.groupByCategory[category.id] ?? NO_GROUP;
        if (want === (stored[category.id] ?? NO_GROUP)) continue;
        const group = current.groups.find((candidate) => candidate.id === want);
        const body =
          want === NO_GROUP
            ? { action: "clear-category-group", subscriptionCategoryId: category.id }
            : {
                action: "set-category-group",
                subscriptionCategoryId: category.id,
                groupId: want,
                groupName: group?.name ?? want,
              };
        const res = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw await saveRefusalFromResponse(res, SAVE_FALLBACK);
        current = (await res.json()) as CategoryGroupsConfig;
        latest.current = current;
        onConfig(current);
      }
      return toDraft(current);
    },
    successMessage: "Saved the subscription category groups",
    saveErrorFallback: SAVE_FALLBACK,
  });

  // A config the page reloaded (Refresh from Xero, a rule change) re-seeds the
  // card, but never under an open editor.
  const mappingKey = JSON.stringify(toDraft(config).groupByCategory);
  const { editing, reseed } = section;
  useEffect(() => {
    if (!editing) reseed({ groupByCategory: JSON.parse(mappingKey) as Record<string, string> });
  }, [editing, mappingKey, reseed]);

  const categories = config.subscriptionCategories ?? [];
  const ruleGroupIds = new Set(config.rules.map((rule) => rule.groupId));
  const listedGroupIds = new Set(config.groups.map((group) => group.id));
  const mappingByCategory = new Map(
    (config.categoryGroups ?? []).map((mapping) => [mapping.subscriptionCategoryId, mapping]),
  );
  const offered = config.groups.filter((group) => !ruleGroupIds.has(group.id));
  const draft = section.draft ?? toDraft(config);
  const working = busy || section.saving;

  return (
    <Card {...section.sectionRegionProps}>
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <CardTitle headingLevel={2} {...section.titleProps}>
          Groups by subscription category
        </CardTitle>
        {!section.editing && (
          <ViewOnlyActionButton
            type="button"
            canEdit={canEdit}
            describeReason={!ancestorRendersViewOnlyBanner}
            variant="outline"
            size="sm"
            aria-label="Edit groups by subscription category"
            onClick={section.startEditing}
            {...section.editTriggerProps}
            disabled={working || categories.length === 0}
          >
            Edit
          </ViewOnlyActionButton>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Put members in an existing Xero group by their subscription category this season. This works
          alongside the grouping mode and rules above and is off until you choose a group for at least
          one category. Members who change category move between these groups; a member whose
          category has no group is taken out of them. Groups you have not chosen here are never touched.
        </p>
        <p className="text-xs text-muted-foreground">
          Saving changes nothing in Xero straight away: members move on their next change, or when you
          run the bulk re-sync below. Clearing a group, or deleting a category, leaves its members in
          that Xero group.
        </p>
        {categories.length === 0 ? (
          <p className="text-sm text-muted-foreground">No subscription categories yet.</p>
        ) : (
          <div className="space-y-2">
            {categories.map((category) => {
              const mapping = mappingByCategory.get(category.id);
              const selectId = `xero-category-group-${category.id}`;
              // A mapped group the cache no longer lists was deleted in Xero (or
              // the list is out of date). Syncs of this category's members fail
              // on it until the officer refreshes from Xero or picks another.
              const missing = mapping !== undefined && !listedGroupIds.has(mapping.groupId);
              const choices = missing
                ? [...offered, { id: mapping.groupId, name: mapping.groupName ?? mapping.groupId }]
                : offered;
              return (
                <div key={category.id} className="space-y-1 rounded-md border p-3 text-sm">
                  <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                    <label htmlFor={selectId} className="flex flex-wrap items-center gap-2 font-medium">
                      {category.name}
                      {category.isBuiltIn ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-normal">members with no category</span>
                      ) : null}
                      {!category.isActive ? (
                        <span className="rounded bg-border px-1.5 py-0.5 text-xs font-normal">archived</span>
                      ) : null}
                    </label>
                    <div className="md:w-72">
                      <Select
                        value={draft.groupByCategory[category.id] ?? NO_GROUP}
                        disabled={!section.editing || working}
                        onValueChange={(value) =>
                          section.setDraft((current) => ({
                            groupByCategory: { ...current.groupByCategory, [category.id]: value },
                          }))
                        }
                      >
                        <SelectTrigger id={selectId}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_GROUP}>No group</SelectItem>
                          {choices.map((group) => (
                            <SelectItem key={group.id} value={group.id}>
                              {group.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  {missing ? (
                    <p className="text-xs text-warning-11">
                      Group no longer in Xero: &ldquo;{mapping.groupName ?? mapping.groupId}&rdquo; is not in the
                      club&apos;s Xero group list, so syncing this category&apos;s members fails. Refresh from Xero,
                      or choose another group or No group.
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        {section.editing && (
          <div className="flex gap-3">
            <ViewOnlyActionButton
              type="button"
              canEdit={canEdit}
              describeReason={!ancestorRendersViewOnlyBanner}
              onClick={() => void section.save()}
              disabled={working || !section.dirty || !canEdit}
            >
              {section.saving ? "Saving..." : "Save"}
            </ViewOnlyActionButton>
            <Button
              type="button"
              variant="outline"
              aria-label="Cancel editing groups by subscription category"
              onClick={section.cancelEditing}
              disabled={section.saving}
            >
              Cancel
            </Button>
          </div>
        )}
        <div role="alert" className="text-sm text-danger-11">
          {section.error}
        </div>
        <div role="status" className="text-sm text-success-11">
          {section.success}
        </div>
      </CardContent>
    </Card>
  );
}
