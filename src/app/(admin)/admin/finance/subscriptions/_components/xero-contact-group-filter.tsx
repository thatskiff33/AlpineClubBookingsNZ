"use client";

import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export interface XeroContactGroup { id: string; name: string; contactCount: number; }

/**
 * The board's Xero contact group filter. It shows only when there are groups to
 * pick from; when they could not be loaded, the reason stands in its place, so a
 * refused load does not look like a club with no groups (#5347).
 */
export function XeroContactGroupFilter({
  groups,
  loadError,
  value,
  onChange,
}: {
  groups: XeroContactGroup[];
  loadError: string;
  value: string;
  onChange: (value: string) => void;
}) {
  if (loadError) {
    return (
      <p role="alert" className="max-w-xs self-end text-xs text-destructive">
        The Xero contact group filter is not available. {loadError}
      </p>
    );
  }
  if (groups.length === 0) return null;
  return (
    <div>
      <Label htmlFor="subscriptions-filter-xero-group" className="text-xs">Xero Contact Group</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id="subscriptions-filter-xero-group" className="w-56"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All Xero Contact Groups</SelectItem>
          {groups.map((group) => (
            <SelectItem key={group.id} value={group.id}>
              {group.name} ({group.contactCount})
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
