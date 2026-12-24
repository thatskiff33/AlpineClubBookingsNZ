"use client";

import { useEffect, useState } from "react";
import { ApiRefusalError, jsonObjectOrNull, refusalMessageOr } from "@/lib/api-error-message";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";

const SOURCE_FALLBACK = "Could not check where notifications would go";

/**
 * A bare 403 from `GET /api/admin/members/[id]/dependent-email-source`, which
 * `requireAdmin` gates on Membership view (#5347). It writes nothing, so the
 * sentence is about checking, not saving.
 */
export const DEPENDENT_EMAIL_SOURCE_VIEW_FORBIDDEN =
  "Your admin role cannot check where this member's notifications would go. Membership view access is required. Refresh the page to see the latest permissions.";

export type DependentEmailSourceSummary = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
};

export type DependentEmailSourceState =
  /** Nothing selected to resolve — the caller shows nothing. */
  | { status: "idle"; source: null; error: "" }
  | { status: "loading"; source: null; error: "" }
  /** Resolved. `source: null` means nobody in reach can receive club email. */
  | { status: "ready"; source: DependentEmailSourceSummary | null; error: "" }
  | { status: "error"; source: null; error: string };

const IDLE: DependentEmailSourceState = {
  status: "idle",
  source: null,
  error: "",
};

/**
 * WHERE A DEPENDENT'S CLUB EMAIL WOULD ACTUALLY GO if they were recorded under
 * `parentId` (#2282).
 *
 * Both link dialogs let the admin choose which parent the notifications route
 * through, and the label they used to show was the parent's own name — while
 * the write walked PAST a young or address-less parent and stored the nearest
 * adult ancestor instead. This asks the server the same question the write
 * asks, so the dialogs can name the mailbox rather than the middleman, and can
 * refuse before saving when the answer is "nobody".
 *
 * `parentId` of `""`/`null` is the "use their own email" choice: no walk, no
 * request, `idle`. Responses are discarded when the selection changes or the
 * dialog unmounts, so a slow answer for a previous choice can never overwrite a
 * newer one.
 */
export function useDependentEmailSource(
  parentId: string | null | undefined,
): DependentEmailSourceState {
  const [state, setState] = useState<DependentEmailSourceState>(IDLE);
  const id = parentId?.trim() || "";

  useEffect(() => {
    if (!id) {
      setState(IDLE);
      return;
    }

    let cancelled = false;
    setState({ status: "loading", source: null, error: "" });

    (async () => {
      try {
        const res = await fetch(
          `/api/admin/members/${encodeURIComponent(id)}/dependent-email-source`,
        );
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw loadRefusalFromBody(
            res.status,
            data,
            SOURCE_FALLBACK,
            DEPENDENT_EMAIL_SOURCE_VIEW_FORBIDDEN,
          );
        }
        // `{ source: null }` is a real answer ("nobody can receive club email"),
        // so a good status with a page that is not JSON must not read as it.
        if (jsonObjectOrNull(data) === null) throw new ApiRefusalError(SOURCE_FALLBACK);
        if (!cancelled) {
          setState({
            status: "ready",
            source: (data.source ??
              null) as DependentEmailSourceSummary | null,
            error: "",
          });
        }
      } catch (err) {
        if (!cancelled) {
          setState({
            status: "error",
            source: null,
            error: refusalMessageOr(err, SOURCE_FALLBACK),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [id]);

  // Derived at render time, like `useDebouncedMemberSearch`: clearing the
  // selection must not show the previous answer for a frame.
  return id ? state : IDLE;
}
