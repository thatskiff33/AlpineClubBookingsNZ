"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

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
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshedFor = useRef<number | null>(null);

  useEffect(() => {
    if (!active) return;
    // One refresh per end time. A browser clock that is ahead of the server
    // would otherwise refresh, see the same end time, and refresh again.
    if (refreshedFor.current === active.endsAtMs) return;
    const endsAtMs = active.endsAtMs;
    const delay = Math.max(0, endsAtMs - new Date().getTime());
    const timer = setTimeout(() => {
      refreshedFor.current = endsAtMs;
      router.refresh();
    }, delay);
    return () => clearTimeout(timer);
  }, [active, router]);

  async function send(method: "POST" | "DELETE", token?: string) {
    setError(null);
    setPending(true);
    try {
      const response = await fetch("/api/admin/preview-role", {
        method,
        headers: token ? { "content-type": "application/json" } : undefined,
        body: token ? JSON.stringify({ roleToken: token }) : undefined,
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        setError(
          typeof body?.error === "string" ? body.error : "Preview could not be changed.",
        );
        return;
      }
      router.refresh();
    } catch {
      setError("Preview could not be changed.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mb-6 space-y-3 print:hidden">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">Preview as role</p>
          <Select
            value={active?.token}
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
        {active ? (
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
        ) : null}
      </div>
      {active ? (
        <div role="alert" className="rounded-md border border-info/20 bg-info-muted p-4 text-sm text-info">
          Previewing as {active.label} · ends at {active.endsAtLabel} · Exit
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
