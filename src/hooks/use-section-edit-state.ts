"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import {
  ApiRefusalError,
  apiErrorMessageFromBody,
  readApiErrorBody,
  refusalMessageOr,
  wordedForbiddenRefusal,
} from "@/lib/api-error-message";
import { useEditorFocusReturn } from "@/hooks/use-editor-focus-return";
import {
  captureFocusReturn,
  useReturnAttention,
  type FocusReturnAnchor,
} from "@/hooks/use-scroll-to-feedback";

/**
 * Shared state for the canonical admin settings-section pattern (#2136).
 *
 * `AGENTS.md` makes the pattern binding for new or modified admin settings
 * sections: the section loads read-only, a per-section Edit reveals
 * Save/Cancel, no individual control auto-persists, Cancel reverts to the saved
 * snapshot, and Save persists once. Every card that implements it by hand ends
 * up re-deriving the same draft/snapshot pair, and the two details that are
 * easiest to get subtly wrong are exactly the ones this hook centralises:
 *
 *  1. Cancel must restore EVERY field from the snapshot. Hand-rolled cards do
 *     this field-by-field, so a field added later is easy to forget.
 *  2. Save must re-seed BOTH the draft and the snapshot from the AUTHORITATIVE
 *     value the server returned — never from the local draft. A server that
 *     clamps, normalises, or otherwise adjusts the submitted value would
 *     otherwise leave the card showing something the server never stored.
 *
 * What this hook deliberately does NOT own: the feedback presentation and its
 * clearing rules. Booking-policy sections render `<PolicyFeedback>` while the
 * security cards render `<Alert>`, and each card clears its messages at
 * slightly different moments (some on Edit, some on Cancel, some on neither).
 * Folding those differences in would have meant a boolean option per card, so
 * the hook only owns the one clearing rule every card already shares — both
 * messages are cleared at the start of a save — and exposes `setError` /
 * `setSuccess` so each card keeps its existing behaviour explicitly.
 *
 * What it DOES own is where focus goes when the editor opens and closes. Edit
 * unmounts the button that held focus, so `startEditing` moves focus into the
 * section once the editor has rendered — to the first control the edit made
 * editable, or to the card marked with `sectionRegionProps` when it made none
 * — with no wiring in the section (#4115).
 *
 * Save and
 * Cancel unmount the button that held focus, which dropped a keyboard user to
 * `<body>` (#4087). The hook records the focused element when `startEditing` runs and,
 * after Cancel or a successful save, hands focus back to it — or to the Edit
 * rendered in its place, found by `editTriggerProps`, or to the card marked
 * with `sectionRegionProps` and named by the title carrying `titleProps` —
 * through `useEditorFocusReturn`. That is where
 * focus ends after Cancel. After a successful save it is where focus ends
 * UNLESS the card also positions its success (`useActionAttention` with a
 * `successTarget`, as member fields does): that runs in the same commit, after
 * the return, and the success target is where the admin lands. A FAILED save
 * keeps edit mode open; if the disabled-while-saving Save dropped focus to the
 * page, focus goes back to the control that started the save, and any failure
 * position the card takes for its error still wins.
 *
 * What a failure SAYS is the section's choice, and it is made in one way only:
 * the hook shows an `ApiRefusalError`'s message (the route's own sentence, or a
 * sentence the section chose) and the section's `loadErrorFallback` /
 * `saveErrorFallback` for anything else. A request that never got an answer
 * rejects with the browser's own words — "Failed to fetch", Safari's "Load
 * failed" — and a JSON parse or code error carries an engine message; none of
 * those is a sentence for an officer, so a plain `Error` never reaches the
 * screen (#4976, ALP-650).
 *
 * The transport also stays in the caller's `save` callback, so idioms that are
 * genuinely per-card survive untouched: the security cards' GET-fresh-settings-
 * then-merge step (never clobber a module another card changed since page
 * load), multi-endpoint saves, and per-endpoint failure messages.
 *
 * Reference adopter: `src/components/admin/booking-policies/group-discount-section.tsx`.
 */

