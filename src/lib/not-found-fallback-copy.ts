/**
 * The words on the built-in "page not found" screen, in one place (Sekreton
 * ALP-931).
 *
 * `src/app/not-found.tsx` draws them when the club's `/404` page cannot be
 * used: no published row, a failed read, or setup not yet complete. The
 * pre-setup browser spec (`e2e/pre-setup/setup-gate.spec.ts`) recognises that
 * screen by the same words, so the two cannot drift.
 *
 * Nothing here imports anything, so a browser spec can import it without
 * pulling in server code.
 */
export const NOT_FOUND_FALLBACK_COPY = {
  code: "404",
  heading: "Page Not Found",
  body: "The page you're looking for doesn't exist or has been moved.",
} as const;
