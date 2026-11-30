"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  focusAndKeepInView,
  isHTMLElement,
  isPageRoot,
} from "@/hooks/use-scroll-to-feedback";

export type ConfirmOptions = {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
};

export type PromptOptions = ConfirmOptions & {
  inputLabel?: string;
  defaultValue?: string;
};

type DialogState = ConfirmOptions & {
  withInput: boolean;
  inputLabel?: string;
};

/**
 * Styled, focus-trapping replacements for window.confirm and window.prompt.
 *
 * Opened from a promise, so there is no dialog trigger for Radix to restore.
 * The focused control is recorded when `confirm()` or `prompt()` is called,
 * and closing the dialog hands keyboard focus back to it — through
 * `focusAndKeepInView`, the one home of programmatic focus — when that
 * control is still on the page.
 *
 * Usage:
 *   const { confirm, prompt, confirmDialog } = useConfirm();
 *   ...
 *   if (!(await confirm({ title: "Delete this bed?", destructive: true }))) return;
 *   const reason = await prompt({ title: "Archive?", inputLabel: "Reason" });
 *   if (reason === null) return; // cancelled
 *   ...
 *   return <>{confirmDialog}...</>;
 */
export function useConfirm(): {
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  prompt: (options: PromptOptions) => Promise<string | null>;
  confirmDialog: ReactNode;
} {
  const [options, setOptions] = useState<DialogState | null>(null);
  const [inputValue, setInputValue] = useState("");
  const resolveRef = useRef<((value: boolean | string | null) => void) | null>(
    null,
  );
  const returnFocusRef = useRef<HTMLElement | null>(null);
  // Radix restores focus from a timeout after unmount. A second confirm() can
  // already be open by then; this ref is the latest open state, not the one
  // closed over when the previous dialog rendered. The effect runs before
  // that timeout, so the handler sees the dialog that is open now.
  const dialogOpenRef = useRef(false);
  const dialogOpen = options !== null;
  useEffect(() => {
    dialogOpenRef.current = dialogOpen;
  }, [dialogOpen]);

  const open = useCallback(
    (next: DialogState, defaultValue: string) =>
      new Promise<boolean | string | null>((resolve) => {
        const active =
          typeof document === "undefined" ? null : document.activeElement;
        returnFocusRef.current =
          isHTMLElement(active) && !isPageRoot(active) ? active : null;
        // Only one dialog can be open at a time; a second request while open
        // settles the first as cancelled.
        resolveRef.current?.(next.withInput ? null : false);
        resolveRef.current = resolve;
        setInputValue(defaultValue);
        setOptions(next);
      }),
    [],
  );

  const confirm = useCallback(
    (next: ConfirmOptions) =>
      open({ ...next, withInput: false }, "") as Promise<boolean>,
    [open],
  );

  const prompt = useCallback(
    ({ inputLabel, defaultValue, ...next }: PromptOptions) =>
      open(
        { ...next, withInput: true, inputLabel },
        defaultValue ?? "",
      ) as Promise<string | null>,
    [open],
  );

  const restoreOpenerFocus = (event: Event) => {
    if (dialogOpenRef.current) {
      event.preventDefault();
      return;
    }
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    // Something took focus on purpose while the dialog closed, such as the
    // recovery alert of an action that failed (#4949). Leave it there.
    if (!isPageRoot(document.activeElement)) {
      event.preventDefault();
      return;
    }
    if (focusAndKeepInView(target)) event.preventDefault();
  };

  const settle = (confirmed: boolean) => {
    if (options?.withInput) {
      resolveRef.current?.(confirmed ? inputValue : null);
    } else {
      resolveRef.current?.(confirmed);
    }
    resolveRef.current = null;
    setOptions(null);
  };

  const confirmDialog = (
    <Dialog
      open={options !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) settle(false);
      }}
    >
      <DialogContent
        className="max-w-md"
        showCloseButton={false}
        onCloseAutoFocus={restoreOpenerFocus}
      >
        <DialogHeader>
          <DialogTitle>{options?.title}</DialogTitle>
          {options?.description ? (
            <DialogDescription>{options.description}</DialogDescription>
          ) : null}
        </DialogHeader>
        {options?.withInput ? (
          <div className="space-y-1.5">
            {options.inputLabel ? (
              <Label htmlFor="confirm-dialog-input">{options.inputLabel}</Label>
            ) : null}
            <Input
              id="confirm-dialog-input"
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") settle(true);
              }}
            />
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => settle(false)}>
            {options?.cancelLabel ?? "Cancel"}
          </Button>
          <Button
            type="button"
            variant={options?.destructive ? "destructive" : "default"}
            onClick={() => settle(true)}
          >
            {options?.confirmLabel ?? "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  return { confirm, prompt, confirmDialog };
}