/**
 * What a bare or unreadable 403 on a save becomes. NOT EXPORTED, on purpose
 * (#5347): a card cannot test for a 403 and throw it itself, which is how a
 * worded 403 ("Confirm it's you before continuing.") used to be overwritten by
 * the shared copy. A `save` callback gets one only from
 * {@link saveRefusalFromResponse} or {@link saveRefusalFromBody}, and the hook
 * maps it to the shared {@link ADMIN_FORBIDDEN_SAVE_REASON} copy, which is the
 * defence-in-depth case behind the UI gating (#1927): a stale tab still
 * showing live editors because the actor's permissions were narrowed after the
 * page loaded. `section-edit-refusal-census.test.ts` holds the cards to it.
 */
class ForbiddenSaveError extends Error {}

/**
 * Read a refused save into the error a `save` callback throws, parsing the
 * body once and never as text (ALP-749). See {@link saveRefusalFromBody} for
 * the rule.
 */
export async function saveRefusalFromResponse(
  response: Response,
  fallback: string,
): Promise<Error> {
  return saveRefusalFromBody(response.status, await readApiErrorBody(response), fallback);
}

/**
 * Read a refused load into the error a `load` callback throws. See
 * {@link loadRefusalFromBody} for the rule.
 */
export async function loadRefusalFromResponse(
  response: Response,
  fallback: string,
  viewForbiddenReason: string,
): Promise<ApiRefusalError> {
  return loadRefusalFromBody(
    response.status,
    await readApiErrorBody(response),
    fallback,
    viewForbiddenReason,
  );
}

/**
 * {@link saveRefusalFromResponse} for a body the card has already parsed,
 * because it reads its own codes out of it first. A 403 keeps the route's own
 * worded refusal ("Two-factor verification required"), and otherwise — the
 * bare word "Forbidden", or an HTML page from the proxy in front of the app —
 * becomes the shared permission refusal. Any other status follows
 * {@link otherRefusal}.
 */
export function saveRefusalFromBody(
  status: number,
  body: unknown,
  fallback: string,
): Error {
  if (status === 403) return wordedForbiddenRefusal(body) ?? new ForbiddenSaveError();
  return otherRefusal(status, body, fallback);
}

/**
 * The sentence for a refused write made outside the hook: the
 * {@link saveRefusalFromBody} refusal worded by {@link saveErrorMessage}, the
 * one way every admin card words it (#5347).
 */
export function saveRefusalSentence(status: number, body: unknown, fallback: string): string {
  return saveErrorMessage(saveRefusalFromBody(status, body, fallback), fallback);
}

/**
 * {@link saveRefusalSentence} for a write only a Full Admin may make, or `null`
 * for the bare 403 the card words as `ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE`
 * (`use-admin-area-edit-access.ts`): the shared save reason names an area's
 * edit level, the wrong permission for these writes. A worded 403 keeps its own
 * sentence (#5347).
 */
export function fullAdminSaveRefusalSentence(
  status: number,
  body: unknown,
  fallback: string,
): string | null {
  if (status === 403) return wordedForbiddenRefusal(body)?.message ?? null;
  return saveRefusalSentence(status, body, fallback);
}

/**
 * {@link loadRefusalFromResponse} for an already-parsed body: the same rule as
 * {@link saveRefusalFromBody}, except that a 403 carrying nothing better than
 * the bare word "Forbidden" (or an unreadable page) shows
 * `viewForbiddenReason`, the card's own sentence about viewing it. The shared
 * save reason ("this change was not saved") is the wrong tense for a read, and
 * the bare word is no sentence at all (#5347).
 */
export function loadRefusalFromBody(
  status: number,
  body: unknown,
  fallback: string,
  viewForbiddenReason: string,
): ApiRefusalError {
  if (status === 403) {
    return wordedForbiddenRefusal(body) ?? new ApiRefusalError(viewForbiddenReason);
  }
  return otherRefusal(status, body, fallback);
}

/**
 * A refusal that is not a 403, the same on every card (#5347): a 4xx shows the
 * route's own JSON `error` sentence ("Name is required"), because a refused
 * request is something the officer can act on; a 5xx, or any reply with no
 * readable sentence (an HTML error page), shows the card's `fallback`, because
 * a server fault's text is internal detail and not a sentence for an officer.
 */
function otherRefusal(status: number, body: unknown, fallback: string): ApiRefusalError {
  if (status >= 500) return new ApiRefusalError(fallback);
  return new ApiRefusalError(apiErrorMessageFromBody(body, fallback));
}

/**
 * The sentence for an error a save threw: the shared
 * {@link ADMIN_FORBIDDEN_SAVE_REASON} for a {@link ForbiddenSaveError}, a
 * refusal's own sentence, otherwise `fallback`. The hook words a failed save
 * with it, and so does a write made outside the hook (an action button, a
 * one-off remove), so a refused write reads the same on every card (#5323).
 */
