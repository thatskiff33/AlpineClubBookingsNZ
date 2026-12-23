"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { fullAdminWriteRefusal } from "@/hooks/refused-write";

const FAILED = "Preview could not be changed.";

/**
 * Start (POST with a role token) or end (DELETE) the role preview, then
 * refresh. Shared by the admin preview bar and the compact notice on the
 * member and lodge layouts, so both send the same request.
 */
export function useAdminPreviewControl() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        // Full Admin only: a worded 403 keeps its sentence, a bare one says so.
        setError((await fullAdminWriteRefusal(response, FAILED)).message);
        return;
      }
      router.refresh();
    } catch {
      setError(FAILED);
    } finally {
      setPending(false);
    }
  }

  return { pending, error, send };
}
