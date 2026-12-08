"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

import { useAdminPreviewControl } from "@/components/admin/use-admin-preview-control";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type AdminPreviewBarOption = {
  readonly token: string;
  readonly label: string;
};

export type AdminPreviewBarActive = {
  readonly token: string;
  readonly label: string;
  readonly endsAtLabel: string;
  readonly endsAtMs: number;
};

const RETRY_AFTER_END_MS = 5_000;

/**
 * The Full Admin's preview control. Choosing a role posts it and refreshes.
 * Exit deletes it. When the end time arrives the page refreshes so the
 * view-only state does not linger after the server has stopped honouring it.
 */
export function AdminPreviewBar({
  options,
  active,
}: {
  options: readonly AdminPreviewBarOption[];
  active: AdminPreviewBarActive | null;
}) {
  const router = useRouter();
  const { pending, error, send } = useAdminPreviewControl();
  const refreshedFor = useRef<number | null>(null);

  useEffect(() => {
    if (!active) return;
    // A browser clock ahead of the server refreshes before the server stops
    // honouring the preview, and gets the same end time back. Try again a
    // little later rather than at once, and never give up while it shows.
    const endsAtMs = active.endsAtMs;
    const delay =
      refreshedFor.current === endsAtMs
        ? RETRY_AFTER_END_MS
        : Math.max(0, endsAtMs - new Date().getTime());
    const timer = setTimeout(() => {
      refreshedFor.current = endsAtMs;
      router.refresh();
    }, delay);
    return () => clearTimeout(timer);
  }, [active, router]);

  return (
    <div className="mb-6 space-y-3 print:hidden">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">Preview as role</p>
          <Select
            // "" keeps the picker controlled after Exit, so it shows the
            // placeholder and the same role can be chosen again.
            value={active?.token ?? ""}
            onValueChange={(token) => {
              void send("POST", token);
            }}
            disabled={pending || options.length === 0}
          >
            <SelectTrigger aria-label="Preview as role" className="w-full sm:w-72">
              <SelectValue placeholder="Choose a role" />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={option.token} value={option.token}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {active ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-info/20 bg-info-muted p-4 text-sm text-info"
        >
          <span>
            Previewing as {active.label} · ends at {active.endsAtLabel} ·
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void send("DELETE");
            }}
            disabled={pending}
          >
            Exit
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