export function saveErrorMessage(err: unknown, fallback: string): string {
  return err instanceof ForbiddenSaveError
    ? ADMIN_FORBIDDEN_SAVE_REASON
    : refusalMessageOr(err, fallback);
}

/**
 * A section with a `load` must word its failure; one without has none to word.
 */
type LoadOptions<T> =
  | {
      /**
       * Fetch the persisted value. When provided it runs once on mount (and
       * again via `reload`), and `loading` starts `true` — unless
       * `loadOnMount` is `false`. The `AbortSignal` is
       * aborted on unmount; an `AbortError` is swallowed rather than surfaced
       * as an error.
       *
       * NOTE: this runs on mount only. A section whose fetch is keyed on some
       * other state (a lodge scope, say) must re-fetch through `reload` itself.
       *
       * Throw an `ApiRefusalError` for a sentence the officer should read;
       * anything else shows `loadErrorFallback`.
       */
      load: (signal: AbortSignal) => Promise<T>;
      /** Shown for a failed load that is not an `ApiRefusalError`. */
      loadErrorFallback: string;
      /**
       * Run `load` on mount. Defaults to `true`. A section that must not read
       * until something else holds — the Xero Account Mappings panel loads
       * only once it is opened and Xero is connected (#5203, #5752) — sets
       * `false` and starts the load itself with `reload`; `loading` then
       * starts `false`.
       */
      loadOnMount?: boolean;
    }
  | { load?: undefined; loadErrorFallback?: undefined; loadOnMount?: undefined };

export type UseSectionEditStateOptions<T extends object> = LoadOptions<T> & {
  /**
   * Seed value for props-seeded cards, and the value a card with a `load` falls
   * back to while (or after a failed) load. Omit it for cards that render
   * nothing until their fetch resolves — `draft` is then `null` until it does.
   */
  initial?: T;
  /**
   * Persist `draft` and return the AUTHORITATIVE value to re-seed both the
   * draft and the snapshot from — the parsed server response wherever the write
   * returns one. `saved` is the current snapshot, so a callback can skip an
   * endpoint whose slice of the draft did not change; a save made of several
   * requests stores each part as it answers with the state's `reseed`. Throw
   * what {@link saveRefusalFromResponse} returns for a refused reply, and an
   * `ApiRefusalError` for any other sentence the officer should read; anything
   * else shows `saveErrorFallback`.
   */
  save: (draft: T, saved: T | null) => Promise<T>;
  /** Success message, or a function of the saved value when it is conditional. */
  successMessage: string | ((saved: T) => string);
  /**
   * Shown for a failed save that is not an `ApiRefusalError` or a 403. Required.
   * The options are a union on `load`, so on a card with no `load` the compiler
   * words a forgotten `saveErrorFallback` as a missing `load`; this is the
   * property to add.
   */
  saveErrorFallback: string;
  /**
   * Override the dirty check. The default is a shallow comparison of the
   * draft's own keys, which is correct for flat scalar drafts; a draft holding
   * an array or nested object needs a deep comparator here.
   */
  isDirty?: (draft: T, saved: T) => boolean;
  /** Gate Save on draft validity. Defaults to always valid. */
  isValid?: (draft: T) => boolean;
  /**
   * Let Save run when the draft matches the snapshot. Defaults to `false`:
   * every card that currently uses this hook disables Save while pristine, so
   * an unchanged draft never re-PUTs.
   *
   * NO CURRENT ADOPTER SETS THIS. It is retained as a deliberate escape hatch
   * for a future card whose write endpoint is a meaningful action rather than a
   * state update — a "re-send", "re-sync", or "re-apply" whose whole point is to
   * fire again with identical input. Reach for it only in that case: for an
   * ordinary settings PUT, a pristine save writes a misleading audit entry and
   * busts caches for a change that never happened (#2143).
   */
  allowPristineSave?: boolean;
  /**
   * The section's name, for a card with no visible title of its own to point
   * `titleProps` at (#4087). Omit it everywhere else: the card is then named
   * by its title, so the two cannot drift.
   */
  regionLabel?: string;
  /**
   * Reveal this element on Edit instead of the first control the edit made
   * editable (#4115). It exists ONLY for the two sections whose card reveal
   * predates #4115 — allocation preferences and club identity, pinned by
   * `section-edit-focus-return-census.test.ts` — which focus and scroll to
   * their named card, as they did before. A new section omits it.
   */
  revealTarget?: RefObject<HTMLElement | null>;
};

