import { AlertTriangle } from "lucide-react";

/** Names the refused file: the emptied picker no longer says which it was. */
export function MemberImportParseError({
  fileName,
  error,
}: {
  fileName: string;
  error: string | null;
}) {
  if (!error) return null;
  return (
    <div className="flex gap-2 rounded-md border border-danger-6 bg-danger-3 p-3 text-sm text-danger-11">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0">
        <p className="break-all font-medium">{fileName}</p>
        <p>{error}</p>
      </div>
    </div>
  );
}
