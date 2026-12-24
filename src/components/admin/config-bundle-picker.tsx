"use client";

import { Input } from "@/components/ui/input";

/** The bundle file box, with the loaded bundle's name under it. */
export function ConfigBundlePicker({
  file,
  onChoose,
}: {
  file: File | null;
  onChoose: (file: File) => void;
}) {
  function takeFile(input: HTMLInputElement) {
    const chosen = input.files?.[0];
    // Cancelling the file window keeps the bundle already loaded.
    if (!chosen) return;
    // Empty the picker straight away: Safari fires no change event for a file the
    // picker still holds, so a rebuilt bundle could not be chosen again.
    input.value = "";
    onChoose(chosen);
  }

  return (
    <div className="space-y-2">
      <Input
        type="file"
        accept=".zip,application/zip"
        aria-label="Configuration bundle (.zip)"
        onChange={(e) => takeFile(e.currentTarget)}
      />
      {file && (
        <p className="break-all text-xs text-muted-foreground">{file.name}</p>
      )}
    </div>
  );
}
