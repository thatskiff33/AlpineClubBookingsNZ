"use client";

import { useEffect, useMemo, useState } from "react";
import { Eye, RotateCcw, Save } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { TokenChips } from "@/components/admin/token-help-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { refusedWriteFromBody } from "@/hooks/refused-write";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";
import { ApiRefusalError, refusalMessageOr } from "@/lib/api-error-message";
import {
  LOAD_FALLBACK,
  LOAD_VIEW_FORBIDDEN,
  PREVIEW_FALLBACK,
  RESET_FALLBACK,
  SAVE_FALLBACK,
  bookingMessagePreviewRefusal,
  bookingMessageSaveRefusal,
} from "@/components/admin/booking-messages/booking-message-refusal";
import {
  AdminForbiddenSaveNotice,
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action";

interface BookingMessageOverride {
  bodyText: string;
  updatedAt: string;
  updatedByMemberId: string | null;
}

interface BookingMessageDefinition {
  key: string;
  section: string;
  label: string;
  description: string;
  defaultBody: string;
  bodyText: string;
  tokens: string[];
  override: BookingMessageOverride | null;
}

export function BookingMessagesPanel() {
  const [messages, setMessages] = useState<BookingMessageDefinition[]>([]);
  const [selectedKey, setSelectedKey] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [previewText, setPreviewText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [forbiddenSave, setForbiddenSave] = useState<string | null>(null);
  // Booking messages are edited under the Support & System area (the write
  // routes enforce support:edit), so gate the editor on that area (#1940).
  const canEdit = useAdminAreaEditAccess("support");

  const currentMessage = useMemo(
    () => messages.find((message) => message.key === selectedKey) ?? null,
    [messages, selectedKey],
  );

  async function load(nextSelectedKey = selectedKey) {
    setLoading(true);
    try {
      const response = await fetch("/api/admin/booking-messages", {
        credentials: "same-origin",
      });
      const responseBody = await response.json().catch(() => null);
      if (!response.ok) {
        throw loadRefusalFromBody(response.status, responseBody, LOAD_FALLBACK, LOAD_VIEW_FORBIDDEN);
      }
      const nextMessages = responseBody.messages as BookingMessageDefinition[];
      const key = nextSelectedKey || nextMessages[0]?.key || "";
      const selected = nextMessages.find((message) => message.key === key);
      setMessages(nextMessages);
      setSelectedKey(key);
      setBodyText(selected?.bodyText ?? "");
      setPreviewText("");
    } catch (error) {
      toast.error(refusalMessageOr(error, LOAD_FALLBACK));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function selectMessage(key: string) {
    const selected = messages.find((message) => message.key === key);
    setSelectedKey(key);
    setBodyText(selected?.bodyText ?? "");
    setPreviewText("");
  }

  async function saveMessage() {
    if (!currentMessage) return;
    setSaving(true);
    setForbiddenSave(null);
    try {
      const response = await fetch("/api/admin/booking-messages", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messageKey: currentMessage.key,
          bodyText,
        }),
      });
      const responseBody = await response.json().catch(() => null);
      if (!response.ok) {
        const refused = refusedWriteFromBody(response.status, responseBody, SAVE_FALLBACK, bookingMessageSaveRefusal);
        if (refused.forbidden) setForbiddenSave(refused.message);
        throw new ApiRefusalError(refused.message);
      }
      toast.success("Booking message saved");
      await load(currentMessage.key);
    } catch (error) {
      toast.error(refusalMessageOr(error, SAVE_FALLBACK));
    } finally {
      setSaving(false);
    }
  }

  async function resetMessage() {
    if (!currentMessage) return;
    setSaving(true);
    setForbiddenSave(null);
    try {
      const response = await fetch("/api/admin/booking-messages/reset", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageKey: currentMessage.key }),
      });
      const responseBody = await response.json().catch(() => null);
      if (!response.ok) {
        const refused = refusedWriteFromBody(response.status, responseBody, RESET_FALLBACK);
        if (refused.forbidden) setForbiddenSave(refused.message);
        throw new ApiRefusalError(refused.message);
      }
      setBodyText(currentMessage.defaultBody);
      setPreviewText("");
      toast.success("Default restored");
      await load(currentMessage.key);
    } catch (error) {
      toast.error(refusalMessageOr(error, RESET_FALLBACK));
    } finally {
      setSaving(false);
    }
  }

  async function previewMessage() {
    if (!currentMessage) return;
    try {
      const response = await fetch("/api/admin/booking-messages/preview", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messageKey: currentMessage.key,
          bodyText,
        }),
      });
      const responseBody = await response.json().catch(() => null);
      if (!response.ok) {
        throw bookingMessagePreviewRefusal(response.status, responseBody, PREVIEW_FALLBACK);
      }
      setPreviewText(responseBody.rendered ?? "");
    } catch (error) {
      toast.error(refusalMessageOr(error, PREVIEW_FALLBACK));
    }
  }

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before its
    content appears; a region injected already-populated is silently dropped by
    some screen-reader/browser pairings. It sits OUTSIDE the `space-y-*` stack so
    the empty wrapper an edit-capable admin gets costs no layout.
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-6">
      Your admin role can view booking messages but cannot change them.
      Support &amp; System edit access is required.
    </AdminViewOnlySectionBanner>
  );

  if (loading) {
    return (
      <div>
        {viewOnlyBanner}
        <p className="text-sm text-muted-foreground">Loading booking messages</p>
      </div>
    );
  }

  return (
    <div>
      {viewOnlyBanner}
      <div className="space-y-6">
      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <div>
          <Label htmlFor="booking-message-select">Template</Label>
          <Select value={selectedKey} onValueChange={selectMessage}>
            <SelectTrigger id="booking-message-select" className="mt-1">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {messages.map((message) => (
                <SelectItem key={message.key} value={message.key}>
                  {message.section}: {message.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {currentMessage ? (
          <div className="space-y-2 text-sm text-muted-foreground">
            <div className="flex flex-wrap gap-2">
              <Badge variant="secondary">{currentMessage.section}</Badge>
              <Badge variant="outline">{currentMessage.key}</Badge>
              {currentMessage.override ? <Badge>Custom</Badge> : null}
            </div>
            <p>{currentMessage.description}</p>
          </div>
        ) : null}
      </div>

      {currentMessage ? (
        <div className="space-y-2">
          <Label>Merge fields</Label>
          {/* Shared chip renderer; token names stay sourced from the
              API-provided booking message definitions. */}
          <TokenChips
            tokens={currentMessage.tokens.map((token) => ({ token }))}
          />
        </div>
      ) : null}

      <div>
        <Label htmlFor="booking-message-body">Message</Label>
        <Textarea
          id="booking-message-body"
          className="mt-1 min-h-72 font-mono text-sm"
          value={bodyText}
          disabled={!canEdit}
          onChange={(event) => setBodyText(event.target.value)}
        />
      </div>

      {forbiddenSave ? <AdminForbiddenSaveNotice>{forbiddenSave}</AdminForbiddenSaveNotice> : null}

      <div className="flex flex-wrap gap-2">
        <ViewOnlyActionButton
          canEdit={canEdit}
          describeReason={false}
          onClick={saveMessage}
          disabled={saving || !currentMessage}
        >
          <Save className="h-4 w-4" />
          {saving ? "Saving" : "Save Message"}
        </ViewOnlyActionButton>
        <Button variant="outline" onClick={previewMessage} disabled={!currentMessage}>
          <Eye className="h-4 w-4" />
          Preview
        </Button>
        <ViewOnlyActionButton
          canEdit={canEdit}
          describeReason={false}
          variant="outline"
          onClick={resetMessage}
          disabled={saving || !currentMessage}
        >
          <RotateCcw className="h-4 w-4" />
          Restore Default
        </ViewOnlyActionButton>
      </div>

      {previewText ? (
        <div className="rounded-md border border-border bg-muted p-4">
          <p className="whitespace-pre-wrap text-sm text-foreground">{previewText}</p>
        </div>
      ) : null}
      </div>
    </div>
  );
}
