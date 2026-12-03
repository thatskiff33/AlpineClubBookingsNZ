/**
 * The build argument that skips Next's own type check during `next build`
 * (#5675).
 *
 * Off unless the value is exactly `1`. Only the E2E test image's two builds in
 * `.github/workflows/e2e.yml` set it, through the `Dockerfile`'s build argument
 * of the same name; the published image, the image security gate and the
 * required `Production build` job never do, so everything that ships is still
 * type checked at build time. Why this is safe, and what was measured:
 * `docs/E2E_PLAYWRIGHT.md`, "The test image skips Next's type check (#5675)".
 *
 * Its own module, with no imports, so `next.config.ts` (loaded by Next's own
 * config loader, which does not apply the tsconfig path mapping) and the tests
 * that pin the workflow and the `Dockerfile` share the one name (`INV-SSOT`).
 * It is a build-time switch, not a deployment setting: do not add it to
 * `.env.example`, `docker-compose.yml` or `CONFIGURATION.md`'s settings tables.
 * Next loads `.env`, `.env.production` and `.env.local` before it evaluates
 * `next.config.ts`, so a value in one of them would reach a `next build` run on
 * a host (a Docker build never sees them: `.dockerignore` leaves them out). Do
 * not put it there. The required `Production build` job fails if its own build
 * log shows the check skipped (`scripts/ci/check-build-type-checked.sh`).
 */
export const SKIP_BUILD_TYPECHECK_ENV_VAR = "SKIP_BUILD_TYPECHECK";

/** The only value that turns the skip on. `true`, `yes`, ` 1` and the like leave the check on. */
export const SKIP_BUILD_TYPECHECK_ON = "1";