export interface SectionEditState<T extends object> {
  /** Live form value. `null` only before a `load`-only section has resolved. */
  draft: T | null;
  /** Last persisted value, restored by `cancelEditing`. */
  saved: T | null;
  loading: boolean;
  saving: boolean;
  editing: boolean;
  /** Draft differs from the snapshot. `false` while either is `null`. */
  dirty: boolean;
  /** `isValid(draft)`, or `false` while `draft` is `null`. */
  valid: boolean;
  error: string;
  success: string;
  setError: (message: string) => void;
  setSuccess: (message: string) => void;
  /** Update the draft. Ignored while `draft` is `null`. */
  setDraft: (update: Partial<T> | ((current: T) => T)) => void;
  /**
   * Open the editor. Once it has rendered, focus moves to the first control it
   * made editable, or to the section — only for this explicit call, never
   * because the section re-rendered (#2934, #4115).
   */
  startEditing: () => void;
  /**
   * Restore every field from the snapshot and leave edit mode. Focus returns to
   * where `startEditing` was called from, as it does after a successful `save`.
   */
  cancelEditing: () => void;
  /**
   * Spread on the section's Edit control (#4087). Edit is unmounted while the
   * editor is open, so this per-instance marker is how the return finds the
   * one rendered in its place.
   */
  editTriggerProps: Record<"data-return-focus-trigger", string>;
  /**
   * Spread on the section's card: where Edit looks for the controls it made
   * editable, where focus goes when it made none, and where focus returns when
   * Edit is missing or disabled for a view-only admin. It makes the card a
   * `region` named by the
   * element carrying `titleProps` (or by `regionLabel`), so a keyboard user who
   * lands on it hears the section's name.
   */
  sectionRegionProps: {
    "data-return-focus-region": string;
    role: "region";
    "aria-label"?: string;
    "aria-labelledby"?: string;
  };
  /** Spread on the card's visible title: the name `sectionRegionProps` points at. */
  titleProps: { id: string };
  save: () => Promise<void>;
  /**
   * Re-seed these fields of both the draft and the snapshot now, from inside
   * a `save` callback made of several requests (#5752). Once one request has
   * answered, its part is stored, so it is re-seeded from that answer at once:
   * if a later request then fails, the stored part is no longer dirty and a
   * retry sends only what failed. The value the callback returns still
   * re-seeds everything after a save that succeeds. No-op while either is
   * `null`.
   */
  reseed: (stored: Partial<T>) => void;
  /**
   * Run `load` again, clearing both messages first — or, for this one request,
   * `loadInstead` in its place (a forced refresh of cached reference data, say),
   * re-seeding and wording its failure exactly as `load`. No-op without a
   * `load`.
   */
  reload: (loadInstead?: (signal: AbortSignal) => Promise<T>) => Promise<void>;
}

function shallowEqual<T extends object>(a: T, b: T) {
  if (Object.is(a, b)) return true;
  const aKeys = Object.keys(a) as (keyof T)[];
  const bKeys = Object.keys(b) as (keyof T)[];
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.is(a[key], b[key]));
}

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

