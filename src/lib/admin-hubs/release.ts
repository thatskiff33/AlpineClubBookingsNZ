/**
 * THE ADMIN HUBS SWITCH (epic #4468, C1 #4798).
 *
 * One constant, not a module flag: `next.config.ts` builds its redirects at
 * build time, and no club would answer "where does Payments live" differently
 * (`INV-CONFIG-001`). C18 (#4815) set it to `true`: every moved admin page is
 * served at its hub URL and its old URL answers a temporary (307) redirect
 * there. Setting it back to `false` and redeploying is the rollback: pages are
 * served at their old URLs again, each hub URL redirects back, and the legacy
 * sidebar returns. Retired addresses redirect in one hop in both states.
 *
 * Relative imports only, in this file and in everything under
 * `src/lib/admin-hubs/`: `next.config.ts` will import it, and the config loader
 * does not resolve the `@/` alias.
 */
export const ADMIN_HUBS_LIVE = true;
