"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/** The "no group" choice: clearing a category's mapping. */
const NO_GROUP = "__no_group__";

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

/**
 * Subscription-category grouping (#5476): one row per category, Individual
 * included, each with a picker over the club's existing Xero groups. Choosing
 * a group maps the category; "No group" clears it. A group a type or age rule
 * uses is not offered, because one Xero group serves one axis. The app never
 * creates a Xero group; "Refresh from Xero" above re-reads the club's list.
 */
export function CategoryGroupsCard({
  config,
  canEdit,
  busy,
  onAction,
}: {
  config: {
    subscriptionCategories?: SubscriptionCategoryOption[];
    categoryGroups?: CategoryGroupMapping[];
    groups: Array<{ id: string; name: string }>;
    /** Type and age rules: their groups are never offered here. */
    rules: Array<{ groupId: string }>;
  };
  canEdit: boolean;
  busy: boolean;
  /** Posts one member-grouping action and takes the config it answers with. */
  onAction: (
    body:
      | { action: "set-category-group"; subscriptionCategoryId: string; groupId: string; groupName: string }
      | { action: "clear-category-group"; subscriptionCategoryId: string },
  ) => void;
}) {
  const categories = config.subscriptionCategories ?? [];
  const mappings = config.categoryGroups ?? [];
  const ruleGroupIds = new Set(config.rules.map((rule) => rule.groupId));
  const groups = config.groups;
  const mappingByCategory = new Map(mappings.map((mapping) => [mapping.subscriptionCategoryId, mapping]));
  const offered = groups.filter((group) => !ruleGroupIds.has(group.id));

  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2}>Groups by subscription category</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Put members in an existing Xero group by their subscription category this season. This works
          alongside the grouping mode and rules above and is off until you choose a group for at least
          one category. Members who change category move between these groups; a member whose
          category has no group is taken out of them. Groups you have not chosen here are never touched.
        </p>
        <p className="text-xs text-muted-foreground">
          Choosing or clearing a group changes nothing in Xero straight away: members move on their
          next change, or when you run the bulk re-sync below. Clearing a group, or deleting a
          category, leaves its members in that Xero group.
        </p>
        {categories.length === 0 ? (
          <p className="text-sm text-muted-foreground">No subscription categories yet.</p>
        ) : (
          <div className="space-y-2">
            {categories.map((category) => {
              const mapping = mappingByCategory.get(category.id);
              const selectId = `xero-category-group-${category.id}`;
              // A mapped group the picker no longer lists (deleted in Xero, or the
              // cache not yet refreshed) is still shown, by its stored name.
              const choices =
                mapping && !offered.some((group) => group.id === mapping.groupId)
                  ? [...offered, { id: mapping.groupId, name: mapping.groupName ?? mapping.groupId }]
                  : offered;
              return (
                <div
                  key={category.id}
                  className="flex flex-col gap-2 rounded-md border p-3 text-sm md:flex-row md:items-center md:justify-between"
                >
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
                      value={mapping?.groupId ?? NO_GROUP}
                      disabled={!canEdit || busy}
                      onValueChange={(value) => {
                        if (value === NO_GROUP) {
                          onAction({ action: "clear-category-group", subscriptionCategoryId: category.id });
                          return;
                        }
                        const group = choices.find((candidate) => candidate.id === value);
                        if (group) {
                          onAction({
                            action: "set-category-group",
                            subscriptionCategoryId: category.id,
                            groupId: group.id,
                            groupName: group.name,
                          });
                        }
                      }}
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
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