export function useSectionEditState<T extends object>(
  options: UseSectionEditStateOptions<T>,
): SectionEditState<T> {
  const { initial, allowPristineSave = false } = options;

  const [draft, setDraftState] = useState<T | null>(initial ?? null);
  const [saved, setSaved] = useState<T | null>(initial ?? null);
  const [loading, setLoading] = useState(
    Boolean(options.load) && options.loadOnMount !== false,
  );
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const editorFocus = useEditorFocusReturn({
    regionLabel: options.regionLabel,
    revealTarget: options.revealTarget,
  });
  // Where a FAILED save hands focus back to, recorded as the save starts.
  const saveFocusReturn = useRef<FocusReturnAnchor | null>(null);
  const [saveFailureKey, setSaveFailureKey] = useState(0);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  // Callbacks are held in a latest-ref so a caller does not have to memoise
  // them: the mount-time load must run exactly once regardless of the identity
  // churn of an inline arrow function. The ref is seeded at first render and
  // refreshed inside every commit, so it has run before the load effect and
  // before any click on what that commit drew. It must stay a LAYOUT effect: a
  // passive one runs in a later task, and a Save pressed in between ran the
  // previous render's `save`, which read state from before the click's own
  // render (ALP-808: the liability rule's "The preview listed 0").
  const callbacks = useRef(options);
  useLayoutEffect(() => {
    callbacks.current = options;
  });

  const runLoad = useCallback(async (
    signal: AbortSignal,
    loadInstead?: (signal: AbortSignal) => Promise<T>,
  ) => {
    const options = callbacks.current;
    if (options.load === undefined) return;
    setLoading(true);
    try {
      const next = await (loadInstead ?? options.load)(signal);
      if (signal.aborted) return;
      setSaved(next);
      setDraftState(next);
      setEditing(false);
    } catch (loadError) {
      if (isAbortError(loadError) || signal.aborted) return;
      setError(refusalMessageOr(loadError, options.loadErrorFallback));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!callbacks.current.load || callbacks.current.loadOnMount === false) return;
    const controller = new AbortController();
    void runLoad(controller.signal);
    return () => controller.abort();
  }, [runLoad]);

  const reload = useCallback(async (loadInstead?: (signal: AbortSignal) => Promise<T>) => {
    if (!callbacks.current.load) return;
    setError("");
    setSuccess("");
    await runLoad(new AbortController().signal, loadInstead);
  }, [runLoad]);

  const dirty =
    draft !== null &&
    saved !== null &&
    (options.isDirty
      ? options.isDirty(draft, saved)
      : !shallowEqual(draft, saved));

  const valid =
    draft !== null && (options.isValid ? options.isValid(draft) : true);

  const setDraft = useCallback((update: Partial<T> | ((current: T) => T)) => {
    setDraftState((current) => {
      if (current === null) return current;
      return typeof update === "function"
        ? update(current)
        : { ...current, ...update };
    });
  }, []);

  const reseed = useCallback((stored: Partial<T>) => {
    setSaved((current) => (current === null ? current : { ...current, ...stored }));
    setDraftState((current) => (current === null ? current : { ...current, ...stored }));
  }, []);

  useReturnAttention(saveFocusReturn, saveFailureKey);
  const { capture: captureEditFocus, close: returnEditFocus } = editorFocus;

  const startEditing = useCallback(() => {
    // Read before the render that unmounts the Edit button holding focus; the
    // capture also reveals the editor once that render has committed.
    captureEditFocus();
    setEditing(true);
  }, [captureEditFocus]);

  const cancelEditing = useCallback(() => {
    // Restoring the snapshot object wholesale is the point of the hook: no
    // field can be missed the way a field-by-field revert can miss one.
    setDraftState((current) => (saved === null ? current : saved));
    setEditing(false);
    returnEditFocus();
  }, [saved, returnEditFocus]);

  const save = useCallback(async () => {
    if (draft === null || saving || !valid) return;
    if (!dirty && !allowPristineSave) return;
    // Read before `saving` disables the Save that holds focus — a browser
    // drops focus from a disabled control to the page.
    saveFocusReturn.current = captureFocusReturn();
    setSaving(true);
    setError("");
    setSuccess("");
    try {
      // Re-seed from what the callback returns — the server's authoritative
      // value — never from the submitted draft.
      const next = await callbacks.current.save(draft, saved);
      setSaved(next);
      setDraftState(next);
      setEditing(false);
      saveFocusReturn.current = null;
      returnEditFocus();
      const message = callbacks.current.successMessage;
      setSuccess(typeof message === "function" ? message(next) : message);
    } catch (saveError) {
      setSaveFailureKey((key) => key + 1);
      setError(
        saveErrorMessage(saveError, callbacks.current.saveErrorFallback),
      );
    } finally {
      setSaving(false);
    }
    // `save` / `successMessage` are read from the latest-ref, so only the
    // guards need to be dependencies.
  }, [draft, saved, saving, valid, dirty, allowPristineSave, returnEditFocus]);

  return {
    draft,
    saved,
    loading,
    saving,
    editing,
    dirty,
    valid,
    error,
    success,
    setError,
    setSuccess,
    setDraft,
    startEditing,
    cancelEditing,
    editTriggerProps: editorFocus.triggerProps(),
    sectionRegionProps: editorFocus.regionProps,
    titleProps: editorFocus.titleProps,
    save,
    reseed,
    reload,
  };
}
