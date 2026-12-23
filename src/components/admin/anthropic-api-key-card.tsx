"use client";

/**
 * The one Anthropic API key card (ALP-908), shared by the AI help assistant page
 * and the AI Diagnostics page. Each page passes its SLOT, never a provider: the
 * provider the card saves under is read from `ANTHROPIC_KEY_SLOTS[slot]`, so a
 * page cannot point the card at the other module's key (`INV-SSOT`).
 *
 * Write-only (#2079): the key is typed into a `SecretInput`, so it never becomes
 * a DOM `value` attribute; it is posted once through `fetchWithRecentAuth` (the
 * credentials route requires Full Admin and a recent sign-in), then the field is
 * emptied and the server is asked to re-render the page's state. Nothing reads
 * the key back. There is deliberately no Remove: rotating is saving a new key
 * over the old one.
 *
 * Gated on Full Admin, the permission the route enforces. A view-only officer
 * sees the state and the reason, and no field or button is drawn at all; while
 * the session is resolving, the state alone.
 *
 * The card knows nothing of the page hosting it, so moving it is one render line
 * plus the `within` step of the menu paths that send people here.
 */

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { FocusedActionError } from "@/components/focused-action-error";
import { AdminViewOnlyNotice } from "@/components/admin/view-only-action";
import { useClubTime } from "@/components/club-time-provider";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { SecretInput } from "@/components/ui/secret-input";
import {
  ADMIN_FULL_ADMIN_ONLY_ACTION_REASON,
  useFullAdminEditAccess,
} from "@/hooks/use-admin-area-edit-access";
import { useActionFailure } from "@/hooks/use-action-failure";
import {
  ANTHROPIC_API_KEY_CARD_HEADING,
  ANTHROPIC_API_KEY_CREDENTIAL_KEY,
  ANTHROPIC_KEY_SLOTS,
  ANTHROPIC_KEY_REENTRY_CAUSE,
  ANTHROPIC_KEY_STATE_LABELS,
  type AnthropicKeySlot,
  type AnthropicKeyState,
} from "@/lib/anthropic-key-slots";
import { fullAdminWriteRefusal } from "@/hooks/refused-write";
import { requireInstant } from "@/lib/club-time";

const CREDENTIALS_URL = "/api/admin/integrations/credentials";
const SAVE_FALLBACK = "Could not store the API key.";

/** What each slot's card says: which product the key is for, and what stays off without it. */
const SLOT_COPY: Record<AnthropicKeySlot, { description: string; offWithoutKey: string }> = {
  assistant: {
    description:
      "Enabling the module without a key is harmless — the assistant simply stays off until a key is saved.",
    offWithoutKey: "The assistant is off until you re-enter the key below.",
  },
  diagnostics: {
    description:
      "A dedicated key for AI Diagnostics, separate from the AI help assistant's key; the two are never shared. Saving a key is one of several setup steps: Diagnostics also needs a monthly budget above zero before it answers anything. Questions about a particular booking, member or payment also need its read-only database login, shown as Record lookups on this page; general questions are answered without it.",
    offWithoutKey: "Diagnostics is off until you re-enter the key below.",
  },
};

const STATE_PILL_TONE: Record<AnthropicKeyState, string> = {
  saved: "bg-success-muted text-success",
  needs_reentry: "bg-danger-muted text-danger",
  not_configured: "bg-muted text-muted-foreground",
};

export function AnthropicApiKeyCard({
  slot,
  initialState,
  keySetAt,
}: {
  slot: AnthropicKeySlot;
  initialState: AnthropicKeyState;
  /** ISO instant the key was last written, or null when none is stored. */
  keySetAt: string | null;
}) {
  // When the key was last set is a real INSTANT (CT-4, #2870).
  const clubTime = useClubTime();
  const router = useRouter();
  const canWrite = useFullAdminEditAccess();
  const copy = SLOT_COPY[slot];
  const fieldId = `${slot}-anthropic-api-key`;

  const [keyState, setKeyState] = useState<AnthropicKeyState>(initialState);
  const [setAt, setSetAt] = useState<string | null>(keySetAt);
  // The typed key lives here and in the element's own property only (SecretInput).
  const [value, setValue] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  // A refused save is an action failure: focused, and re-announced on repeat (#4975).
  const saveFailure = useActionFailure();
  const { fail: failSave, clear: clearSaveFailure } = saveFailure;
  const [success, setSuccess] = useState("");

  const onSave = useCallback(async () => {
    clearSaveFailure();
    setSuccess("");
    const trimmed = value.trim();
    if (!trimmed) {
      failSave("Enter your Anthropic API key to save it.");
      return;
    }
    setSaving(true);
    try {
      const res = await fetchWithRecentAuth(CREDENTIALS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: ANTHROPIC_KEY_SLOTS[slot],
          key: ANTHROPIC_API_KEY_CREDENTIAL_KEY,
          value: trimmed,
        }),
      });
      if (!res.ok) {
        // Full Admin only: a worded 403 keeps its sentence, a bare one says so.
        failSave((await fullAdminWriteRefusal(res, SAVE_FALLBACK)).message);
        return;
      }
      // Empty the element as well as the state: SecretInput is uncontrolled.
      if (field.current) field.current.value = "";
      setValue("");
      setKeyState("saved");
      setSetAt(new Date().toISOString());
      setSuccess("Saved. The key is write-only and never shown again.");
      // The host page's server-rendered state (readiness, blockers) reads the store.
      router.refresh();
    } catch {
      failSave(SAVE_FALLBACK);
    } finally {
      setSaving(false);
    }
  }, [clearSaveFailure, failSave, router, slot, value]);

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle headingLevel={2}>{ANTHROPIC_API_KEY_CARD_HEADING}</CardTitle>
          <span
            className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATE_PILL_TONE[keyState]}`}
          >
            {ANTHROPIC_KEY_STATE_LABELS[keyState]}
          </span>
        </div>
        <CardDescription>
          Write-only. Enter a key to set or replace it; the stored key is never
          displayed. {copy.description}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {keyState === "needs_reentry" ? (
          <div
            role="alert"
            className="rounded-md border border-danger bg-danger-muted px-3 py-2 text-sm text-danger"
          >
            The stored Anthropic key could not be decrypted ({ANTHROPIC_KEY_REENTRY_CAUSE}).{" "}
            {copy.offWithoutKey}
          </div>
        ) : null}

        {setAt ? (
          <p className="text-sm text-muted-foreground">
            Key last set {clubTime.instantDateTime(requireInstant(setAt))}.
          </p>
        ) : null}

        <AdminViewOnlyNotice canEdit={canWrite}>
          {ADMIN_FULL_ADMIN_ONLY_ACTION_REASON}
        </AdminViewOnlyNotice>

        {canWrite === true ? (
          <>
            <div className="grid gap-2">
              <Label htmlFor={fieldId}>API key</Label>
              <SecretInput
                ref={field}
                id={fieldId}
                autoComplete="new-password"
                placeholder="sk-ant-…"
                type="password"
                disabled={saving}
                onValueChange={setValue}
              />
            </div>

            <FocusedActionError
              id={`${fieldId}-save-error`}
              error={saveFailure.error}
              attentionKey={saveFailure.attentionKey}
            />
            {success ? (
              <p role="status" className="text-sm text-success">
                {success}
              </p>
            ) : null}

            <Button onClick={onSave} disabled={saving}>
              {saving ? "Saving…" : "Save API key"}
            </Button>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
