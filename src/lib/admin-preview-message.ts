/**
 * The message every role-preview refusal carries (C15 #4812). Its own module,
 * with no imports, so the browser suite can assert it without loading the
 * preview reader, which reaches `server-only` (#5407).
 */
export const PREVIEW_VIEW_ONLY_MESSAGE = "Preview is view only";
