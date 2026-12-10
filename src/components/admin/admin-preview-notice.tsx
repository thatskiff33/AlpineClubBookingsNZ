"use client";

import { useAdminPreviewControl } from "@/components/admin/use-admin-preview-control";
import { Button } from "@/components/ui/button";

/**
 * The compact role-preview notice for the member and lodge layouts (#4812).
 * Outside admin a preview still refuses every write, so this says why a save
 * failed and offers Exit. The full picker stays on the admin layout.
 */
export function AdminPreviewNotice({
  label,
  endsAtLabel,
}: {
  label: string;
  endsAtLabel: string;
}) {
  const { pending, error, send } = useAdminPreviewControl();
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 border-b border-info/20 bg-info-muted px-4 py-2 text-sm text-info print:hidden"
    >
      <span>
        Previewing as {label} · view only · ends at {endsAtLabel} ·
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
      {error ? (
        <span role="alert" className="text-danger">
          {error}
        </span>
      ) : null}
    </div>
  );
}
